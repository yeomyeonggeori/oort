import { Check, ChevronDown, ChevronRight, Circle, CircleDot, PanelRight, ShieldQuestion } from "lucide-react";
import { useLayoutEffect, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { ListRow } from "@/design/ui/list-row";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { useChannelActivity } from "@/features/agents/ActivityRail";
import { wearsCometto } from "@/features/agents/ComettoSpot";
import { stopWording } from "@momo/core/features/agents/runCancel";
import { StopRunControl } from "@/features/agents/StopRunControl";
import { nudgeRunProgress } from "@/features/agents/agentRunProgressStore";
import { useMayActOnRequest } from "@/features/agents/useRunException";
import { useRunLedger } from "@/features/agents/useRunLedger";
import { openWorkPanel } from "@/features/agents/workLogStore";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useOffline } from "@/features/common/useOffline";
import { answerPath, inboxTargetPath } from "@/features/inbox/anchor";
import { useHidden, useHiddenVerdict } from "@/features/moderation/hiddenContext";
import { askedBy, useHiddenText } from "@/features/moderation/useHiddenText";
import { AgentCard } from "@/features/timeline/lazyRowCards";
import type { Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { subscribeAccountErased } from "@/lib/session";
import { useGuardedInfiniteQuery } from "@/lib/useGuardedCachedQuery";
import { useAssistantStatus } from "@/features/agents/useAssistantStatus";
import { requestCardTitle } from "@momo/core/features/agents/requestCard";
import { onlyAskAfter } from "@momo/core/features/agents/onlyAskAfter";
import { isOpenRunPhase, serverFactsOf } from "@momo/core/features/agents/runPhase";
import { AssistantChip } from "@/features/agents/AgentLivenessLabel";
import { turnStaleSentence } from "@momo/core/features/agents/turnCopy";
import { runReportDurationText } from "@momo/core/features/agents/workReport";
import type { AgentWorkingSignal } from "@momo/core/features/agents/workingSignal";
import type { ChannelAsk } from "@momo/core/features/approvals/channelAsks";
import { agentCardModel } from "@momo/core/features/timeline/agentCardModel";
import { turnRecordRunId } from "@momo/core/features/timeline/cascadeModel";
import { listWorkItems, workItemQueryKeys } from "@momo/core/features/workItems/api";
import { WORK_ITEMS_LEDGER_ENABLED, type WorkItem } from "@momo/core/features/workItems/model";
import { uuidEq, type AgentRunProgress, type Message, type RosterMember } from "@momo/core/lib/api";
import { COMETTO_SHEET, type ComettoStep } from "@momo/core/features/cometto/motion";
import type { SpriteTiming } from "@/design/brand/ComettoSprite";
import { createLazyPart } from "@/lib/lazyPart";
import { COMETTO_WORK_ART } from "@/design/brand/comettoMotionArt";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { useComettoFloor } from "@/features/agents/comettoFloor";
import { useDocumentForeground } from "./useChannelViewingBeat";

const foldKey = (id: string) => "oort.agentDm.folded." + id;
subscribeAccountErased(({ memberId }) => {
  if (memberId) try { localStorage.removeItem(foldKey(memberId)); } catch { /* 저장소가 꺼진 창 */ }
});

// 옆 자리와 판 사이에 두 번째 인셋은 없다. 창 너비에서 왼쪽 목록과 판 왼쪽 여백을 먼저 뺀다.
const fitsAgentSide = (available: number) => available - 288 >= 608;

export function useAgentDmSide(region: RefObject<HTMLElement | null>, account: string | null, occupied: boolean) {
  const [shell, setShell] = useState<HTMLElement | null>(null);
  const [fits, setFits] = useState(false);
  const key = foldKey(account ?? "");
  const [folded, setFolded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!account) return;
    try { setFolded(localStorage.getItem(key) === "1"); }
    catch { setFolded(false); }
  }, [account, key]);
  useLayoutEffect(() => {
    const pane = account && region.current?.closest("main");
    const host = pane && pane.closest<HTMLElement>(".app-shell");
    if (!pane || !host) return;
    setShell(host);
    const measure = () => setFits(fitsAgentSide(host.getBoundingClientRect().right - pane.getBoundingClientRect().left));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [region, account]);
  const available = Boolean(account && shell && fits && !occupied);
  return {
    shell, available, occupied, open: available && !folded, toggle,
    change: () => {
      setFolded(!folded);
      try { localStorage.setItem(key, folded ? "0" : "1"); } catch { /* 이 창에서는 그대로 쓴다. */ }
      requestAnimationFrame(() => toggle.current?.focus({ preventScroll: true }));
    },
  };
}

