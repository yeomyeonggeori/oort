import {
  remainingTime,
  REQUEST_BUNDLE_FACE,
  requestBundleState,
  type DecisionMode,
  type RequestBundleState,
  type RequestBundleStateInput,
} from "../timeline/requestBundle";
import {
  parseApprovalStatus,
  type ApprovalStatus,
} from "../timeline/agentCardModel";
import type { Approval, AgentRun, Message } from "../../lib/api";
import { uuidEq } from "../../lib/api";
import { toolDisplayName } from "../agents/toolCatalog";
import type { SpawnExecutionPlan } from "../../lib/executionPlan";
import type { FilterTabsSpec } from "../common/filterTabs";
import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { copyWithoutInvites } from "../../lib/inviteMask";
import {
  agentRunReport,
  artifactSummary,
  hasRunReport,
} from "../workbench/runReport";

// =============================================================================
// Inbox / activity model (R-1 §2), pure. Everything the two surfaces render is
// derived here from server projections, so the rows can be asserted without a
// DOM and neither surface can quietly invent a field the API never sent.
//
// Reading this as: inbox + agent activity feed for internal team users on
// web+Tauri, density 7/10, motion 2/10.
//
// Every row is one sentence in the shape "{who} {verb} {object} → {outcome}"
// (R-1 §공통계약). `outcome` stays null while nothing has been decided; absence
// is never promoted to failure (ADR-0132), so an expired approval reads 만료됨
// and a timed-out run reads 응답 없음, not 오류.
// =============================================================================

export type InboxFilter = "needs-action" | "mentions" | "agents";

export const INBOX_FILTERS: InboxFilter[] = [
  "needs-action",
  "mentions",
  "agents",
];

// 문구는 `i18n/catalogs/<언어>/inbox.json`에 있다. 이 파일은 어느 자리가 어느 키를 읽는지만 정한다. 값 둘 이상을 엮어 한 줄을
// 짓는 함수(행 빌더 · 시각 · 승인 행동 이름)만 `formatMessage`를 첫 인자로 받고, 나머지는 키를 돌려준다.
type FormatMessage = LocaleService["formatMessage"];

const FILTER_KEYS = {
  "needs-action": "inbox.filter.needsAction",
  mentions: "inbox.filter.mentions",
  agents: "inbox.filter.agents",
} as const satisfies Record<InboxFilter, PlainMessageKey>;

export function filterLabelKey(filter: InboxFilter): PlainMessageKey {
  return FILTER_KEYS[filter];
}

/**
 * 이 서버에서 실제로 답이 오는 탭만 (goal B12).
 *
 * 세 탭 중 둘은 승인 원장 위에 서 있다: 결정 대기는 `GET …/approvals`가 전부이고,
 * 에이전트는 그 원장에 작업 실행 기록을 얹는다. 둘 다 이 서버에 없으므로 그
 * 탭들은 **언제나 빈 목록**이 된다. 빈 목록은 "결정할 것이 없다"로 읽히는데
 * 그것은 우리가 모르는 사실이다. 그래서 탭 자체를 세우지 않는다.
 *
 * 멘션은 남는다. 그 탭은 read-state 투영과 메시지 읽기 위에 서 있고 둘 다 이
 * 서버에 있다.
 *
 * 판정을 인자로 받는 이유: 이 클라이언트의 테스트는 DOM 없이 돌고, 어떤 탭이
 * 남는가는 계약이라 못으로 박을 수 있어야 한다.
 */
export function availableInboxFilters(
  provides: (surface: "approvals" | "agentRunHistory") => boolean
): InboxFilter[] {
  return INBOX_FILTERS.filter((filter) => {
    if (filter === "needs-action") return provides("approvals");
    if (filter === "agents") {
      return provides("approvals") || provides("agentRunHistory");
    }
    return true;
  });
}

/**
 * 「에이전트」 탭은 **두 원장 위에** 서 있고, 지금은 그 중 하나만 답한다
 * (goal W-AP1 2R H1 → M-AP1 3R N-B에서 core로 승격).
 *
 * 승인 원장과 작업 실행 기록 둘이다. 이 서버는 앞의 것만 답하고 뒤의 것은 읽는
 * 경로가 없다(경로가 POST 전용이라 GET은 405). 그런데 화면은 승인 기록만 담긴
 * 목록을 그려 놓고, 비어 있으면 "조용한 게 정상입니다"라고 말했다. 절반이 보이지
 * 않는다는 사실을 삼킨 문장이라 사용자는 에이전트가 아무 일도 하지 않았다고
 * 읽는다 — 우리가 모르는 사실이다.
 *
 * 그래서 반쪽인 동안에는 그 사실을 먼저 말한다. 목록은 그대로 남긴다: 있는
 * 절반을 감추는 것은 반대 방향의 같은 거짓말이다.
 *
 * **판정이 여기 사는 이유**는 두 클라이언트가 같은 답을 해야 하기 때문이다. 웹이
 * 먼저 자기 파일(`features/inbox/approvalsPanel.ts`)에서 닫았고, 모바일이 같은
 * 자리를 열면서 두 벌이 될 뻔했다. 두 벌이 되는 순간 한쪽만 고쳐지는 날이 온다 —
 * `availableInboxFilters`가 바로 위에서 같은 이유로 같은 모양을 하고 있다.
 */
