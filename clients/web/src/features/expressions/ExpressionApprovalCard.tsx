import koExpressions from "../../../../../packages/momo-core/src/i18n/catalogs/ko-KR/expressions.json";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { decideExpression, ExpressionDecisionError } from "./approvalDecision";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { expressionApprovalSummary, expressionDecider } from "@momo/core/features/expressions/cards";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { expressionResultMessage } from "@momo/core/features/expressions/message";
import type { ExpressionApproval, ExpressionChoice, ExpressionDraft, ExpressionLinkChoice, ExpressionResult } from "@momo/core/features/expressions/types";
import { newDecisionId } from "@momo/core/features/timeline/approvalDecision";
import type { AgentApprovalCard } from "@momo/core/features/timeline/agentCardModel";
import { getCurrentSlot } from "@/lib/session";
import { useSettledApproval } from "@/features/timeline/settledApprovals";
import { seedComposerText } from "@/features/chat/draftStore";
import { Button } from "@/design/ui/button";
import { ExpressionDraftCard, type ExpressionDecisionNote } from "./ExpressionDraftCard";
import { ExpressionSourceRow } from "./ExpressionSourceRow";
import { useExpressions } from "./context";

/** 「다시 만들기」는 카드가 설 때 받는다: 대화를 여는 첫 묶음에 들 까닭이 없다. 받는 동안과 못 받았을 때는 부탁을 되찾기 전처럼 자리가 없다. */
const ExpressionRemake = lazy(() => import("./ExpressionRemake").then(({ ExpressionRemake }) => ({ default: ExpressionRemake }), () => ({ default: () => null })));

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

