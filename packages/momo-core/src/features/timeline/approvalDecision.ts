import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { authedResponse, isRefusedOnLiveSession } from "../../lib/api";
import { NetworkError, type HttpResponse } from "../../lib/http";
import {
  ABSENT_STATUSES,
  serverSurface,
} from "../capabilities/serverSurfaces";
import { parseApprovalStatus, type ApprovalStatus } from "./agentCardModel";
import {
  parseDecisionResult,
  type DecisionActionResult,
} from "../approvals/secretOnce";

// =============================================================================
// Approval decision transport (R-1 §4). Existing landed REST, nothing new:
//   POST /v1/workspaces/{ws}/approvals/{approval}/decision
// (server/Sources/MomoServer/Routes/ApprovalDecisionRoutes.swift).
//
// This does NOT go through lib/api.ts `request<T>()` on purpose. That helper
// throws on any non-2xx and discards the body, but here 403 / 404 / 409 return
// the SAME ApprovalDecisionReceipt schema as 200 and ARE the contract: a 409
// carrying a settled status means the approval was decided on another device or
// expired, which is a normal state transition for the card, not an error. A
// wrapper that throws it away would force the UI to lie about what happened.
//
// It does go through `authedResponse`, the half of `request<T>()` that keeps the
// answer (#3926): ONE session rotation on a 401, then the same request again.
// This used to be a private raw fetch with the bearer it found in memory, so a
// phone that had been in the background past the access token's life lost the
// decision to a 401, the one place where nobody is looking at the screen to see
// it fail. A rotation that does not help ends in an error, never in a loop.
//
// Idempotency: `client_decision_id` is caller-held. Retrying the SAME decision
// reuses the key; the server replays the original receipt. A 409 whose receipt
// status is `idempotency_conflict` means the server holds that key bound to a
// DIFFERENT decision, so replaying it can only conflict again and the retry has
// to mint a fresh key. The rotation's replay is the same request, body and key
// included, so it can never be a second decision.
// =============================================================================

/**
 * 결정 영수증. **두 표기를 모두 읽는다** (goal W-AP1 2R, 지적 N2).
 *
 * 이 클라이언트는 Swift 서버의 계약을 보고 자랐고, 그 서버는 이 본문을
 * snake_case로 냈다(`ApprovalDecisionRoutes.swift`의 `CodingKeys`). Rust 포팅은
 * 같은 구조체에 `#[serde(rename_all = "camelCase")]`를 달아 `approvalId` ·
 * `decidedBy` · `decidedAtMs`로 낸다(`dto.rs:2269-2279`, 그리고 손으로 쓴
 * `crates/momo-agent/src/approval.rs:638-644`도 같은 표기다).
 *
 * 그 차이가 조용했던 이유는 `status`가 두 표기에서 같은 글자이기 때문이다. 그래서
 * 커밋/이미 결정됨/멱등 충돌 **판정은 멀쩡히 살아 있고**, 버려지는 것은 "누가,
 * 언제 결정했는가"뿐이었다. 그 두 값은 웹 카드의 「승인」 원장 줄
 * (`AgentCard.tsx:254-259`)이 서는 조건 그 자체라, 결정한 직후 그 줄이 통째로
 * 사라진다. 아무 오류도 나지 않으므로 화면은 "결정은 됐는데 누가 했는지는 없다"고
 * 말한다.
 *
 * 표기를 하나로 고르지 않고 **둘 다** 읽는 이유: 이 레포에는 지금 두 서버가 산다.
 * 어느 한쪽을 고르면 다른 쪽 앞에서 같은 결함이 반대 방향으로 재현된다. 서버
 * 쪽 정정(정본 스펙 `docs/api/openapi.yaml`은 snake_case다)은 별도 goal이고,
 * 그것이 오더라도 이 파서는 그대로 옳다.
 */