type Side = ReturnType<typeof useAgentDmSide>;
interface Props {
  peer: RosterMember;
  channelId: string;
  directory: Directory;
  messages: readonly Message[];
  live: boolean;
  side: Side;
  name: string;
  profile: ReactNode;
  readingUp: boolean;
}

function replyTo(id: string | undefined, messages: readonly Message[], peerId: string) {
  if (!id) return;
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i]!;
    if (message.state !== "sent" || !uuidEq(message.authorMemberId, peerId)) continue;
    const source = turnRecordRunId(message, "agent") ?? (message.props?.source === "team_ai" ? message.props.run_id : null);
    if (typeof source === "string" && uuidEq(source, id)) return message.id;
  }
}

function SideToggle({ side }: { side: Side }) {
  const t = useFormatMessage();
  const label = t(side.open ? "chat.agentDm.collapse" : "chat.agentDm.expand");
  return <IconButton ref={side.toggle} size="sm" className="dm-side-toggle" tooltipSide="bottom"
    aria-expanded={side.open} label={label} onClick={side.change}><PanelRight aria-hidden="true" /></IconButton>;
}

export function AgentDm({ peer, channelId, directory, messages, live, side, name, profile, readingUp }: Props) {
  const t = useFormatMessage();
  const { rail, railNote, asks, runs, turns, inView, progressSaid, nowMs } =
    useChannelActivity(channelId, directory, live, true, peer.id);
  const mine = asks.filter(ask => ask.mine);
  const first = mine[0];
  const away = mine.find(ask => !inView(ask.approvalId));
  const turn = turns[0];
  const peerRuns = runs.filter(run => uuidEq(run.agentMemberId, peer.id) && uuidEq(run.channelId, channelId));
  const current = peerRuns.find(run => uuidEq(run.id, first?.runId ?? turn?.runId) && isOpenRunPhase(run.phase));
  const lead = rail?.lead;
  const state = useAssistantStatus(peer.id, channelId);
  const active = current;
  // 취소 영수증은 서버가 열린 일 목록에서 지운 뒤에도 한 번 읽을 수 있게 남긴다.
  const [receipt, setReceipt] = useState<typeof current>();
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => {
      setReceipt(undefined);
      if (document.activeElement?.matches('[data-dm-receipt] [role="status"]')) {
        requestAnimationFrame(() => {
          const target = anchor.current?.querySelector("button") ?? side.toggle.current;
          target?.focus({ preventScroll: true });
        });
      }
    }, 4000);
    return () => clearTimeout(timer);
  }, [receipt, side.open, side.toggle]);
  // 처음 열어 읽은 지난 일이나 연결이 돌아올 때 본 끝은 다시 알리지 않는다.
  const last = useRef<string>();
  const [doneId, finish] = useState<string>();
  // 짧은 대화는 진행 원장 대신 실행 신호와 실제 답 글만 온다. 시간이나 글 순서로 짝을 짓지 않는다.
  const id = active?.id ?? (turn?.source === "run" ? turn.runId : undefined);
  const reply = !id ? replyTo(last.current ?? doneId, messages, peer.id) : undefined;
  useEffect(() => {
    if (!live || id) {
      last.current = live ? id : undefined;
      finish(undefined);
    } else if (last.current && (reply || runs.some(run => run.id === last.current && run.phase === "succeeded"))) {
      finish(last.current);
      last.current = undefined;
    }
  }, [id, runs, reply, live]);
  const ended = peerRuns.find(run => run.id === doneId);
  const answer = readingUp && (ended?.result?.messageId ?? reply);
  const done = Boolean(doneId && live && !id);
  useEffect(() => {
    if (!doneId) return;
    const timer = setTimeout(() => finish(undefined), 3600);
    return () => clearTimeout(timer);
  }, [doneId]);
  const jump = done && answer && <Link className="shrink-0 rounded-full px-2 py-1 text-meta font-semibold press hover:bg-surface-hover focus-visible:focus-ring"
    to={answerPath(channelId, answer)} onClick={() => finish(undefined)}>{t("activity.workJobs.openAnswer")}</Link>;
  const quiet = railNote && "quiet" in railNote ? railNote.quiet : null;
  const busy = !!lead?.active && live && !quiet && !mine.length;
  const status = !live && (turn || mine.length) ? turnStaleSentence(t)
    : mine.length ? t("chat.agentDm.confirm")
    : state?.label ?? "";
  const shown = active ?? receipt;
  const doing = shown ? <AgentDmWork key={shown.id} run={shown} stopped={receipt?.id === shown.id} onStopped={() => setReceipt(shown)} peer={peer} messages={messages}
    directory={directory} now={nowMs} live={live} compact={!side.open} />
    : busy && turn?.runId ? <SignalWork turn={turn} runId={turn.runId} now={nowMs} messages={messages} /> : null;
  const face = wearsCometto(peer)
    ? <DmCometto side={side.open} settle={!readingUp && !side.occupied} state={!live ? "still" : mine.length ? "ask" : busy ? "work" : done ? "done" : status ? "wait" : "rest"} />
    : <MemberAvatar member={peer} size={side.open ? "xl" : "pair"} className={side.open ? "dm-side-face" : undefined} />;
  const tone = mine.length ? "ask" : done ? "done" : busy ? "work" : undefined;
  const word = state && live && !mine.length ? <AssistantChip status={state} className="dm-word" /> : status && <span className="dm-word min-w-0 truncate text-ink-muted" data-tone={tone} title={status}>{status}</span>;
  const approvalId = first?.approvalId;
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [approvalId, id, side.open]);
  const hidden = useHidden();
  if (hidden.book === null) return null;
  return <>
    <span className="sr-only" role="status">{first ? t("timeline.ask.lineLabel", {
      name, question: first.question ?? t("timeline.requestBundle.approvalRequest"),
    }) : progressSaid}</span>
    {!side.open && <>
      {doing ? <Popover key={shown?.id ?? id}>
        <h1 className="min-w-0">
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" className="dm-pill max-w-full rounded-full px-1"
              aria-label={[name, status].filter(Boolean).join(", ")}>
              {face}<span className="truncate font-bold text-agent">{name}</span>{word}<ChevronDown aria-hidden="true" className="size-4 shrink-0" />
            </Button>
          </PopoverTrigger>
        </h1>
        <PopoverContent align="start" className="dm-work-pop popover-fit p-3" aria-label={name}>
          {profile}{doing}
        </PopoverContent>
      </Popover> : <div ref={anchor} className="dm-pill flex min-w-0 items-center gap-2">{face}{profile}{word}</div>}
      {jump}
      {away && <AskLink ask={away} compact />}
      {side.available && <SideToggle side={side} />}
    </>}
    {side.shell && createPortal(
      <div className="dm-place" data-open={side.open ? "" : undefined}>
        {side.open && <aside aria-label={name} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <SideToggle side={side} />
          <div className="dm-standing flex shrink-0 flex-col items-center">
            {face}{profile}{word}{jump}
          </div>
          <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto pb-4">
            <SideAsks asks={mine} messages={messages} directory={directory} visible={inView} />
            {doing}
            <WorkLists peer={peer} runs={peerRuns} messages={messages} />
          </div>
        </aside>}
      </div>, side.shell)}
  </>;
}

