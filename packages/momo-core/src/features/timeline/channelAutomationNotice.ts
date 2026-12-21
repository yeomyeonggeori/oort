import type { LocaleService } from "../../i18n/context";
import type { Message } from "../../lib/api";
import { record, str } from "../../lib/wire";

// =============================================================================
// 비공개 채널 외부 알림 · 신호 설정 변경 서버 안내 한 줄 (#7471, wh-U4, S10).
//
// ADR-0233 D4: 비공개 채널에 나가는 알림을 걸거나 풀 때 서버가 안내 한 줄을 남긴다.
//   - 시작: 설정한 사람 이름 + 받는 호스트만(전체 주소 · 경로 · 쿼리 · 비밀 0건).
//   - 해제: 설정한 사람 이름.
// ADR-0235 D2: 신호 주소의 담당 에이전트를 바꾸거나, 자동 단계를 PR까지로 올리거나,
//   허용 저장소를 추가할 때 서버가 안내 한 줄을 남긴다.
//   - 담당 변경: 설정한 사람 이름 + 담당 에이전트 + 자동 단계.
//   - PR까지 올림: 설정한 사람 이름 (+ 에이전트).
//   - 저장소 추가: 설정한 사람 이름 + 저장소(owner/repo).
//
// 보안 불변식:
//   1. `type === "system"`이고 서버만 붙일 수 있는 출처 표식(`props.source === CHANNEL_AUTOMATION_NOTICE_SOURCE`,
//      `messages.rs` `SERVER_SOURCE_PREFIXES`: `server.*`)과 정본 5종 `props.kind`가 모두 확인된 행만 인정한다.
//      일반 글·미보호 별칭·출처 없는 시스템 글은 안내와 중복 제거에서 모두 제외한다.
//   2. 설정한 사람은 서버 인증이 찍은 실제 작성자(`message.authorMemberId`)를 `props`보다 먼저 쓴다.
//   3. `message.body`를 그대로 출력하지 않고 구조화 필드 + 7개 언어 사전으로 조립한다.
//   4. 받는 호스트 칸에 전체 URL·토큰·경로·쿼리·userinfo가 들어와도 호스트명만 추출하고,
//      파싱 불가 또는 비밀 토큰 꼴이면 호스트를 비워 전체 주소·비밀 0건을 강제한다.
//   5. 같은 사건을 다시 읽어도(재조회·재연결·중복 행) 1줄만 남긴다.
// =============================================================================

type FormatMessage = LocaleService["formatMessage"];

/**
 * 서버만 붙일 수 있는 S10 채널 자동화 보안 안내 출처 표식.
 * `server-rust/bins/momo-server/src/routes/messages.rs`의 `SERVER_SOURCE_PREFIXES`(`server.*`)가
 * 클라이언트 REST 전송 및 외부 웹훅 입력에서 `source: "server.*"`를 걷어 내므로,
 * 일반 채널 멤버가 `type: "system"`과 `props.kind`를 함께 보내도 이 출처 표식은 위조할 수 없다.
 */
export const CHANNEL_AUTOMATION_NOTICE_SOURCE = "server.channel_automation.notice.v1";

/**
 * 서버가 `SERVER_ONLY_PROPS_KINDS`(`messages.rs` · `webhook_ingress.rs`, ADR-0233 D4 · #7732)로
 * 정확히 보호해 REST 전송과 외부 웹훅 입력에서 걷어 내는 비공개 채널 외부 구독 안내 `props.kind`.
 * `event_subscriptions.rs`가 `body: None` · `props.source` 없이 `action: "attached" | "detached"`로 쓴다(#7997).
 */
export const EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND = "event_subscription_channel_notice";

export type ChannelAutomationNoticeKind =
  | "outbound_private_started"
  | "outbound_private_stopped"
  | "signal_assignee_changed"
  | "signal_stage_promoted_pr"
  | "signal_repo_added";

