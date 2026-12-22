import { ApiError, type Channel } from "../../lib/api";
import type { MessageKey } from "../../i18n/generated/messages";
import type { PlainMessageKey } from "../../i18n/keys";
import {
  boundedLabel,
  isHostedScope,
  HOSTED_AGENT_PORT_AUDIENCE,
  HOSTED_AUTH_MODE,
  type HostedAgentConnection,
  type HostedAgentScope,
} from "./model";
import type { HostedGate } from "./wizard";

// =============================================================================
// 사람이 내리는 보안 결정 — 정확히 어느 채널과 어느 권한인가
// (ADR-0162 D6 4항, goal HAP-UX1 / #1360).
//
// 이 파일은 마법사에서 유일하게 **되돌릴 수 없는 판단**이 사는 자리다. 감지는
// 기계가 하고 활성은 상대 에이전트가 증명하지만, "이 에이전트가 어느 대화에
// 들어가도 되는가"는 사람만 답할 수 있다. 서버도 같은 자리에 두 겹의 문을 세워
// 두었다: confirm 이 채널 자격을 재검사하고(`valid_channels`), hosted job claim SQL
// 이 매 호출 현재 승인 집합을 다시 본다(#1366). 그래서 이 화면의 일은 문을 지키는
// 것이 아니라 **사람이 무엇을 허락하는지 읽을 수 있게 적는 것**이다.
//
// ## 규율 1 — 결과 문장은 언제나 보인다
//
// 각 권한 줄이 자기 결과를 한 문장으로 달고 있고(hover 나 disclosure 뒤가 아니다),
// 연결 창은 기본 권한이면 목록을 접고 켠 권한의 이름만 한 줄로 세운다(#8037). 펼치면
// 줄마다 결과 문장이 그대로 있다.
//
// ## 규율 2 — 자격 없는 줄은 숨기지 않고 **사유와 함께 세운다**
//
// features/timeline/spawnHostChoice.ts 가 호스트 목록에서 이미 정한 규율을 그대로
// 잇는다. 회색으로 처리된 "1:1 대화 (여기서 고르지 않음, ADR-0162 증보 2)" 가 "왜 내 DM 이 목록에
// 없지"의 정직한 답이고, 빈 목록은 아니다.
//
// ## 규율 3 — 고를 수 없는 것은 **보내지 않는다** (fail-closed)
//
// `buildConfirmApproval` 은 자격 없는 채널 id 와 이 빌드가 모르는 scope 를 본문에
// 싣지 않는다. 서버가 같은 것을 다시 막지만, 화면이 고를 수 있는 것처럼 보여
// 놓고 서버가 거절하는 것은 막은 것이 아니라 거짓말한 뒤 막은 것이다.
// =============================================================================

// ---- 권한 -------------------------------------------------------------------

export interface HostedScopeChoice {
  id: HostedAgentScope;
  /** 짧은 이름. 연결 창과 주소 연결 승인 화면이 같은 이름을 쓴다(7개 언어, #8037). */
  labelKey: PlainMessageKey;
  /** 이 권한을 켜면 무슨 일이 생기는가. 끌 수 없는 줄이면 그 사실도 함께 말한다 (규율 1). */
  detailKey: PlainMessageKey;
  /** 끌 수 없는 권한인가. */
  required: boolean;
}

/**
 * 닫힌 권한 목록과 각 권한의 결과 문장.
 *
 * 문장은 openapi `HostedAgentScope` 의 tool 매핑을 사람 말로 옮긴 것이다.
 * `agent:port:connect` 가 "도달만 하고 아무 도구도 열지 않는다"는 것은 이 흐름의
 * 가장 중요한 사실 중 하나다: 감지된 에이전트가 아직 아무것도 못 하는 이유가
 * 그것이고, 그래서 이 줄은 목록의 맨 위에 있고 끌 수 없다.
 */
