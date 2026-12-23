import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { fetchAgentRunSummaries, fetchMessages } from "@momo/core/lib/api";
import { expressionChoice } from "@momo/core/features/expressions/cards";
import { LEGACY_EXPRESSION_KIND, recommendedKindForDraft } from "@momo/core/features/expressions/kind";
import { readMakeResult, type MakeResult } from "@momo/core/features/expressions/makeResult";
import { newDecisionId } from "@momo/core/features/timeline/approvalDecision";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { useSettledApproval } from "@/features/timeline/settledApprovals";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { decideExpression, ExpressionDecisionError } from "./approvalDecision";
import { useExpressions } from "./context";
import { ExpressionImage } from "./ExpressionImage";
import { makeFailureKey, MakeStepError, resumeAttempt, runMakeAttempt, type MakeAttempt } from "./makeFlow";
import { setMakeAsk, useMakeAsk, type MakeAsk } from "./makeAsks";

// =============================================================================
// 부탁한 이모티콘이 입력창 위로 돌아오는 줄 (#8136, 시안 「없을 때」).
//
// 부탁은 에이전트와의 1:1 대화로 갔고, 승인 카드도 그 대화에 그대로 선다. 이 줄은 **같은 결정**을 부탁한 자리에 한 번 더 보인다
// (`decideExpression` 하나를 같이 부른다). 무엇이 일어났는지는 코어 `readMakeResult`가 실행과 카드에서 읽는다: 오래 걸린다고 실패라고
// 말하지 않고, 글로만 답했으면 그렇다고 말한다.
//
// 새로 읽는 때: 그 대화에 메시지가 올 때(구독은 승인 배지와 나눠 쓴다), 그리고 그물로 10초마다. 결과가 서면 멈춘다.
// =============================================================================

const POLL_MS = 10_000;
/** 부탁 뒤에 온 것만 읽는다. 실행도 같은 수만큼 본다: 그 사이 다른 사람의 부탁이 쌓여도 이 부탁의 실행이 목록에서 밀려나지 않는다. */
const PAGE = 50;
/** 한 결과의 한 줄. 문장은 자기가 쓰는 값만 받는다(남는 값을 넘기면 사전이 문장을 내지 않는다). */
function lineOf(formatMessage: ReturnType<typeof useFormatMessage>, result: Exclude<MakeResult, { kind: "ready" | "settled" }>, { name, agentName }: MakeAsk): string {
  switch (result.kind) {
    case "sent": return formatMessage("expressions.ask.sent", { name });
    case "waiting": return formatMessage("expressions.ask.waiting", { name });
    case "making": return formatMessage("expressions.ask.making", { name });
    case "arrived": return formatMessage("expressions.ask.arrived", { name });
    case "answered": return formatMessage("expressions.ask.answered", { agent: agentName });
    case "failed": return result.reasonKey === null ? formatMessage("expressions.ask.ended", { name }) : formatMessage(result.reasonKey);
  }
}
/** 아직 바뀔 수 있는가. 까닭 없이 끝난 실행은 서버가 한 번 더 해 볼 수 있어서 계속 본다. */
const isOpen = (result: MakeResult | undefined): boolean =>
  result === undefined || result.kind === "sent" || result.kind === "waiting" || result.kind === "making" || (result.kind === "failed" && result.reasonKey === null);

export function ComposerMakeAsk({ scope, onRegistered, onDismiss }: {
  scope: string;
  /** 보관함에 들어갔다. 입력창이 방금 친 글을 다시 읽어 그 그림을 띄운다. */
  onRegistered: () => void;
  /** 줄이 사라졌다. 초점을 입력칸으로 돌린다. */
  onDismiss: () => void;
}) {
  const ask = useMakeAsk(scope);
  return ask === null ? null : <AskRow key={ask.messageId} ask={ask} again={(next) => setMakeAsk(scope, next)} close={() => { setMakeAsk(scope, null); onDismiss(); }} onRegistered={onRegistered} />;
}

