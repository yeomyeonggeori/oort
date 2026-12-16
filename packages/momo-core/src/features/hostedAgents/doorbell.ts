import type { MessageService } from "../../i18n/types";
import { ApiError } from "../../lib/api";
import { NetworkError, networkErrorMessage } from "../../lib/http";
import { num, record, str, WireShapeError } from "../../lib/wire";
import type { HostedAgentConnection } from "./model";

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
/** 안내하는 실제 한도(#7467, ADR-0171 증보). */
export const DOORBELL_HOURLY_CAP = 150;
export const DOORBELL_MIN_GAP_SECONDS = 10;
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
}

export const DOORBELL_HEADLINE = "초인종 설정";
export const DOORBELL_LEAD =
  "맡긴 일이 쌓일 때 바깥 에이전트를 깨워요. 초인종이 실패해도 일감은 받은함에 그대로 남아요.";
export const DOORBELL_EMPTY_HEADLINE = "초인종이 아직 없어요.";
export const DOORBELL_EMPTY_DETAIL =
  "바깥 에이전트에 webhook 루틴을 만든 뒤, 받은 https 주소와 sender key를 넣으세요.";
/**
 * 초인종 사전 점검 (#3523 · #7467). 서버가 초인종을 켜 뒀는지 읽는 상태·설정 길은 없다.
 * 꺼진 서버는 저장·벨 시험 때 본문 없는 404 로만 답한다(위 머리말). 그래서 켜졌다고 말하지
 * 않고 준비물 셋을 보여 주고, 서버 꺼짐과 확인 불가를 구별한다. 점검용으로 쓰기를 쏘지 않는다.
 */
export const DOORBELL_PRECHECK_HEADLINE = "시작하기 전에 세 가지를 준비해요";
export const DOORBELL_PRECHECK_NOTE =
  "서버가 초인종을 켜 뒀는지는 미리 확인할 수 없어요. 저장하거나 벨 시험을 눌러 보면 알 수 있어요.";
export const DOORBELL_PRECHECK_ITEMS: readonly string[] = [
  "서버 운영자가 MOMO_DOORBELL_ENABLED를 true로 켜 둬야 해요.",
  "바깥 에이전트에 webhook 루틴을 만들어 둬야 해요.",
  "루틴이 준 https 주소와 sender key가 있어야 해요.",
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
export const DOORBELL_URL_LABEL = "webhook 주소";
export const DOORBELL_URL_REPLACE_LABEL = "새 webhook 주소";
export const DOORBELL_SECRET_LABEL = "sender key";
export const DOORBELL_SECRET_REPLACE_LABEL = "새 sender key";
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
  return {
    connectionId,
    url,
    secretMasked,
    registeredAtMs,
    ...(lastFiredAtMs !== undefined ? { lastFiredAtMs } : {}),
    ...(lastStatus ? { lastStatus } : {}),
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

export function doorbellUrlIssue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "https 주소를 입력하세요.";
  if (trimmed.length > DOORBELL_URL_MAX) return "주소가 너무 길어요.";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "https 주소를 입력하세요.";
  }
  if (parsed.protocol !== "https:") return "https 주소만 등록돼요.";
  return null;
}

