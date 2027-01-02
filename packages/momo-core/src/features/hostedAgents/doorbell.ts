import type { PlainMessageKey } from "../../i18n/keys";
import type { MessageService } from "../../i18n/types";
import { ApiError } from "../../lib/api";
import { NetworkError, networkErrorMessage } from "../../lib/http";
import { num, record, str, WireShapeError } from "../../lib/wire";
import type {
  HostedAgentConnection,
  HostedConnectionLiveness,
} from "./model";

// =============================================================================
// Hosted-connection doorbell (ADR-0171 / WD-2).
//
// 등록은 PUT, 해제는 DELETE, 투영은 커넥션 GET 의 선택 필드다. 전용 GET 은 없다.
// 시크릿은 write-only: 요청에만 실리고, 응답·타입·로그에는 마스킹만 남는다.
//
// 게이트 `MOMO_DOORBELL_ENABLED` 가 꺼지면 PUT/DELETE 는 본문 없는 404 다. 그것은
// 미등록 JSON 404(`doorbell is not registered`)와 다른 답이고, 화면이 등록 실패로
// 읽으면 운영자가 플래그를 켜야 하는 자리를 고장으로 고친다.
// =============================================================================

export const DOORBELL_URL_MAX = 2048;
export const DOORBELL_SECRET_MAX = 4096;
/** 안내하는 자동 울림 정책 기준 한도(#7467, ADR-0171 증보). 실제 적용값은 서버 설정에 따라 달라질 수 있다. */
export const DOORBELL_HOURLY_CAP = 150;
export const DOORBELL_MIN_GAP_SECONDS = 10;
/** 수동 벨 시험(다시 깨우기) 한도(ADR-0200 D4, `RING_COOLDOWN_SECONDS` / `RING_HOURLY_LIMIT`). */
export const DOORBELL_MANUAL_RING_COOLDOWN_SECONDS = 60;
export const DOORBELL_MANUAL_RING_HOURLY_LIMIT = 5;
export const DOORBELL_TEST_POLL_MS = 3_000;
export const DOORBELL_TEST_TIMEOUT_MS = 30_000;

export interface HostedDoorbellProjection {
  url: string;
  secretMasked: string;
  lastFiredAtMs?: number;
  lastStatus?: string;
}

export interface HostedDoorbellRegistration {
  connectionId: string;
  url: string;
  secretMasked: string;
  registeredAtMs: number;
  lastFiredAtMs?: number;
  lastStatus?: string;
  /** 저장한 뒤 서버가 바로 한 번 울려 본 결과(#8092). 옛 서버에는 없다. 어느 결과든 저장은 된 것이다. */
  ring?: HostedDoorbellFirstRing;
}

export interface HostedDoorbellFirstRing {
  result: "delivered" | "failed" | "pending" | "limited";
  status?: string;
  nextAllowedAtMs?: number;
}

/** 서버가 첫 울림을 기다리는 시간은 길면 12초다. 그보다 먼저 포기하면 저장된 키를 실패로 말하게 된다. */
export const DOORBELL_REGISTER_TIMEOUT_MS = 30_000;

const FIRST_RING_RESULTS = ["delivered", "failed", "pending", "limited"] as const;

/** 모르는 결과는 없는 것이다: 저장은 됐으므로 등록을 실패로 말하지 않는다. */
function firstRingFromWire(wire: unknown): HostedDoorbellFirstRing | undefined {
  const row = record(wire);
  const result = FIRST_RING_RESULTS.find((known) => known === str(row, "result"));
  if (row === null || result === undefined) return undefined;
  const status = str(row, "status");
  const nextAllowedAtMs = num(row, "nextAllowedAtMs");
  return { result, ...(status ? { status } : {}), ...(nextAllowedAtMs === undefined ? {} : { nextAllowedAtMs }) };
}

/** 첫 울림의 결과를 한 줄로. 401 · 403은 대개 키가 틀린 것이라 키를 말하고, 그 밖의 실패는 주소를 말한다. */
export function firstRingCopy(ring: HostedDoorbellFirstRing): { key: PlainMessageKey; tone: "ok" | "warn" | "neutral" } {
  switch (ring.result) {
    case "delivered":
      return { key: "hostedAgents.grok.ringDelivered", tone: "ok" };
    case "failed":
      return {
        key: ring.status === "http_401" || ring.status === "http_403" ? "hostedAgents.grok.ringKey" : "hostedAgents.grok.ringFailed",
        tone: "warn",
      };
    case "pending":
      return { key: "hostedAgents.grok.ringPending", tone: "neutral" };
    case "limited":
      return { key: "hostedAgents.grok.ringLimited", tone: "neutral" };
  }
}

