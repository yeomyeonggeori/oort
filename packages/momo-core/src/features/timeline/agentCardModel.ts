import { APPROVAL_EXPIRED_SENTENCE_KEY } from "../agents/runPhase";
import { toolNameKey, type ToolNameKey } from "../agents/toolCatalog";
import type { LocaleService } from "../../i18n/context";
import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import { parseRequestBundleSnapshot, requestBundleModel, type RequestBundleSnapshot, type RequestBundleContext, type RequestBundleModel } from "./requestBundle";
import type { Message } from "../../lib/api";
import { approvalOutcomeLine } from "../approvals/approvalOutcome";
import { expressionFailureKey } from "../expressions/cardCopy";
import {
  parseAvatarImagePreview,
  type AvatarImagePreview,
} from "../approvals/avatarPreview";
import {
  parseExecutionPlan,
  type SpawnExecutionPlan,
} from "../../lib/executionPlan";
import { loginHandoffCard, type LoginHandoffCard } from "./loginHandoffCard";
import {
  completionReportCard,
  type CompletionReportCard,
} from "./completionReportCard";
import {
  actionResultCard,
  type AgentActionResultCard,
} from "./actionResultCard";
import { parseTeamAiProposal, type TeamAiProposal } from "./teamAi";
import { AGENT_INITIATED_ORIGIN } from "./agentInitiative";
import {
  expiryLineBody,
  isApprovalExpiryLine,
} from "../approvals/expiry";
import {
  parseMessagePreview,
  type MessagePreview,
} from "../approvals/messagePreview";
import { isAgentAuthored, type AuthorKind } from "./serverResultAuthor";
import { isPlaceholderModel } from "../routing/routingModel";

// =============================================================================
// Agent card model (R-1 §4). Pure: no DOM, no fetch, no React, so the status
// lifecycle and the redaction contract are asserted by unit tests instead of by
// a screenshot.
//
// The vocabulary is INHERITED from the ADR-0119 client
// (f399e417:clients/web-legacy/src/state/approvalModel.ts): ApprovalStatus,
// approvalCardModel, resolveApprovalStatus. The basic-mode contract rides along
// with it (ADR-0112, design-taste-web §9): only fields the server itself names
// as public copy are parsed, and tool arguments, execution paths, grants,
// payload hashes and raw output stay OPAQUE, disclosure or not. Everything this
// module cannot name, it counts and admits to instead of rendering.
//
// Field provenance is measured, not guessed:
//   - approval_request props   AgentGatewayRoutes.approvalRequestProps /
//                              WorkControlRoutes work_control_approval props
//   - decision patch           ApprovalDecisionRoutes.patchApprovalRequestMessage
//                              (approval_status / status / decided_by /
//                               decided_at_ms / decision_reason)
//   - tool_result props        AgentWorker WorkerService.toolResultProps
//   - turn record props        AgentGatewayRoutes.timelineProps
//                              (schema momo.agent_gateway.timeline.v0, `usage`)
//   - run status vocabulary    schema_v0.sql run_status enum
// =============================================================================

// ---- status vocabularies ----------------------------------------------------

/** Approval lifecycle, verbatim from the `approval_status` PG enum. */
export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "cancelled";

/**
 * Agent turn chip lifecycle (R-1 §4). `stalled` exists so silence is never
 * promoted to failure: a timeout or a pause is an absence of news, not a
 * false story about one (ADR-0132 / design-taste-web §9). `cancelled` is
 * separate for the same reason: a deliberate stop is not an error either, and
 * the run_status enum really does distinguish all three.
 */
export type AgentTurnStatus =
  | "queued"
  | "thinking"
  | "streaming"
  | "awaiting-approval"
  | "done"
  | "error"
  | "stalled"
  | "cancelled";

const APPROVAL_STATUSES = new Set<ApprovalStatus>([
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
]);

/** Server status string -> chip. Unknown strings stay unknown (null). */
const TURN_STATUS_BY_SERVER: Readonly<Record<string, AgentTurnStatus>> = {
  queued: "queued",
  running: "thinking",
  thinking: "thinking",
  streaming: "streaming",
  awaiting_approval: "awaiting-approval",
  "awaiting-approval": "awaiting-approval",
  paused: "stalled",
  timed_out: "stalled",
  stalled: "stalled",
  succeeded: "done",
  success: "done",
  done: "done",
  failed: "error",
  error: "error",
  cancelled: "cancelled",
  rejected: "cancelled",
};

export const TURN_STATUS_KEYS = {
  queued: "timeline.agentCard.turnQueued",
  thinking: "timeline.agentCard.turnThinking",
  streaming: "timeline.agentCard.turnStreaming",
  "awaiting-approval": "timeline.agentCard.approvalNeeded",
  done: "timeline.agentCard.turnDone",
  error: "timeline.workRecord.statusFailed",
  stalled: "timeline.agentCard.turnStalled",
  cancelled: "timeline.agentCard.turnStopped",
} as const satisfies Record<AgentTurnStatus, PlainMessageKey>;

export const APPROVAL_STATUS_KEYS = {
  pending: "timeline.agentCard.approvalNeeded",
  approved: "timeline.agentCard.approvalDone",
  rejected: "timeline.agentCard.approvalDeclined",
  expired: "timeline.agentCard.approvalExpired",
  cancelled: "timeline.agentCard.approvalCancelled",
} as const satisfies Record<ApprovalStatus, PlainMessageKey>;

/** Expression catalogs enumerate the status names through this legacy export. */
export { APPROVAL_STATUS_KEYS as APPROVAL_STATUS_LABEL };

export function parseApprovalStatus(value: unknown): ApprovalStatus | null {
  return typeof value === "string" &&
    APPROVAL_STATUSES.has(value as ApprovalStatus)
    ? (value as ApprovalStatus)
    : null;
}

/** Map a server run/completion status onto the chip lifecycle. */
export function turnStatusFor(value: unknown): AgentTurnStatus | null {
  if (typeof value !== "string") return null;
  return TURN_STATUS_BY_SERVER[value.toLowerCase()] ?? null;
}

/**
 * A settled snapshot always wins over a stale `pending` projection: the local
 * receipt is server truth from a moment the message row has not caught up to.
 * Ported verbatim in intent from f399e417:clients/web-legacy resolveApprovalStatus.
 */
