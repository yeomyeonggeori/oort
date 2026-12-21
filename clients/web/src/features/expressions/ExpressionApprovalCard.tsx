import koExpressions from "../../../../../packages/momo-core/src/i18n/catalogs/ko-KR/expressions.json";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { record, expressionResultPayload } from "./cards";
import { useEffect, useRef, useState } from "react";
import { authedResponse } from "@momo/core/lib/api";
import { expressionApprovalSummary, expressionDecider, expressionLinkDecision } from "@momo/core/features/expressions/cards";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { expressionResultMessage } from "@momo/core/features/expressions/message";
import type { ExpressionApproval, ExpressionChoice, ExpressionDraft, ExpressionLinkChoice, ExpressionResult } from "@momo/core/features/expressions/types";
import { interpretReceipt, newDecisionId, type ApprovalDecisionReceipt } from "@momo/core/features/timeline/approvalDecision";
import type { AgentApprovalCard } from "@momo/core/features/timeline/agentCardModel";
import { currentAccountKey } from "@/app/queryClient";
import { getCurrentSlot } from "@/lib/session";
import { useSettledApproval, rememberSettledApproval } from "@/features/timeline/settledApprovals";
import { seedComposerText } from "@/features/chat/draftStore";
import { Button } from "@/design/ui/button";
import { ExpressionDraftCard, type ExpressionDecisionNote } from "./ExpressionDraftCard";
import { ExpressionSourceRow } from "./ExpressionSourceRow";
import { useExpressions } from "./context";

export function ExpressionResultSend({ result, channelId }: { result: ExpressionResult; channelId?: string }) {
  const { store, offline } = useExpressions();
  const formatMessage = useFormatMessage();
  const [note, setNote] = useState<PlainMessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  if (!store || !channelId) return null;
  return <div className="flex flex-wrap items-center gap-2 px-3 py-2"><Button type="button" size="sm" variant="secondary" disabled={busy || offline} onClick={async () => {
    if (busy) return;
    const slot = getCurrentSlot();
    setBusy(true); setNote(null);
    try {
      await store.refresh();
      const message = expressionResultMessage(result, store.getSnapshot().cache.items);
      if (store.getSnapshot().status !== "ready" || !message) setNote("expressions.approval.sendUnavailable");
      else if (!seedComposerText(store.workspaceId, channelId, message.body, undefined, slot)) setNote("expressions.approval.composerOccupied");
    } finally { setBusy(false); }
  }}>{formatMessage("expressions.sheet.send")}</Button>{note && <p role="status" className="text-meta text-ink-muted">{formatMessage(note)}</p>}</div>;
}