export function doorbellSecretIssue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "sender key를 입력하세요.";
  if (trimmed.length > DOORBELL_SECRET_MAX) {
    return "sender key가 너무 길어요.";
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

export interface DoorbellTestSession {
  /** 서버가 `POST .../doorbell/ring` 응답으로 돌려준 요청 시각(서버 시계). */
  requestedAtMs: number;
  /** 이 기기에서 시험을 시작한 시각(타임아웃 계산용). */
  startedAtMs: number;
  /** 시험 직전의 마지막 울림 시각(있었다면). */
  baselineFiredAtMs?: number;
  /** 시험 직전의 에이전트 마지막 작업 신호 시각(있었다면). */
  baselineWorkSignalAtMs?: number;
}

export type DoorbellKnockState = "waiting" | "delivered" | "failed" | "timed_out";
export type DoorbellAgentReadState = "waiting" | "confirmed" | "timed_out";

export interface DoorbellTestEvaluation {
  knock: DoorbellKnockState;
  knockStatus?: string;
  agentRead: DoorbellAgentReadState;
  timedOut: boolean;
  /** 두드림 실패이거나 두드림+읽기가 모두 확인되어 자동 확인을 멈춰도 되는가. */
  settled: boolean;
}

/**
 * 벨 시험의 두 근거를 따로 판정한다 (#7467).
 *
 * 1. 두드림 도착: `doorbellLastFiredAtMs >= requestedAtMs` 이고 `doorbellLastStatus` 가 `ok_*`.
 * 2. 에이전트 읽기: `liveness.lastWorkSignalAtMs >= requestedAtMs` (그리고 시험 전 기록보다 새것).
 *    - `lastPingAtMs` 나 `ok_200` 만으로는 **절대** `confirmed` 가 되지 않는다.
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

  const workAt = connection?.liveness?.lastWorkSignalAtMs;
  const readFresh =
    workAt !== undefined &&
    workAt >= session.requestedAtMs &&
    (session.baselineWorkSignalAtMs === undefined ||
      workAt > session.baselineWorkSignalAtMs);

  let agentRead: DoorbellAgentReadState;
  if (readFresh) {
    agentRead = "confirmed";
  } else if (timedOut || knock === "failed") {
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
    timedOut,
    settled,
  };
}

export type DoorbellAction = "register" | "unregister" | "ring";

/**
 * 400/409/404 의 서버 계약 문구는 닫힌 집합이다 — 화면에는 그대로가 아니라
 * 한국어 문장(무슨 일 + 다음 행동)으로 사상한다(model.ts 규율 3). 목록 밖 문구는
 * status 분기 일반 안내로 떨어진다. 시크릿 원문은 서버가 응답에 싣지 않으므로
 * 어느 분기도 원문을 재노출하지 않는다.
 */
const DOORBELL_NOT_REGISTERED_MSG =
  "이 연결에는 등록된 초인종이 없어요. 화면을 새로 고치세요.";

const WIRE_CONTRACT_MESSAGES: ReadonlyArray<readonly [string, string]> = [
  [
    "webhook URL must be an absolute HTTP(S) URL",
    "webhook 주소가 완전한 주소가 아니에요. https:// 로 시작하는 전체 주소를 넣으세요.",
  ],
  [
    "webhook URL must use HTTPS",
    "webhook 주소는 https만 받아요. https:// 주소로 바꾸세요.",
  ],
  [
    "webhook URL resolves to a private or reserved address",
    "webhook 주소가 사설망·예약 대역이라 거부되었어요. 공인 https 주소를 넣으세요.",
  ],
  [
    "webhook URL host could not be resolved",
    "webhook 주소의 호스트를 찾지 못했어요. 주소 철자를 확인하세요.",
  ],
  [
    "doorbell secret must not be empty",
    "sender key가 비어 있어요. 값을 넣고 다시 시도하세요.",
  ],
  [
    "doorbell secret exceeds",
    "sender key가 너무 길어요. 발급받은 키 그대로인지 확인하세요.",
  ],
  [
    "doorbell requires an active hosted connection",
    "활성 연결에서만 초인종을 다룰 수 있어요. 연결을 먼저 활성 상태로 만드세요.",
  ],
  ["doorbell is not registered", DOORBELL_NOT_REGISTERED_MSG],
  ["no doorbell is registered for this connection", DOORBELL_NOT_REGISTERED_MSG],
];

function wireContractMessage(wire: string): string | null {
  for (const [needle, sentence] of WIRE_CONTRACT_MESSAGES) {
    if (wire.startsWith(needle)) return sentence;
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
      ? "초인종을 등록하지 못했어요."
      : action === "unregister"
        ? "초인종을 해제하지 못했어요."
        : formatMessage("settings.doorbell.testKnockFailed");
  if (error instanceof NetworkError) {
    return `${prefix} ${networkErrorMessage(formatMessage, error)}`;
  }
  if (error instanceof WireShapeError) {
    return `${prefix} 서버 응답을 확인하지 못했어요. 다시 시도하세요.`;
  }
  if (error instanceof ApiError) {
    if (error.status === 400 || error.status === 409) {
      const mapped = wireContractMessage(error.message.trim());
      if (mapped) return `${prefix} ${mapped}`;
      return `${prefix} 입력값이 서버 계약과 맞지 않아요. 주소와 sender key를 확인한 뒤 다시 시도하세요.`;
    }
    if (error.status === 401) {
      return `${prefix} 로그인 세션이 만료되었어요. 다시 로그인한 뒤 시도하세요.`;
    }
    if (error.status === 403) {
      return `${prefix} 호스티드 봇 초대는 워크스페이스 소유자나 관리자만 다룰 수 있어요.`;
    }
    if (error.status === 404) {
      const mapped = wireContractMessage(error.message.trim());
      if (mapped) return `${prefix} ${mapped}`;
      return `${prefix} 이 연결이 서버에 없어요. 다시 불러오세요.`;
    }
    if (error.status === 429) {
      return `${prefix} 요청이 너무 잦아요. 잠시 뒤에 다시 시도하세요.`;
    }
    return `${prefix} 잠시 뒤에 다시 시도하세요.`;
  }
  return `${prefix} 잠시 뒤에 다시 시도하세요.`;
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