export function resolveApprovalStatus(
  localStatus: string | null,
  messageStatus: ApprovalStatus
): ApprovalStatus {
  const parsedLocal = parseApprovalStatus(localStatus);
  if (parsedLocal !== null && parsedLocal !== "pending") return parsedLocal;
  if (messageStatus !== "pending") return messageStatus;
  return parsedLocal ?? messageStatus;
}

// ---- props readers (typed, total, never throwing) ---------------------------

type Props = Record<string, unknown> | undefined;

function readString(props: Props, key: string): string | undefined {
  const value = props?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function readNumber(props: Props, key: string): number | undefined {
  const value = props?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

function readBoolean(props: Props, key: string): boolean | undefined {
  const value = props?.[key];
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

// ---- the public allowlist ---------------------------------------------------

/**
 * Every prop key this module is willing to read. A key that is not here is
 * never rendered anywhere, and is counted into `withheld` so the card can say
 * out loud that the server sent more than it shows.
 *
 * Deliberately absent, and it must stay that way: `arguments`, `tool_grant`,
 * `payload`, `payload_sha256`, `call_id`, `output`, `target_host_id`,
 * `control_id`, `executor`.
 *
 * `execution` joined the list with #1114 and is the one entry that is an OBJECT
 * rather than a scalar. It is here because the card genuinely reads it — the
 * host picker is drawn from it — and because leaving it out would have counted
 * a rendered field as `withheld`, which is the card telling the reader it is
 * hiding something it is in fact showing. `target_host_id` stays absent right
 * above it and the pair is not a contradiction: that prop is a raw id with no
 * name attached, and an id is not something a person can decide with.
 */
const PARSED_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "schema",
  "source",
  "approval_id",
  "title",
  "summary",
  "status",
  "approval_status",
  // ADR-0186 v6: translated outcome code and the same card's public result.
  "code",
  "result",
  "decided_by",
  "decided_at_ms",
  "decision_reason",
  "action_type",
  "tool_name",
  "tool",
  // 서버가 `tool_call` 행에 도구 이름을 싣는 키다(`tools.rs` `ToolCall::message_props`: `{name, arguments,
  // call_id}`, #4995). 도구 카드가 제목으로 **그리는** 값이라 여기 없으면 정직 카운트가 자기가 그린 것을
  // 숨김으로 센다(위 `execution` 과 같은 이유). `DETAIL_FIELDS` 에는 넣지 않는다: 이름은 이미 카드의 얼굴이다.
  "name",
  "label",
  "tier",
  "is_reversible",
  "estimated_micro_usd",
  "is_error",
  "usage",
  "error",
  // goal B8 H2. The worker stopped putting the provider's raw reason in
  // `error` and now sends a stable machine code instead, which is the thing a
  // client can branch on without matching prose. The code is READ, never
  // rendered: it reaches the card as Korean copy (failureGuidance) and nothing
  // else.
  "error_code",
  // Ids the model reads for provenance but never renders as copy: run and
  // channel identifiers are internal vocabulary (design-taste-web §7).
  "run_id",
  "channel_id",
  "agent_member_id",
  // ADR-0125 D6-A의 호스트 후보(#1114). 카드가 실제로 그리는 것이라 withheld가
  // 아니다 — 위 주석 참고.
  "execution",
  // LIVE-4 로그인 핸드오프 카드가 읽는 키 (`loginHandoffCard.ts`).
  //
  // `session_id` 는 **딥링크 하나를 위해서만** 읽고 문자로는 그리지 않는다 —
  // `run_id`·`channel_id` 와 같은 격이다. 바로 위 `target_host_id` 가 부재로
  // 남아 있는 것과 모순이 아니다: 그쪽은 사람이 그것을 보고 고르라고 실리는
  // 값인데 이름이 없어 고를 수 없는 id 였고, 이쪽은 이미 이름 붙은 화면(작업
  // 세션 상세)으로 가는 주소다.
  //
  // 나머지 셋은 카드가 **그리는** 경계 사실이므로 여기 없으면 카드가 「보여
  // 주고 있는 것을 숨겼다」고 스스로 말하게 된다(withheld 의 뜻).
  "session_id",
  "control_started_at_ms",
  "control_ended_at_ms",
  "control_end_reason",
  // 작업 완료 리포트(UXC-A)가 카드 표면에 직접 그리는 것들 (`completionReportCard.ts`).
  // `completionReportCard` 가 이 셋을 읽어 요약·불릿·표로 세우므로, 여기 없으면
  // 정직 카운트가 자기가 그린 필드를 「숨김」으로 세는 모순이 난다(위 핸드오프
  // 경계 사실과 같은 이유).
  "actions",
  "gates",
  "elapsed_ms",
  // ADR-0186 부록 A. 승인 카드가 행·사유·필요 역할을 **그리는** 블록이라
  // 여기 없으면 정직 카운트가 자기가 그린 것을 숨김으로 센다(위 `execution`
  // 과 같은 이유).
  "action",
  // ADR-0186 부록 B. `tool_result` 가 결과 카드로 서는 갈래. 카드가 서면
  // 그 카드가 이 키의 내용을 전부 그리므로 숨김이 아니다.
  //
  // 카드가 **서지 못한 경우**(모르는 판·모르는 상태)에도 숨김으로 세지
  // 않는다. 그때 행은 평범한 도구 결과이고 본문이 그대로 보이는데, 그 화면에
  // 「숨김 1개」를 더하면 클라이언트가 감춘 공개 필드가 있다는 뜻이 된다 —
  // 사실은 이 빌드가 읽을 줄 모르는 **미래 판**이다. 그 사실은 개수가 아니라
  // 본문 폴백 그 자체가 말한다.
  //
  // 글자를 그대로 적는다. `ACTION_RESULT_PROP_KEY` 를 import 해 오면 이 Set 은
  // **모듈 초기화 시점**에 그 값을 읽는데, 두 모듈은 서로를 참조하므로
  // (`actionResultCard` 가 `payloadDetail` 을 쓴다) 진입 순서에 따라 TDZ 에
  // 걸린다. 같은 글자인지는 시험이 잰다(`agentCardModel.test.ts`).
  "momo.action_result",
  // ADR-0201 D6-3. 도우미 카드의 「도우미 제안 · 요청: ○○」 줄이 **그리는** 블록이다
  // (`teamAi.ts`). 위 `action` 과 같은 이유로 숨김이 아니다.
  "proposed_via",
  "intent",
  "result",
  "code",
  "decision_mode",
  "bundle_of",
]);

export interface PayloadRow {
  label: string;
  value: string;
  before?: string;
  after?: string;
}

/**
 * The disclosure body. `rows` are the public fields not already on the face of
 * the card; `withheld` is how many keys the server sent that this client
 * refuses to interpret.
 */
type PayloadDetailValue =
  | { value: string }
  | { valueKey: PlainMessageKey };

export type PayloadDetailRow = { labelKey: PlainMessageKey } & PayloadDetailValue;

export function formatPayloadRow(
  formatMessage: LocaleService["formatMessage"],
  row: PayloadRow | PayloadDetailRow
): PayloadRow {
  return "label" in row ? row : {
    label: formatMessage(row.labelKey),
    value: "valueKey" in row ? formatMessage(row.valueKey) : row.value,
  };
}

export interface PayloadDetail {
  rows: PayloadDetailRow[];
  withheld: number;
}

/** AgentGatewayApprovalTier raw values, in plain language. */
const TIER_KEYS = new Map<string, PlainMessageKey>([
  ["read_only", "timeline.agentCard.readOnly"],
  ["workspace_write", "timeline.agentCard.workspaceWrite"],
  ["network_write", "timeline.agentCard.networkWrite"],
]);

/**
 * `approval.action_type` 중 **이 빌드가 이름을 아는 것**만 옮긴다.
 *
 * `TIER_KEYS` 과 같은 규율이고, 같은 이유로 모르는 값은 원문 그대로 지나간다:
 * 서버가 내일 새 갈래를 더해도 화면은 그것을 감추지 않는다. 옮기는 것부터
 * 시작하는 이유는 ADR-0186 이 들여온 `workspace_action` 때문이다 — 접힘을 연
 * 사람이 읽는 것이 「동작: workspace_action」이면 그것은 문장이 아니라 enum 이다.
 */
const ACTION_TYPE_KEYS = new Map<string, PlainMessageKey>([
  ["workspace_action", "timeline.actionResult.fallbackTitle"],
]);

function payloadValue(raw: string | undefined, keys: ReadonlyMap<string, PlainMessageKey>): PayloadDetailValue | undefined {
  if (raw === undefined) return undefined;
  const valueKey = keys.get(raw);
  return valueKey === undefined ? { value: raw } : { valueKey };
}

const DETAIL_FIELDS: ReadonlyArray<{
  key: string;
  labelKey: PlainMessageKey;
  read?: (props: Props, key: string) => PayloadDetailValue | undefined;
}> = [
  {
    key: "action_type",
    labelKey: "timeline.agentCard.action",
    read: (props, key) => payloadValue(readString(props, key), ACTION_TYPE_KEYS),
  },
  { key: "tool_name", labelKey: "timeline.agentCard.tool" },
  { key: "tool", labelKey: "timeline.agentCard.tool" },
  { key: "label", labelKey: "timeline.card.target" },
  {
    key: "tier",
    labelKey: "timeline.agentCard.permission",
    // AgentGatewayApprovalTier raw values are wire vocabulary, so they are
    // translated rather than printed: a human deciding an approval should read
    // what the agent is allowed to touch, not an enum case.
    read: (props, key) => payloadValue(readString(props, key), TIER_KEYS),
  },
  {
    key: "is_reversible",
    labelKey: "timeline.agentCard.reversible",
    read: (props, key) => {
      const value = readBoolean(props, key);
      if (value === undefined) return undefined;
      return { valueKey: value ? "timeline.agentCard.canUndo" : "timeline.agentCard.cannotUndo" };
    },
  },
  { key: "decision_reason", labelKey: "timeline.agentCard.decisionReason" },
];

/** Public rows plus the count of everything left opaque. */
export function payloadDetail(props: Props): PayloadDetail {
  const rows: PayloadDetailRow[] = [];
  const usedLabels = new Set<PlainMessageKey>();
  for (const field of DETAIL_FIELDS) {
    const raw = field.read === undefined ? readString(props, field.key) : undefined;
    const value = field.read ? field.read(props, field.key) : raw === undefined ? undefined : { value: raw };
    if (value === undefined || usedLabels.has(field.labelKey)) continue;
    usedLabels.add(field.labelKey);
    rows.push({ labelKey: field.labelKey, ...value });
  }
  let withheld = 0;
  for (const key of Object.keys(props ?? {})) {
    if (PARSED_KEYS.has(key)) continue;
    // ADR-0186 증보 v5 U-c (#4705): `origin` 은 **알아본 값**일 때만 카드가 그리는 키다
    // (「먼저 제안」 줄). 다른 값(인플레이스 카드의 `server_in_place` 등)은 지금까지처럼 이 빌드가
    // 읽지 않은 키이므로 숨김으로 센다 — 집합에 넣으면 그 카드들의 정직 카운트가 조용히 줄어든다.
    if (key === "origin" && props?.[key] === AGENT_INITIATED_ORIGIN) continue;
    withheld += 1;
  }
  return { rows, withheld };
}

// ---- cost -------------------------------------------------------------------

/**
 * Settled turn cost, read from the server's own `usage` object. Nothing here is
 * derived or extrapolated on the client: an absent field renders as absent, so
 * a card never invents a number it was not given.
 */
export interface AgentCost {
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  costMicroUsd?: number;
  /** The server flagged the cost as an estimate rather than a billed figure. */
  estimated: boolean;
}

export function agentCost(props: Props): AgentCost | null {
  const raw = props?.["usage"];
  if (!raw || typeof raw !== "object") return null;
  const usage = raw as Record<string, unknown>;
  const cost: AgentCost = {
    estimated: readBoolean(usage, "was_estimated") === true,
  };
  const model = readString(usage, "model");
  if (model !== undefined && !isPlaceholderModel(model)) cost.model = model;
  const promptTokens = readNumber(usage, "prompt_tokens");
  if (promptTokens !== undefined) cost.promptTokens = promptTokens;
  const completionTokens = readNumber(usage, "completion_tokens");
  if (completionTokens !== undefined) cost.completionTokens = completionTokens;
  const costMicroUsd = readNumber(usage, "cost_micro_usd");
  if (costMicroUsd !== undefined) cost.costMicroUsd = costMicroUsd;
  const hasAny =
    cost.model !== undefined ||
    cost.promptTokens !== undefined ||
    cost.completionTokens !== undefined ||
    cost.costMicroUsd !== undefined;
  return hasAny ? cost : null;
}

/** Thousands separators without Intl, so the output is locale independent. */
export function formatCount(value: number): string {
  const sign = value < 0 ? "-" : "";
  const digits = String(Math.abs(Math.round(value)));
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Below this a nonzero cost prints as a floor ("$0.001 미만"), not as a rounded amount. */
export const MICRO_USD_FLOOR = 1_000;

/**
 * Micro USD to a printable amount. A nonzero cost never rounds down to $0.000:
 * saying a real charge was free is the exact kind of quiet lie the numbers
 * discipline exists to prevent (design-taste-web §3).
 *
 * This is the ONE money notation of every client (#4982): the agent usage lines (`usageLine`) print through it too.
 */
export function formatMicroUsd(
  microUsd: number,
  formatMessage: LocaleService["formatMessage"],
  placement: "standalone" | "inline" = "standalone"
): string {
  if (microUsd === 0) return "$0";
  if (microUsd > 0 && microUsd < MICRO_USD_FLOOR) {
    return formatMessage(placement === "inline" ? "timeline.agentCard.costBelowFloorInline" : "timeline.agentCard.costBelowFloor");
  }
  const usd = microUsd / 1_000_000;
  const decimals = Math.abs(usd) < 1 ? 3 : 2;
  const fixed = Math.abs(usd).toFixed(decimals);
  const [whole, fraction] = fixed.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${usd < 0 ? "-" : ""}$${grouped}.${fraction}`;
}

// ---- the "did X to Y, arriving at Z" frame -----------------------------------

/**
 * Agent activity reads as an action, not as a payload dump (R-1 §4, buzz §7-2):
 * what it did, what it did it to, where it landed. Any leg the server did not
 * supply stays null rather than being filled with a plausible guess.
 */
type ToolVerb = MessageRef<
  | "chat.agent.execution"
  | "timeline.quote.kindToolCall"
  | "timeline.agentCard.approvalExpired"
  | "timeline.agentCard.approvalDeclined"
  | ToolNameKey
>;

export interface ActionFrame {
  verb: ToolVerb;
  object: string | null;
  outcome: string | MessageRef<typeof APPROVAL_EXPIRED_SENTENCE_KEY | "timeline.requestBundle.declined"> | null;
}

export function formatToolVerb(formatMessage: LocaleService["formatMessage"], verb: ToolVerb): string {
  return verb.key === "chat.agent.execution"
    ? formatMessage(verb.key, verb.values)
    : formatMessage(verb.key);
}

/** One-line rendering of a frame, used for the accessible label. */
export function frameSentence(frame: ActionFrame, formatMessage: LocaleService["formatMessage"]): string {
  const verb = formatToolVerb(formatMessage, frame.verb);
  const outcome = typeof frame.outcome === "object" && frame.outcome !== null
    ? formatMessage(frame.outcome.key)
    : frame.outcome;
  const head = frame.object ? `${verb}, ${frame.object}` : verb;
  return outcome ? `${head} → ${outcome}` : head;
}

// ---- card models ------------------------------------------------------------

/**
 * 워크스페이스 행동 제안이 승인 카드에 얹는 블록 (ADR-0186 부록 A).
 *
 * 승인 카드가 두 얼굴을 갖게 된 자리다(ADR-0186 §6): 도구 호출 승인과 행동
 * 승인. 렌더러를 둘로 가르지 않고 **이 블록의 유무**로 가른다 — 두 컴포넌트가
 * 되는 순간 확인 규칙도 멱등 정책도 두 벌이 되고, 보지 않는 쪽이 낡는다
 * (`ApprovalActions` 머리말이 같은 말을 한다).
 *
 * 블록이 `null` 인 것이 압도적 다수다. 없으면 카드는 지금까지 그리던 것을
 * 한 글자도 다르지 않게 그린다.
 */
export interface AgentApprovalAction {
  /** ADR-0217: only this named human may decide this admission card. */
  targetMemberId?: string;
  /** 레지스트리의 행동 id(`invite.create`). 화면에는 그리지 않는다. */
  id: string;
  /** 사람이 판단할 사실. 서버가 이름 붙여 보낸 것만, 보낸 순서대로. */
  rows: PayloadRow[];
  /** 상한에 걸리거나 모양이 어긋나 그리지 못한 행. 조용히 자르지 않는다. */
  omittedRows: number;
  /** 에이전트가 적은 사유. 없으면 그리지 않는다. */
  rationale: string | null;
  /** 이 행동을 승인할 수 있는 역할. 없으면 `null`. */
  requiredRole: string | null;
  /**
   * 승인 전에 보여 줄 이미지(`action.preview`, kind `avatar_image`). 서버가 만든 값만이다.
   * 없거나 모양이 어긋나면 **키 자체가 없고** 카드는 사진 없이 행만 그린다 (#4394). 키를
   * 비워 두는 이유: 사진이 없는 압도적 다수 카드의 모델이 한 글자도 달라지지 않는다.
   */
  preview?: AvatarImagePreview;
  /**
   * `message.pin`·`message.unpin` 카드의 대상 메시지(`action.preview`, kind `message`, #4705).
   * 전문을 읽을 수 있는 곳으로 가는 문 하나를 세우는 데 쓴다. 없거나 모양이 어긋나면 **키 자체가
   * 없고** 카드는 서버 행만 그린다(위 `preview` 와 같은 이유).
   */
  messagePreview?: MessagePreview;
}

/** 승인 카드가 그리는 행동 행의 상한. 결과 카드와 같은 자(`MAX_ACTION_RESULT_ROWS`). */
export const MAX_APPROVAL_ACTION_ROWS = 12;

function parseApprovalActionRow(value: unknown): PayloadRow | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  const label = typeof row.label === "string" ? row.label : "";
  if (label === "") return null;
  const displayValue = typeof row.value === "string" ? row.value : typeof row.after === "string" ? row.after : null;
  if (displayValue === null) return null;
  return { label, value: displayValue, ...(typeof row.before === "string" ? { before: row.before } : {}), ...(typeof row.after === "string" ? { after: row.after } : {}) };
}

/**
 * `props.action` 을 행동 블록으로 읽는다. 총 파싱: 던지지 않고, 모르면 `null`
 * 이며 그때 카드는 도구 호출 승인 그대로다.
 *
 * `id` 가 없으면 블록이 아니다 — 어느 행동인지 모르는 행동 제안은 승인 카드에
 * 얹을 것이 없고, 그 상태로 행만 그리면 사람은 이름 없는 무언가를 허가하게 된다.
 */
export function parseApprovalAction(value: unknown): AgentApprovalAction | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" && raw.id !== "" ? raw.id : null;
  if (id === null) return null;

  const rows: PayloadRow[] = [];
  let omittedRows = 0;
  for (const candidate of Array.isArray(raw.rows) ? raw.rows : []) {
    const row = parseApprovalActionRow(candidate);
    if (row === null || rows.length >= MAX_APPROVAL_ACTION_ROWS) {
      omittedRows += 1;
      continue;
    }
    rows.push(row);
  }

  const preview = parseAvatarImagePreview(raw.preview);
  const messagePreview = parseMessagePreview(raw.preview);
  return {
    id,
    rows,
    omittedRows,
    rationale:
      typeof raw.rationale === "string" && raw.rationale !== ""
        ? raw.rationale
        : null,
    requiredRole:
      typeof raw.required_role === "string" && raw.required_role !== ""
        ? raw.required_role
        : null,
    ...(id === "dm.agent.admit" && typeof raw.target_member_id === "string" ? { targetMemberId: raw.target_member_id } : {}),
    ...(preview !== null ? { preview } : {}),
    ...(messagePreview !== null ? { messagePreview } : {}),
  };
}

export type ApprovalTitleKey = "timeline.agentCard.resumeOnNewHost" | "timeline.requestBundle.approvalRequest" | ToolNameKey;

export type ApprovalTitle =
  | { title: string }
  | { titleKey: ApprovalTitleKey };

interface AgentApprovalFields {
  /** 가산 묶음 필드. 현재 props만 온 카드도 같은 모델로 읽어요. */
  bundle?: RequestBundleSnapshot;
  kind: "approval";
  approvalId: string | null;
  summary?: string;
  summaryKey?: PlainMessageKey;
  status: ApprovalStatus;
  isResumeOffer: boolean;
  /** Public risk hint hoisted by the server into ApprovalProjection. */
  isReversible?: boolean;
  /** Public estimate hoisted by the server into ApprovalProjection. */
  estimatedMicroUsd?: number;
  decidedByMemberId?: string;
  decidedAtMs?: number;
  /**
   * 이 승인이 「어디서 실행할지」까지 묻는가 (ADR-0125 D6-A, #1114).
   *
   * `null`이 압도적 다수다 — 스폰 승인에만 실린다. 카드 스냅샷에서 읽는 것이
   * 맞는 이유: 서버가 후보를 **props에도** 싣는 것은 클라이언트가 브로드캐스트된
   * 메시지 하나만으로 라디오를 그릴 수 있게 하기 위해서다(그러지 않으면 카드가
   * 첫 라디오를 그리기 전에 승인 프로젝션을 한 번 더 읽어야 한다).
   *
   * 그래서 이 값은 **카드가 그려진 시점의 사실**이다. 그때 온라인이던 맥이 지금
   * 꺼져 있을 수 있고, 그 경우 사람이 고른 호스트를 서버가 결정 시점에 다시
   * 판정해 거절한다 — 그것이 서버가 두 겹으로 검증하는 이유이자, 화면이 그
   * 거절을 「결정됨」이 아니라 오류로 그려야 하는 이유다.
   */
  execution: SpawnExecutionPlan | null;
  /**
   * 이 승인이 **워크스페이스 행동**인가 (ADR-0186 부록 A). `null`이면 지금까지의
   * 도구 호출 승인이고 카드는 한 글자도 달라지지 않는다.
   */
  action: AgentApprovalAction | null;
  /**
   * 서버가 카드 props 에 박은 기한(epoch ms). 도구 호출 승인과 행동 승인이 같은
   * 키(`expires_at_ms`)를 쓴다. 없으면 기한을 모른다 — 지어내지 않는다 (#3738).
   */
  expiresAtMs?: number;
  /** 이 카드를 올린 멤버(대개 에이전트). 메시지의 작성자다. 「다시 제안」의 대상. */
  requestedByMemberId?: string;
  /** 이 카드가 선 채널. */
  channelId?: string;
  /** 이 카드가 선 스레드의 첫 글. 대화의 본류에 선 카드에는 없다. */
  rootId?: string;
  /**
   * 팀 AI(「oort 도우미」)가 올린 카드인가 (ADR-0201 D6-3, `props.proposed_via`).
   * 없으면 지금까지의 카드 그대로다. 모르는 `kind` 도 없음으로 읽는다(`teamAi.ts`).
   */
  proposedVia?: TeamAiProposal;
  /**
   * 아무도 부르지 않았는데 에이전트가 먼저 올린 카드인가 (ADR-0186 증보 v5 U-c, `props.origin`).
   * **참일 때만 키가 있다**: 압도적 다수 카드의 모델은 한 글자도 달라지지 않는다. 제안자는
   * `requestedByMemberId`(카드 작성자)이고 이름은 props 에서 읽지 않는다(`agentInitiative.ts`).
   */
  agentInitiated?: true;
  detail: PayloadDetail;
}

/** Render-ready approval handed to consumers that take a literal title. */
export type AgentApprovalCard = AgentApprovalFields & { title: string };
export type AgentApprovalCardModel = AgentApprovalFields & ApprovalTitle;

export interface AgentToolCard {
  kind: "tool";
  title: ToolVerb;
  status: AgentTurnStatus;
  frame: ActionFrame;
  /** Server-sanitised failure text, same `error` prop the turn record uses. */
  errorNote?: string;
  /**
   * 서버 만료 스윕이 승인 카드 아래에 남긴 줄인가 (#4705, 검수 L4). **참일 때만 키가 있다.**
   * 칩은 「실패」가 아니라 중립의 「만료됨」이고 문장은 한국어 한 줄이다(`approvals/expiry.ts`).
   */
  approvalExpired?: true;
  approvalDeclined?: true;
  detail: PayloadDetail;
}

export interface AgentTurnCard {
  kind: "turn";
  titleKey: PlainMessageKey;
  status: AgentTurnStatus;
  cost: AgentCost | null;
  /** Server-sanitised failure text. Says what happened, never apologises. */
  errorNote?: string;
  /** Our own copy for a typed failure code (goal B8 H2). */
  failure?: FailureGuidance;
  detail: PayloadDetail;
}

/**
 * What a failed turn says on the card, per `props.error_code`.
 *
 * The message body already carries one Korean sentence for the reader who is
 * only scrolling past. This is the second layer, folded away behind 자세히: what
 * kind of failure it was, what repairs it, and where the provider's own words
 * went. Naming that last part matters, because "우리가 숨겼다" and "그건 실행
 * 기록에 있다" are different promises and only one of them is true.
 */
export interface FailureGuidance {
  /** Short label for the 상태 row. */
  labelKey: PlainMessageKey;
  /** The 자세히 body. What to do, then where the original text is. */
  detailKey: PlainMessageKey;
}

// Names ONLY what the server actually keeps. The Rust worker writes the
// redacted provider text to `agent_run.error.reason` (the run record) and to
// `outbox.last_error`; it writes no audit_log row on this path, so the copy
// must not promise one. A sentence that over-claims where evidence lives is
// worse than no sentence: somebody goes looking and finds nothing.
// A Map, not an object literal: the key comes off the wire, and an object
// lookup answers for `constructor` and `__proto__` too. That would have handed
// back Object.prototype's member instead of falling through to the unknown-code
// copy, and the card would render a label of `undefined`.
const FAILURE_GUIDANCE: ReadonlyMap<string, FailureGuidance> = new Map([
  [
    "provider_failed",
    {
      // "AI 제공자", the term the rest of the product uses on purpose
      // (settings/quotaModel.ts). A bare 제공자 on a timeline has no antecedent.
      labelKey: "timeline.agentCard.providerFailure",
      // Does NOT repeat the body's "잠시 뒤에 다시 멘션해 주세요." The reader who
      // opened this fold already read that sentence 40px above; what they came
      // here for is the step after it.
      detailKey: "timeline.agentCard.providerFailureDetail",
    },
  ],
  [
    "provider_auth_failed",
    {
      labelKey: "timeline.agentCard.providerAuthFailure",
      detailKey: "timeline.agentCard.providerAuthDetail",
    },
  ],
]);

/**
 * Copy for a failure code, or null when the server sent none.
 *
 * An UNKNOWN code still produces copy rather than falling through to silence: a
 * future worker code this build has never seen must not turn a failed turn into
 * a card that says nothing at all.
 */
export function failureGuidance(code: unknown): FailureGuidance | null {
  if (typeof code !== "string" || code === "") return null;
  return (
    FAILURE_GUIDANCE.get(code) ?? {
      labelKey: "timeline.agentCard.unknownFailure",
      // No next step AND no source, on purpose. This branch is for codes this
      // build has never seen (a work host, a policy, a tool). Sending all of
      // them to the AI 연결 panel would be a confident wrong instruction, and
      // naming the AI 제공자 as the author of the evidence is a confident wrong
      // attribution: a reader who goes looking for provider output after a
      // work-host failure finds nothing. Only the location survives, because
      // only the location is true whatever the code turns out to mean.
      detailKey: "timeline.agentCard.unknownFailureDetail",
    }
  );
}

export type AgentCardModel =
  | AgentApprovalCardModel
  | AgentToolCard
  | AgentTurnCard
  | LoginHandoffCard
  | CompletionReportCard
  | AgentActionResultCard;

function approvalCard(
  message: Message,
  props: Props
): AgentApprovalCardModel | null {
  if (!props) return null;
  const isResumeOffer = props["kind"] === "resume_offer";
  const rawApprovalId = props["approval_id"];
  const approvalId =
    typeof rawApprovalId === "string" && rawApprovalId !== ""
      ? rawApprovalId
      : null;
  // Same guard as f399e417:clients/web-legacy: a request with neither an id nor a resume offer
  // is not actionable, so it is not a card.
  if (!isResumeOffer && approvalId === null) return null;

  const status =
    parseApprovalStatus(props["approval_status"]) ??
    parseApprovalStatus(props["status"]) ??
    "pending";

  const bundle = parseRequestBundleSnapshot(props);
  const serverTitle = readString(props, "title") ?? message.body;
  // 서버의 제목은 도구의 원래 이름을 담은 한국어다. 아는 도구면 사람 이름이 제목이고, 원래 이름은 펼친 자리에만 있다(#8058, #8126).
  const toolTitle = bundle.actionType === "tool_call" && bundle.toolName !== undefined ? toolNameKey(bundle.toolName) : null;
  const title: ApprovalTitle = isResumeOffer
    ? { titleKey: "timeline.agentCard.resumeOnNewHost" }
    : toolTitle !== null ? { titleKey: toolTitle }
    : serverTitle == null ? { titleKey: "timeline.requestBundle.approvalRequest" } : { title: serverTitle };
  const card: AgentApprovalCardModel = {
    bundle,
    kind: "approval",
    approvalId,
    // ADR-0139 D3: a dead-host lineage resume must never borrow the same
    // "이어서" wording as a live-host PTY reattach.
    ...title,
    status,
    isResumeOffer,
    execution: parseExecutionPlan(props),
    action: parseApprovalAction(props["action"]),
    detail: payloadDetail(props),
  };
  // The terminal card replaces the old result/rejection/expiry message. Both
  // clients already render this summary, including on a message.edited update.
  const result = props["result"] as Record<string, unknown> | null | undefined;
  const resultLine = typeof result === "object" && result !== null && !Array.isArray(result)
    && result.status === "executed" && typeof result.line === "string"
    ? result.line : undefined;
  const summary = status !== "pending"
    ? resultLine ?? approvalOutcomeLine(props["code"]) ?? readString(props, "summary")
    : readString(props, "summary");
  if (summary !== undefined) card.summary = summary;
  if (status !== "pending" && resultLine === undefined) {
    const summaryKey = expressionFailureKey(props["code"]);
    if (summaryKey !== null) card.summaryKey = summaryKey;
  }
  const isReversible = readBoolean(props, "is_reversible");
  if (isReversible !== undefined) card.isReversible = isReversible;
  const estimated = readNumber(props, "estimated_micro_usd");
  if (estimated !== undefined) card.estimatedMicroUsd = estimated;
  const decidedBy = readString(props, "decided_by");
  if (decidedBy !== undefined) card.decidedByMemberId = decidedBy;
  const decidedAtMs = readNumber(props, "decided_at_ms");
  if (decidedAtMs !== undefined) card.decidedAtMs = decidedAtMs;
  const expiresAtMs = readNumber(props, "expires_at_ms");
  // 0 이하는 기한이 아니라 빈 칸이다(1970년에 만료되는 승인은 없다). 알 수 없는 기한을
  // 「이미 만료」로 읽으면 살아 있는 카드의 컨트롤이 내려간다.
  if (expiresAtMs !== undefined && expiresAtMs > 0) card.expiresAtMs = expiresAtMs;
  if (message.authorMemberId !== "") {
    card.requestedByMemberId = message.authorMemberId;
  }
  if (message.channelId !== "") card.channelId = message.channelId;
  if (message.rootId) card.rootId = message.rootId;
  const proposedVia = parseTeamAiProposal(props["proposed_via"]);
  if (proposedVia !== null) card.proposedVia = proposedVia;
  if (props["origin"] === AGENT_INITIATED_ORIGIN) card.agentInitiated = true;
  return card;
}

/**
 * 도구 이름. 승인 결과 줄은 `tool_name`/`tool` 로, 서버의 `tool_call` 행은 `name` 으로 싣는다(`ToolCall::
 * message_props` 는 `{name, arguments, call_id}` 가 전부다). 앞의 둘이 있으면 그것이 먼저다. 카드 제목과, 같은
 * `call_id` 의 호출 행에서 이름을 빌려 오는 자리(`toolCallSettle`)가 같은 읽기를 쓴다 — 이름을 읽는 길이 둘이면
 * 빌려 준 이름이 제목에 안 서는 날이 온다.
 */
export function toolNameOf(props: Record<string, unknown> | undefined): string | undefined {
  return (
    readString(props, "tool_name") ??
    readString(props, "tool") ??
    readString(props, "name")
  );
}

/**
 * 서버가 `tool_call` 행의 본문에 쓰는 영어 폴백(`tools.rs` `ToolCall::message_body`: 「Tool call: <이름>」).
 * 카드를 모르는 화면이 빈 말풍선 대신 한 줄이라도 읽게 하려는 본문이지, 호출이 낸 **결과**가 아니다(#5009).
 * 이 모양만 거른다 — 사람이 읽을 문장으로 쓴 본문은 그대로 결과다.
 */
const TOOL_CALL_FALLBACK_BODY = /^Tool call: /;

function toolOutcome(message: Message): string | null {
  const body = message.body ?? null;
  if (body === null) return null;
  return message.type === "tool_call" && TOOL_CALL_FALLBACK_BODY.test(body)
    ? null
    : body;
}

function toolCard(message: Message, props: Props): AgentToolCard {
  // 만료 스윕의 줄은 `is_error: true` 와 영어 본문으로 오므로 먼저 가른다. 그대로 두면 아무도 부르지
  // 않은 카드가 조용히 만료된 자리에 「실패」 칩과 영어 문장이 선다(L4, ADR-0132).
  if (isApprovalExpiryLine(props)) {
    return {
      kind: "tool",
      title: { key: APPROVAL_STATUS_KEYS.expired },
      status: "cancelled",
      frame: {
        verb: { key: APPROVAL_STATUS_KEYS.expired },
        object: null,
        // 영어 기본 문구는 사전으로 푼다. 서버가 이미 한국어로 쓴 줄은 그 문장 그대로다.
        outcome: expiryLineBody(message.body ?? readString(props, "output")) ?? { key: APPROVAL_EXPIRED_SENTENCE_KEY },
      },
      approvalExpired: true,
      // 「조용한 한 줄」이어야 하므로 「표시하지 않은 항목 N개」도 세우지 않는다. 이 줄이 싣는 것은
      // 영어 본문의 사본(`output`)과 비어 있는 `call_id`·id 들이라 읽을 값이 없고, 그 승인의 내용은
      // 바로 위 카드가 말한다.
      detail: { rows: [], withheld: 0 },
    };
  }
  if ((props?.["status"] === "rejected" || props?.["code"] === "approval_rejected") && readString(props, "approval_id") !== undefined) {
    return {
      kind: "tool", title: { key: APPROVAL_STATUS_KEYS.rejected }, status: "cancelled",
      frame: { verb: { key: APPROVAL_STATUS_KEYS.rejected }, object: null, outcome: { key: "timeline.requestBundle.declined" } },
      approvalDeclined: true, detail: { rows: [], withheld: 0 },
    };
  }
  // `name` 을 읽지 않으면 제목이 이름 없는 「도구 실행」이 된다(#4995, 디자인 검수 M9).
  const toolName = toolNameOf(props);
  const isError = readBoolean(props, "is_error") === true;
  const status =
    turnStatusFor(props?.["status"]) ??
    (isError ? "error" : message.type === "tool_call" ? "thinking" : "done");
  // 아는 도구는 사람 말로 부른다. 원래 이름은 「자세히」의 도구 줄에 남는다(#8058).
  const knownTool = toolName ? toolNameKey(toolName) : null;
  const frame: ActionFrame = {
    verb: knownTool
      ? { key: knownTool }
      : toolName
        ? { key: "chat.agent.execution", values: { value: toolName } }
        : { key: "timeline.quote.kindToolCall" },
    object: readString(props, "label") ?? null,
    // 호출 행의 서버 폴백 본문은 결과가 아니다(#5009). 결과 문장이 없으면 `null` 이고, 그때 말하는 것은 상태
    // 낱말(칩·`meta`)뿐이다.
    outcome: toolOutcome(message),
  };
  // Read the same `error` prop the turn record reads. A failed tool run whose
  // body is the artifact it was trying to write (a patch) has nowhere else to
  // put the reason, and losing it is how a failure reads as a success.
  const errorNote = readString(props, "error");
  const detail = payloadDetail(props);
  // 서버의 `tool_call` 행은 이름을 `name` 으로 싣는다. 제목이 사람 말로 바뀐 만큼 원래 이름은 여기 남긴다.
  if (knownTool && toolName && !detail.rows.some((row) => row.labelKey === "timeline.agentCard.tool"))
    detail.rows.unshift({ labelKey: "timeline.agentCard.tool", value: toolName });
  return {
    kind: "tool",
    title: frame.verb,
    status,
    frame,
    ...(errorNote !== undefined ? { errorNote } : {}),
    detail,
  };
}

function turnCard(props: Props): AgentTurnCard | null {
  if (!props) return null;
  const cost = agentCost(props);
  const errorNote = readString(props, "error");
  // goal B8 H2: the worker's failure notice now carries a code instead of the
  // provider's raw reason. Without this read that notice would have arrived as
  // an ordinary sentence with no card, no status chip and no 자세히, which is a
  // failed turn that does not look like one.
  const failure = failureGuidance(props["error_code"]);
  const status = turnStatusFor(props["status"]);
  // A plain agent sentence is a plain message: only a turn that carries a
  // settled cost, a failure, or a non-terminal status earns a card.
  if (cost === null && errorNote === undefined && failure === null) {
    if (status === null || status === "done") return null;
  }
  const card: AgentTurnCard = {
    kind: "turn",
    titleKey: "timeline.agentCard.resultTitle",
    status:
      status ?? (errorNote !== undefined || failure !== null ? "error" : "done"),
    cost,
    detail: payloadDetail(props),
  };
  if (errorNote !== undefined) card.errorNote = errorNote;
  if (failure !== null) card.failure = failure;
  return card;
}

/**
 * 이 승인 물음이 어느 실행의 것인가(소문자 id). 승인 글이 아니거나 id가 없으면 `null`이다. 그리는 값이 아니라 카드 모델에는 싣지 않는다: 폰이 「지금 이 일이
 * 사람을 기다리는가」를 물을 때 쓴다(#8097).
 */
export function approvalRunId(message: Pick<Message, "type" | "props">): string | null {
  if (message.type !== "approval_request") return null;
  const id = message.props?.["run_id"];
  return typeof id === "string" && id !== "" ? id.toLowerCase() : null;
}

/**
 * The structured body of an agent event, or null when the message is ordinary
 * prose. Deleted rows never produce a card: the tombstone is the whole story.
 *
 * `authorKind` is the author's member kind, read from the directory (never from
 * the props). Only the turn record asks it (#5577, `serverResultAuthor.ts`): the
 * 「에이전트 실행 결과」 card is the server's measure of an agent's run, drawn off
 * ordinary keys (`status`, `error`, `error_code`, `usage`), so a person's message
 * that carries them, or a row whose author is not known, is plain prose. A caller
 * that only asks for approval cards (notifications, the decision stage) need not
 * pass it.
 */
export function agentCardModel(
  message: Message,
  authorKind?: AuthorKind | null
): AgentCardModel | null {
  if (message.state === "deleted") return null;
  const props = message.props;
  if (message.type === "approval_request") {
    // 로그인 핸드오프는 승인 카드 가족의 신구성원이지, 새 메시지 타입이 아니다
    // (LIVE-4 / `loginHandoffCard.ts` 머리말). `props.kind` 로 갈라지는 것은
    // `resume_offer` 가 approvalCard 안에서 하는 것과 같은 일이고, 여기서
    // 갈라 두는 이유는 이 카드가 승인 카드와 **다른 행들**을 그리기 때문이다.
    const handoff = loginHandoffCard(props);
    if (handoff !== null) return handoff;
    return approvalCard(message, props);
  }
  if (message.type === "tool_call" || message.type === "tool_result") {
    // 워크스페이스 행동의 결과는 도구 결과 메시지 안에서 `props` 로 갈라진다
    // (ADR-0186 부록 B) — 로그인 핸드오프가 승인 메시지 안에서 갈라지는 것과
    // 같은 재사용이고, 새 `message_type` 도 마이그레이션도 없다. `tool_call`
    // 에서는 물어보지 않는다: 결과는 호출이 끝난 뒤에만 있다.
    if (message.type === "tool_result") {
      const result = actionResultCard(props, message.body);
      if (result !== null) return result;
    }
    return toolCard(message, props);
  }
  // 작업 완료 리포트(UXC-A)는 평범한 턴 메시지 안에서 `props.kind` 로 갈라진다 —
  // 로그인 핸드오프가 승인 메시지 안에서 갈라지는 것과 같은 재사용이다. 새 메시지
  // 타입도 마이그레이션도 없다. `turnCard` 보다 **먼저** 물어보는 이유는, 내용이
  // 있는 리포트라면 그것이 그 턴이 남긴 진짜 산출이기 때문이다. `kind` 만 실렸고
  // 내용이 비면 `completionReportCard` 가 `null` 을 내고 평범한 턴으로 떨어진다.
  const completion = completionReportCard(props);
  if (completion !== null) return completion;
  if (!isAgentAuthored(authorKind)) return null;
  return turnCard(props);
}

/**
 * True when the row still renders the plain message body above the card. A turn
 * record annotates the agent's own sentence, so the sentence stays; an approval
 * or a tool card already carries the server copy in its title and rows, so
 * repeating the body underneath would just be the same line twice.
 *
 * The login handoff card is in the second group for a sharper reason: its body
 * is the server's English one-liner (`approval_request_body`), and the sentence
 * a reader needs is the agent's Korean 사유, which the card draws from `summary`.
 *
 * The completion report (UXC-A) is the ONE conditional case. When it carries a
 * summary, its 한 문단 요약 IS the sentence, so the plain body above would be that
 * same paragraph a second time — body suppressed, like an approval. But a report
 * with gates and NO summary has no sentence of its own on the card, and folding
 * the body there makes the agent's one line ("환경 셋업을 마쳤습니다") vanish from
 * web and phone alike (M2). So a summary-less report keeps its body: the body is
 * the missing summary.
 *
 * 행동 결과 카드(ADR-0186 부록 B)는 첫 번째 무리다. 그 카드의 **제목이 곧 본문**
 * 이라(`actionResultCard` 의 `title`), 본문을 위에 한 번 더 두면 같은 문장이 두
 * 줄로 선다 — 승인 카드가 서버 카피를 제목으로 들고 본문을 접는 것과 같은 일이다.
 */
export function cardKeepsBody(card: AgentCardModel): boolean {
  if (card.kind === "turn") return true;
  if (card.kind === "completion_report") return card.summary === undefined;
  return false;
}

/** 요청 고리 표면의 공용 진입점. 이력·별도 결과 줄 없이 카드 하나로 말해요. */
export function agentRequestBundle(message: Message, context: RequestBundleContext): RequestBundleModel | null {
  if (message.type !== "approval_request") return null;
  const card = approvalCard(message, message.props);
  return card === null || card.isResumeOffer ? null : requestBundleModel(card, context);
}
