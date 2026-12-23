import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { authedResponse } from "@momo/core/lib/api";
import { expressionLinkDecision } from "@momo/core/features/expressions/cards";
import type { ExpressionChoice, ExpressionLinkChoice, ExpressionResult } from "@momo/core/features/expressions/types";
import { interpretReceipt, type ApprovalDecisionReceipt } from "@momo/core/features/timeline/approvalDecision";
import { currentAccountKey } from "@/app/queryClient";
import { rememberSettledApproval } from "@/features/timeline/settledApprovals";
import { expressionResultPayload, record } from "./cards";
import type { ExpressionStore } from "./ExpressionStore";

// =============================================================================
// 표현 승인 하나를 결정하는 길 (ADR-0218 부록 C). 대화의 승인 카드와 입력창 위의 부탁 줄(#8136)이 이 함수 하나를 부른다.
// 화면의 상태(잠금 · 다시 시도 열쇠 · 문장 자리)는 부르는 쪽이 갖고, 여기는 보내고 · 읽고 · 끝난 결정을 기억하고 · 보관함을 다시 읽는다.
// =============================================================================

export type ExpressionDecisionOutcome =
  | { kind: "settled"; result: ExpressionResult | null }
  /** 링크 후보만 받는 두 답(§18): 서버가 바쁘거나, 받아 오지 못한 까닭이 후보에 남는다. */
  | { kind: "link"; link: NonNullable<ReturnType<typeof expressionLinkDecision>> };

/** 결정하지 못했다. `key`는 화면의 한 줄이고, `renew`면 다음 시도는 새 열쇠로 한다. */
export class ExpressionDecisionError extends Error {
  readonly key: PlainMessageKey;
  readonly renew: boolean;
  constructor(key: PlainMessageKey, renew = false) {
    super("expression decision");
    this.name = "ExpressionDecisionError";
    this.key = key;
    this.renew = renew;
  }
}

export async function decideExpression(
  store: ExpressionStore,
  approvalId: string,
  decisionId: string,
  choice?: ExpressionChoice | ExpressionLinkChoice,
): Promise<ExpressionDecisionOutcome> {
  const startedAccountKey = currentAccountKey();
  // 실패의 한 줄(#5966, 시안 11 X5-나): 까닭을 아는 것(권한 없음 · 바뀐 미리보기)은 그 말로, 모르는 것(망 · 서버 오류 · 낡은 응답)은
  // 「잠시 뒤에 다시」로. 링크 후보에는 미리보기가 없으니 미리보기를 말하지 않는다.
  let failure: PlainMessageKey = choice ? "expressions.approval.approveRetry" : "expressions.approval.declineRetry";
  let renew = false;
  try {
    const response = await authedResponse(`${store.base}/approvals/${approvalId}/decision`, { method: "POST", body: JSON.stringify({ approval_id: approvalId, approve: !!choice, client_decision_id: decisionId, ...(choice ? { expressionChoice: choice } : {}) }) });
    const receipt = response.json<ApprovalDecisionReceipt>();
    // ADR-0218 §18 (#5934): a link approval answers in two ways of its own before the usual reading. A fetch
    // that failed puts its reason on that candidate and leaves the card pending; a busy server took nothing.
    const link = choice && !("sha256" in choice) ? expressionLinkDecision(response.status, receipt.status) : null;
    if (link !== null) return { kind: "link", link };
    const outcome = interpretReceipt(response.status, receipt);
    if (response.status === 403) failure = "expressions.approval.decisionForbidden";
    else if (outcome.kind === "error" && choice && "sha256" in choice && outcome.errorCode === "idempotency_conflict") failure = "expressions.approval.decisionFailed";
    if (outcome.kind === "error") { renew = outcome.errorCode === "idempotency_conflict"; throw new Error("decision"); }
    if (!outcome.status || outcome.status === "pending") throw new Error("pending");
    rememberSettledApproval(approvalId, { status: outcome.status, noteKey: outcome.status === "approved" ? "expressions.approval.saved" : "expressions.set.settledDone" }, startedAccountKey);
    const result = expressionResultPayload({ result: record(receipt).result });
    await store.refresh();
    return { kind: "settled", result };
  } catch { throw new ExpressionDecisionError(failure, renew); }
}
