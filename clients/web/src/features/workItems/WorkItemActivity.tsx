import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronDown, ChevronUp, CircleAlert } from "lucide-react";
import { Link } from "react-router-dom";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { useApprovalBlockedLine } from "@/features/common/blockedLines";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { InboxApprovalActions } from "@/features/inbox/InboxApprovalActions";
import { inboxTargetPath } from "@/features/inbox/anchor";
import { approvalRowControl, settledStatusLine } from "@/features/inbox/approvalsPanel";
import { useNeedsAction } from "@/features/inbox/useInbox";
import { useWorkDecisions } from "@/features/inbox/useNeedsMe";
import { useSettledApproval } from "@/features/timeline/settledApprovals";
import { useLocaleService } from "@/i18n/useLocaleService";
import { ledgerRows } from "@momo/core/features/agents/runLedger";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { approvalWaitingLine } from "@momo/core/features/timeline/requestBundle";
import { listWorkItemEvents, postWorkItemNote, workItemQueryKeys } from "@momo/core/features/workItems/api";
import type { WorkItemEvent } from "@momo/core/features/workItems/model";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n";
import type { MessageKey } from "@momo/core/i18n/generated/messages";
import { uuidEq, type AgentRunLedgerEvent } from "@momo/core/lib/api";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import {
  activityCount, activityLines, eventTagKey, eventText, joinEventPages, readShowIntermediate, rememberShowIntermediate,
} from "./workItemActivityModel";

// Reading this as: 업무 상세 아래 활동 한 줄기(시안 W8) for internal team users on web+Tauri, density 7/10, motion 0/10.
// 서버가 두 원장을 시간순으로 합친 `GET …/events`를 커서 그대로 잇는다. 에이전트가 쓴 글은 믿지 않는 일반 텍스트(D3).

const DAY = { month: "long", day: "numeric" } as const;
const josa = (name: string) => (takesFinalForm(name) ? "final" : "other");