export const DOORBELL_HEADLINE = "초인종 설정";
export const DOORBELL_LEAD =
  "맡긴 일이 쌓일 때 바깥 에이전트를 깨워요. 초인종이 실패해도 일감은 받은함에 그대로 남아요.";
export const DOORBELL_EMPTY_HEADLINE = "초인종이 아직 없어요.";
export const DOORBELL_EMPTY_DETAIL =
  "바깥 에이전트에 웹훅 루틴을 만든 뒤, 받은 https 주소와 인증 키(sender key)를 넣으세요.";
/**
 * 초인종 사전 점검 (#3523 · #7467). 서버가 초인종을 켜 뒀는지 읽는 상태·설정 길은 없다.
 * 꺼진 서버는 저장·벨 시험 때 본문 없는 404 로만 답한다(위 머리말). 그래서 켜졌다고 말하지
 * 않고 준비물 셋을 보여 주고, 서버 꺼짐과 확인 불가를 구별한다. 점검용으로 쓰기를 쏘지 않는다.
 */
export const DOORBELL_PRECHECK_HEADLINE = "시작하기 전에 세 가지를 준비해요";
export const DOORBELL_PRECHECK_NOTE =
  "이 설치에서 초인종을 쓸 수 있는지는 미리 확인할 수 없어요. 확인되지 않은 설치에서는 등록 양식을 열지 않고, 초인종 없이도 연결과 받은함 전달은 그대로 동작해요.";
export const DOORBELL_PRECHECK_ITEMS: readonly string[] = [
  "서버 운영자가 MOMO_DOORBELL_ENABLED를 true로 켜 둬야 해요.",
  "바깥 에이전트에 웹훅 루틴을 만들어 둬야 해요.",
  "루틴이 준 https 주소와 인증 키(sender key)가 있어야 해요.",
];
export const DOORBELL_GATE_OFF_HEADLINE = "이 서버는 초인종이 꺼져 있어요.";
export const DOORBELL_GATE_OFF_DETAIL =
  "운영자가 MOMO_DOORBELL_ENABLED를 켜기 전에는 초인종을 등록하거나 시험할 수 없어요. 꺼진 것은 고장이 아니에요.";
export const DOORBELL_URL_HINT =
  "https 주소만 등록돼요. 사설망과 로컬 주소는 거절돼요.";
export const DOORBELL_SECRET_HINT =
  "저장 후에는 끝자리만 보여요. 다시 넣으면 교체되고 마지막 울림 시각은 초기화돼요.";
export const DOORBELL_NEVER_FIRED = "아직 울린 적 없음";
export const DOORBELL_STATUS_NONE = "없음";
export const DOORBELL_NOT_ACTIVE =
  "활성 연결에서만 초인종을 등록하거나 시험할 수 있어요.";
export const DOORBELL_REGISTER_LABEL = "초인종 등록";
export const DOORBELL_REPLACE_LABEL = "초인종 교체";
export const DOORBELL_UNREGISTER_LABEL = "초인종 해제";
export const DOORBELL_UNREGISTER_QUESTION =
  "해제하면 이 연결의 초인종 깨우기가 즉시 멈춰요. 받은함 전달은 그대로예요.";
export const DOORBELL_UNREGISTER_CONFIRM = "해제";
export const DOORBELL_REGISTERED_LIVE = "초인종을 등록했어요.";
export const DOORBELL_UNREGISTERED_LIVE = "초인종을 해제했어요.";
export const DOORBELL_URL_LABEL = "웹훅 주소";
export const DOORBELL_URL_REPLACE_LABEL = "새 웹훅 주소";
export const DOORBELL_SECRET_LABEL = "sender key";
export const DOORBELL_SECRET_REPLACE_LABEL = "새 인증 키(sender key)";
export const DOORBELL_MASK_LABEL = "sender key";
export const DOORBELL_FIRED_LABEL = "마지막 울림";
export const DOORBELL_STATUS_LABEL = "마지막 상태";
export const DOORBELL_OFFLINE_NOTE =
  "연결이 끊겨 있어 지금은 초인종을 바꾸거나 시험할 수 없어요.";