export function agentsFeedPartial(
  provides: (surface: "agentRunHistory") => boolean
): boolean {
  return !provides("agentRunHistory");
}

/**
 * Parse a `?filter=` value, falling back to the first tab this server can serve.
 *
 * 기본값이 상수가 아니라 **남은 탭의 첫 번째**인 것이 goal B12의 수정이다. 예전
 * 기본값은 `needs-action`이었고, 그 탭이 죽은 서버에서 인박스는 열자마자 영영
 * 비어 있는 목록에 착지했다. 앱에서 가장 자주 열리는 표면이 가장 먼저 거짓말을
 * 하고 있었다는 뜻이다.
 */
export function parseFilter(
  raw: string | null,
  available: InboxFilter[] = INBOX_FILTERS
): InboxFilter {
  const fallback = available[0] ?? "mentions";
  if (!INBOX_FILTERS.includes(raw as InboxFilter)) return fallback;
  const parsed = raw as InboxFilter;
  return available.includes(parsed) ? parsed : fallback;
}

/** Stable element ids so tab and panel can point at each other (ARIA tabs). */
export function tabId(filter: InboxFilter): string {
  return `inbox-tab-${filter}`;
}

export function panelId(filter: InboxFilter): string {
  return `inbox-panel-${filter}`;
}

/**
 * 이 표면의 필터 어휘 한 벌 (shared FilterTabs). 라벨과 id 규칙이 컨트롤 안이
 * 아니라 모델에 있는 이유는 두 번째 호출자가 생겼기 때문이다: 작업 흐름도 같은
 * 탭 컨트롤을 쓰고, 어휘만 다르다.
 *
 * `testId`가 `tabId`인 것은 우연이 아니라 기존 계약이다. 이 표면의 탭은 처음부터
 * 엘리먼트 id와 같은 문자열을 test id로 썼고, 게이트와 e2e가 그 문자열을 잡는다.
 */
export const INBOX_FILTER_TABS: FilterTabsSpec<InboxFilter> = {
  label: { key: "inbox.filter.tabsLabel" },
  values: INBOX_FILTERS,
  labelFor: (filter) => ({ key: filterLabelKey(filter) }),
  tabId,
  panelId,
  testId: tabId,
};

export type FeedTone = "warn" | "accent" | "agent" | "muted";
export type OutcomeTone = "ok" | "danger" | "warn" | "muted";