type Messages = readonly Message[];
const row = "dm-work-row flex w-full min-w-0 items-center text-left text-meta row-wash focus-visible:focus-ring";

function AskLink({ ask, compact }: { ask: ChannelAsk; compact?: boolean }) {
  const t = useFormatMessage();
  const label = ask.question ?? t("timeline.requestBundle.approvalRequest");
  const to = ask.messageId ? answerPath(ask.channelId, ask.messageId) : inboxTargetPath(ask);
  if (compact) return <Link to={to} title={label} aria-label={label}
    className="shrink-0 rounded-full px-2 py-1 text-meta font-semibold press hover:bg-surface-hover focus-visible:focus-ring">
    {t("timeline.ask.view")}
  </Link>;
  return <Link to={to} className={row} title={label} aria-label={label}>
    <ShieldQuestion className="size-4 shrink-0 text-warn" aria-hidden="true" />
    <span className="flex-1 truncate font-semibold">{label}</span>
    <ChevronRight aria-hidden="true" className="size-4 shrink-0" />
  </Link>;
}

function SideAsks({ asks, visible, messages, directory }: {
  asks: readonly ChannelAsk[]; visible: (id: string) => boolean; messages: Messages; directory: Directory;
}) {
  const t = useFormatMessage();
  const hidden = useHiddenVerdict();
  const [picked, setPicked] = useState<string>();
  if (!asks.length) return null;
  const away = asks.filter(ask => !visible(ask.approvalId));
  const front = away.find(ask => ask.approvalId === picked) ?? away[0];
  return <section className="dm-group">
    <h3>{t("chat.agentDm.checks")}{asks.length > 1 && <span data-numeric>{asks.length}</span>}</h3>
    {asks.map(ask => {
      const message = messages.find(m => uuidEq(m.id, ask.messageId) && uuidEq(m.channelId, ask.channelId));
      // 가려진 글이나 아직 읽지 않은 원문은 값과 근거를 확인할 수 없다. 원문으로 가는 길만 연다.
      const card = message && message.state !== "deleted" && !hidden(message.id) && !visible(ask.approvalId)
        ? agentCardModel(message) : null;
      if (card?.kind !== "approval" || !uuidEq(card.approvalId ?? undefined, ask.approvalId) || card.isResumeOffer || card.action?.id.startsWith("expression.")) {
        return <AskLink key={ask.approvalId} ask={ask} />;
      }
      // 대화의 카드와 같은 열기 · 결정 · 낙관적 영수증을 쓴다. 이 자리에서 권한이나 가역성을 다시 판정하지 않는다.
      return <div key={ask.approvalId} className={ask === front ? "dm-side-ask band-surface" : undefined}>
        <AgentCard card={card} directory={directory} onExpandAsk={ask === front ? undefined : () => setPicked(ask.approvalId)} />
      </div>;
    })}
  </section>;
}