export const HOSTED_SCOPE_CHOICES: readonly HostedScopeChoice[] = [
  {
    id: "agent:port:connect",
    labelKey: "hostedAgents.scope.connect",
    detailKey: "hostedAgents.scope.connectDetail",
    required: true,
  },
  {
    id: "agent:inbox:read",
    labelKey: "hostedAgents.scope.inboxRead",
    detailKey: "hostedAgents.scope.inboxReadDetail",
    required: false,
  },
  {
    id: "messages:read",
    labelKey: "hostedAgents.scope.messagesRead",
    detailKey: "hostedAgents.scope.messagesReadDetail",
    required: false,
  },
  {
    id: "messages:write",
    labelKey: "hostedAgents.scope.messagesWrite",
    detailKey: "hostedAgents.scope.messagesWriteDetail",
    required: false,
  },
  {
    id: "agent:jobs:read",
    labelKey: "hostedAgents.scope.jobsRead",
    detailKey: "hostedAgents.scope.jobsReadDetail",
    required: false,
  },
  {
    id: "agent:runs:callback",
    labelKey: "hostedAgents.scope.runsCallback",
    detailKey: "hostedAgents.scope.runsCallbackDetail",
    required: false,
  },
  {
    // ADR-0186 D2. 목록에서 유일하게 **대화 밖**을 건드리는 줄이라 맨 아래 선다.
    //
    // 문장이 「제안할 수 있음」에서 끝나지 않고 괄호까지 가는 이유: 이 줄만 읽고
    // 넘기는 사람에게 「워크스페이스 변경」은 초대·웹훅·역할이 에이전트 손에
    // 들어간다는 뜻으로 읽힌다. 실제로는 승인 카드 한 장이 채널에 서는 것이
    // 전부이고, 초대를 만드는 것은 승인을 누른 사람의 권한이다. 그 두 번째
    // 문장이 없으면 사람은 자기가 무엇을 허락했는지 정확히 반대로 읽는다.
    id: "workspace:propose",
    labelKey: "hostedAgents.scope.propose",
    detailKey: "hostedAgents.scope.proposeDetail",
    required: false,
  },
  {
    // ADR-0186 증보 v5 U-b (#4704). 「제안」과 다른 점 하나가 문장의 중심이다: **아무도
    // 부르지 않아도** 올린다는 것. 그래서 첫 문장이 그것을 말하고, 둘째 문장이 이 줄도
    // 사람 승인 앞에서 끝난다는 것을 말한다(읽고 넘기는 사람이 「먼저 바꾼다」로 읽지
    // 않게). 카드가 서는 곳이 소유자와의 대화뿐이라는 것도 빼지 않는다.
    id: "workspace:initiate",
    labelKey: "hostedAgents.scope.initiate",
    detailKey: "hostedAgents.scope.initiateDetail",
    required: false,
  },
];

/** 서버가 반드시 요구하는 권한 (`validate_hosted_scopes`). */
export const REQUIRED_HOSTED_SCOPE: HostedAgentScope = "agent:port:connect";

/**
 * 처음 체크되어 있는 권한.
 *
 * "부르면 읽고 답한다"가 참이 되는 가장 작은 조합이다. 받은함은 글의 번호만 주고, 부른 글의 본문은
 * 일감에만 실리며, 진행과 답은 일감 보고로 나간다. 붙여 넣는 지시가 그 순서 그대로라 일감 두 줄이
 * 없으면 불러도 읽지 못한다(#8068, 서버 시험 `grok_like_agent_flow_pg`가 이 목록을 읽어 잰다).
 * 글쓰기는 같은 지시의 「직접 메시지를 올릴 때」에 쓴다.
 * 지난 대화 읽기와 제안 두 줄은 **끄고 시작한다**: 답하는 데 필요하지 않다.
 */
export const DEFAULT_HOSTED_SCOPES: readonly HostedAgentScope[] = [
  "agent:port:connect",
  "agent:inbox:read",
  "messages:write",
  "agent:jobs:read",
  "agent:runs:callback",
];