export interface FeedItem {
  key: string;
  kind: "approval" | "mention" | "run";
  tone: FeedTone;
  /**
   * Who acted, as a display name (`actorToken`, #7511).
   * It is a separate field, not glued into the sentence, for two reasons: the
   * agent identity color (design-taste-web §9) applies to this token alone, and
   * a Korean subject particle that follows an arbitrary name would have to be
   * guessed. Every `predicate` below therefore starts after the subject.
   */
  actor: string;
  /** 글쓴이/요청자 멤버 id. 폰 인박스 줄이 44pt 아바타를 그릴 때 읽는다(#7511). */
  actorMemberId?: string;
  actorIsAgent: boolean;
  /** "{verb} {object}", ending in a finished Korean sentence. */
  predicate: string;
  /** Quoted message body or a typed field line. Never raw JSON. */
  detail?: string;
  /** "→ {outcome}" label, or null while the ledger has decided nothing. 승인했는데 실행 소식이 없으면 「승인함」까지다. */
  outcome: string | null;
  /**
   * 이 행동을 되돌릴 수 있다고 **서버가 명시적으로 말했는가** (goal M-AP1 2R B1).
   *
   * 판정은 fail-closed다: `true`는 서버가 `isReversible: true`를 실었을 때만이고,
   * 필드가 없거나 `false`면 `false`다. 예전 규칙은 `!== false`였고, 그래서 이
   * 서버의 모든 승인이 "되돌릴 수 있음"으로 그려졌다 — 서버는 이 필드를 아예
   * 보내지 않는데(`dto.rs:2210-2212`: absent = unknown, never reversible), v0의
   * 유일한 툴 `work.session.end`는 **비가역인 것이 선정 사유**다
   * (`crates/momo-agent/src/tools.rs:33-38`: T3 정산이 봉인되고 호스트 상태가
   * 사라진다). 모르는 것을 안전한 쪽으로 읽는 규칙이 아니라 위험한 쪽으로 읽는
   * 규칙이었던 셈이고, 그 방향의 오답은 사람이 되돌릴 수 없는 것을 되돌릴 수
   * 있다고 믿고 누르는 것이다.
   */
  reversible?: boolean;
  outcomeTone: OutcomeTone;
  /** Extra safety note rendered beside the outcome (irreversible actions). */
  note?: string;
  channelId: string;
  channelLabel: string;
  /**
   * 승인 카드 메시지의 id. 승인 행에만 있고, 있을 때 「대화에서 보기」는 채널
   * 맨 아래가 아니라 **그 카드**로 간다 (#3738: 놓친 카드를 찾느라 채널을 뒤지지
   * 않게).
   */
  messageId?: string;
  /** Timeline anchor. Only present when the projection carries a seq. */
  seq?: number;
  /** Resolved clock label; empty when the projection carries no timestamp. */
  timeLabel: string;
  /** Sort key. Pending rows sort ahead of settled ones regardless. */
  sortAtMs: number;
  pending: boolean;
  /**
   * 대기 중인데 **기한이 이미 지난** 행 (goal M-AP1 2R M4).
   *
   * 이 상태에서 결정을 보내면 서버는 그것을 승인/거부가 아니라 **만료로 확정**한다
   * (`routes/approvals.rs:584` `settle_expired` — 409 + status `expired`). 그래서
   * 확정 문장이 "승인하면 …"이라고 말하면 그것은 일어나지 않을 일이다.
   */
  deadlinePassed?: boolean;
  /** "왜 이게 여기 왔는지" (P10), rendered as the row tooltip. */
  reason: string;
  /** Agent rows: the human accountable for the agent (ADR-0131). */
  managedBy?: string;
  /** 에이전트를 대화에 부르는 요청(`agentCallItem`, #8126): 어느 대화인지, 물음, 무엇을 보게 되는지. */
  agentCall?: { place: string; question: string; scope: string };
  /** 신고한 글의 줄이다(ADR-0241 D5). 이름 · 얼굴 · 글은 화면이 이미 비웠다. */
  hidden?: true;
  /**
   * 승인 원장의 행 id. 결정할 수 있는 행에만 있다 (goal B5.3b D-5).
   *
   * `key`에서 잘라 쓰지 않고 따로 싣는 이유: `key`는 이 목록 안에서만 유일하면
   * 되는 렌더 키이고, 이것은 `POST …/approvals/{id}/decision`의 경로 조각이다.
   * 두 역할이 한 문자열에 묶여 있으면 키의 형태를 바꾸는 순간 결정이 다른 행으로
   * 날아간다. 대기 중인 승인 행에만 존재하므로, 그 밖의 행에는 결정 컨트롤이
   * 붙을 자리가 아예 없다.
   */
  approvalId?: string;
  /**
   * 이 승인을 요청한 실행(run)의 id. 승인 행에만 있다(원장 `Approval.runId` 그대로).
   *
   * 「작업」 화면의 「응답 필요」 구간(#5640)이 run 줄을 고르는 다리다: 배지가 세는 승인 id(`approvalId`)와 같은 행에서 오므로, 두 자리가
   * 「내가 결정할 일」을 한 판정으로 읽는다. 결정 컨트롤의 자격은 여전히 `approvalId`가 정한다(이 값은 자격이 아니다).
   */
  runId?: string;
  /**
   * 이 행의 결정이 **어디서 실행할지**까지 묻는가 (ADR-0125 D6-A, #1114).
   *
   * `approvalId`와 같은 조건에서만 실린다(대기 중인 승인 행). 결정할 수 없는 행에
   * 픽커의 재료를 실어 두면 화면은 고를 수 없는 것을 그릴 수 있게 되고, 그 순간
   * 「보이는데 눌리지 않는 라디오」가 생긴다.
   */
  execution?: SpawnExecutionPlan;
  /**
   * 서버가 판정한 결정 자리(`inline`/`open`, ADR-0186 v6 R-f). 승인 행에만, **서버가 보냈을 때만** 있다.
   * 화면은 이 값을 읽기만 하고 다시 계산하지 않는다. 없음은 `inline`이 아니다(옛 서버).
   */
  decisionMode?: DecisionMode;
  /**
   * 승인 원장이 기록한 상태(`pending` · `approved` · `rejected` · `expired` · `cancelled`).
   * 모르는 상태에는 싣지 않는다. `outcome`은 실행 상태(`실행 중` · `끝` · `실패`)를 담으므로
   * 끝난 승인 줄이 결정 결과를 먼저 보여 주고 실행 상태를 따로 구분할 때 읽는다(#7512).
   */
  approvalStatus?: ApprovalStatus;
  /**
   * 워크스페이스 행동 승인의 레지스트리 id(`payload.action.id`), 서버 행이 실었을 때만. 행 문장(`predicate`)이 이 id로 만들어지는 것과
   * 같은 값이고, `approvalOpensOnCard`가 닫힌 목록에서 찾는 열쇠다. 그 밖의 승인(`tool_call`·`work.spawn`)에는 없다.
   */
  workspaceActionId?: string;
}