export const DOORBELL_BUSY_NOTE =
  "앞서 누른 작업이 아직 끝나지 않았어요. 끝난 뒤에 이어서 할 수 있어요.";
export const DOORBELL_LOADING_LABEL = "초인종 설정을 불러오는 중이에요.";
export const DOORBELL_RETRY_GATE = "다시 입력";

/**
 * GET 투영. URL 과 마스킹이 둘 다 있어야 등록된 것이다. 하나만 오면 그리지 않는다.
 */
export function doorbellProjection(
  connection: HostedAgentConnection
): HostedDoorbellProjection | null {
  const url = connection.doorbellUrl;
  const secretMasked = connection.doorbellSecretMasked;
  if (!url || !secretMasked) return null;
  return {
    url,
    secretMasked,
    ...(connection.doorbellLastFiredAtMs !== undefined
      ? { lastFiredAtMs: connection.doorbellLastFiredAtMs }
      : {}),
    ...(connection.doorbellLastStatus
      ? { lastStatus: connection.doorbellLastStatus }
      : {}),
  };
}

export function parseHostedDoorbellResponse(
  wire: unknown
): HostedDoorbellRegistration {
  const row = record(wire);
  const connectionId = str(row, "connectionId");
  const url = str(row, "url");
  const secretMasked = str(row, "secretMasked");
  const registeredAtMs = num(row, "registeredAtMs");
  if (!connectionId || !url || !secretMasked || registeredAtMs === undefined) {
    throw new WireShapeError();
  }
  const lastFiredAtMs = num(row, "lastFiredAtMs");
  const lastStatus = str(row, "lastStatus");
  const ring = firstRingFromWire(row?.ring);
  return {
    connectionId,
    url,
    secretMasked,
    registeredAtMs,
    ...(lastFiredAtMs !== undefined ? { lastFiredAtMs } : {}),
    ...(lastStatus ? { lastStatus } : {}),
    ...(ring === undefined ? {} : { ring }),
  };
}

/**
 * 등록/해제 응답을 커넥션 한 줄에 반영한다. 시크릿 원문은 인자 타입에 없다.
 * 필드를 이름으로 다시 짓는 이유는 스프레드가 옛 발화 칸을 남기기 때문이다.
 */
export function applyDoorbellRegistration(
  connection: HostedAgentConnection,
  registered: HostedDoorbellRegistration | null
): HostedAgentConnection {
  const next: HostedAgentConnection = {
    id: connection.id,
    agentMemberId: connection.agentMemberId,
    status: connection.status,
    authMode: connection.authMode,
    audience: connection.audience,
    approvedChannelIds: connection.approvedChannelIds,
    approvedScopes: connection.approvedScopes,
    createdAtMs: connection.createdAtMs,
    updatedAtMs: connection.updatedAtMs,
    ...(connection.activeCredentialId
      ? { activeCredentialId: connection.activeCredentialId }
      : {}),
    ...(connection.liveness ? { liveness: connection.liveness } : {}),
  };
  if (registered === null) return next;
  return {
    ...next,
    doorbellUrl: registered.url,
    doorbellSecretMasked: registered.secretMasked,
    ...(registered.lastFiredAtMs !== undefined
      ? { doorbellLastFiredAtMs: registered.lastFiredAtMs }
      : {}),
    ...(registered.lastStatus
      ? { doorbellLastStatus: registered.lastStatus }
      : {}),
  };
}

export function doorbellUrlIssue(
  raw: string,
  formatMessage?: MessageService["formatMessage"]
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return formatMessage
      ? formatMessage("settings.doorbell.urlRequired")
      : "https 주소를 입력하세요.";
  }
  if (trimmed.length > DOORBELL_URL_MAX) {
    return formatMessage
      ? formatMessage("settings.doorbell.urlTooLong")
      : "주소가 너무 길어요.";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return formatMessage
      ? formatMessage("settings.doorbell.urlRequired")
      : "https 주소를 입력하세요.";
  }
  if (parsed.protocol !== "https:") {
    return formatMessage
      ? formatMessage("settings.doorbell.urlHttpsOnly")
      : "https 주소만 등록돼요.";
  }
  return null;
}