/** 붙여 넣는 지시(받은함 → 일감 → 진행 · 답)가 부르는 도구의 권한. 하나라도 없으면 부름이 답으로 끝나지 않는다. */
const ANSWERING_SCOPES: readonly HostedAgentScope[] = [
  "agent:inbox:read",
  "agent:jobs:read",
  "agent:runs:callback",
];

/** 목록 순서대로, 중복 없이, 필수 권한을 반드시 포함해서. */
export function normalizeScopes(
  selected: readonly string[]
): HostedAgentScope[] {
  const wanted = new Set<HostedAgentScope>([REQUIRED_HOSTED_SCOPE]);
  for (const scope of selected) {
    if (isHostedScope(scope)) wanted.add(scope);
  }
  return HOSTED_SCOPE_CHOICES.filter((choice) => wanted.has(choice.id)).map(
    (choice) => choice.id
  );
}

/**
 * 고른 권한이 저장할 수 있는 조합인가.
 *
 * 필수 권한은 `normalizeScopes` 가 이미 되돌려 놓으므로 여기서 막힐 일은 하나뿐이다:
 * 접속 말고 아무것도 고르지 않은 경우. 그것은 서버가 거절하지 않지만
 * (`agent:port:connect` 하나도 유효한 집합이다) 사람이 의도한 결과일 가능성이
 * 낮으므로 저장을 막는 대신 **결과 문장이 그 사실을 말한다**. 그래서 이 게이트는
 * 상태가 아니라 조합만 본다.
 */
export function scopeGate(scopes: readonly HostedAgentScope[]): HostedGate {
  if (!scopes.includes(REQUIRED_HOSTED_SCOPE)) {
    return {
      allowed: false,
      blockedCopy: "접속 권한 없이는 저장할 수 없어요.",
    };
  }
  return { allowed: true };
}

// ---- 채널 -------------------------------------------------------------------

/** 화면이 이미 이름을 지어 건네는 채널 한 줄. */
export interface ApprovalChannelInput {
  id: string;
  /** 화면 말로 지어진 이름. 코어는 이름을 짓지 않는다. */
  label: string;
  kind: "public" | "private" | "dm";
  archivedAtMs?: number;
  /**
   * 「둘러보기에 보이기」(ADR-0224 D2). 없으면 이 서버는 그 표시를 모르는 옛 서버다 —
   * 옛 서버는 지금 규칙(DM 아님 · 보관 안 됨)을 그대로 받으므로 그대로 고를 수 있다.
   * 한 목록의 줄이 하나라도 이 값을 실으면 새 서버이고 빠진 줄은 꺼짐이다(`approvalChannelInputs`).
   */
  browseListed?: boolean;
  /**
   * 이 에이전트가 이미 든 채널인가(명부의 `channelIds`). 모르면(명부 전 · 에이전트를 못 찾음) 없음 —
   * 모르는 것은 든 것이 아니라서 둘러보기에 보이는 공개 채널만 고를 수 있다.
   */
  agentIsMember?: boolean;
  /**
   * 명부 읽기가 실패해 받아 둔 명부가 없다(#5966, 시안 11 X5-다). 그 에이전트의 멤버십을 모르는 것은 `agentIsMember`가 없을 때와
   * 같아 줄은 그대로 잠기지만(fail-closed), 잠긴 까닭은 「멤버로 먼저 추가」가 아니라 「확인하지 못함」이다 — 이미 든 채널에
   * 「먼저 추가해 주세요」라고 말하면 틀린 안내가 된다.
   */
  rosterUnread?: boolean;
}

/** 줄이 무엇인지, 또는 왜 고를 수 없는지를 화면이 말할 사전 키. */
export type ApprovalChannelDetailKey = Extract<
  MessageKey,
  | "timeline.approval.channelNeedsMember"
  | "timeline.approval.channelAgentIn"
  | "timeline.approval.channelRosterUnread"
  | "hostedAgents.wizard.channelDm"
  | "hostedAgents.wizard.channelArchived"
  | "hostedAgents.wizard.channelPrivate"
  | "hostedAgents.wizard.channelPublic"