/**
 * 받은함이 일반 승인·거부 단추를 세우지 않고 **「열기」만** 세우는 행동 id의 닫힌 목록 (#5462, planner 2026-11-07).
 *
 * 둘 다 ADR-0218 §12의 이모티콘 세트 카드다. 계획 카드(`expression.set.plan`)의 「이대로 만들기」는 참조 그림의 썸네일·장수와 처음 한 번 고지를
 * **본 채로** 누르는 동의이고(L2.5 결정 방식·보안 검수 R2-H1), 세트 카드(`expression.set.create`)는 등록할 칸을 **골라야** 결정된다. 둘 다 그 내용이
 * 카드 안에 있고 받은함 줄에는 없으므로, 받은함에서 승인 한 번으로 확정되면 보지 않은 것이 본 것으로 기록된다. 그래서 이 행동의 결정은 그 대화의 그
 * 카드에서만 한다.
 *
 * 목록은 일부러 **둘뿐**이다. 서버가 찍는 `decisionMode`는 받은함이 따르지 않는다(planner 2026-11-07): 서버가 `open`을 찍는 기존 승인(`work.spawn`의
 * 호스트 고르개, `message.pin`, 아바타·이름 변경 …)의 받은함 모습은 예전 그대로다. 서버의 `open`을 받은함에서 따르는 일은 인박스 「승인」 칸(#4765)의
 * 몫이다. 서버 값이 없거나 `inline`이어도 이 둘은 단추를 얻지 못한다. 아이디 두 개와 이 목록이 같은지는 시험이 상수(`EXPRESSION_SET_ACTION_ID`·
 * `EXPRESSION_SET_PLAN_ACTION_ID`)로 못 박는다.
 */
export const INBOX_OPEN_ONLY_ACTION_IDS: ReadonlySet<string> = new Set([
  "expression.set.plan",
  "expression.set.create",
]);

/**
 * 이 승인은 받은함에서 결정하지 않고 그 대화의 카드를 **열어서** 결정하는가: 행동 id가 위 닫힌 목록에 있으면 그렇다.
 *
 * **서버가 찍은 `decisionMode`는 보지 않는다**(planner 2026-11-07). 서버가 `open`을 찍어도 목록 밖 행동은 이전 그대로 받은함에서 결정하고, 서버가
 * `inline`을 찍거나 값을 안 실어도 목록의 행동은 연다. 그래서 이 판정은 행동 id 하나만 읽는다.
 */
export function approvalOpensOnCard(
  item: Pick<FeedItem, "workspaceActionId">
): boolean {
  return (
    item.workspaceActionId !== undefined &&
    INBOX_OPEN_ONLY_ACTION_IDS.has(item.workspaceActionId)
  );
}

// ---- time --------------------------------------------------------------

/** Elapsed label: 방금 / 12분 전 / 3시간 전 / 2일 전. */
export function relativeLabel(
  formatMessage: FormatMessage,
  atMs: number,
  nowMs: number
): string {
  const minutes = Math.max(0, Math.round((nowMs - atMs) / 60_000));
  if (minutes < 1) return formatMessage("inbox.time.justNow");
  if (minutes < 60) return formatMessage("inbox.time.minutesAgo", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return formatMessage("inbox.time.hoursAgo", { count: hours });
  return formatMessage("inbox.time.daysAgo", { count: Math.round(hours / 24) });
}

/** 기다리는 승인의 남은 시간: 4시간 남음 / 기한 지남. 카드와 같은 함수(`remainingTime`)라 두 자리가 다른 수를 말하지 않는다(#8126). */
export function deadlineLabel(
  formatMessage: FormatMessage,
  expiresAtMs: number,
  nowMs: number
): string {
  return remainingTime(expiresAtMs, nowMs, formatMessage) ?? formatMessage("inbox.deadline.passed");
}

// ---- mentions ----------------------------------------------------------

/**
 * Member ids the SERVER decided were mentioned, stored on the message at insert
 * time (`ReadStateMentions`). The client never re-parses the body: handles and
 * display names change, the recorded decision does not.
 */
export function mentionMemberIds(message: Message): string[] {
  const raw = message.props?.["mention_member_ids"];
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === "string");
}