export interface ApprovalDecisionReceipt {
  /** 이 클라이언트는 읽지 않는다(경로가 이미 어느 승인인지 안다). 계약 기록용. */
  approval_id?: string;
  approvalId?: string;
  /** 두 표기에서 글자가 같은 유일한 필드. 그래서 이 결함이 조용했다. */
  status: string;
  decided_by?: string | null;
  decidedBy?: string | null;
  decided_at_ms?: number | null;
  decidedAtMs?: number | null;
  decision_reason?: string | null;
  decisionReason?: string | null;
  /**
   * 워크스페이스 행동이 실제로 한 일 (ADR-0186 부록 C). 승인 성공에만 실린다.
   *
   * 읽기만 하고 해석은 `features/approvals/secretOnce.ts` 가 진다 — 1회 값의
   * 규율(D4: 여기 말고는 어디에도 두지 않는다)이 이 전송 파일이 아니라 그
   * 모듈 하나에 적혀 있어야, 두 번째 소비자(폰 AX-7)가 규율까지 같이 받는다.
   */
  result?: unknown;
}

/**
 * 표기 판정은 **필드마다 따로** 한다.
 *
 * 한 필드를 보고 표기를 정한 뒤 나머지를 그 표기로 읽으면, 서버가 `None`인 필드를
 * 아예 빼는 순간(`skip_serializing_if = "Option::is_none"`, Rust 영수증이 정확히
 * 그렇다) 판정의 근거가 사라져 나머지가 통째로 버려진다. 필드별로 물으면 어떤
 * 조합이 와도 있는 것만 읽고 없는 것만 없다.
 *
 * snake를 먼저 보는 이유는 그것이 정본 스펙이고, 두 표기가 함께 온다면 정본이
 * 이겨야 하기 때문이다.
 */
function receiptString(
  snake: string | null | undefined,
  camel: string | null | undefined
): string | undefined {
  const value = typeof snake === "string" ? snake : camel;
  return typeof value === "string" && value !== "" ? value : undefined;
}

function receiptNumber(
  snake: number | null | undefined,
  camel: number | null | undefined
): number | undefined {
  const value = typeof snake === "number" ? snake : camel;
  return typeof value === "number" ? value : undefined;
}