>;

export interface ApprovalChannelChoice {
  id: string;
  label: string;
  /** 이 줄이 무엇인지, 또는 왜 고를 수 없는지. 상시 노출된다. */
  detailKey: ApprovalChannelDetailKey;
  disabled: boolean;
}

/**
 * 서버가 승인 대상으로 받는 채널인가 — ADR-0224 D13 「요청자에게 열린 채널」 그대로.
 *
 * 서버(`confirm_hosted_connection_in_tx` · OAuth 동의)는 보관 안 됨 · DM 아님에 더해
 * 「둘러보기에 보이는 공개 채널」이거나 「그 에이전트가 이미 든 채널」만 받고, 하나라도 섞이면
 * 요청 전체를 400 으로 돌려준다. 여기서 규칙이 갈라지면 화면이 고르게 해 놓고 서버가 거절한다.
 */
export function isApprovableChannel(channel: ApprovalChannelInput): boolean {
  if (channel.kind === "dm" || channel.archivedAtMs !== undefined) return false;
  if (channel.browseListed === undefined) return true;
  if (channel.agentIsMember === true) return true;
  return channel.kind === "public" && channel.browseListed;
}

/**
 * 채널 목록을 승인 화면의 줄 입력으로. 판정에 필요한 두 사실을 여기서 한 번에 얹는다.
 *
 * - `browseListed`: 목록의 어느 줄도 값을 싣지 않으면 옛 서버(없음 그대로), 하나라도 실으면 새 서버라서
 *   빠진 줄은 꺼짐으로 읽는다(새 서버인데 한 줄이 비어 있다고 열어 두면 그 줄이 400 으로 돌아온다).
 * - `agentChannelIds`: 그 에이전트의 채널 멤버십. `null` 은 모른다(명부 전 · 에이전트 없음).
 */
export function approvalChannelInputs(
  channels: readonly Channel[],
  labelOf: (channel: Channel) => string,
  agentChannelIds: readonly string[] | null,
  /** 명부 읽기가 실패했고 받아 둔 명부가 없다(#5966). 받아 둔 명부가 있으면(다시 읽기만 실패) 거짓으로 넘긴다. */
  rosterUnread = false
): ApprovalChannelInput[] {
  const serverKnowsBrowse = channels.some(
    (channel) => typeof channel.browseListed === "boolean"
  );
  const member = new Set((agentChannelIds ?? []).map((id) => id.toLowerCase()));
  return channels.map((channel) => ({
    id: channel.id,
    label: labelOf(channel),
    kind: channel.kind,
    ...(channel.archivedAtMs === undefined
      ? {}
      : { archivedAtMs: channel.archivedAtMs }),
    ...(serverKnowsBrowse ? { browseListed: channel.browseListed === true } : {}),
    ...(member.has(channel.id.toLowerCase()) ? { agentIsMember: true } : {}),
    ...(rosterUnread ? { rosterUnread: true } : {}),
  }));
}

/**
 * 서버가 채널 승인 요청을 통째로 거절했는가(400).
 *
 * 화면은 고를 수 있는 채널만 싣고 권한은 닫힌 목록에서만 싣기 때문에, 이 400 은 그 사이 채널의 표시나
 * 에이전트의 멤버십이 바뀌었다는 뜻이다. 서버가 채널 거절과 권한 거절을 같은 400 으로 답하고(`code` 도
 * 갈리지 않는다) 영어 원문을 글자로 가르는 것은 믿을 수 없어 400 전체를 이 뜻으로 읽는다.
 */
export function approvalChannelsRefusedKey(
  error: unknown
): Extract<MessageKey, "timeline.approval.channelsRefused"> | null {
  return error instanceof ApiError && error.status === 400
    ? "timeline.approval.channelsRefused"
    : null;
}