export type NoticeAutomationStage =
  | "notify_only"
  | "triage_and_work"
  | "pull_request";

export const CHANNEL_AUTOMATION_NOTICE_KINDS: readonly ChannelAutomationNoticeKind[] = [
  "outbound_private_started",
  "outbound_private_stopped",
  "signal_assignee_changed",
  "signal_stage_promoted_pr",
  "signal_repo_added",
] as const;

const CANONICAL_NOTICE_KINDS: ReadonlySet<string> = new Set(CHANNEL_AUTOMATION_NOTICE_KINDS);

export interface ChannelAutomationNotice {
  kind: ChannelAutomationNoticeKind;
  /** 설정을 바꾼 사람 멤버 id (있으면 명부에서 이름을 읽는다). */
  actorMemberId: string | null;
  /** 서버가 함께 내려준 설정한 사람 표시 이름(명부에 없을 때 예비). */
  actorName: string | null;
  /** 비공개 외부 알림 시작 때의 순수 받는 호스트(전체 URL · 경로 · 쿼리 · 비밀 0건). */
  destinationHost: string | null;
  /** 신호 담당 변경 때의 에이전트 멤버 id / 이름. */
  agentMemberId: string | null;
  agentName: string | null;
  /** 신호 자동 단계. */
  automationStage: NoticeAutomationStage | null;
  /** 저장소 추가 때의 저장소 식별자(`owner/repo`, URL/토큰 제거). */
  repositoryName: string | null;
  /** 다시 읽어도 중복 0건을 보장하는 안정적인 사건 키. */
  dedupeKey: string;
}

const SECRET_LIKE_PATTERN =
  /(?:https?:\/\/|gh[psou]_|xox[baprs]-|bearer\s+|sk[-_]|whsec_|token=|secret=|api[_-]?key=|@|\/|\?|#)/i;

const VALID_HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/**
 * 받는 주소 또는 호스트 문자열에서 **순수 호스트명만** 안전하게 뽑는다.
 * 전체 URL, 경로(`/services/T.../B.../...`), 쿼리(`?token=...`), userinfo(`user:pass@`),
 * 비밀 토큰 꼴이 남으면 `null`을 돌려 전체 주소·비밀 0건을 보장한다.
 */
export function sanitizeNoticeHost(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  let candidate = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      candidate = parsed.hostname;
    } catch {
      return null;
    }
  } else if (trimmed.includes("/") || trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("@")) {
    try {
      const parsed = new URL(`https://${trimmed}`);
      candidate = parsed.hostname;
    } catch {
      return null;
    }
  } else {
    // `host:443` 꼴이면 포트 제거
    candidate = trimmed.replace(/:\d+$/, "");
  }

  const normalized = candidate.trim().toLowerCase();
  if (normalized === "" || SECRET_LIKE_PATTERN.test(normalized)) return null;
  if (!VALID_HOSTNAME_PATTERN.test(normalized)) return null;
  return normalized;
}

/**
 * 저장소 이름(`owner/repo`)만 안전하게 남긴다. URL·쿼리·토큰이 섞이면 owner/repo만 뽑거나 버린다.
 */
export function sanitizeNoticeRepoName(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length >= 2) {
        candidate = `${parts[0]}/${parts[1].replace(/\.git$/i, "")}`;
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }

  if (!/^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/.test(candidate)) {
    return null;
  }
  return candidate;
}

function normalizeStage(raw: string | undefined): NoticeAutomationStage | null {
  if (raw === undefined) return null;
  const key = raw.trim().toLowerCase();
  if (key === "notify_only" || key === "notify" || key === "alert_only") {
    return "notify_only";
  }
  if (key === "triage_and_work" || key === "triage_work" || key === "work_item") {
    return "triage_and_work";
  }
  if (key === "pull_request" || key === "pr" || key === "auto_pr") {
    return "pull_request";
  }
  return null;
}

function firstString(
  props: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const val = str(props, key);
    if (val !== undefined && val.trim() !== "") return val.trim();
  }
  return undefined;
}