export interface DecisionOutcome {
  kind: "committed" | "superseded" | "error";
  /** Authoritative status when the receipt supplied a known one. */
  status?: ApprovalStatus;
  /** Epoch ms the server recorded the decision at. */
  decidedAtMs?: number;
  /** Member the server credited the decision to (the audit trail line). */
  decidedByMemberId?: string;
  /** Quiet note for `superseded` (decided elsewhere, or expired first). 서버가 준 글이 아니라 이 빌드의 문장이면 `noteKey`다. */
  note?: string;
  /** `superseded` 의 조용한 안내 문장의 사전 키. 읽는 쪽은 `decisionNoteText`로 푼다. */
  noteKey?: PlainMessageKey;
  /**
   * 승인 성공에만 있는 행동 결과 (ADR-0186 부록 C).
   *
   * **호출자는 이것을 저장하지 않는다.** 안에 든 `secretOnce.value` 는 이
   * 응답에만 존재하는 1회 값이고(D4), 화면은 그것을 React 상태에 두었다가
   * 언마운트와 함께 잃는다. props·store·localStorage·URL 에 쓰는 구현은
   * ADR 이 이름으로 금지한 위반이다.
   */
  result?: DecisionActionResult;
  /** 서버·연결 모델이 준 글(미제공 사유 등)로 지은 `error` 문장. 이 빌드의 문장은 `errorKey`다. */
  errorCopy?: string;
  /** `error` 문장의 사전 키: 무슨 일이 있었는지와 다음에 할 일. 읽는 쪽은 `decisionErrorText`로 푼다. */
  errorKey?: PlainMessageKey;
  /**
   * 왜 `error`인지를 읽는 쪽이 **색으로** 구분할 수 있게 하는 갈래
   * (goal W-AP1 2R M1).
   *
   *   idempotency_conflict  캐시된 멱등 키를 버리고 새 키로 다시 시도해야 한다.
   *   surface_absent        이 서버에 승인 라우트가 없다. **장애가 아니다.**
   *   role_required         결정자의 역할이 모자라다(ADR-0186 §5).
   *   forbidden             그 밖의 403. 무엇이 모자란지 서버가 말하지 않았다.
   *
   * ## 코드가 어디로 오는가 (AX-3b #2549 계약 확정)
   *
   * `ErrorResponse.code` 가 아니다 — 그 봉투에는 코드 칸이 없다(`{error:{message}}`).
   * 이 라우트는 **403 도 영수증**으로 답하도록 정의돼 있고(이 파일 머리말의
   * `receiptStatuses`), 그래서 역할 부족은 영수증의 `status: "role_required"` 로
   * 온다. 그 값은 `approval_status` PG enum 밖이라 `parseApprovalStatus` 가
   * `null` 을 답하고, 그것이 옳다: 승인의 **상태**는 여전히 `pending` 이고
   * (§5: 「approval 은 여전히 pending 이다」) `role_required` 는 이 **결정 시도**에
   * 일어난 일이다. 두 축을 섞지 않으려고 상태가 아니라 `errorCode` 로 읽는다.
   *
   * R1 에서 이 파일은 「없는 필드를 짐작하지 않는다」며 403 을 `forbidden` 하나로
   * 뭉쳤고, 문장은 카드가 아는 `action.required_role` 로 골랐다. 계약이 확정된
   * 지금 그 한 줄이 늘었을 뿐 **문장을 고르는 쪽은 그대로다** — 서버는 「역할이
   * 모자라다」까지 말하고, 「어느 역할인가」는 카드가 부록 A 에서 읽는다.
   *
   * `surface_absent`가 별도의 `kind`가 아니라 여기 있는 이유: 이 결과는
   * `kind: "error"`로 남아야 한다. 결정은 실제로 기록되지 않았고, 그것을
   * `committed` 옆의 새 갈래로 빼면 그 갈래를 모르는 호출자가 조용히 "결정됨"
   * 쪽으로 떨어뜨린다(모바일 푸시 경로 `push/notifications.ts:139-145`가 정확히
   * 그 모양이다 — `kind === 'error'`만 실패로 세고 나머지는 전부 decided).
   * 아무 일도 일어나지 않았는데 결정됐다고 보고하는 것이 이 필드가 막는 것이다.
   *
   * 그래서 판정은 error로 두되 이유를 함께 실어, 화면이 빨간 alert 대신 미제공
   * 문구로 그릴 수 있게 한다. 같은 404를 목록 쪽은 이미 미제공으로 접고 있으므로
   * (features/capabilities/serverSurfaces.ts), 한 화면에서 같은 사실이 두 가지
   * 색을 갖는 일이 없어야 한다.
   */
  errorCode?:
    | "idempotency_conflict"
    | "surface_absent"
    | "role_required"
    | "forbidden";
}

const SETTLED = new Set<ApprovalStatus>([
  "approved",
  "rejected",
  "expired",
  "cancelled",
]);

/** Fresh idempotency key. One per (card, direction), reused across retries. */
export function newDecisionId(): string {
  return crypto.randomUUID();
}

/**
 * Copy for a decision that never reached an answer. Says which of the two
 * happened, because "the server took too long" and "nothing was there" lead to
 * different next moves, and neither is "the decision was recorded".
 */
export function sendFailureKey(cause: unknown): PlainMessageKey {
  return cause instanceof NetworkError && cause.failure === "timeout"
    ? "timeline.approvalDecision.sendTimeout"
    : "timeline.approvalDecision.sendUnreached";
}