/** 그 대화를 더는 읽을 수 없으면(401 · 403 · 404) null 이다: 받아 둔 그림도 함께 걷힌다. 지나가는 실패에는 받아 둔 것이 남는다. */
function useMakeResult(ask: MakeAsk): MakeResult | null {
  const { workspaceId, realtime } = useSession();
  const client = useQueryClient();
  const key = ["expression-make-ask", workspaceId, ask.messageId];
  const { data, denied } = useGuardedCachedQuery<MakeResult>({
    queryKey: key,
    keepPrevious: true,
    queryFn: async () => {
      const [runs, page] = await Promise.all([
        fetchAgentRunSummaries(workspaceId, ask.agentId, undefined, PAGE),
        fetchMessages(workspaceId, ask.channelId, { after: ask.seq, limit: PAGE }),
      ]);
      return readMakeResult(ask, runs.runs, page.messages);
    },
    refetchInterval: (query) => (isOpen(query.state.data) ? POLL_MS : false),
  });
  useEffect(() => {
    if (!realtime) return undefined;
    const refresh = () => void client.invalidateQueries({ queryKey: ["expression-make-ask", workspaceId, ask.messageId] });
    return realtime.subscribeChannel(workspaceId, ask.channelId, { onSubscribed: refresh, onMessage: refresh });
  }, [realtime, client, workspaceId, ask.channelId, ask.messageId]);
  return denied ? null : data ?? { kind: "sent" };
}

function AskRow({ ask, again, close, onRegistered }: { ask: MakeAsk; again: (next: MakeAsk) => void; close: () => void; onRegistered: () => void }) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const result = useMakeResult(ask);
  // 대화의 카드에서 먼저 정했거나 그 대화를 더는 볼 수 없으면 이 줄은 할 일이 없다.
  const over = result === null || result.kind === "settled";
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => { if (over) closeRef.current(); }, [over]);
  if (result === null || result.kind === "settled") return null;
  return <div role="group" aria-label={formatMessage("expressions.ask.label")} className="attachment-tray" data-testid="composer-make-ask" data-state={result.kind}>
    <div className="mb-2 flex max-w-full flex-col gap-2 rounded-md border border-line bg-surface px-3 py-2">
      {result.kind === "ready"
        ? <ReadyAsk result={result} onRegistered={onRegistered} close={close} />
        : result.kind === "failed" ? <FailedAsk line={lineOf(formatMessage, result, ask)} ask={ask} again={again} close={close} />
        : <div className="flex items-center gap-3">
          <p role="status" className="min-w-0 flex-1 break-keep text-body text-ink">{lineOf(formatMessage, result, ask)}</p>
          {result.kind !== "making" && <Button type="button" size="sm" variant="secondary" onClick={() => navigate(`/c/${ask.channelId}`)}>{formatMessage("expressions.ask.open")}</Button>}
          <CloseAsk onClick={close} />
        </div>}
    </div>
  </div>;
}

/** 실패한 까닭과 할 일 하나. 같은 글을 **새 부탁으로** 다시 보내고, 보낸 뒤에는 이 자리가 새 부탁의 줄이 된다. */
function FailedAsk({ line, ask, again, close }: { line: string; ask: MakeAsk; again: (next: MakeAsk) => void; close: () => void }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const { offline } = useExpressions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainMessageKey | null>(null);
  const lock = useRef(false);
  // 보내기가 끊기면 같은 시도를 잇는다(같은 clientMsgId). 새 부탁이 서면 이 줄이 새로 만들어져 시도도 새로 시작한다.
  const attempt = useRef<MakeAttempt | null>(null);
  async function retry() {
    if (lock.current || offline) return;
    lock.current = true; setBusy(true); setError(null);
    attempt.current = resumeAttempt(attempt.current, { agentId: ask.agentId, file: null, body: ask.body });
    try {
      const outcome = await runMakeAttempt(workspaceId, attempt.current, { step: () => {}, uploading: () => {}, cancelled: () => false });
      if (outcome !== "cancelled") again({ ...ask, messageId: outcome.message.id, seq: outcome.message.seq, channelId: outcome.channel.id });
    } catch (cause) {
      setError(makeFailureKey(cause instanceof MakeStepError ? cause.step : "send", cause instanceof MakeStepError ? cause.cause : cause));
    } finally { lock.current = false; setBusy(false); }
  }
  return <div className="flex items-center gap-3">
    <p role={error === null ? "status" : "alert"} className="min-w-0 flex-1 break-keep text-body text-ink">{error === null ? line : formatMessage(error)}</p>
    <Button type="button" size="sm" variant="secondary" disabled={offline} busy={busy} onClick={() => void retry()}>{formatMessage("expressions.ask.retry")}</Button>
    <CloseAsk onClick={close} />
  </div>;
}