/**
 * 이 메시지가 S10 비공개 채널 외부 알림 · 신호 설정 변경 서버 안내 한 줄인가.
 * 다음 두 서버 보호 형식 중 하나와 정확히 일치할 때만 인정한다(미검증 출처·일반 글·미보호 별칭 스푸핑 차단):
 * 1. `type === "system"` + 서버 보호 `props.kind === "event_subscription_channel_notice"`
 *    (`SERVER_ONLY_PROPS_KINDS`) + `props.action === "attached" | "detached"` (비서버 `source` 거부).
 * 2. `type === "system"` + 서버 전용 출처(`props.source === CHANNEL_AUTOMATION_NOTICE_SOURCE`)
 *    + 정본 5종 `props.kind`.
 */
export function parseChannelAutomationNotice(
  message: Partial<Pick<Message, "id" | "seq" | "type" | "props" | "authorMemberId">>
): ChannelAutomationNotice | null {
  if (message.type !== "system") return null;
  const props = record(message.props);
  if (props === null) return null;

  const rawKind = str(props, "kind");
  if (rawKind === undefined) return null;

  const rawSource = str(props, "source");
  let kind: ChannelAutomationNoticeKind;

  if (rawKind === EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND) {
    // 서버 `SERVER_ONLY_PROPS_KINDS`가 정확 일치 문자열로 클라이언트 REST · 웹훅에서 걷어 낸다.
    // `source`가 없어도 서버 출처가 보장되나, 비서버 `source`가 명시돼 있으면 거부한다.
    if (rawSource !== undefined && !rawSource.startsWith("server.")) return null;
    const action = str(props, "action");
    if (action === "attached") {
      kind = "outbound_private_started";
    } else if (action === "detached") {
      kind = "outbound_private_stopped";
    } else {
      return null;
    }
  } else {
    // 정본 5종은 서버가 REST·웹훅 입력에서 걷어 내는 `server.*` 출처 표식을 정확히 확인한다.
    if (rawSource !== CHANNEL_AUTOMATION_NOTICE_SOURCE) return null;
    if (!CANONICAL_NOTICE_KINDS.has(rawKind)) return null;
    kind = rawKind as ChannelAutomationNoticeKind;
  }

  const stage = normalizeStage(
    firstString(props, ["automationStage", "automation_stage", "stage"])
  );

  // 설정한 사람은 서버 인증이 찍은 실제 작성자(`authorMemberId`)를 props보다 먼저 쓴다.
  const actualAuthorId =
    typeof message.authorMemberId === "string" && message.authorMemberId.trim() !== ""
      ? message.authorMemberId.trim()
      : null;
  const actorMemberId =
    actualAuthorId ?? firstString(props, ["actorMemberId", "actor_member_id"]) ?? null;
  const actorName = firstString(props, ["actorName", "actor_name", "configuredByName"]) ?? null;

  const destinationHost =
    kind === "outbound_private_started"
      ? sanitizeNoticeHost(
          firstString(props, [
            "destinationHost",
            "destination_host",
            "targetHost",
            "target_host",
            "host",
            "url",
          ])
        )
      : null;

  const agentMemberId =
    firstString(props, ["agentMemberId", "agent_member_id", "assignedAgentId", "assigned_agent_id"]) ??
    null;
  const agentName =
    firstString(props, ["agentName", "agent_name", "assignedAgentName", "assigned_agent_name"]) ??
    null;

  const repositoryName =
    kind === "signal_repo_added"
      ? sanitizeNoticeRepoName(
          firstString(props, ["repository", "repo", "repoFullName", "repo_full_name"])
        )
      : null;

  const explicitEventKey = firstString(props, [
    "noticeKey",
    "notice_key",
    "eventId",
    "event_id",
    "auditId",
    "audit_id",
    "idempotencyKey",
    "idempotency_key",
  ]);
  const messageId = typeof message.id === "string" ? message.id.toLowerCase() : "";
  const dedupeKey = explicitEventKey
    ? `${kind}:${explicitEventKey.toLowerCase()}`
    : `${kind}:msg:${messageId}`;

  return {
    kind,
    actorMemberId,
    actorName,
    destinationHost,
    agentMemberId,
    agentName,
    automationStage: stage,
    repositoryName,
    dedupeKey,
  };
}