/** `error` 결과를 사람의 말로: 서버가 준 글이 먼저이고, 없으면 이 빌드의 문장(사전 키)이다. */
export function decisionErrorText(
  outcome: DecisionOutcome,
  formatMessage: LocaleService["formatMessage"]
): string | undefined {
  if (outcome.errorCopy !== undefined) return outcome.errorCopy;
  return outcome.errorKey === undefined ? undefined : formatMessage(outcome.errorKey);
}

/** `superseded` 의 조용한 안내를 사람의 말로(`note` 가 먼저, 없으면 사전 키). */
export function decisionNoteText(
  outcome: DecisionOutcome,
  formatMessage: LocaleService["formatMessage"]
): string | undefined {
  if (outcome.note !== undefined) return outcome.note;
  return outcome.noteKey === undefined ? undefined : formatMessage(outcome.noteKey);
}

/**
 * 서버가 답은 했지만 그 답이 영수증이 아닐 때, 사람에게 할 말 (2R, 리뷰 M5 이관).
 *
 * **상태 코드를 화면에 그대로 올리지 않는다.** "서버가 500로 응답했습니다"는
 * 사람에게 문장이 아니라 로그 조각이고, 읽는 사람이 그 숫자로 할 수 있는 일이
 * 없다. 대신 그가 실제로 판단할 수 있는 세 갈래로 접는다: 지금 다시 눌러도
 * 되는가, 조금 기다려야 하는가, 서버 쪽 문제인가. 원문이 필요한 사람은 네트워크
 * 탭을 본다.
 *
 * 이 접는 방식은 이 코드베이스가 이미 쓰던 것이다
 * (clients/web/src/features/routing/capability.ts `unsettledAnswerClause`).
 * 규칙이 두 벌로 갈라지면 한쪽만 고쳐지는 날이 온다.
 */
export function unsettledAnswerKey(status: number): PlainMessageKey {
  // 401은 세션을 한 번 갱신하고 다시 보낸 뒤에도 서버가 로그인을 알아보지 못한
  // 답이다(`authedResponse`). 「다시 눌러 주세요」는 성공할 수 없는 재시도를
  // 시키는 문장이라, 눌러서 될 일이 아니라 다시 로그인할 일이라고 말한다.
  if (status === 401) return "timeline.approvalDecision.failedLoginExpired";
  if (status === 429) return "timeline.approvalDecision.failedRateLimited";
  if (status >= 500) return "timeline.approvalDecision.failedServerError";
  return "timeline.approvalDecision.failedNotAccepted";
}

/**
 * 결정을 보낸다. `hostId`는 **스폰 승인에서만**, 그것도 승인일 때만 실린다
 * (ADR-0125 D6-A, #1114).
 *
 * 세 규칙이 서버의 세 갈래와 마주 본다(`routes/approvals.rs` `resolve_host_choice`):
 *
 *  1. 픽커가 없는 승인에 `hostId`를 실으면 **400**이다. 그래서 호출자는
 *     `spawnHostChoice.decisionHostId()`가 답한 것만 넘기고, 그 함수는 픽커 없는
 *     승인에 `undefined`를 답한다. 이 400은 옳은 거절이다 — 카드가 묻지 않은
 *     질문에 답하는 클라이언트는 사람에게 고른 적 없는 선택을 보여준 것이다.
 *  2. 자격 목록 밖의 호스트는 **403**이다. 서버는 카드가 실제로 낸 목록을 읽어
 *     판정하므로, 화면이 못 고르게 막은 것과 서버가 거절하는 것이 같은 목록이다.
 *  3. **거부에는 호스트를 싣지 않는다.** 서버도 거부면 호스트를 아예 묻지 않고
 *     (`if !input.approve`), 실을 이유가 없는 값을 실으면 원장에는 사람이 하지도
 *     않은 선택이 기록된다.
 *
 * 표기는 `hostId` — 이 본문에서 유일한 camelCase 키다. 우리가 고른 것이 아니라
 * 정본 스펙이 그렇게 적혀 있고(`ApprovalDecisionRequest`), 서버는 두 표기를 다
 * 받는다(`dto.rs`의 `rename = "host_id", alias = "hostId"`). 스펙에 적힌 이름을
 * 보내는 쪽이 나중에 alias가 사라져도 살아남는다.
 *
 * **멱등 키에는 들어가지 않는다.** 같은 `client_decision_id`로 다른 호스트를
 * 다시 보내도 서버는 원래 영수증을 재생한다(스펙이 그렇게 못박았다). 그래서 호스트를
 * 바꿔 다시 결정하려면 새 키가 필요하고, 그것은 곧 이전 결정이 실패했을 때뿐이다 —
 * 성공한 결정은 이미 목적지를 가졌다.
 */