export function doorbellSecretIssue(
  raw: string,
  formatMessage?: MessageService["formatMessage"]
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return formatMessage
      ? formatMessage("settings.doorbell.secretRequired")
      : "인증 키를 입력하세요.";
  }
  if (trimmed.length > DOORBELL_SECRET_MAX) {
    return formatMessage
      ? formatMessage("settings.doorbell.secretTooLong")
      : "인증 키가 너무 길어요.";
  }
  return null;
}

/**
 * 게이트 닫힘: 본문 없는 404. `hostedRequest` 는 그때 `HTTP 404` 를 자리표시로
 * 쓴다. JSON 404 의 계약 문구와 구별한다.
 */
export function isDoorbellGateClosed(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 404) return false;
  const message = error.message.trim();
  return message === "" || message === `HTTP ${error.status}`;
}

export function isDoorbellRingLimitedError(
  error: unknown
): error is ApiError & { readonly retryAfterSeconds: number } {
  return (
    error instanceof ApiError &&
    error.status === 429 &&
    typeof (error as { retryAfterSeconds?: unknown }).retryAfterSeconds ===
      "number"
  );
}

export type DoorbellServerState = "registered" | "server_off" | "cannot_confirm";

/**
 * 서버 꺼짐(본문 없는 404를 실제로 받음)과 확인 불가(아직 쓰기·시험 전이라 모름)를 구별한다.
 */
export function doorbellServerState(
  projection: HostedDoorbellProjection | null,
  gateClosed: boolean
): DoorbellServerState {
  if (gateClosed) return "server_off";
  if (projection !== null) return "registered";
  return "cannot_confirm";
}

/**
 * 초인종 등록·교체 양식을 보여 줘도 되는가 (#7989).
 *
 * 서버가 `MOMO_DOORBELL_ENABLED=true`로 켜져 있음을 확인한 설치에서만 양식을
 * 연다. 현재 서버 계약에는 사전 기능 확인 응답이 없으므로, 커넥션 투영에 등록된
 * 초인종(`registered`)이 내려왔거나 호출부가 명시적으로 사용 가능을 확인한
 * 경우(`availabilityConfirmed === true`)에만 양식을 보여 준다. 서버 꺼짐
 * (`server_off`, 빈 404 수신)에서는 언제나 가린다.
 */
export function doorbellRegistrationFormVisible(
  serverState: DoorbellServerState,
  availabilityConfirmed = false
): boolean {
  if (serverState === "server_off") return false;
  return serverState === "registered" || availabilityConfirmed;
}

/**
 * 서버 수거 판정(`collected_since`)과 동일하게 받은함 읽기(`lastInboxReadAtMs`)와
 * 일 가져가기(`lastClaimAtMs`)만 읽음·수거 근거로 취한다.
 * 진행 보고가 섞이는 `lastWorkSignalAtMs` 와 핑(`lastPingAtMs`)은 포함하지 않는다.
 */
export function doorbellReadEvidenceAtMs(
  liveness: HostedConnectionLiveness | undefined
): number | undefined {
  const inbox = liveness?.lastInboxReadAtMs;
  const claim = liveness?.lastClaimAtMs;
  if (inbox !== undefined && claim !== undefined) return Math.max(inbox, claim);
  return inbox ?? claim;
}

export interface DoorbellTestSession {
  /** 서버가 `POST .../doorbell/ring` 응답으로 돌려준 요청 시각(서버 시계). */
  requestedAtMs: number;
  /** 이 기기에서 시험을 시작한 시각(타임아웃 계산용). */
  startedAtMs: number;
  /** 시험 직전의 마지막 울림 시각(있었다면). */
  baselineFiredAtMs?: number;
  /** 시험 직전의 에이전트 마지막 작업 신호 시각(있었다면). */
  baselineWorkSignalAtMs?: number;
  /** 시험 직전의 받은함 읽기·일 가져가기 시각(서버가 분리 필드를 줄 때). */
  baselineReadEvidenceAtMs?: number;
}

export type DoorbellKnockState = "waiting" | "delivered" | "failed" | "timed_out";
export type DoorbellAgentReadState =
  | "waiting"
  | "unconfirmed"
  | "confirmed"
  | "timed_out";