export function ExpressionApprovalCard({ card, payload, result, directory }: {
  card: AgentApprovalCard;
  payload: ExpressionApproval | null;
  result: ExpressionResult | null;
  /** 보는 사람의 역할을 읽는 명부(#5966). 없거나 아직 그 사람이 없으면 단추를 거두지 않는다 — 서버가 다시 묻는다. */
  directory?: Directory;
}) {
  const { store, offline, cache } = useExpressions();
  const formatMessage = useFormatMessage();
  const remembered = useSettledApproval(card.approvalId);
  const [drafts, setDrafts] = useState(payload?.candidates ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainMessageKey | null>(null);
  const [localResult, setLocalResult] = useState<ExpressionResult | null>(null);
  const [now, setNow] = useState(Date.now());
  const lock = useRef(false);
  const keys = useRef(new Map<string, string>());
  useEffect(() => { setDrafts(payload?.candidates ?? []); }, [payload]);
  useEffect(() => {
    if (!card.expiresAtMs) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(2147483647, card.expiresAtMs - Date.now())));
    return () => window.clearTimeout(timer);
  }, [card.expiresAtMs]);
  const status = remembered?.status ?? card.status;
  const validScope = drafts.every((draft) => draft.workspaceId === store?.workspaceId);
  // The head says what the candidates below say, so it is not made when they are not shown.
  const head = validScope ? expressionApprovalSummary(drafts) : null;
  const pending = status === "pending" && (!card.expiresAtMs || now < card.expiresAtMs);
  // 결정할 수 있는 사람에게만 단추를 세운다(#5966, 시안 11 X5-나 · README §2.13 ⑤). 서버의 결정 문과 같은 규칙이고 단추를 거두기만 한다.
  const decider = store ? expressionDecider(directory ? memberFor(directory, store.memberId)?.role : undefined, cache.addPolicy) : { canDecide: true as const };
  async function decide(choice?: ExpressionChoice | ExpressionLinkChoice): Promise<ExpressionDecisionNote | void> {
    if (!store || !card.approvalId || !pending || lock.current || offline || (choice && !validScope)) return;
    const selected = drafts.find((draft) => draft.draftId === choice?.draftId);
    if (choice && selected?.subjectMemberId && selected.subjectMemberId !== store.memberId) throw new Error("subject");
    const startedAccountKey = currentAccountKey();
    lock.current = true; setBusy(true); setError(null);
    // 실패의 한 줄(#5966, 시안 11 X5-나): 까닭을 아는 것(권한 없음 · 바뀐 미리보기)은 그 말로, 모르는 것(망 · 서버 오류 · 낡은 응답)은
    // 「잠시 뒤에 다시」로. 링크 후보에는 미리보기가 없으니 미리보기를 말하지 않는다. 줄은 이 카드에 하나만 선다.
    let failure: PlainMessageKey = choice ? "expressions.approval.approveRetry" : "expressions.approval.declineRetry";
    const pin = choice ? JSON.stringify(choice) : "reject";
    const key = keys.current.get(pin) ?? newDecisionId(); keys.current.set(pin, key);
    try {
      const response = await authedResponse(`${store.base}/approvals/${card.approvalId}/decision`, { method: "POST", body: JSON.stringify({ approval_id: card.approvalId, approve: !!choice, client_decision_id: key, ...(choice ? { expressionChoice: choice } : {}) }) });
      const receipt = response.json<ApprovalDecisionReceipt>();
      // ADR-0218 §18 (#5934): a link approval answers in two ways of its own before the usual reading. A fetch
      // that failed puts its reason on that candidate and leaves the card pending; a busy server took nothing.
      const link = choice && !("sha256" in choice) ? expressionLinkDecision(response.status, receipt.status) : null;
      if (link !== null) {
        keys.current.delete(pin);
        if (link.kind === "busy") return "link_busy";
        const failed = link.code;
        setDrafts((items) => items.map((item): ExpressionDraft => item.draftId === choice?.draftId ? { ...item, state: "manual_upload_required", code: failed, media: null } : item));
        return "link_failed";
      }
      const outcome = interpretReceipt(response.status, receipt);
      if (response.status === 403) failure = "expressions.approval.decisionForbidden";
      else if (outcome.kind === "error" && choice && "sha256" in choice && outcome.errorCode === "idempotency_conflict") failure = "expressions.approval.decisionFailed";
      if (outcome.kind === "error") { if (outcome.errorCode === "idempotency_conflict") keys.current.delete(pin); throw new Error("decision"); }
      if (!outcome.status || outcome.status === "pending") throw new Error("pending");
      rememberSettledApproval(card.approvalId, { status: outcome.status, noteKey: outcome.status === "approved" ? "expressions.approval.saved" : "expressions.set.settledDone" }, startedAccountKey);
      setLocalResult(expressionResultPayload({ result: record(receipt).result }));
      await store.refresh();
    } catch { setError(failure); throw new Error("expression decision"); }
    finally { lock.current = false; setBusy(false); }
  }
  if (!store) return <p className="text-body">{formatMessage("expressions.approval.libraryUnavailable")}</p>;
  return <section className="rounded-lg border border-line bg-surface p-3" aria-label={formatMessage("expressions.approval.label")} data-testid="expression-approval">
    <p className="text-body font-semibold">{card.summaryKey && card.title === koExpressions["expressions.failure.title"] ? formatMessage("expressions.failure.title") : card.title}</p>
    {(!payload || !validScope) && pending && <p role="alert" className="text-body">{formatMessage("expressions.approval.unreadable")}</p>}
    {pending ? <>
      <p className="text-meta text-ink-muted">{formatMessage("expressions.approval.pickOne")}</p>
      {head && (head.countLabelRef !== null || head.sources.length > 0) && <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-meta text-ink-muted" data-testid="expression-approval-head">
        {head.countLabelRef !== null && <span data-numeric data-testid="expression-approval-count">{formatMessage(head.countLabelRef.key, head.countLabelRef.values)}</span>}
        {head.sources.map((line) => <ExpressionSourceRow key={line.attachmentId ?? "none"} line={line} workspaceId={store.workspaceId} channelId={card.channelId} offline={offline} />)}
      </div>}
      {validScope && drafts.map((draft: ExpressionDraft) => <ExpressionDraftCard key={draft.draftId} draft={draft} busy={busy || (!!draft.subjectMemberId && draft.subjectMemberId !== store.memberId)} onReplace={(next) => setDrafts((items) => items.map((item) => item.draftId === next.draftId ? next : item))} onApprove={decide} decidable={decider.canDecide} failureSpokenAbove siteOnlySource />)}
      {drafts.some((draft) => draft.subjectMemberId && draft.subjectMemberId !== store.memberId) && <p className="text-meta text-ink-muted">{formatMessage("expressions.set.faceOnly")}</p>}
      {decider.canDecide
        ? <Button type="button" variant="secondary" disabled={busy || offline} onClick={() => { void decide().catch(() => {}); }}>{formatMessage("expressions.approval.decline")}</Button>
        : <p className="text-meta text-ink-muted" data-testid="expression-approval-not-decider">{formatMessage(decider.reasonKey)}</p>}
    </> : <><p role="status" className="text-body">{(remembered?.noteKey ? formatMessage(remembered.noteKey) : remembered?.note) ?? (card.summaryKey ? formatMessage(card.summaryKey) : card.summary) ?? formatMessage(status === "approved" ? "expressions.approval.saved" : status === "pending" ? "expressions.set.settledExpired" : "expressions.set.settledDone")}</p>{(localResult ?? result) && <ExpressionResultSend result={(localResult ?? result)!} channelId={card.channelId} />}</>}
    {error && <p role="alert" className="text-body text-danger">{formatMessage(error)}</p>}
  </section>;
}