/** Ids cross the wire in mixed case (Swift upper, PG lower): compare loosely. */
export function mentionsMember(message: Message, memberId: string): boolean {
  return mentionMemberIds(message).some((id) => uuidEq(id, memberId));
}

export interface ActorNames {
  /** Display name, or a short id stub when the roster has not resolved it. */
  name: string;
  handle?: string;
  isAgent: boolean;
  /** Owner display name for an agent. */
  ownerName?: string;
}

/**
 * 에이전트 · 사람 모두 표시 이름으로 부른다(Q6 · #7511).
 *
 * 핸들이 있어도 표시 이름을 가리지 않으며, 에이전트 정체는 아바타 모양 · 색 · 표식이
 * 말한다. 명부에 없을 때의 대체 문구도 `name`으로 들어오므로 그대로 남는다.
 */
export function actorToken(actor: ActorNames): string {
  const trimmed = actor.name.trim();
  if (trimmed.length > 0) return actor.name;
  return actor.isAgent && actor.handle ? `@${actor.handle}` : actor.name;
}

/**
 * 글쓴이 한 명을 이름 표기로 푸는 **한 곳**(#3694). 목록(`useInbox.actorFor`)과 오른쪽
 * 패널(`InboxDetail`)이 같은 함수를 거치므로 같은 사람이 `@grokbot`과 `grok`처럼 두
 * 이름으로 갈라지지 않는다. 명부에 없으면 `missingName`(명부 상태를 아는 쪽이 준다).
 */
export function resolveActorNames(
  member:
    | { kind: string; displayName: string; handle?: string | null }
    | null
    | undefined,
  missingName: string,
  ownerName?: string
): ActorNames {
  if (!member) return { name: missingName, isAgent: false };
  const isAgent = member.kind === "agent";
  return {
    name: member.displayName,
    handle: isAgent ? (member.handle ?? undefined) : undefined,
    isAgent,
    ownerName,
  };
}

export function mentionItem(
  formatMessage: FormatMessage,
  message: Message,
  actor: ActorNames,
  channelLabel: string,
  nowMs: number
): FeedItem {
  // 받은함의 한 줄은 사본이다: 초대 코드는 싣지 않는다(ADR-0243 D12).
  const body = copyWithoutInvites(message.body ?? "", formatMessage).trim();
  return {
    key: `mention:${message.id}`,
    kind: "mention",
    tone: "accent",
    actor: actorToken(actor),
    actorMemberId: message.authorMemberId,
    actorIsAgent: actor.isAgent,
    predicate: formatMessage("inbox.feedMention.predicate"),
    detail: body.length > 0 ? body : undefined,
    outcome: null,
    outcomeTone: "muted",
    channelId: message.channelId,
    channelLabel,
    seq: message.seq,
    timeLabel: relativeLabel(formatMessage, message.createdAtMs, nowMs),
    sortAtMs: message.createdAtMs,
    pending: false,
    reason: formatMessage("inbox.reason.mention"),
    managedBy: actor.isAgent ? actor.ownerName : undefined,
  };
}

// ---- approvals ---------------------------------------------------------

const APPROVAL_OUTCOME_KEYS: Record<RequestBundleState, PlainMessageKey> = {
  thinking: "inbox.feedOutcome.thinking",
  approval: "inbox.feedOutcome.approval",
  executing: "inbox.feedOutcome.executing",
  done: "inbox.feedOutcome.done",
  declined: "inbox.feedOutcome.declined",
  expired: "inbox.feedOutcome.expired",
  failed: "inbox.feedOutcome.failed",
  cancelled: "inbox.feedOutcome.cancelled",
};