export interface DoorbellTestEvaluation {
  knock: DoorbellKnockState;
  knockStatus?: string;
  agentRead: DoorbellAgentReadState;
  /** 합쳐진 작업 신호(lastWorkSignalAtMs)만 새로 왔고 분리된 읽음 근거는 없는가. */
  workSignalOnly: boolean;
  timedOut: boolean;
  /** 두드림 실패이거나 두드림+읽기가 모두 확인되어 자동 확인을 멈춰도 되는가. */
  settled: boolean;
}

/**
 * 벨 시험의 두 근거를 따로 판정한다 (#7467).
 *
 * 1. 두드림 도착: `doorbellLastFiredAtMs >= requestedAtMs` 이고 `doorbellLastStatus` 가 `ok_*`.
 * 2. 에이전트 읽기: 두드림이 도착(`delivered`)했고, 분리된 읽음·수거 근거
 *    (`liveness.lastInboxReadAtMs` 또는 `liveness.lastClaimAtMs`)가 요청 이후이면서
 *    시험 전 기록보다 새로워야만 `confirmed` 가 된다.
 *    - `lastWorkSignalAtMs` 는 기존 작업의 진행·완료 보고(`last_run_event_at`)가 합쳐지므로
 *      이 값만 새로 오면 `unconfirmed`(받은함 읽기 미확인)로 남긴다.
 *    - `lastPingAtMs`, `ok_200`, 두드림 실패 상태에서는 **절대** `confirmed` 가 되지 않는다.
 */
export function evaluateDoorbellTest(
  session: DoorbellTestSession,
  connection: HostedAgentConnection | null,
  nowMs: number,
  timeoutMs: number = DOORBELL_TEST_TIMEOUT_MS
): DoorbellTestEvaluation {
  const timedOut = nowMs - session.startedAtMs >= timeoutMs;
  const firedAt = connection?.doorbellLastFiredAtMs;
  const knockFresh =
    firedAt !== undefined &&
    firedAt >= session.requestedAtMs &&
    (session.baselineFiredAtMs === undefined || firedAt > session.baselineFiredAtMs);
  const knockStatus = knockFresh ? connection?.doorbellLastStatus : undefined;

  let knock: DoorbellKnockState;
  if (knockFresh && knockStatus !== undefined) {
    knock = knockStatus.startsWith("ok_") ? "delivered" : "failed";
  } else if (timedOut) {
    knock = "timed_out";
  } else {
    knock = "waiting";
  }

  const readEvidenceAt = doorbellReadEvidenceAtMs(connection?.liveness);
  const readEvidenceFresh =
    readEvidenceAt !== undefined &&
    readEvidenceAt >= session.requestedAtMs &&
    (session.baselineReadEvidenceAtMs === undefined ||
      readEvidenceAt > session.baselineReadEvidenceAtMs);

  const workAt = connection?.liveness?.lastWorkSignalAtMs;
  const workSignalFresh =
    workAt !== undefined &&
    workAt >= session.requestedAtMs &&
    (session.baselineWorkSignalAtMs === undefined ||
      workAt > session.baselineWorkSignalAtMs);

  const workSignalOnly = workSignalFresh && !readEvidenceFresh;

  let agentRead: DoorbellAgentReadState;
  if (knock === "delivered" && readEvidenceFresh) {
    agentRead = "confirmed";
  } else if (knock === "failed") {
    agentRead = "unconfirmed";
  } else if (workSignalFresh) {
    agentRead = "unconfirmed";
  } else if (timedOut) {
    agentRead = "timed_out";
  } else {
    agentRead = "waiting";
  }

  const settled =
    knock === "failed" || (knock === "delivered" && agentRead === "confirmed");

  return {
    knock,
    ...(knockStatus !== undefined ? { knockStatus } : {}),
    agentRead,
    workSignalOnly,
    timedOut,
    settled,
  };
}

export type DoorbellAction = "register" | "unregister" | "ring";

/**
 * 400/409/404 의 서버 계약 문구는 닫힌 집합이다 — 화면에는 wire 원문 대신
 * 사전 키(무슨 일 + 다음 행동)로 사상한다(model.ts 규율 3). 목록 밖 문구는
 * status 분기 일반 안내로 떨어진다. 시크릿 원문은 서버가 응답에 싣지 않으므로
 * 어느 분기도 원문을 재노출하지 않는다.
 */