export function WorkItemActivity({ workspaceId, number, homeChannelId, directory, nameOf, cards = null }: {
  workspaceId: string; number: number; homeChannelId: string | null; directory: Directory; nameOf: (memberId: string) => string;
  /** 활동 끝, 남길 말 위에 서는 카드 자리(허락 · 계획 초안, `WorkItemPlanCards`). */
  cards?: ReactNode;
}) {
  const { formatMessage, formatDate } = useLocaleService();
  const key = workItemQueryKeys.events(workspaceId, number);
  const query = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam }) => listWorkItemEvents(workspaceId, number, { cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  // 쪽 넘김: 서버 커서가 끝날 때까지 다음 쪽을 잇는다. 프레임이 무효화하면 같은 커서 사슬로 다시 읽어 새 줄이 끝에 붙는다.
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  useWorkItemFrames(workspaceId, homeChannelId, number);
  const [show, setShow] = useState(() => readShowIntermediate(workspaceId, number));
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const events = joinEventPages(query.data?.pages);
  const toggleShow = () => {
    rememberShowIntermediate(workspaceId, number, !show);
    setShow(!show);
  };
  const day = (ms: number) => formatDate(ms, DAY);
  const row = (event: WorkItemEvent, rowKey: string) => <EventRow key={rowKey} event={event} directory={directory} nameOf={nameOf} day={day} />;
  return (
    <section className="mt-6 min-w-0" aria-labelledby="work-item-activity-title" data-testid="work-item-activity">
      <div className="mb-2 flex items-center gap-2 text-label">
        <h2 id="work-item-activity-title" className="font-semibold text-ink">{formatMessage("workItems.section.activity")}</h2>
        <span className="text-ink-muted" data-numeric="">{activityCount(events)}</span>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" aria-pressed={show} onClick={toggleShow} data-testid="work-item-show-intermediate">
          {formatMessage("workItems.log.showIntermediate")}
        </Button>
      </div>
      {query.isPending && <Skeleton ready={false} rows={3} />}
      {isError && events.length === 0 && (
        <InlineBanner message={formatMessage("workItems.error.load")} actionLabel={formatMessage("workItems.error.retry")}
          onAction={() => void query.refetch()} actionBusy={query.isFetching} testId="work-item-activity-failed" />
      )}
      <ol className="flex flex-col gap-1">
        {activityLines(events, show).map((line) => {
          if (line.kind === "event") {
            return line.approvalId === null ? row(line.event, line.key) : (
              <li key={line.key}><ApprovalCard event={line.event} approvalId={line.approvalId} nameOf={nameOf} queryKey={key} /></li>
            );
          }
          const open = opened.has(line.key);
          const flip = () => setOpened((prev) => { const next = new Set(prev); if (open) next.delete(line.key); else next.add(line.key); return next; });
          return [
            <li key={line.key}>
              {/* 시안 W8: 테두리 있는 전폭 줄, 화살표는 줄 오른쪽 끝(펼치면 위). 전폭 줄이라 눌림은 채움만(B4-3). */}
              <button type="button" aria-expanded={open} onClick={flip} data-testid="work-item-fold"
                className="flex w-full items-center justify-between gap-2 rounded-md border border-line px-3 py-1.5 text-left text-label text-ink-muted hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring">
                <span className="min-w-0 truncate">{formatMessage("workItems.log.expandIntermediate", { count: line.events.length })}</span>
                {open ? <ChevronUp className="size-4 shrink-0" aria-hidden="true" /> : <ChevronDown className="size-4 shrink-0" aria-hidden="true" />}
              </button>
            </li>,
            ...(open ? line.events.map((e, i) => row(e, line.keys[i]!)) : []),
          ];
        })}
      </ol>
      {query.isFetchNextPageError && (
        // 다음 쪽을 받지 못하면 받은 줄은 그대로 두고, 빠진 자리를 알리고 그 쪽부터 다시 받는다(조용히 잘리지 않게).
        <InlineBanner className="mt-2" message={formatMessage("workItems.error.load")} actionLabel={formatMessage("workItems.error.retry")}
          onAction={() => void fetchNextPage()} actionBusy={isFetchingNextPage} testId="work-item-activity-more-failed" />
      )}
      {cards}
      <NoteForm workspaceId={workspaceId} number={number} queryKey={key} label="workItems.log.leaveNote" testId="work-item-note" />
    </section>
  );
}

/**
 * 다시 잇기 때는 놓친 줄이 있을 수 있어 한 번 다시 읽는다(첫 구독은 이미 읽는 중이라 건너뛴다). 얇은 `work_item.event` 프레임은
 * 이 base의 실시간 층이 넘겨 주지 않는다 — 넘겨 주는 길(`onWorkItem`)이 서면 `workItemFrameInvalidation`으로 이 열쇠를 무효화한다.
 */
function useWorkItemFrames(workspaceId: string, channelId: string | null, number: number) {
  const { realtime } = useSession();
  const client = useQueryClient();
  const first = useRef(true);
  useEffect(() => {
    if (!realtime || channelId === null || channelId === "") return;
    return realtime.subscribeChannel(workspaceId, channelId, {
      onSubscribed: () => {
        if (first.current) first.current = false;
        else void client.invalidateQueries({ queryKey: workItemQueryKeys.events(workspaceId, number) });
      },
      onMessage: () => undefined,
    });
  }, [realtime, workspaceId, channelId, number, client]);
}

/** 글 없는 run 원장 줄: 작업 기록 칸(`ledgerRows`)과 같은 낱말. */
function runLine(runKind: string, createdAtMs: number, formatMessage: ReturnType<typeof useLocaleService>["formatMessage"]): string {
  return ledgerRows([{ ordinal: 1, kind: runKind as AgentRunLedgerEvent["kind"], createdAtMs }], formatMessage)[0]?.text ?? "";
}

function Tag({ tagKey }: { tagKey: MessageKey | null }) {
  const { formatMessage } = useLocaleService();
  if (tagKey === null) return null;
  const label = formatMessage(tagKey as PlainMessageKey);
  // 「에이전트 보고」만 옅은 칩, 「GitHub 기준」은 흐린 글자(상세 ①과 같은 위계).
  return tagKey === "workItems.origin.agentReport"
    ? <span className="ml-1 inline-flex rounded-sm bg-agent-soft px-1.5 text-meta font-semibold text-agent" data-testid="work-item-tag">{label}</span>
    : <span className="ml-1 text-meta text-ink-muted" data-testid="work-item-tag">{label}</span>;
}

function EventRow({ event, directory, nameOf, day }: {
  event: WorkItemEvent; directory: Directory; nameOf: (memberId: string) => string; day: (ms: number) => string;
}) {
  const { formatMessage } = useLocaleService();
  const text = eventText(event);
  if (text === null) return null;
  const human = event.kind === "prompt" && event.actorMemberId !== null;
  const words = text.kind === "body" ? text.body
    : text.kind === "took" ? formatMessage("workItems.log.agentTook", { agent: nameOf(text.agentId), josa: josa(nameOf(text.agentId)) })
      : text.kind === "finished" ? formatMessage("workItems.log.runFinished", { agent: nameOf(text.agentId), result: text.result })
        : runLine(text.runKind, event.createdAtMs, formatMessage);
  return (
    <li className="flex min-w-0 items-start gap-2 px-2 py-1 text-label" data-testid="work-item-event" data-kind={event.kind}>
      {event.kind === "error" ? <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
        : event.actorMemberId !== null ? <MemberAvatar member={memberFor(directory, event.actorMemberId)} size="sm" /> : null}
      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-ink">
        {human && <span className="mr-1 font-semibold">{nameOf(event.actorMemberId!)}</span>}
        {words}
        <Tag tagKey={eventTagKey(event)} />
      </p>
      <time className="shrink-0 text-meta text-ink-muted">{day(event.createdAtMs)}</time>
    </li>
  );
}

/**
 * 승인 카드(D4): 대화 · 받은함 · 「작업」과 같은 결정 부품 · 같은 결정 라우트. 단추는 받은함과 같은 판정이 「내 결정」이라 한
 * 승인에만 서고, 다른 사람에게는 대기 줄 한 줄(원장이 그 승인을 아직 대기로 들고 있을 때만 — 지어내지 않는다).
 */
function ApprovalCard({ event, approvalId, nameOf, queryKey }: {
  event: WorkItemEvent; approvalId: string; nameOf: (memberId: string) => string; queryKey: readonly unknown[];
}) {
  const { formatMessage } = useLocaleService();
  const client = useQueryClient();
  const decisions = useWorkDecisions();
  const ledger = useNeedsAction(isSurfaceProvided("approvals"));
  const receipt = useSettledApproval(approvalId);
  const mine = event.runId === null ? null : decisions.byRun.get(event.runId.toLowerCase()) ?? null;
  const decide = mine !== null && uuidEq(mine.approvalId, approvalId) ? mine : null;
  const pending = ledger.items.some((item) => item.approvalId !== undefined && uuidEq(item.approvalId, approvalId));
  const agent = event.actorMemberId === null ? "" : nameOf(event.actorMemberId);
  const settled = receipt === null ? null : settledStatusLine(receipt.status, formatMessage);
  const offline = useOffline();
  const blockedLine = useApprovalBlockedLine();
  // 단추를 세울지는 받은함 · 「작업」과 같은 한 판정(`approvalRowControl`): 여기서 결정 · 카드를 열어 결정 · 끊김.
  const control = decide === null ? null : approvalRowControl(decide.item, { offline, settled: settled !== null });
  return (
    <div className="rounded-md border border-line bg-surface px-3 py-2 text-label" data-testid="work-item-approval">
      <p className="font-semibold text-ink">{formatMessage("workItems.card.approvalAsk", { agent, josa: josa(agent) })}</p>
      {event.body && <p className="mt-1 whitespace-pre-wrap break-words text-ink">{event.body}</p>}
      {settled !== null ? <p className="mt-2 text-ink-muted">{settled}</p>
        : decide !== null && control?.kind === "decide" ? (
          <InboxApprovalActions approvalId={approvalId} execution={decide.item.execution} lead="" className="pt-2"
            testIdPrefix="work-item-approval" onSettled={() => void client.invalidateQueries({ queryKey })} />
        ) : decide !== null && control?.kind === "open" ? (
          <Button asChild size="sm" variant="secondary" className="mt-2">
            <Link to={inboxTargetPath(decide.item)} data-testid="work-item-approval-open">{formatMessage("inbox.approval.open")}</Link>
          </Button>
        ) : control?.kind === "offline" ? <p className="mt-2 text-warn" data-testid="work-item-approval-blocked">{blockedLine}</p>
        : decide === null && pending && decisions.ledgerKnown ? (
          <p className="mt-2 text-ink-muted" data-testid="work-item-approval-waiting">{approvalWaitingLine(formatMessage)}</p>
        ) : null}
    </div>
  );
}

/** 「이 업무에 남길 말」 · 계획 「고치기」의 말: 사람의 말(`prompt`) 줄로만 남는다 — 새 알림 사유를 만들지 않는다. */
export function NoteForm({ workspaceId, number, queryKey, label, testId, autoFocus = false }: {
  workspaceId: string; number: number; queryKey: readonly unknown[]; label: PlainMessageKey; testId: string; autoFocus?: boolean;
}) {
  const { formatMessage } = useLocaleService();
  const client = useQueryClient();
  const offline = useOffline();
  const [text, setText] = useState("");
  const send = useMutation({
    mutationFn: (body: string) => postWorkItemNote(workspaceId, number, body),
    onSuccess: () => {
      setText("");
      void client.invalidateQueries({ queryKey });
    },
  });
  const body = text.trim();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (body !== "" && !offline && !send.isPending) send.mutate(body);
  };
  return (
    <form className="mt-3 flex flex-col gap-1" onSubmit={submit} data-testid={testId}>
      <div className="flex items-center gap-2">
        <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={formatMessage(label)} aria-label={formatMessage(label)}
          maxLength={200} autoFocus={autoFocus} className="flex-1" />
        <IconButton type="submit" size="sm" variant="default" label={formatMessage("chat.composer.send")} disabled={body === "" || offline || send.isPending}>
          <ArrowUp className="size-4" aria-hidden="true" />
        </IconButton>
      </div>
      {offline ? <p className="text-meta text-ink-muted">{formatMessage("workItems.offline.writeBlocked")}</p>
        : send.isError ? <p className="text-meta text-danger" role="alert">{formatMessage("chat.teamDelegate.sendFailed")}</p> : null}
    </form>
  );
}