export function approvalItem(
  formatMessage: FormatMessage,
  approval: Approval,
  actor: ActorNames,
  channelLabel: string,
  nowMs: number,
  context: Pick<RequestBundleStateInput, "run" | "result" | "code"> = {}
): FeedItem {
  // 모르는 상태 낱말(서버가 새 상태를 더한 경우)은 닫힌 다섯 중 하나로 우기지 않는다: 결정 컨트롤도
  // 결과 낱말도 없는 조용한 행이다. `requestBundleState`에 넘기면 「생각 중」으로 읽혀 거짓을 말한다.
  const parsedStatus = parseApprovalStatus(approval.status);
  const known = parsedStatus !== null;
  const state = requestBundleState({
    ...context,
    status: approval.status,
    actionType: approval.actionType,
    expiresAtMs: approval.expiresAtMs,
    nowMs,
  });
  const face = REQUEST_BUNDLE_FACE[state];
  // 승인은 실행 허가라서 결과가 오기 전에는 「실행 중」으로 읽힌다. 그 말은 실행 소식이 이 기기에 있을 때만 한다: 앱을 새로 켜면 소식이 없고, 이미
  // 끝난 일이 「실행 중」으로 남는다(#8126). 소식이 없으면 아는 것은 승인했다는 것까지다.
  const unheard =
    state === "executing" &&
    context.run === undefined &&
    context.result === undefined &&
    context.code === undefined;
  const pending = approval.status === "pending";
  // The projection carries no created_at, so a pending row shows its deadline
  // (the number that actually matters) and a settled row shows when it was
  // decided. Nothing is guessed from the client clock.
  const timeLabel = pending
    ? approval.expiresAtMs === undefined
      ? ""
      : deadlineLabel(formatMessage, approval.expiresAtMs, nowMs)
    : approval.decidedAtMs === undefined
      ? ""
      : relativeLabel(formatMessage, approval.decidedAtMs, nowMs);
  // fail-closed: 서버가 명시적으로 가역이라고 말한 것만 가역이다 (2R B1).
  const reversible = approval.isReversible === true;
  const deadlinePassed =
    pending &&
    approval.expiresAtMs !== undefined &&
    approval.expiresAtMs <= nowMs;
  return {
    key: `approval:${approval.id}`,
    kind: "approval",
    ...(pending ? { approvalId: approval.id } : {}),
    runId: approval.runId,
    ...(pending && approval.execution !== undefined
      ? { execution: approval.execution }
      : {}),
    ...(approval.decisionMode !== undefined
      ? { decisionMode: approval.decisionMode }
      : {}),
    ...(parsedStatus !== null ? { approvalStatus: parsedStatus } : {}),
    ...(approval.workspaceActionId !== undefined
      ? { workspaceActionId: approval.workspaceActionId }
      : {}),
    tone: pending ? "warn" : "muted",
    actor: actorToken(actor),
    actorMemberId: approval.requestedBy,
    actorIsAgent: actor.isAgent,
    predicate: formatMessage("inbox.feedApproval.predicate", {
      action: approvalActionLabel(
        formatMessage,
        approval.actionType,
        approval.toolName,
        approval.workspaceActionId
      ),
    }),
    detail: approval.decisionReason ?? undefined,
    outcome: !known || state === "approval" ? null : formatMessage(unheard ? "inbox.row.decisionApproved" : APPROVAL_OUTCOME_KEYS[state]),
    outcomeTone:
      !known || state === "approval" || face.tone === "working" ? "muted" : face.tone,
    // 서버가 되돌릴 수 없다고 말한 것만 그렇게 말한다(agent-request-loop.md §7). 모르는 것까지 붙이면 모든 줄에 서서 아무 뜻이 없다.
    note: approval.isReversible === false ? formatMessage("inbox.feedApproval.irreversible") : undefined,
    reversible,
    ...(deadlinePassed ? { deadlinePassed: true } : {}),
    channelId: approval.channelId,
    ...(approval.requestMessageId !== undefined
      ? { messageId: approval.requestMessageId }
      : {}),
    channelLabel,
    timeLabel,
    sortAtMs: approval.decidedAtMs ?? approval.expiresAtMs ?? 0,
    pending,
    reason: formatMessage(
      pending ? "inbox.reason.approvalPending" : "inbox.reason.approvalSettled"
    ),
    managedBy: actor.ownerName,
  };
}

// ---- agent runs --------------------------------------------------------

const RUN_OUTCOME: Record<
  AgentRun["status"],
  { label: PlainMessageKey | null; tone: OutcomeTone }
> = {
  queued: { label: null, tone: "muted" },
  running: { label: null, tone: "muted" },
  awaiting_approval: { label: "inbox.feedOutcome.approval", tone: "warn" },
  paused: { label: "inbox.feedRun.outcomePaused", tone: "warn" },
  succeeded: { label: "inbox.feedRun.outcomeSucceeded", tone: "ok" },
  failed: { label: "inbox.feedRun.outcomeFailed", tone: "danger" },
  cancelled: { label: "inbox.feedOutcome.cancelled", tone: "muted" },
  // Silence is stalled, never an error story we did not observe.
  timed_out: { label: "inbox.feedRun.outcomeTimedOut", tone: "warn" },
};

const RUN_LIVE: AgentRun["status"][] = [
  "queued",
  "running",
  "awaiting_approval",
  "paused",
];