/** 고를 수 있는 줄 가운데 에이전트가 이미 든 채널 — 「승인하면 멤버가 돼요」가 맞지 않다. */
function isAgentIn(channel: ApprovalChannelInput): boolean {
  return channel.agentIsMember === true && isApprovableChannel(channel);
}

/** 까닭의 순서: DM · 보관 → D13 때문에 잠긴 줄(명부를 못 읽었으면 「확인하지 못함」) → 이미 든 채널 → 공개 범위. */
export function approvalChannelDetailKey(channel: ApprovalChannelInput): ApprovalChannelDetailKey {
  if (channel.kind === "dm") return "hostedAgents.wizard.channelDm";
  if (channel.archivedAtMs !== undefined) return "hostedAgents.wizard.channelArchived";
  if (!isApprovableChannel(channel)) {
    return channel.rosterUnread === true
      ? "timeline.approval.channelRosterUnread"
      : "timeline.approval.channelNeedsMember";
  }
  if (isAgentIn(channel)) return "timeline.approval.channelAgentIn";
  return channel.kind === "private"
    ? "hostedAgents.wizard.channelPrivate"
    : "hostedAgents.wizard.channelPublic";
}

/**
 * 승인 목록의 모든 줄. 자격 없는 줄도 사유를 달고 선다 (규율 2).
 *
 * 정렬은 자격 있는 줄이 먼저이고, 그 안에서는 화면이 준 순서를 지킨다. 코어가
 * 다시 정렬하면 사이드바가 보여 준 순서와 승인 목록의 순서가 갈라진다.
 */
export function channelApprovalChoices(
  channels: readonly ApprovalChannelInput[]
): ApprovalChannelChoice[] {
  const eligible: ApprovalChannelChoice[] = [];
  const blocked: ApprovalChannelChoice[] = [];
  for (const channel of channels) {
    const row: ApprovalChannelChoice = {
      id: channel.id,
      label: boundedLabel(channel.label, 80),
      detailKey: approvalChannelDetailKey(channel),
      disabled: !isApprovableChannel(channel),
    };
    (row.disabled ? blocked : eligible).push(row);
  }
  return [...eligible, ...blocked];
}

/** 고른 것 중 실제로 승인 가능한 id 만. 대소문자 흔들림은 서버가 정규화한다. */
export function approvableChannelIds(
  channels: readonly ApprovalChannelInput[],
  selected: readonly string[]
): string[] {
  const wanted = new Set(selected.map((id) => id.toLowerCase()));
  const kept: string[] = [];
  for (const channel of channels) {
    if (!isApprovableChannel(channel)) continue;
    if (!wanted.has(channel.id.toLowerCase())) continue;
    if (kept.some((id) => id.toLowerCase() === channel.id.toLowerCase())) continue;
    kept.push(channel.id);
  }
  return kept;
}

// ---- 결과 문장 --------------------------------------------------------------

/** 권한 하나가 사람 말로 무엇인가. 결과 문장이 이 낱말들을 잇는다. */
function scopeAction(scope: HostedAgentScope): string | null {
  switch (scope) {
    case "agent:port:connect":
      // 접속은 결과 문장의 목록에 들어가지 않는다: 그것은 다른 권한들이 서 있는
      // 바닥이지 사람이 승인하는 행동이 아니다. 그 사실은 권한 줄 자기 문장이
      // 이미 말한다.
      return null;
    case "agent:inbox:read":
      return "새 글 알림 받기";
    case "messages:read":
      return "지난 대화 읽기";
    case "messages:write":
      return "메시지 쓰기";
    case "agent:jobs:read":
      return "자기에게 온 글과 맡긴 일 읽기";
    case "agent:runs:callback":
      return "진행 알리고 답하기";
    case "workspace:propose":
      // 「제안」이라는 낱말이 결과 문장에서도 빠지지 않는다. 이 목록은 한 줄에
      // 하나씩 붙어 한 문장이 되므로, 여기서 「워크스페이스 변경」이라고만 쓰면
      // 요약 문장이 권한을 과장한다.
      return "워크스페이스 변경 제안(실행은 사람 승인)";
    case "workspace:initiate":
      // 「먼저」가 이 줄의 전부다. 빠지면 요약 문장에서 이 권한이 「제안」과 같아진다.
      return "부르지 않아도 먼저 제안(실행은 사람 승인)";
  }
}