type DoorbellContractMessageId =
  | "settings.doorbell.errorUrlNotAbsolute"
  | "settings.doorbell.errorUrlMustUseHttps"
  | "settings.doorbell.errorUrlPrivateAddress"
  | "settings.doorbell.errorUrlHostUnresolved"
  | "settings.doorbell.errorSecretEmpty"
  | "settings.doorbell.errorSecretExceeds"
  | "settings.doorbell.errorConnectionNotActive"
  | "settings.doorbell.errorNotRegistered";

const WIRE_CONTRACT_MESSAGE_KEYS: ReadonlyArray<
  readonly [string, DoorbellContractMessageId]
> = [
  [
    "webhook URL must be an absolute HTTP(S) URL",
    "settings.doorbell.errorUrlNotAbsolute",
  ],
  ["webhook URL must use HTTPS", "settings.doorbell.errorUrlMustUseHttps"],
  [
    "webhook URL resolves to a private or reserved address",
    "settings.doorbell.errorUrlPrivateAddress",
  ],
  [
    "webhook URL host could not be resolved",
    "settings.doorbell.errorUrlHostUnresolved",
  ],
  ["doorbell secret must not be empty", "settings.doorbell.errorSecretEmpty"],
  ["doorbell secret exceeds", "settings.doorbell.errorSecretExceeds"],
  [
    "doorbell requires an active hosted connection",
    "settings.doorbell.errorConnectionNotActive",
  ],
  ["doorbell is not registered", "settings.doorbell.errorNotRegistered"],
  [
    "no doorbell is registered for this connection",
    "settings.doorbell.errorNotRegistered",
  ],
];

function wireContractMessageKey(wire: string): DoorbellContractMessageId | null {
  for (const [needle, key] of WIRE_CONTRACT_MESSAGE_KEYS) {
    if (wire.startsWith(needle)) return key;
  }
  return null;
}

export function doorbellFailureMessage(
  formatMessage: MessageService["formatMessage"],
  action: DoorbellAction,
  error: unknown
): string {
  const prefix =
    action === "register"
      ? formatMessage("settings.doorbell.registerFailedPrefix")
      : action === "unregister"
        ? formatMessage("settings.doorbell.unregisterFailedPrefix")
        : formatMessage("settings.doorbell.testKnockFailed");
  const combine = (detail: string) =>
    formatMessage("settings.doorbell.failureWithDetail", { prefix, detail });
  if (error instanceof NetworkError) {
    return combine(networkErrorMessage(formatMessage, error));
  }
  if (error instanceof WireShapeError) {
    return combine(formatMessage("settings.doorbell.errorWireShape"));
  }
  if (error instanceof ApiError) {
    if (error.status === 400 || error.status === 409) {
      const mapped = wireContractMessageKey(error.message.trim());
      return combine(
        formatMessage(mapped ?? "settings.doorbell.errorContractMismatch")
      );
    }
    if (error.status === 401) {
      return combine(formatMessage("settings.doorbell.errorUnauthorized"));
    }
    if (error.status === 403) {
      return combine(formatMessage("settings.doorbell.errorForbidden"));
    }
    if (error.status === 404) {
      const mapped = wireContractMessageKey(error.message.trim());
      return combine(
        formatMessage(mapped ?? "settings.doorbell.errorConnectionNotFound")
      );
    }
    if (error.status === 429) {
      return combine(formatMessage("settings.doorbell.errorRateLimited"));
    }
    return combine(formatMessage("settings.doorbell.errorRetryLater"));
  }
  return combine(formatMessage("settings.doorbell.errorRetryLater"));
}

export function doorbellLastStatusTone(
  status: string | undefined
): "ok" | "warn" | "muted" {
  if (!status) return "muted";
  return status.startsWith("ok_") ? "ok" : "warn";
}

/** 칩 본문은 한국어 낱말이고, 원시 코드는 부가 메타로만 붙는다. */
export function doorbellLastStatusLabel(status: string | undefined): string {
  if (!status) return DOORBELL_STATUS_NONE;
  return status.startsWith("ok_") ? "성공" : "실패";
}