export function isLiveRun(run: AgentRun): boolean {
  return RUN_LIVE.includes(run.status);
}

/** Work title, as the server validated it. Absent input renders no object. */
export function runTitle(run: AgentRun): string | undefined {
  const title = run.input?.["title"];
  return typeof title === "string" && title.trim().length > 0
    ? title.trim()
    : undefined;
}

export function runItem(
  formatMessage: FormatMessage,
  run: AgentRun,
  actor: ActorNames,
  channelLabel: string,
  nowMs: number
): FeedItem {
  const outcome = RUN_OUTCOME[run.status];
  const live = isLiveRun(run);
  const title = runTitle(run);
  const atMs = run.finishedAtMs ?? run.startedAtMs ?? run.createdAtMs;
  // 호스팅 에이전트가 알린 보고(AT-5 #3518): 마지막 단계와 결과 한 줄. 일반 텍스트다.
  // 이 줄은 통째로 채널 링크라서 PR을 링크로 만들지 않는다(링크는 보드·작업 상세에 있다).
  const report = agentRunReport(run.output);
  const reported = hasRunReport(report);
  const lastStage = report.stages.length > 0 ? report.stages[report.stages.length - 1] : null;
  const summary = artifactSummary(report);
  const stepsLine = formatMessage("inbox.feedRun.steps", {
    step: run.stepCount,
    max: run.maxSteps,
  });
  const detail = reported
    ? [lastStage, summary].filter((part): part is string => part !== null).join(" · ")
    : stepsLine;
  return {
    key: `run:${run.id}`,
    kind: "run",
    tone: "agent",
    actor: actorToken(actor),
    actorMemberId: run.agentMemberId,
    actorIsAgent: actor.isAgent,
    predicate: title
      ? formatMessage("inbox.feedRun.predicateTitled", { title })
      : formatMessage("inbox.feedRun.predicateUntitled"),
    detail: detail === "" ? stepsLine : detail,
    outcome: outcome.label === null ? null : formatMessage(outcome.label),
    outcomeTone: outcome.tone,
    channelId: run.channelId,
    channelLabel,
    timeLabel: relativeLabel(formatMessage, atMs, nowMs),
    sortAtMs: atMs,
    pending: live,
    reason: formatMessage("inbox.reason.run"),
    managedBy: actor.ownerName,
  };
}

// ---- ordering ----------------------------------------------------------

/**
 * Live rows first (they are the ones still asking for something), then settled
 * rows newest first. Ties break on the key so the order is total and a rerender
 * cannot shuffle two rows that share a timestamp.
 */
export function orderFeed(items: FeedItem[]): FeedItem[] {
  return items.slice().sort((a, b) => {
    if (a.pending !== b.pending) return a.pending ? -1 : 1;
    if (a.pending && b.pending) {
      // Soonest deadline first: 0 means "no deadline recorded", so it goes last.
      const left = a.sortAtMs === 0 ? Number.MAX_SAFE_INTEGER : a.sortAtMs;
      const right = b.sortAtMs === 0 ? Number.MAX_SAFE_INTEGER : b.sortAtMs;
      if (left !== right) return left - right;
      return a.key < b.key ? -1 : 1;
    }
    if (a.sortAtMs !== b.sortAtMs) return b.sortAtMs - a.sortAtMs;
    return a.key < b.key ? -1 : 1;
  });
}

/** 3R M4: 와이어 액션 타입을 사용자 문장 어휘로. 미지의 타입은 원문 유지(정직 폴백). */
export function actionTypeLabel(
  formatMessage: FormatMessage,
  actionType: string
): string {
  return Object.prototype.hasOwnProperty.call(ACTION_TYPE_KEYS, actionType)
    ? formatMessage(ACTION_TYPE_KEYS[actionType])
    : toolDisplayName(formatMessage, actionType);
}

const ACTION_TYPE_KEYS: Record<string, PlainMessageKey> = {
  "work.spawn": "inbox.actionType.workSpawn",
  "work.exec": "inbox.actionType.workExec",
  "workspace.file_write_and_reindex": "inbox.actionType.fileWriteReindex",
  "message.send": "inbox.actionType.messageSend",
};

/** 워크스페이스 행동 승인의 `action_type` (ADR-0186 부록 A). */
const WORKSPACE_ACTION_TYPE = "workspace_action";

/**
 * 레지스트리 행동 id → 인박스 행의 한마디 (#3729 · #3738).
 *
 * 이 표가 없으면 처리할 일 줄이 「workspace_action 허가를 요청했어요」라고 말한다 —
 * 원장 내부 식별자가 화면에 닿는 것은 언제나 결함이다. 모르는 id는 지어내지 않고
 * 갈래의 우리말(「워크스페이스 변경」)로 떨어진다: 서버가 내일 행동을 하나 더
 * 열어도 줄이 거짓을 말하지 않는다.
 */