export function scopeActionList(scopes: readonly HostedAgentScope[]): string[] {
  return HOSTED_SCOPE_CHOICES.filter((choice) => scopes.includes(choice.id))
    .map((choice) => scopeAction(choice.id))
    .filter((action): action is string => action !== null);
}

/** 켠 권한의 짧은 이름들. 접속은 다른 권한이 서 있는 바닥이라 빠진다. 비면 「접속만」이다. */
export function scopeSummaryKeys(scopes: readonly HostedAgentScope[]): PlainMessageKey[] {
  return HOSTED_SCOPE_CHOICES.filter(
    (choice) => !choice.required && scopes.includes(choice.id)
  ).map((choice) => choice.labelKey);
}

/** 부르면 읽고 답하는 데 모자란 권한의 짧은 이름들. 다 있으면 빈 목록이다 (#8068). */
export function missingAnswerScopeKeys(scopes: readonly HostedAgentScope[]): PlainMessageKey[] {
  return scopeSummaryKeys(ANSWERING_SCOPES.filter((scope) => !scopes.includes(scope)));
}

/**
 * 연결을 시작한 채널이 지금 승인 목록에서 어떤가 (#8037).
 *
 * 화면은 `approvable`이면 미리 골라 두고, `blocked`이면 그 까닭을 말한다. 목록에 없으면(나간 채널 등)
 * 까닭을 지어내지 않는다.
 */
export type StartChannelState =
  | { kind: "approvable"; channel: ApprovalChannelInput }
  | { kind: "blocked"; channel: ApprovalChannelInput; reasonKey: ApprovalChannelDetailKey }
  | { kind: "unknown" };

export function startChannelState(
  channels: readonly ApprovalChannelInput[],
  startChannelId: string
): StartChannelState {
  const wanted = startChannelId.toLowerCase();
  const channel = channels.find((row) => row.id.toLowerCase() === wanted);
  if (channel === undefined) return { kind: "unknown" };
  return isApprovableChannel(channel)
    ? { kind: "approvable", channel }
    : { kind: "blocked", channel, reasonKey: approvalChannelDetailKey(channel) };
}

// ---- 전송 본문 --------------------------------------------------------------

export interface HostedConfirmApproval {
  agentMemberId: string;
  audience: string;
  approvedChannelIds: string[];
  approvedScopes: HostedAgentScope[];
  authMode: string;
}

/**
 * confirm 본문. 자격 없는 것은 여기서 빠진다 (규율 3).
 *
 * `agentMemberId` 는 사람이 고르는 값이 아니라 커넥션이 이미 들고 있는 값이다.
 * 서버는 본문의 이 값이 커넥션의 전용 멤버와 다르면 승인을 거절하는데, 그 대조가
 * 의미를 가지려면 클라이언트가 **다른 곳에서 주워 온 id** 를 싣지 않아야 한다.
 */
export function buildConfirmApproval(
  connection: HostedAgentConnection,
  channels: readonly ApprovalChannelInput[],
  selectedChannelIds: readonly string[],
  selectedScopes: readonly string[]
): HostedConfirmApproval {
  return {
    agentMemberId: connection.agentMemberId,
    audience: HOSTED_AGENT_PORT_AUDIENCE,
    approvedChannelIds: approvableChannelIds(channels, selectedChannelIds),
    approvedScopes: normalizeScopes(selectedScopes),
    authMode: HOSTED_AUTH_MODE,
  };
}