const elapsed = (run: AgentRunProgress, now: number) =>
  (run.finishedAtMs ?? now) - (run.startedAtMs ?? run.createdAtMs);

function RunRow({ run, messages, now, finished }: { run: AgentRunProgress; messages: Messages; now: number; finished?: boolean }) {
  const t = useFormatMessage();
  const hiddenText = useHiddenText();
  const source = messages.find(m => uuidEq(m.id, run.triggerMessageId));
  const title = source?.state === "deleted" ? undefined : requestCardTitle(hiddenText(run.triggerMessageId, source?.body ?? run.triggerSummary, source ?? askedBy(run)));
  const ms = elapsed(run, now);
  const Icon = finished ? Check : run.phase === "queued" ? Circle : CircleDot;
  return <WorkRow runId={run.id} memberId={run.agentMemberId} channelId={run.channelId} startedAtMs={run.startedAtMs}
    ms={ms} icon={Icon} title={title ?? t("chat.agentDm.details")} finished={finished} />;
}

function WorkRow({ runId, memberId, channelId, startedAtMs, ms, icon: Icon, title, finished }: {
  runId: string; memberId: string; channelId: string; startedAtMs?: number; ms: number;
  icon: typeof Circle; title: string; finished?: boolean;
}) {
  const t = useFormatMessage();
  return <ListRow className="dm-work-row py-1" leading={<Icon className="size-4 text-icon" aria-hidden="true" />}
    title={<span className="truncate" title={title}>{title}</span>}
    trailing={<>
      {ms >= 60_000 && <span className="text-meta text-ink-muted" data-numeric>{runReportDurationText(ms, t)}</span>}
      {!finished && <ChevronRight className="size-4 text-icon" aria-hidden="true" />}
    </>}
    onClick={event => openWorkPanel({ runId, memberId, channelId, origin: "activity", startedAtMs }, event.currentTarget)} />;
}