const WORKSPACE_ACTION_KEYS: Record<string, PlainMessageKey> = {
  "invite.create": "inbox.workspaceAction.inviteCreate",
  "channel.create": "inbox.workspaceAction.channelCreate",
  "channel.member.add": "inbox.workspaceAction.channelMemberAdd",
  "agent.rename": "inbox.workspaceAction.agentRename",
  "hosted.channels.grant": "inbox.workspaceAction.hostedChannelsGrant",
  "workspace.settings.update": "inbox.workspaceAction.workspaceSettingsUpdate",
  // ADR-0186 증보 v4 (#4385·#4394): 서버 레지스트리 title 과 같은 말.
  "member.avatar.set": "inbox.workspaceAction.memberAvatarSet",
  "member.display_name.set": "inbox.workspaceAction.memberDisplayNameSet",
  // ADR-0201 증보 v2 H6-1: 도우미만 제안하는 설정 액션 셋.
  "workspace.unfurl.update": "inbox.workspaceAction.unfurlUpdate",
  // 인자가 `{enabled?: false, paused?: boolean}` 이라 같은 id 가 멈춤과 **재개**를 둘 다
  // 싣는다. 인박스 줄은 인자를 모르므로 방향을 말하지 않는다(재개 카드에 「멈추기」라고
  // 쓰면 승인하기 전에 보는 한마디가 실제 행동과 반대가 된다).
  "workspace.memory.update": "inbox.workspaceAction.memoryUpdate",
  "workspace.work_tier.update": "inbox.workspaceAction.workTierUpdate",
  // H7: 계약만 있다. 설치 경로가 생기기 전까지 서버가 카드를 만들지 않는다(#3889).
  "plugin.install": "inbox.workspaceAction.pluginInstall",
  // ADR-0201 증보 v3 B3-T (#4964): 「파일 역할 꺼 줘」가 되는 카드. 방향(켬/끔)은 인자라서
  // 인박스 줄은 말하지 않는다 — 서버 레지스트리 title 과 같은 말.
  "team_ai.roles.set": "inbox.workspaceAction.teamAiRolesSet",
};

export function workspaceActionLabel(
  formatMessage: FormatMessage,
  actionId?: string
): string {
  return formatMessage(
    actionId !== undefined &&
      Object.prototype.hasOwnProperty.call(WORKSPACE_ACTION_KEYS, actionId)
      ? WORKSPACE_ACTION_KEYS[actionId]
      : "inbox.workspaceAction.fallback"
  );
}

/**
 * `action_type` = `tool_call`인 승인의 갈래 이름. 사람에게 할 말이 아니다.
 *
 * 이 서버가 승인 원장에 쓰는 action_type은 **언제나 이것**이고
 * (`crates/momo-agent/src/tools.rs:82`), 무엇을 허가하는지는 payload의 툴 이름에만
 * 있다. 그래서 이 문자열이 화면에 닿으면 그것은 언제나 결함이다.
 */
const TOOL_CALL_ACTION = "tool_call";

/**
 * 행 제목이 될 한 마디 (goal M-AP1 2R B2).
 *
 * 규칙은 셋이고 순서가 곧 정직성의 순서다:
 *
 *   1. 아는 툴이면 그 툴이 **하는 일**을 우리말로. (`work.session.end` →
 *      「작업 세션 종료」)
 *   2. 모르는 툴이면 **툴 이름 원문**. 지어낸 설명보다 낫다 — 사람은 최소한
 *      무엇을 검색해야 하는지 알게 된다.
 *   3. 툴 이름조차 없으면 갈래만 남으므로 갈래를 **우리말로** 말한다. 어떤
 *      경우에도 `tool_call`이라는 원장 내부 식별자는 화면에 내보내지 않는다.
 */
export function approvalActionLabel(
  formatMessage: FormatMessage,
  actionType: string,
  toolName?: string,
  workspaceActionId?: string
): string {
  if (actionType === WORKSPACE_ACTION_TYPE) {
    return workspaceActionLabel(formatMessage, workspaceActionId);
  }
  if (actionType === TOOL_CALL_ACTION) {
    if (toolName === undefined) return formatMessage("inbox.toolAction.fallback");
    return toolDisplayName(formatMessage, toolName);
  }
  // 툴 이름이 실려 있으면 그것이 더 구체적인 진실이다.
  if (toolName !== undefined) return toolDisplayName(formatMessage, toolName);
  return actionTypeLabel(formatMessage, actionType);
}
