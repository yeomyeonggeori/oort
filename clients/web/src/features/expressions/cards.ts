import { expressionFailureKey } from "@momo/core/features/expressions/cardCopy";
import { matchesExpressionContract } from "@momo/core/features/expressions/contracts";
import { readExpressionApproval } from "@momo/core/features/expressions/cards";
import type { ExpressionApproval, ExpressionResult } from "@momo/core/features/expressions/types";
export function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
/** Read only alongside a server-owned approval/action-result card, never plain messages. */
export function expressionApprovalPayload(props: unknown): ExpressionApproval | null {
  const action = record(record(props).action);
  // A candidate with a code this build does not know stays on the card as that one neutral line (#5934).
  const payload = action.id === "expression.create" ? readExpressionApproval(action.expression) : null;
  if (payload === null) return null;
  const first = payload.candidates[0];
  return payload.candidates.every((draft) => draft.workspaceId === first.workspaceId && draft.subjectMemberId === first.subjectMemberId) ? payload : null;
}
/**
 * 카드를 세운 실행과, 그 카드가 만들지 못했다는 카드인가(ADR-0218 G3.8). 서버는 결정된 카드에도 `props.code`를 적으므로
 * (`approval_approved` · `approval_rejected` · `approval_expired`) 있는지가 아니라 **아는 실패 코드인지**를 본다.
 */
export function expressionRunOf(props: unknown): { runId: string; failed: boolean } | null {
  const { run_id: runId, code } = record(props);
  return typeof runId === "string" ? { runId, failed: expressionFailureKey(code) !== null } : null;
}
export function expressionResultPayload(props: unknown): ExpressionResult | null {
  const result = record(record(props).result);
  return result.status === "executed" && matchesExpressionContract("Result", result.expression) ? result.expression as ExpressionResult : null;
}