/** 실시간 신호뿐인 짧은 실행. 원장이 없으면 단계나 요청자 권한을 추측하지 않는다. */
function SignalWork({ turn, runId, now, messages }: { turn: AgentWorkingSignal; runId: string; now: number; messages: Messages }) {
  const t = useFormatMessage();
  const hiddenText = useHiddenText();
  const ask = onlyAskAfter(messages, turn.memberId);
  const title = turn.headlines.at(0)?.trim() || (ask && requestCardTitle(hiddenText(ask.id, ask.body, ask))) || t("chat.agentDm.details");
  return <section className="dm-group">
    <h3>{t("chat.agentDm.doing")}</h3>
    <ul><WorkRow runId={runId} memberId={turn.memberId} channelId={turn.channelId} startedAtMs={turn.startedAtMs}
      ms={now - (turn.startedAtMs ?? now)} icon={CircleDot} title={title} /></ul>
  </section>;
}

function AgentDmWork({ run, peer, messages, directory, now, live, compact, stopped, onStopped }: {
  run: AgentRunProgress; peer: RosterMember; messages: Messages; directory: Directory; now: number; live: boolean; compact: boolean; stopped: boolean; onStopped: () => void;
}) {
  const t = useFormatMessage();
  const offline = useOffline();
  const request = messages.find(message => uuidEq(message.id, run.triggerMessageId));
  const mayAct = useMayActOnRequest(request?.authorMemberId, directory);
  const waiting = run.phase === "queued";
  const asking = run.phase === "awaiting_approval";
  const ledger = useRunLedger(run.id, serverFactsOf(run));
  const stages = ledger.rows.filter(line => line.kind === "stage" && line.text).map(line => line.text);
  const latest = run.latestStage?.trim();
  if (latest && latest !== stages.at(-1)) stages.push(latest);
  const trail = stages.slice((asking ? 1 : 0) - (compact ? 6 : 3));
  const wording = stopWording(t);
  const cancel = t("timeline.delete.cancel");
  return <section className="dm-group" data-dm-receipt={stopped ? "" : undefined}>
    <div className="flex flex-wrap items-center justify-between gap-1">
      <h3>{t(waiting ? "chat.agentDm.queued" : "chat.agentDm.doing")}</h3>
      {(mayAct || run.ours === "mine") && <StopRunControl variant="inline" quiet runId={run.id} agentName={peer.displayName}
        open={!stopped} live={live && !offline} onSettled={() => { onStopped(); nudgeRunProgress(run.channelId); }}
        wording={!waiting ? wording : { ...wording, action: cancel, commit: cancel, armName: t("mobile.home.cancelAsk"),
          busy: t("mobile.home.cancelBusy"), consequence: () => t("mobile.home.cancelAsk") + " " + t("mobile.home.cancelDetail"),
          receipt: () => t("mobile.home.didCancel") }} />}
    </div>
    <ul><RunRow run={run} messages={messages} now={now} /></ul>
    {(trail.length > 0 || asking) && <ol className="dm-trail">
      {trail.map((text, i) => <li key={i} data-current={i === trail.length - 1 && !asking ? "" : undefined}>
        <span className="truncate" title={text}>{text}</span>
        {i === trail.length - 1 && <span className="shrink-0 rounded-sm bg-agent-soft px-1 text-meta font-medium text-agent">{t("timeline.workSummary.agentReported")}</span>}
      </li>)}
      {asking && <li data-ask=""><ShieldQuestion className="size-4 shrink-0 text-warn" aria-hidden="true" />{t("inbox.feedOutcome.approval")}</li>}
    </ol>}
  </section>;
}

function assignedTo(items: readonly WorkItem[], id: string) {
  return items.filter(item => !item.proposal && (item.status === "inProgress" || item.status === "planned") &&
    uuidEq(item.doerMemberId ?? undefined, id));
}