export function ExpressionApprovalCard({ card, payload, result, run = null, directory }: {
  card: AgentApprovalCard;
  payload: ExpressionApproval | null;
  result: ExpressionResult | null;
  /** 이 카드를 세운 실행. 있으면 부탁한 사람에게 「다시 만들기」가 선다(#8136). */
  run?: { runId: string; failed: boolean } | null;
  /** 보는 사람의 역할을 읽는 명부(#5966). 없거나 아직 그 사람이 없으면 단추를 거두지 않는다 — 서버가 다시 묻는다. */
  directory?: Directory;
}) {
  const { store, offline, cache } = useExpressions();
  const formatMessage = useFormatMessage();
  const remembered = useSettledApproval(card.approvalId);
  const [drafts, setDrafts] = useState(payload?.candidates ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainMessageKey | null>(null);
  // 새 부탁을 보냈다. 앞 카드는 닫히고(`remade`) 이 자리에 그 사실 한 줄이 남는다.
  const [asked, setAsked] = useState(false);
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
  // 아무도 답하지 않은 채 기한이 지났다. 서버가 카드를 닫기 전에도(`pending`) 이 기기의 시계로 안다.
  const lapsed = !pending && (status === "expired" || status === "pending");
  // 결정할 수 있는 사람에게만 단추를 세운다(#5966, 시안 11 X5-나 · README §2.13 ⑤). 서버의 결정 문과 같은 규칙이고 단추를 거두기만 한다.
  const decider = store ? expressionDecider(directory ? memberFor(directory, store.memberId)?.role : undefined, cache.addPolicy) : { canDecide: true as const };
  async function decide(choice?: ExpressionChoice | ExpressionLinkChoice): Promise<ExpressionDecisionNote | void> {
    if (!store || !card.approvalId || !pending || lock.current || offline || (choice && !validScope)) return;
    const selected = drafts.find((draft) => draft.draftId === choice?.draftId);
    if (choice && selected?.subjectMemberId && selected.subjectMemberId !== store.memberId) throw new Error("subject");
    lock.current = true; setBusy(true); setError(null);
    // 줄은 이 카드에 하나만 선다(#5966). 어느 말인지는 `decideExpression`이 정한다.
    const pin = choice ? JSON.stringify(choice) : "reject";
    const key = keys.current.get(pin) ?? newDecisionId(); keys.current.set(pin, key);
    try {
      const outcome = await decideExpression(store, card.approvalId, key, choice);
      if (outcome.kind === "settled") { setLocalResult(outcome.result); return; }
      keys.current.delete(pin);
      if (outcome.link.kind === "busy") return "link_busy";
      const failed = outcome.link.code;
      setDrafts((items) => items.map((item): ExpressionDraft => item.draftId === choice?.draftId ? { ...item, state: "manual_upload_required", code: failed, media: null } : item));
      return "link_failed";
    } catch (cause) {
      if (cause instanceof ExpressionDecisionError) { if (cause.renew) keys.current.delete(pin); setError(cause.key); }
      throw cause;
    }
    finally { lock.current = false; setBusy(false); }
  }
  function remade() {
    setAsked(true);
    // 새 부탁이 먼저다: 보내지 못하면 온 그림을 잃지 않는다. 앞 카드를 닫지 못해도 새 부탁은 이미 갔고, 카드가 까닭을 말한다.
    if (pending) void decide().catch(() => {});
  }
  if (!store) return <p className="text-body">{formatMessage("expressions.approval.libraryUnavailable")}</p>;
  // 등록할 AI 그림이 있는 카드는 그림이 말한다: 그림 · 이름 · 할 일이 앞에 서고 나머지는 「자세히」에 접힌다(#8136).
  const drawn = (draft: ExpressionDraft) => draft.origin.kind === "generated" && draft.state === "ready";
  const sole = pending && validScope && drafts.length === 1 && drawn(drafts[0]);
  const remake = run && card.channelId && !asked && (pending ? decider.canDecide : run.failed || lapsed)
    ? <Suspense fallback={null}><ExpressionRemake workspaceId={store.workspaceId} channelId={card.channelId} runId={run.runId} memberId={store.memberId} offline={offline} onSent={remade} /></Suspense>
    : null;
  const decline = <Button type="button" size="sm" variant="secondary" disabled={busy || offline} onClick={() => { void decide().catch(() => {}); }}>{formatMessage("expressions.approval.decline")}</Button>;
  const facts = head && (head.countLabelRef !== null || head.sources.length > 0) && <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-meta text-ink-muted" data-testid="expression-approval-head">
    {head.countLabelRef !== null && <span data-numeric data-testid="expression-approval-count">{formatMessage(head.countLabelRef.key, head.countLabelRef.values)}</span>}
    {head.sources.map((line) => <ExpressionSourceRow key={line.attachmentId ?? "none"} line={line} workspaceId={store.workspaceId} channelId={card.channelId} offline={offline} />)}
  </div>;
  return <section className="rounded-lg border border-line bg-surface p-3" aria-label={formatMessage("expressions.approval.label")} data-testid="expression-approval">
    {!sole && <p className="text-body font-semibold">{card.summaryKey && card.title === koExpressions["expressions.failure.title"] ? formatMessage("expressions.failure.title") : card.title}</p>}
    {(!payload || !validScope) && pending && <p role="alert" className="text-body">{formatMessage("expressions.approval.unreadable")}</p>}
    {pending ? <>
      {!sole && <p className="text-meta text-ink-muted">{formatMessage("expressions.approval.pickOne")}</p>}
      {!sole && facts}
      {validScope && drafts.map((draft: ExpressionDraft) => <ExpressionDraftCard key={draft.draftId} draft={draft} busy={busy || (!!draft.subjectMemberId && draft.subjectMemberId !== store.memberId)} onReplace={(next) => setDrafts((items) => items.map((item) => item.draftId === next.draftId ? next : item))} onApprove={decide} decidable={decider.canDecide} failureSpokenAbove siteOnlySource
        {...(drawn(draft) ? { compact: sole ? { actions: remake, more: <>{facts}{decider.canDecide && <div>{decline}</div>}</> } : {} } : {})} />)}
      {drafts.some((draft) => draft.subjectMemberId && draft.subjectMemberId !== store.memberId) && <p className="text-meta text-ink-muted">{formatMessage("expressions.set.faceOnly")}</p>}
      {decider.canDecide
        ? !sole && <div className="flex flex-wrap items-center gap-2">{decline}{remake}</div>
        : <p className="text-meta text-ink-muted" data-testid="expression-approval-not-decider">{formatMessage(decider.reasonKey)}</p>}
    </> : <>{!asked && <p role="status" className="text-body">{lapsed ? formatMessage("expressions.card.lapsed") : (remembered?.noteKey ? formatMessage(remembered.noteKey) : remembered?.note) ?? (card.summaryKey ? formatMessage(card.summaryKey) : card.summary) ?? formatMessage(status === "approved" ? "expressions.approval.saved" : "expressions.set.settledDone")}</p>}{(localResult ?? result) && <ExpressionResultSend result={(localResult ?? result)!} channelId={card.channelId} />}
      {remake && <div className="mt-2 flex flex-wrap items-center gap-2">{remake}</div>}</>}
    {asked && <p role="status" className="text-meta text-ink-muted">{formatMessage("expressions.remake.sent")}</p>}
    {error && <p role="alert" className="text-body text-danger">{formatMessage(error)}</p>}
  </section>;
}