export async function decideApproval(
  workspaceId: string,
  approvalId: string,
  approve: boolean,
  clientDecisionId: string,
  hostId?: string
): Promise<DecisionOutcome> {
  // Deadline, not an open-ended wait (MOMO-609): an approval card stuck on its
  // busy state is the one place where "still working" and "never sent" look
  // identical, and the person is deciding whether to press it again. Every
  // request `authedResponse` makes, the rotation's included, carries one.
  let response: HttpResponse;
  try {
    response = await authedResponse(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/approvals/${encodeURIComponent(approvalId)}/decision`,
      {
        method: "POST",
        body: JSON.stringify({
          approval_id: approvalId,
          approve,
          client_decision_id: clientDecisionId,
          // 키 자체를 조건부로 만든다(값을 `undefined`로 두는 것과 결과는 같지만
          // 의도가 다르다): 「호스트를 안 골랐다」는 서버에서 「카드의 기본값을
          // 그대로 받겠다」로 읽히고, 그 해석은 키가 없을 때만 성립한다.
          ...(approve && hostId !== undefined ? { hostId } : {}),
        }),
      }
    );
  } catch (error) {
    // The idempotency key is caller-held and unchanged, so pressing the same
    // button again replays this decision rather than minting a second one.
    return { kind: "error", errorKey: sendFailureKey(error) };
  }

  const receiptStatuses = new Set([200, 403, 404, 409]);
  if (!receiptStatuses.has(response.status)) {
    return {
      kind: "error",
      // A 401 on a session a refresh just proved alive is this decision not
      // being accepted, not an expired sign-in (ADR-0227 D7, #6176).
      errorKey: isRefusedOnLiveSession(response)
        ? "timeline.approvalDecision.failedNotAccepted"
        : unsettledAnswerKey(response.status),
    };
  }

  let receipt: ApprovalDecisionReceipt;
  try {
    receipt = response.json<ApprovalDecisionReceipt>();
  } catch {
    return unreadableAnswerOutcome(response.status, response.text);
  }
  return interpretReceipt(response.status, receipt);
}

/**
 * 영수증이 아닌 답을 받았을 때 할 말. 갈래가 둘이고, 뭉치면 화면이 거짓말을 한다
 * (goal B12).
 *
 * 승인 원장을 **가진** 서버의 404는 "그런 승인은 없다"는 뜻이고 영수증 스키마를
 * 싣고 온다. 그래서 404가 `receiptStatuses`에 들어 있다. 그런데 이 라우트를 아예
 * 싣지 않은 서버도 404를 답하고, 그 404는 라우터의 기본 응답이라 **본문이 없다**.
 * 두 404가 같은 칸에 있었던 탓에 이 함수는 빈 본문에서 JSON 파싱에 걸려
 * "서버 응답을 읽지 못했습니다. 다시 시도하세요"를 돌려주고 있었다. 결코 성공할
 * 수 없는 재시도를 시키는 문장이고, 사용자 자리에서는 앱이 고장난 것으로 읽힌다.
 *
 * 그래서 본문 없는 미제공 상태 코드는 재시도를 권하지 않고 못 한다고 말한다.
 * 판정은 `serverSaysAbsent`와 같은 집합을 쓴다: 규칙이 두 벌로 갈라지면 한쪽만
 * 고쳐지는 날이 온다.
 */
export function unreadableAnswerOutcome(
  status: number,
  body: string
): DecisionOutcome {
  if (ABSENT_STATUSES.includes(status) && body.trim() === "") {
    // 2R M1: 문구만으로는 부족했다. 읽는 쪽은 이것을 `kind: "error"`로만 보고
    // 빨간 alert(role="alert" + --danger)로 그렸고, 그 화면의 목록은 같은 404를
    // 조용한 미제공으로 접고 있었다. 한 화면이 같은 사실을 두 색으로 말한 것이다.
    return {
      kind: "error",
      errorCode: "surface_absent",
      errorCopy: serverSurface("approvals").absentReason,
    };
  }
  return {
    kind: "error",
    errorKey: "timeline.approvalDecision.unreadable",
  };
}

/**
 * Receipt to card outcome. Split out from the fetch so the mapping is a pure
 * function the tests can drive without a network.
 */
export function interpretReceipt(
  httpStatus: number,
  receipt: ApprovalDecisionReceipt
): DecisionOutcome {
  const status = parseApprovalStatus(receipt.status);
  const decidedAtMs = receiptNumber(receipt.decided_at_ms, receipt.decidedAtMs);
  const decidedBy = receiptString(receipt.decided_by, receipt.decidedBy);

  if (httpStatus === 200) {
    const outcome: DecisionOutcome = { kind: "committed" };
    // 부록 C 는 이 블록을 **200 에만** 못박았다("`secretOnce` 는 승인 성공에만
    // 있다"). 409/403 에서도 읽으면, 재생된 영수증이나 거절 응답에 우연히 실린
    // 것을 화면이 방금 만들어진 링크로 그리게 된다.
    const result = parseDecisionResult(receipt.result);
    if (result !== null) outcome.result = result;
    if (status !== null) outcome.status = status;
    if (decidedAtMs !== undefined) outcome.decidedAtMs = decidedAtMs;
    if (decidedBy !== undefined) outcome.decidedByMemberId = decidedBy;
    return outcome;
  }
  if (httpStatus === 409) {
    if (status !== null && SETTLED.has(status)) {
      const outcome: DecisionOutcome = {
        kind: "superseded",
        status,
        noteKey:
          status === "expired"
            ? "timeline.approvalDecision.expiredFirst"
            : "timeline.approvalDecision.decidedElsewhere",
      };
      if (decidedAtMs !== undefined) outcome.decidedAtMs = decidedAtMs;
      if (decidedBy !== undefined) outcome.decidedByMemberId = decidedBy;
      return outcome;
    }
    return {
      kind: "error",
      errorCode: "idempotency_conflict",
      errorKey: "timeline.approvalDecision.idempotencyConflict",
    };
  }
  if (httpStatus === 404) {
    return {
      kind: "error",
      errorKey: "timeline.approvalDecision.notFound",
    };
  }
  // AX-3b #2549: 역할 부족만 영수증이 이름을 댄다. 그 밖의 403 은 지금까지처럼
  // 「무엇이 모자란지 모르는 거절」이고 문장도 그대로다(도구 호출 승인 회귀 0).
  if (receipt.status === "role_required") {
    return {
      kind: "error",
      errorCode: "role_required",
      // 역할 이름 없이도 참인 문장. 어느 역할인지 아는 카드는 이것을 자기
      // 문장으로 덮는다(`ApprovalActions.forbiddenCopy`).
      errorKey: "timeline.approvalDecision.roleRequired",
    };
  }
  return {
    kind: "error",
    errorCode: "forbidden",
    errorKey: "timeline.approvalDecision.forbidden",
  };
}