function Assigned({ peer }: { peer: RosterMember }) {
  const t = useFormatMessage();
  const { workspaceId, session } = useSession();
  const query = useGuardedInfiniteQuery({
    queryKey: [...workItemQueryKeys.lists(workspaceId), "agent-dm", session.member.id],
    scopeLength: 5,
    queryFn: ({ pageParam }) => listWorkItems(workspaceId, { view: "team", cursor: pageParam }),
    initialPageParam: undefined,
    getNextPageParam: last => last.nextCursor ?? undefined,
    enabled: true,
  });
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
  const items = assignedTo(query.data?.pages.flatMap(page => page.items) ?? [], peer.id);
  if (query.denied || (!items.length && !query.isError && !query.isLoading)) return null;
  return <section className="dm-group">
    <h3>{t("chat.agentDm.assigned")}</h3>
    {query.isLoading && <div className="h-8 rounded-md bg-surface-muted" aria-busy="true" />}
    {query.isError && <p className="text-meta">{t("workItems.error.load")}
      <Button variant="ghost" size="sm" onClick={() => query.refetch()}>{t("workItems.error.retry")}</Button></p>}
    {items.map(item => <Link key={item.id} className={row} to={"/work/" + item.number}>
      <Circle className="size-4 shrink-0 text-icon" aria-hidden="true" />
      <span className="flex-1 truncate" title={item.title}>{item.title}</span>
      <span className="text-meta text-ink-muted">{t(item.status === "planned" ? "workItems.group.planned" : "workItems.group.inProgress")}</span>
    </Link>)}
  </section>;
}

function WorkLists({ peer, runs, messages }: { peer: RosterMember; runs: AgentRunProgress[]; messages: Messages }) {
  const t = useFormatMessage();
  const done = runs.filter(run => run.phase === "succeeded" && run.finishedAtMs !== undefined && elapsed(run, 0) > 60_000)
    .sort((a, b) => b.finishedAtMs! - a.finishedAtMs!);
  return <>
    {WORK_ITEMS_LEDGER_ENABLED && <Assigned peer={peer} />}
    {done.length > 0 && <details className="dm-group group">
      <summary className="flex cursor-pointer list-none items-center gap-1 rounded-md font-semibold text-ink-muted row-wash focus-visible:focus-ring">
        {t("chat.agentDm.history", { count: done.length })}<ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" />
      </summary>
      <ul>{done.map(run => <RunRow key={run.id} run={run} messages={messages} now={0} finished />)}</ul>
    </details>}
  </>;
}

// 이 대화에서만 쓰는 재생 순서와 눈길. 창의 다른 자리는 공용 재생기의 기본값을 쓴다.
const idle: ComettoStep = { move: "idle", laps: 1 };
const rest = [idle];
const scripts = {
  rest, still: rest, wait: rest,
  ask: [{ move: "curious", laps: 1 }, idle],
  done: [{ move: "excited", laps: 1 }, idle],
  work: [{ move: "tap", laps: 1 }, { move: "roll", laps: 4 }],
} as const;

