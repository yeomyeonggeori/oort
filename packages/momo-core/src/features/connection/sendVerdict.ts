import { ApiError } from "../../lib/api";
import type { RestOutcome } from "../../lib/http";
import { isMessageBeforeLeave } from "../channels/dmLeave";
import { causeOfFailure } from "./failure";
import type { SendFailureKind } from "./sendFailure";

// =============================================================================
// 보내기 시도 하나가 실패했을 때 무엇을 하나 — 판정 한 곳 (#6720).
//
// 스스로 다시 보내는 줄(`sendQueue.ts`)은 이 판정만 읽는다. 갈래는 넷이다:
//
//   다시 보낸다(5분까지)   응답 없음 · 시간 초과 · 502 · 504 · 코드 없는 503 · 408 · 429(서버가 말한 초를 기다렸다가)
//   세 번까지만            그 밖의 5xx(서버가 직접 낸 500, 코드 있는 503 등)
//   다시 보내지 않는다     그 밖의 4xx. 갈래는 상태 코드로만: 403 · 404 · 그 밖(400, 401, 409 …)
//   조용히 지운다          409 `message_before_leave`(나가기 전 대화의 글, `channels/dmLeave.ts`)
//
// 「닿지 못함」은 새로 적지 않고 `failure.ts`의 `causeOfFailure`(그 안의 `restSignal.ts` `isUnreachableOutcome`)를 빌려 쓴다.
// 408만 여기서 더한다: 연결 띠의 「서버에 닿지 못함」 판정은 넓히지 않는다(408은 서버가 답한 것이라 띠의 연속을 끊는 게 맞다).
// 서버 원문과 상태 코드는 갈래를 가를 뿐 어느 문장에도 들어가지 않는다.
// 순수하다: 시계 · 저장 · 타이머가 없다.
// =============================================================================

/**
 * 끝내 실패로 남은 글의 이유(문구는 화면 칸이 사전 키로 고른다).
 *   offline      기기가 꺼진 채 5분이 지났다.
 *   server       서버에 닿지 못한 채 5분이 지났다(응답 없음 · 502 · 504 · 코드 없는 503 · 408).
 *   busy         429: 서버가 말한 기다림이 5분을 넘긴다.
 *   serverError  서버가 직접 낸 5xx를 세 번 받았다.
 *   forbidden    403.
 *   notFound     404(답하려던 글 · 스레드의 첫 글이 없음).
 *   rejected     그 밖의 4xx.
 *   unknown      응답도 연결 실패도 아닌 오류.
 */
export type SendFailReason =
  | "offline"
  | "server"
  | "busy"
  | "serverError"
  | "forbidden"
  | "notFound"
  | "rejected"
  | "unknown";

export const SEND_FAIL_REASONS: readonly SendFailReason[] = [
  "offline",
  "server",
  "busy",
  "serverError",
  "forbidden",
  "notFound",
  "rejected",
  "unknown",
];

/** 다시 보내지 않는 거절의 갈래(상태 코드로만). */
export type SendRejectReason = "forbidden" | "notFound" | "rejected";

export type SendVerdict =
  /** 사다리 간격으로 다시 보낸다. `reason`은 5분이 다 지났을 때 남길 이유다. */
  | { readonly action: "retry"; readonly reason: "offline" | "server" | "busy" }
  /** 서버가 말한 만큼(ms) 기다렸다가 다시 보낸다(429 + `Retry-After`). 신호로도 줄이지 않는다. */
  | { readonly action: "retryAfter"; readonly waitMs: number }
  /** 서버가 직접 낸 5xx: 세 번까지만. */
  | { readonly action: "retryLimited" }
  /** 다시 보내도 같은 답이다. 곧바로 실패(거절)로 둔다. */
  | { readonly action: "reject"; readonly reason: SendRejectReason }
  /** 실패 줄을 세우지 않고 조용히 지운다. */
  | { readonly action: "drop" }
  /** 알 수 없는 오류. 다시 보내지 않고 실패(다시 보낼 수 있음)로 둔다. */
  | { readonly action: "fail" };

/** 408 Request Timeout: 서버(또는 길 위 장비)가 요청을 다 받지 못하고 끊었다. 다시 보내도 되는 실패다. */
export const REQUEST_TIMEOUT_STATUS = 408;
/** 429 Too Many Requests. */
export const TOO_MANY_REQUESTS_STATUS = 429;

/**
 * 시도 하나가 던진 것을 갈래로 나눈다. `deviceOnline`은 실패한 그때 기기가 아는 사실이다(모르면 `null`, 오프라인이라 하지 않는다).
 */
export function judgeSendFailure(failure: unknown, deviceOnline: boolean | null): SendVerdict {
  if (isMessageBeforeLeave(failure)) return { action: "drop" };
  const cause = causeOfFailure(failure, deviceOnline);
  if (cause === "deviceOffline") return { action: "retry", reason: "offline" };
  if (cause === "serverUnreachable") return { action: "retry", reason: "server" };
  if (!(failure instanceof ApiError)) return { action: "fail" };
  const status = failure.status;
  if (status === REQUEST_TIMEOUT_STATUS) return { action: "retry", reason: "server" };
  if (status === TOO_MANY_REQUESTS_STATUS) {
    // 서버가 초를 말하지 않은 429는 사다리를 따른다(말하지 않은 것을 0초로 읽지 않는다, `ApiError.retryAfterSeconds`).
    return failure.retryAfterSeconds === undefined
      ? { action: "retry", reason: "busy" }
      : { action: "retryAfter", waitMs: failure.retryAfterSeconds * 1_000 };
  }
  if (status >= 500) return { action: "retryLimited" };
  if (status === 403) return { action: "reject", reason: "forbidden" };
  if (status === 404) return { action: "reject", reason: "notFound" };
  return { action: "reject", reason: "rejected" };
}

/** 이 판정이 다시 보내는 쪽인가. */
export function verdictRetries(verdict: SendVerdict): boolean {
  return verdict.action === "retry" || verdict.action === "retryAfter" || verdict.action === "retryLimited";
}

/**
 * 실패 이유를 지금의 원인 한 줄(`sendFailure.ts`의 셋)로 접는다. 지금 화면의 문구 · 이 기기에 남기는 꼴이 이 셋을 읽는다.
 * 새 이유의 문구(429 · 403 · 404)는 화면 칸이 더한다. 그 전에는 「서버가 받지 못했어요」로 떨어진다.
 */
export function sendFailureKindOfReason(reason: SendFailReason): SendFailureKind | null {
  switch (reason) {
    case "offline":
      return "offline";
    case "server":
      return "server";
    case "unknown":
      return null;
    default:
      return "rejected";
  }
}

/**
 * 이 REST 결과가 보내기 길(`POST …/channels/{id}/messages`)의 것인가. 보내기 줄 **자기 요청의 답은 「연결이 돌아왔다」 신호가 아니고**
 * 「닿지 못함」의 증거도 아니다: 보내기 길만 502인 동안 다른 요청의 성공이 오갈 때마다 줄을 당기면 요청 수 상한이 깨진다.
 */
export function isSendRequestOutcome(outcome: RestOutcome): boolean {
  return outcome.method === "POST" && /\/channels\/[^/]+\/messages$/.test(outcome.target);
}
