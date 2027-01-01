import { ShieldQuestion } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AskHistory, RecordLine } from "./InboxRoute";
import { Link } from "react-router-dom";
import type { MailboxEntry } from "@momo/core/features/inbox/mailbox";
import { seatWords, type HostedSeatInboxRow } from "@momo/core/features/inbox/serverInbox";
import { askDecisionMode } from "@momo/core/features/timeline/requestBundle";
import type { DecisionOutcome } from "@momo/core/features/timeline/approvalDecision";
import { uuidEq } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { ListRow } from "@/design/ui/list-row";
import { useMovedGuard } from "@/features/common/arrivalGuard";
import { Avatar } from "@/features/timeline/MessageRow";
import { AskValues } from "@/features/timeline/RequestBundleCard";
import { settledApprovalFor, useSettledApprovalsVersion } from "@/features/timeline/settledApprovals";
import { useHidden } from "@/features/moderation/hiddenContext";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { inboxTargetPath, watchForMessage } from "./anchor";
import { approvalRowControl } from "./approvalsPanel";
import { InboxApprovalActions } from "./InboxApprovalActions";

export function InboxAskStack({ entries, seats, records, active, directory, viewer, offline, select, close, onDecided }: {
  entries: MailboxEntry[];
  seats?: readonly HostedSeatInboxRow[];
  records: AskHistory;
  active: string | undefined;
  directory: Directory;
  viewer: string;
  offline: boolean;
  select: (entry: MailboxEntry) => void;
  close: () => void;
  onDecided: (outcome: DecisionOutcome, id: string) => void;
}) {
  const t = useFormatMessage();
  const { blocks } = useHidden();
  const [picked, pick] = useState<string>();
  const list = useRef<HTMLUListElement>(null);
  const guard = useMovedGuard(list);
  useSettledApprovalsVersion();
  const { history, visit } = records;
  const pending = entries.filter(entry => !history.some(line => line.key === entry.key) && !settledApprovalFor(entry.task?.approvalId));
  const front = pending.find(row => row.key === active) ?? pending.find(row => row.key === picked) ?? pending[0];
  const rows: (MailboxEntry | RecordLine)[] = [...pending];
  for (const line of history.filter(row => visit.has(row.key)).sort((a, b) => a.position - b.position)) rows.splice(line.position, 0, line);
  const done = history.filter(row => !visit.has(row.key));
  // 초점을 든 물음이 목록에서 빠지면(다른 사람이 정했거나 때가 지남) 지금 펼친 물음이 이어받는다. 내가 정한 것은 결과 줄이,
  // 옆에 열어 둔 것은 인박스가 맡는다. 다른 곳에 있는 초점은 뺏지 않는다.
  const held = useRef<string>();
  useEffect(() => {
    const key = held.current;
    if (key === undefined || key === active || rows.some(row => row.key === key)) return;
    held.current = undefined;
    if (document.activeElement === document.body) list.current?.querySelector<HTMLElement>('[aria-expanded="true"]')?.focus();
  });
  const record = (row: RecordLine) => (
    <li key={row.key} className="flex min-w-0 items-center gap-2 rounded-lg px-3 py-3 text-label text-ink focus-visible:focus-ring" data-testid="ask-record" data-record-key={row.key} tabIndex={-1}>
      <span className="min-w-0 break-words">{row.text}</span>
      {row.time && <span className="text-meta text-ink-muted" data-numeric>{row.time}</span>}
    </li>
  );
  return (
    <section className="min-w-0 p-2">
      <ul ref={list} {...guard} className="divide-y divide-line" data-testid="ask-stack" onFocusCapture={event => {
        held.current = event.target.closest("li")?.querySelector<HTMLElement>("[data-entry-key]")?.dataset.entryKey ??
          event.target.closest<HTMLElement>("[data-entry-key]")?.dataset.entryKey;
      }} onBlurCapture={event => {
        if (event.target.isConnected && !event.currentTarget.contains(event.relatedTarget)) held.current = undefined;
      }} onKeyDown={event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-mailbox-row]"));
        const index = buttons.indexOf(document.activeElement as HTMLElement);
        if (index < 0) return;
        event.preventDefault();
        buttons[(index + buttons.length + (event.key === "ArrowDown" ? 1 : -1)) % buttons.length]?.focus();
      }}>
        {rows.map(row => {
          if ("text" in row) return record(row);
          const seat = seats?.find(item => row.key === `seat:${item.seatRequestId}`);
          const words = seat && !row.hidden ? seatWords(seat, t) : undefined;
          const task = row.hidden || row.task?.hidden ? undefined : row.task;
          const control = task && approvalRowControl(task, { viewerId: viewer, offline });
          const question = words?.asks ?? task?.agentCall?.question ??
            (task?.approvalAction ? t("timeline.requestBundle.ask", { action: task.approvalAction }) : row.preview);
          // 승인은 차단해도 그대로다. 부탁한 사람의 이름만 뺀다(ADR-0241 D6).
          const asker = task?.onBehalfOf;
          const requester = blocks.some((one) => uuidEq(one.memberId, asker)) ? null : memberFor(directory, asker);
          const request = requester && (requester.id.toLowerCase() === viewer.toLowerCase()
            ? t("timeline.origin.requesterSelf") : t("timeline.origin.requester", { name: requester.displayName }));
          const source = [row.actor, request, row.channelLabel].filter(Boolean).join(" · ");
          const state = [t("inbox.feedOutcome.approval"), row.timeLabel, task?.note].filter(Boolean).join(" · ");
          const face = <Avatar member={memberFor(directory, row.actorMemberId)} />;
          const common = { "data-mailbox-row": "", "data-entry-key": row.key, "data-testid": "mailbox-row" };
          if (row !== front) return (
            <ListRow key={row.key} {...common} leading={face} title={<span className="truncate">{question}</span>}
              subtitle={[source, state].join(" · ")} aria-expanded={false} onClick={event => {
                const button = event.currentTarget;
                close();
                pick(row.key);
                requestAnimationFrame(() => {
                  if (!button.isConnected && document.activeElement === document.body) list.current?.querySelector<HTMLElement>('[aria-expanded="true"]')?.focus();
                });
              }} />
          );
          const value = words?.read ?? task?.agentCall?.scope ?? task?.detail;
          const opened = active === row.key;
          return (
            <li key={row.key} className="flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-surface p-3 break-words" data-testid="ask-card">
              <Button {...common} variant="ghost" aria-expanded="true" aria-current={opened || undefined}
                className="h-auto w-fit max-w-full justify-start gap-2 whitespace-normal rounded-lg p-0 text-left" onClick={() => select(row)}>
                <span className="shrink-0">{face}</span>
                <span className="min-w-0">
                  <span className="block text-meta text-ink-muted">{source}</span>
                  <span className="block break-keep break-words text-body font-semibold">{question}</span>
                </span>
              </Button>
              {value && <AskValues muted summary={value}>
                <div className="px-3 pb-2 text-meta text-ink-muted">
                  {words ? [words.agent, words.callers, words.risk].filter(Boolean).join(" · ") :
                    [row.channelLabel, task?.managedBy && t("inbox.task.managedBy", { name: task.managedBy })].filter(Boolean).join(" · ")}
                </div>
              </AskValues>}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <span className="mr-auto flex flex-wrap items-center gap-1 text-meta text-ink-muted">
                  <span className="inline-flex items-center gap-1 text-warn"><ShieldQuestion aria-hidden="true" className="size-4" />{t("inbox.feedOutcome.approval")}</span>
                  {row.timeLabel}
                  {task?.note && <span className="text-warn">{task.note}</span>}</span>
                {control?.kind === "open" ? (
                  <Button asChild size="sm" className="tap-target">
                    <Link to={inboxTargetPath(row)} onClick={() => { if (row.seq !== undefined) watchForMessage(row.seq); }}>
                      {t("timeline.requestBundle.openDecision")}
                    </Link>
                  </Button>
                ) : !opened && control?.kind === "decide" && task && askDecisionMode(task.decisionMode, task.reversible) === "inline" ? (
                  <InboxApprovalActions approvalId={control.approvalId} execution={task.execution}
                    lead="" decisionLabel={question} className="decision-pills min-w-0 p-0"
                    onSettled={outcome => {
                      onDecided(outcome, control.approvalId);
                      requestAnimationFrame(() => {
                        if (document.activeElement !== document.body) return;
                        Array.from(list.current?.querySelectorAll<HTMLElement>("[data-record-key]") ?? [])
                          .find(node => node.dataset.recordKey === row.key)?.focus();
                      });
                    }} />
                ) : !opened && (control?.kind === "decide" || (words && !offline)) ? (
                  <Button size="sm" className="tap-target" data-decision="open" onClick={() => select(row)}>
                    {t("timeline.requestBundle.openDecision")}
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {done.length > 0 && <>
        <h3 className="px-3 pt-3 text-label font-semibold">{t("inbox.section.doneTodo")}</h3>
        <ul>{done.map(record)}</ul>
      </>}
    </section>
  );
}