// 시안의 tap 10 · roll 7에서만 눈을 든다. 그림 한 칸 가운데 두 눈의 좌표(192 기준).
// 얼굴 안쪽의 빈 부분과 눈을 같은 장에서 떠 온다. 별도 그림이나 프레임마다 도는 JS 시계는 없다.
const eyes = { tap: [[48, 89, 9, 13], [76, 91, 13, 13]], roll: [[67, 82, 10, 14], [95, 86, 14, 14]] };
function timing(side: boolean): SpriteTiming {
  return {
    jump: 260, rise: side ? 0.05 : 0.033,
    lap(move, image, stage, iterations) {
      if (move === "idle") {
        const frames: Keyframe[] = [];
        let at = 0;
        for (const [gap, blink] of [[3400, 120], [5200, 150], [4200, 100], [5800, 160]]) {
          frames.push({ offset: at, transform: "translate(0, 0)" },
            { offset: at + gap, transform: "translate(0, 0)" },
            { offset: at + gap, transform: "translate(-25%, -50%)" },
            { offset: at + gap + blink, transform: "translate(-25%, -50%)" });
          at += gap + blink;
        }
        return { frames: frames.map(frame => ({ ...frame, offset: Number(frame.offset) / at })), duration: at };
      }
      if (move !== "tap" && move !== "roll") return;
      const pause = move === "tap" ? 10 : 7;
      const lengths = COMETTO_SHEET[move].ms.map((ms, i) => ms + (i === pause ? 950 : 0));
      const duration = lengths.reduce((sum, ms) => sum + ms, 0);
      let at = 0;
      const frames = lengths.flatMap((ms, i) => {
        const transform = "translate(" + (i % 4) * -25 + "%," + Math.floor(i / 4) * -100 / 3 + "%)";
        const start = at;
        at += ms;
        return [{ offset: start / duration, transform }, { offset: at / duration, transform }];
      });
      const look = document.createElement("canvas");
      look.width = look.height = 192;
      look.className = "absolute inset-0 size-full";
      const pen = look.getContext("2d");
      if (!pen) return { frames, duration };
      const sx = (pause % 4) * 192, sy = Math.floor(pause / 4) * 192;
      const from = image.naturalWidth / (4 * 192);
      for (const [x, y, w, h] of eyes[move]) {
        pen.drawImage(image, (sx + x) * from, (sy + y - 10) * from, w * from, 4 * from, x - 1, y - 1, w + 2, h + 2);
      }
      eyes[move].forEach(([x, y, w, h], i) => {
        const dx = side ? (i ? -7 : -3) : (i ? 4 : 7);
        const dy = (side ? 1 : 4) - (move === "tap" ? 9 : 2);
        pen.drawImage(image, (sx + x - 1) * from, (sy + y - 1) * from, (w + 2) * from, (h + 2) * from,
          x + dx - 1, y + dy - 1, w + 2, h + 2);
      });
      image.after(look);
      const before = lengths.slice(0, pause).reduce((sum, ms) => sum + ms, 0);
      const glance = stage.animate(look, [0, 115, 175, 790, 850, duration].map((ms, i) => ({
        offset: i === 0 ? 0 : i === 5 ? 1 : (before + ms) / duration, opacity: i === 2 || i === 3 ? 1 : 0,
      })), { duration, iterations });
      return { frames, duration, clear: () => { glance.cancel(); look.remove(); } };
    },
  };
}

/** 그림 재생기는 코메토와의 1:1이 열릴 때 받는다(첫 묶음에 싣지 않는다). 받는 동안에도 자리의 크기는 같다. */
const sprite = createLazyPart(() => import("@/design/brand/ComettoSprite").then(({ ComettoSprite }) => ComettoSprite));

export function DmCometto({ side, state, settle }: { side: boolean; state: keyof typeof scripts; settle?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const { Part } = useSyncExternalStore(sprite.subscribe, sprite.getState, sprite.getState);
  useEffect(() => sprite.need(), []);
  const first = useComettoFloor(ref, "talk");
  const foreground = useDocumentForeground();
  const reduced = usePrefersReducedMotion() || state === "still";
  const [perch, setPerch] = useState(false);
  const previous = useRef<typeof state>();
  const playing = first && foreground && !reduced;
  useEffect(() => {
    const hello = previous.current === undefined && state === "rest";
    previous.current = state;
    if (side || !settle || reduced || !foreground || !(hello || state === "work" || state === "done")) {
      setPerch(false);
      return;
    }
    setPerch(true);
    const timer = setTimeout(() => setPerch(false), state === "done" ? 2000 : 1500);
    return () => clearTimeout(timer);
  }, [foreground, reduced, side, settle, state]);
  return <span className="dm-cometto relative shrink-0" data-state={state} ref={ref} aria-hidden="true"
    data-playing={playing ? "" : undefined} data-perch={perch && playing ? "" : undefined}>
    {Part && <Part script={scripts[state]} then={state === "ask" || state === "done" ? 1 : 0}
      art={COMETTO_WORK_ART.card} seams="roll" prompt timing={timing(side)} reduced={reduced}
      paused={!first || !foreground} className="absolute inset-0" />}
  </span>;
}