export function isChannelAutomationNotice(
  message: Partial<Pick<Message, "id" | "seq" | "type" | "props" | "authorMemberId">>
): boolean {
  return parseChannelAutomationNotice(message) !== null;
}

/**
 * 다시 읽거나 재연결 합치기를 해도 같은 서버 안내 줄이 중복으로 서지 않게 1줄만 남긴다.
 * 일반 메시지와 다른 시스템 줄은 그대로 통과시킨다.
 */
export function dedupeChannelAutomationNotices<
  T extends Pick<Message, "id" | "seq" | "type" | "props" | "authorMemberId">,
>(messages: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const message of messages) {
    const notice = parseChannelAutomationNotice(message);
    if (notice === null) {
      out.push(message);
      continue;
    }
    if (seen.has(notice.dedupeKey)) continue;
    seen.add(notice.dedupeKey);
    out.push(message);
  }
  return out;
}

export function noticeStageLabel(
  stage: NoticeAutomationStage | null,
  formatMessage: FormatMessage
): string {
  switch (stage) {
    case "pull_request":
      return formatMessage("timeline.notice.stagePullRequest");
    case "triage_and_work":
      return formatMessage("timeline.notice.stageTriageAndWork");
    case "notify_only":
    default:
      return formatMessage("timeline.notice.stageNotifyOnly");
  }
}

export interface NoticeNameLookup {
  resolveMemberName?: (memberId: string) => string | undefined;
}

/**
 * 7개 언어 사전으로 안전한 서버 안내 문장 한 줄을 만든다.
 * `message.body` 원문을 쓰지 않으므로 전체 주소·비밀·언어 혼입이 0건이다.
 */
export function formatChannelAutomationNotice(
  notice: ChannelAutomationNotice,
  formatMessage: FormatMessage,
  lookup: NoticeNameLookup = {}
): string {
  const resolvedActor =
    (notice.actorMemberId ? lookup.resolveMemberName?.(notice.actorMemberId) : undefined) ??
    notice.actorName ??
    formatMessage("timeline.notice.unknownActor");

  switch (notice.kind) {
    case "outbound_private_started": {
      if (notice.destinationHost !== null) {
        return formatMessage("timeline.notice.outboundPrivateStarted", {
          actor: resolvedActor,
          host: notice.destinationHost,
        });
      }
      return formatMessage("timeline.notice.outboundPrivateStartedUnknownHost", {
        actor: resolvedActor,
      });
    }
    case "outbound_private_stopped": {
      return formatMessage("timeline.notice.outboundPrivateStopped", {
        actor: resolvedActor,
      });
    }
    case "signal_assignee_changed": {
      const resolvedAgent =
        (notice.agentMemberId ? lookup.resolveMemberName?.(notice.agentMemberId) : undefined) ??
        notice.agentName ??
        formatMessage("timeline.notice.unknownAgent");
      const stageLabel = noticeStageLabel(notice.automationStage, formatMessage);
      return formatMessage("timeline.notice.signalAssigneeChanged", {
        actor: resolvedActor,
        agent: resolvedAgent,
        stage: stageLabel,
      });
    }
    case "signal_stage_promoted_pr": {
      return formatMessage("timeline.notice.signalStagePromotedPr", {
        actor: resolvedActor,
      });
    }
    case "signal_repo_added": {
      const repo = notice.repositoryName ?? formatMessage("timeline.notice.unknownRepo");
      return formatMessage("timeline.notice.signalRepoAdded", {
        actor: resolvedActor,
        repo,
      });
    }
  }
}
