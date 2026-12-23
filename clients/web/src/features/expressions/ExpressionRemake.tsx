import { useId, useRef, useState, type FormEvent } from "react";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { fetchAgentRunDetail, fetchMessages } from "@momo/core/lib/api";
import { MAKE_NOTE_MAX, withMakeNote } from "@momo/core/features/expressions/make";
import { remakeSourceOf, triggerSeqOf, type RemakeSource } from "@momo/core/features/expressions/remake";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { seedComposerText } from "@/features/chat/draftStore";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { getCurrentSlot } from "@/lib/session";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { makeFailureKey, MakeStepError, resumeAttempt, runMakeAttempt, type MakeAttempt } from "./makeFlow";

// =============================================================================
// 승인 카드 · 실패 카드의 「다시 만들기」 (#8136). 한마디를 덧붙여 **같은 부탁을 새로** 보낸다(서버에 새 길은 없다: `makeFlow`).
//
// 부탁한 사람에게만 선다. 사진이 든 부탁은 사진을 다시 묶을 수 없어서, 부탁한 글을 입력창에 넣고 사진을 붙여 달라고 말한다.
// =============================================================================

export function ExpressionRemake({ workspaceId, channelId, runId, memberId, offline, onSent }: {
  workspaceId: string;
  channelId: string;
  runId: string;
  memberId: string;
  offline: boolean;
  /** 새 부탁이 나갔다. */
  onSent: () => void;
}) {
  const formatMessage = useFormatMessage();
  const { data: source } = useGuardedCachedQuery<RemakeSource | null>({
    queryKey: ["expression-remake", workspaceId, runId, memberId],
    staleTime: Infinity,
    queryFn: async () => {
      const run = await fetchAgentRunDetail(workspaceId, runId);
      const seq = triggerSeqOf(run);
      if (seq === null) return null;
      const page = await fetchMessages(workspaceId, channelId, { after: seq - 1, limit: 1 });
      return remakeSourceOf(run, page.messages[0], memberId);
    },
  });
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<{ key: PlainMessageKey; failed: boolean } | null>(null);
  const lock = useRef(false);
  const attempt = useRef<MakeAttempt | null>(null);
  const noteId = useId();
  if (!source) return null;
  const { agentId, body, words } = source;

  function start() {
    if (words) { setOpen(true); return; }
    const seeded = seedComposerText(workspaceId, channelId, body, undefined, getCurrentSlot());
    setLine({ key: seeded ? "expressions.remake.photo" : "expressions.approval.composerOccupied", failed: false });
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (lock.current || offline) return;
    lock.current = true; setBusy(true); setLine(null);
    attempt.current = resumeAttempt(attempt.current, { agentId, file: null, body: withMakeNote(body, note) });
    try {
      if (await runMakeAttempt(workspaceId, attempt.current, { step: () => {}, uploading: () => {}, cancelled: () => false }) !== "cancelled") onSent();
    } catch (cause) {
      setLine({ key: makeFailureKey(cause instanceof MakeStepError ? cause.step : "send", cause instanceof MakeStepError ? cause.cause : cause), failed: true });
    } finally { lock.current = false; setBusy(false); }
  }
  return <>
    {open
      ? <form className="order-last flex basis-full items-center gap-2" onSubmit={(event) => void send(event)} data-testid="expression-remake-form">
        <label htmlFor={noteId} className="sr-only">{formatMessage("expressions.remake.note")}</label>
        <Input id={noteId} autoFocus value={note} maxLength={MAKE_NOTE_MAX} disabled={busy} placeholder={formatMessage("expressions.remake.note")} onChange={(event) => setNote(event.target.value)} className="min-w-0 flex-1" />
        <Button type="submit" size="sm" variant="secondary" disabled={offline} busy={busy}>{formatMessage("expressions.remake.send")}</Button>
      </form>
      : <Button type="button" variant="secondary" size="sm" disabled={offline} onClick={start} data-testid="expression-remake">{formatMessage("expressions.remake.open")}</Button>}
    {line !== null && <p role={line.failed ? "alert" : "status"} className={`order-last basis-full break-keep text-meta ${line.failed ? "text-danger" : "text-ink-muted"}`}>{formatMessage(line.key)}</p>}
  </>;
}