function CloseAsk({ onClick }: { onClick: () => void }): ReactNode {
  const formatMessage = useFormatMessage();
  return <IconButton size="sm" label={formatMessage("expressions.ask.dismiss")} className="tap-target text-ink-muted hover:text-ink" onClick={onClick} data-testid="composer-make-ask-close"><X className="size-4" aria-hidden="true" /></IconButton>;
}

function ReadyAsk({ result: { approvalId, draft }, onRegistered, close }: { result: Extract<MakeResult, { kind: "ready" }>; onRegistered: () => void; close: () => void }) {
  const formatMessage = useFormatMessage();
  const { store, offline } = useExpressions();
  const remembered = useSettledApproval(approvalId);
  // 승인 카드와 같은 두 문이다(ADR-0218 D6): 저장될 그림을 본 뒤에, 등록해도 되는 그림이라고 확인해야 단추가 열린다.
  const [viewed, setViewed] = useState(false);
  const [rights, setRights] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainMessageKey | null>(null);
  const lock = useRef(false);
  const decisionId = useRef<string | null>(null);
  const done = remembered !== null;
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => { if (done && !lock.current) closeRef.current(); }, [done]);
  async function register() {
    const base = expressionChoice(draft, Date.now());
    if (!store || lock.current || offline || !viewed || !rights) return;
    if (base === null) { setError("expressions.set.settledExpired"); return; }
    lock.current = true; setBusy(true); setError(null);
    decisionId.current ??= newDecisionId();
    try {
      await decideExpression(store, approvalId, decisionId.current, { ...base, kind: recommendedKindForDraft(draft) ?? LEGACY_EXPRESSION_KIND });
      close();
      onRegistered();
    } catch (cause) {
      if (cause instanceof ExpressionDecisionError) { if (cause.renew) decisionId.current = null; setError(cause.key); }
    } finally { lock.current = false; setBusy(false); }
  }
  // 두 줄이다: 무엇인지(그림 · 이름 · 꼬리표)와 할 일(확인 · 등록). 좁은 스레드 패널에서도 글이 잘게 꺾이지 않는다.
  return <>
    <div className="expression-preview-card flex items-center gap-3">
    <ExpressionImage item={draft} size="large" onReady={() => setViewed(true)} />
    <div className="flex min-w-0 flex-1 flex-col">
      <p className="truncate text-body font-semibold text-ink">{draft.displayName}</p>
      <p className="truncate text-meta text-ink-muted">{draft.tags.join(" · ")}</p>
      <p className="break-keep text-meta text-ink-muted">{formatMessage("expressions.ask.facts")}</p>
    </div>
    <CloseAsk onClick={close} />
    </div>
    {error !== null && <p role="alert" className="break-keep text-meta text-danger">{formatMessage(error)}</p>}
    <div className="flex items-center justify-between gap-3">
      <label className="flex items-center gap-2 break-keep text-meta text-ink active:bg-surface-pressed"><input type="checkbox" checked={rights} disabled={busy} onChange={(event) => setRights(event.target.checked)} className="accent-ink focus-visible:focus-ring" />{formatMessage("expressions.ask.rights")}</label>
      <Button type="button" size="sm" disabled={offline || !viewed || !rights} busy={busy} onClick={() => void register()}>{formatMessage(busy ? "expressions.draft.approving" : "expressions.ask.register")}</Button>
    </div>
  </>;
}
