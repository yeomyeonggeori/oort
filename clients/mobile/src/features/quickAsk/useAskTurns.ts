import {isDefaultIdentity} from '@momo/core/features/workspace/avatar';
import type {AgentLiveness, AgentRunProgress, Message} from '@momo/core/lib/api';
import {isOpenRunPhase, queuedAhead} from '@momo/core/features/agents/runPhase';
import {isUncollected, UNCOLLECTED_AFTER_MS} from '@momo/core/features/agents/runWaiting';
import {getAgentDmDelivery} from '@momo/core/features/hostedAgents/api';
import {dmDeliveryAnswers, parseAgentDmDelivery, type AgentDmDelivery} from '@momo/core/features/hostedAgents/dmApproval';
import {bubbleLayout, type BubbleLayoutRow} from '@momo/core/features/timeline/bubbleLayout';
import {agentCardModel} from '@momo/core/features/timeline/agentCardModel';
import {isPlainText, parseMarkdown} from '@momo/core/features/timeline/markdown';
import {unsettledPending, type PendingMessage} from '@momo/core/features/timeline/model';
import {hostedSkip} from '@momo/core/features/timeline/noticeAction';
import {rowPresentation} from '@momo/core/features/timeline/rowModel';
import {presentableRows} from '@momo/core/features/timeline/toolCallSettle';
import {idKey, memberFor, unreadFor, type Directory} from '@momo/core/features/workspace/directory';
import {useEffect, useMemo, useRef, useState} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReportViewedConversation} from '../../push/viewedConversation';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';
import {nudgeRunProgress, useChannelRuns} from '../agents/agentRunProgressStore';
import {useEndedRuns} from '../agents/endedRuns';
import {useAgentLiveness} from '../agents/useAgentLiveness';
import {agentTurnsInChannel, useAgentWorkingSignals} from '../agents/workingSignal';
import type {PhoneShape} from '../conversation/groupEnds';
import {usePendingApprovals} from '../conversation/usePendingApprovals';
import {useTimeline, type UseTimelineResult} from '../conversation/useTimeline';
import {useInvalidateApprovals, useMarkRead} from '../inbox/useInbox';
import {useHiddenText} from '../moderation/useHiddenText';
import {useAppForeground} from '../readState/useViewingBeat';
import {useReadStates} from '../workspace/queries';
import {deskKey, type AskBook, type AskSession} from './askBook';

// =============================================================================
// 시킨 일과 답의 사실 — 폰 (#8125 · #8126). 웹 `QuickAskConversation` 과 같은 규칙이다.
//
// 에이전트와의 1:1 대화를 옮기지 않고 층 안에서 보여 준다. 대화와 같은 것을 읽으므로(`useTimeline`) 확인이 필요한 일의 승인 카드는 대화에
// 서는 그 카드이고, 누르면 같은 규칙으로 정해진다. 이번에 시킨 뒤의 글만 선다: 옛 대화와 옛 카드는 대화에 있다.
//
// 읽는 것(`useAskTurns`)과 봤다고 알리는 것(`useAskSeen`)이 나뉘어 있다. 층이 닫혀 있는 동안에도 셸이 읽지만(`AskDesks`), 그때 읽음을 옮기면 사람이
// 못 본 답이 읽은 글이 되고, 보고 있다고 알리면 그 답의 배너가 뜨지 않는다.
// =============================================================================

/** 이만큼 답이 없으면 닫아도 된다고 말한다. */
export const SLOW_ANSWER_MS = 20_000;
/** 앞에 남은 일이 있는 동안 그 수를 다시 묻는 간격. 앞의 일이 다른 대화의 것이면 끝나도 이 대화에는 소식이 오지 않는다. */
export const AHEAD_REREAD_MS = 5_000;
/** 답할 수 없는 대화라고 말하기 전에 서버의 한 줄을 기다리는 만큼. 그 줄이 오면 그것이 까닭을 말한다. */
export const CUT_WAIT_MS = 1_500;
/** 일이 끝났다는 소식과 답은 다른 길로 온다. 답이 조금 늦어도 「답 없이 끝났다」고 하지 않는다. */
export const ENDED_WAIT_MS = 5_000;
/** 닫힌 동안 대화를 읽지 못했으면 이만큼 뒤에 다시 읽는다. */
const RELOAD_MS = 10_000;

/** 층에 서는 글 하나. `key` 는 보내는 중인 글이 서버의 글로 바뀌어도 그대로라, 이미 선 말풍선이 다시 나타나지 않는다. */
export type AskTurn = {readonly key: string; readonly shape: PhoneShape | undefined; readonly card: boolean} & (
  | {readonly kind: 'said'; readonly text: string}
  | {readonly kind: 'failed'; readonly pending: PendingMessage}
  | {readonly kind: 'answer'; readonly message: Message}
  /** 서버가 대화에 남긴 한 줄. 에이전트가 한 말이 아니라 가운데에 옅게 선다. */
  | {readonly kind: 'notice'; readonly text: string}
);

/**
 * 시킨 일이 지금 어디에 있나. 층의 앉은 모습 · 머리 위의 말 · 하단 줄이 모두 이 하나를 읽는다.
 *
 *   wait   바깥 에이전트의 줄에 있거나, 가져갔지만 아직 시작했다고 알리지 않았다
 *   work   답하는 중이다
 *   late   오래 아무도 가져가지 않았다
 *   cut    에이전트에게 가지 못했다(연결이 끊겼거나, 이 대화로는 갈 수 없다)
 *   rest   할 일이 없다: 답이 왔거나, 내 승인을 기다리거나, 답 없이 끝났다
 */
export type AskPhase = 'wait' | 'work' | 'late' | 'cut' | 'rest';

export interface AskTurns {
  /** 이 사실이 읽은 일. 방금 이어서 시킨 일은 아직 읽기 전일 수 있다. */
  readonly session: AskSession;
  readonly turns: readonly AskTurn[];
  /** 대화를 읽었다. */
  readonly ready: boolean;
  /** 대화를 읽지 못했다. */
  readonly failedLoad: boolean;
  readonly phase: AskPhase;
  /** 답을 기다린다. */
  readonly answering: boolean;
  /** 답(또는 카드)이 하나라도 왔다. */
  readonly answered: boolean;
  /** 보내지 못한 글이 있다. */
  readonly unsent: boolean;
  /** 그 에이전트 앞에 남은 일의 수. 서버가 알려 줄 때만 있다. */
  readonly ahead: number;
  /** 줄에 있다(아직 아무도 가져가지 않았다). 서버가 말해 줄 때만이고, 우리 서버의 에이전트는 앞에 남은 일이 있을 때만이다. */
  readonly queued: boolean;
  /** 가져갔다. 아직 하는 일을 알리지 않았다. */
  readonly taken: boolean;
  /** 에이전트가 알려 준 지금 하는 일. 바깥에서 붙은 에이전트만 알려 준다. */
  readonly stage: string | null;
  /** 오래 걸린다. */
  readonly slow: boolean;
  /** 끊긴 까닭이 연결이다. */
  readonly offline: boolean;
  /** 답 없이 멈췄다: 끝난 것을 봤다(`ended`) · 한참 아무 소식이 없다(`silent`). */
  readonly stopped: 'ended' | 'silent' | null;
  /** 바깥 에이전트의 생존 판정. 아직 받지 않은 까닭을 말할 때만 읽는다. */
  readonly liveness: AgentLiveness | null | undefined;
  /** 아직 받지 않은 까닭의 짐작. 서버가 그 연결을 관리하는 사람에게만 준다. */
  readonly waitingReason?: AgentRunProgress['waitingReason'];
  /** 이 층에 선 가장 새 글. */
  readonly lastSeq: number;
  /** 아직 보지 않은 답이 있다. */
  readonly unseen: boolean;
  /** 닫힌 동안 생긴, 사람이 봐야 할 것이 있다: 새 답 · 가지 못함 · 답 없이 멈춤 · 보내지 못함. */
  readonly news: boolean;
  readonly timeline: UseTimelineResult;
  readonly approvals: ReturnType<typeof usePendingApprovals>;
  /** 카드는 섰는데 승인 원장을 아직 다시 읽지 못했다. 내가 정할 수 있는지 모른다. */
  readonly checking: boolean;
}

type Draft =
  | {key: string; kind: 'said'; text: string; atMs: number}
  | {key: string; kind: 'failed'; pending: PendingMessage; atMs: number}
  | {key: string; kind: 'answer'; message: Message; atMs: number}
  | {key: string; kind: 'notice'; text: string; atMs: number};

const saidKey = (sendId: string) => `said-${sendId}`;

/** `on` 이 된 때(또는 `sinceMs`)부터 `afterMs` 가 지났는가. */
export function useAfter(on: boolean, sinceMs: number, afterMs: number): boolean {
  const [passed, setPassed] = useState(0);
  useEffect(() => {
    if (!on) return undefined;
    // 그 일이 생긴 때부터 센다. 닫았다 다시 열어도 처음부터 기다린 것으로 치지 않는다.
    const left = Math.max(0, sinceMs + afterMs - Date.now());
    const timer = setTimeout(() => setPassed(sinceMs), left);
    return () => clearTimeout(timer);
  }, [on, sinceMs, afterMs]);
  return on && passed === sinceMs;
}
/** 켜진 때를 스스로 기억하는 `useAfter`. */
function useHeldFor(on: boolean, afterMs: number): boolean {
  const [since, setSince] = useState({on, atMs: Date.now()});
  if (since.on !== on) setSince({on, atMs: Date.now()});
  return useAfter(on, since.atMs, afterMs);
}

/** 서버의 줄에는 안내 링크가 들 수 있다. 여기서는 글만 세운다: 누를 수 있는 줄은 대화에 있다. */
const wordsOf = (body: string) => body.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

/** 이 1:1 에서 말하면 그 에이전트에게 가는가. 대화 화면의 안내(`useDmDeliveryHint`)와 같은 답을 나눠 쓴다. */
function useDelivery(workspaceId: string, channelId: string | null, asks: number, enabled: boolean): AgentDmDelivery | null {
  const {data, refetch} = useGuardedCachedQuery({
    queryKey: ['agent-dm-delivery', workspaceId, channelId ?? ''],
    queryFn: async () => parseAgentDmDelivery(await getAgentDmDelivery(workspaceId, channelId ?? '')),
    enabled: enabled && channelId !== null,
    staleTime: 30_000,
    retry: false,
  });
  // 이어서 시킬 때마다 다시 묻는다: 그 사이 연결이 끊겼거나 돌아왔을 수 있다.
  const asked = useRef(asks);
  useEffect(() => {
    if (asked.current === asks) return;
    asked.current = asks;
    if (enabled && channelId !== null) void refetch();
  }, [asks, enabled, channelId, refetch]);
  return data ?? null;
}

export function useAskTurns({session, book, directory, nowMs, radius, shown, seenSeq}: {
  session: AskSession;
  book: AskBook;
  directory: Directory;
  nowMs: number;
  /** 말풍선의 모서리. */
  radius: number;
  /** 층이 지금 이 자리를 보여 준다. */
  shown: boolean;
  /** 층에서 여기까지 봤다. */
  seenSeq: number;
}): AskTurns {
  const {member, workspaceId} = useSession();
  const {rail} = useRealtime();
  const formatMessage = useFormatMessage();
  const hiddenText = useHiddenText();
  const {agent, channelId, floorSeq, sendIds, sentAtMs} = session;
  const key = deskKey(agent);
  const timeline = useTimeline(rail, workspaceId, channelId, member.id);
  const ready = channelId !== null && timeline.status === 'ready' && timeline.loadedChannelId === channelId;
  const failedLoad = channelId !== null && timeline.status === 'error';
  const {messages} = timeline.state;
  const mine = (message: Pick<Message, 'authorMemberId' | 'type'>) =>
    idKey(message.authorMemberId) === idKey(member.id) && message.type === 'text';

  // 접기 판정은 이웃을 읽으므로 받은 글 전부로 하고, 그다음 이번 것만 남긴다.
  const rows = ready ? presentableRows(messages).filter(message => message.seq > floorSeq) : [];
  // 이 대화에 남아 있던 옛 못 보낸 글을 먼저 뺀다: 같은 말이면 그 글이 방금 보낸 글의 확정을 가져간다.
  const pending = ready ? unsettledPending(messages, timeline.pending.filter(row => sendIds.includes(row.clientMsgId))) : [];

  const drafts: Draft[] = [];
  if (!ready) {
    session.asks.forEach((text, at) => {
      drafts.push({key: saidKey(sendIds[at] ?? ''), kind: 'said', text, atMs: sentAtMs});
    });
  }
  for (const message of rows) {
    const sendId = timeline.echoPins.get(message.id.toLowerCase())?.clientMsgId;
    if (mine(message)) {
      drafts.push({key: sendId === undefined ? message.id : saidKey(sendId), kind: 'said', text: message.body ?? '', atMs: message.createdAtMs});
    } else if (message.type === 'system') {
      // 신고한 글의 말은 여기서도 비추지 않는다(ADR-0241 D5). 답은 대화와 같은 줄이라 그 줄이 가린다.
      drafts.push({key: message.id, kind: 'notice', text: wordsOf(hiddenText(message.id, message.body ?? '')), atMs: message.createdAtMs});
    } else drafts.push({key: message.id, kind: 'answer', message, atMs: message.createdAtMs});
  }
  for (const row of pending) {
    drafts.push(
      row.status === 'failed'
        ? {key: saidKey(row.clientMsgId), kind: 'failed', pending: row, atMs: row.createdAtMs}
        : {key: saidKey(row.clientMsgId), kind: 'said', text: row.body, atMs: row.createdAtMs},
    );
  }

  const approvals = usePendingApprovals(channelId ?? '');
  // 카드는 글로 오고 승인 단추는 원장에서 온다. 셸의 실시간(`ApprovalsLiveSync`)은 명부가 아는 방만 듣고 그 수에도 끝이 있어서, 이 자리에 선 카드를
  // 원장이 모르면 여기서 한 번 더 묻는다. 그 답이 올 때까지는 누가 정하는지 말하지 않는다.
  const invalidateApprovals = useInvalidateApprovals();
  const unknown = rows
    .filter(message => {
      const card = agentCardModel(message);
      return card?.kind === 'approval' && card.status === 'pending' && card.approvalId !== null && !card.isResumeOffer && !approvals.gates.has(card.approvalId);
    })
    .map(message => message.id)
    .join();
  const metAtMs = useRef(new Map<string, number>());
  useEffect(() => {
    const fresh = unknown.split(',').filter(id => id !== '' && !metAtMs.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) metAtMs.current.set(id, Date.now());
    invalidateApprovals();
  }, [unknown, invalidateApprovals]);
  const checking =
    approvals.provided && unknown !== '' && unknown.split(',').some(id => approvals.readAtMs <= (metAtMs.current.get(id) ?? Infinity));
  // 마지막 말이 내 것이거나(보내지 못한 글은 아니다), 이 에이전트가 이 대화에서 할 일이 남았고 나를 기다리지 않는다. 바깥 에이전트는 한
  // 번에 하나씩 가져가므로, 앞의 답이 온 뒤에도 뒤에 시킨 일은 줄에 있을 수 있다.
  const signals = useAgentWorkingSignals();
  const lastPending = pending[pending.length - 1];
  const lastRow = rows[rows.length - 1];
  const sendFailed = lastPending?.status === 'failed';
  const lastIsMine = lastPending !== undefined ? !sendFailed : lastRow !== undefined ? mine(lastRow) : true;
  const turn =
    channelId === null
      ? undefined
      : agentTurnsInChannel(signals, channelId, nowMs).find(each => idKey(each.memberId) === key);
  const waitsForMe =
    turn?.runId === undefined
      ? approvals.waits.length > 0
      : approvals.waits.some(wait => wait.runId !== undefined && idKey(wait.runId) === idKey(turn.runId ?? ''));
  const working = turn !== undefined && turn.state !== 'awaiting_approval' && !waitsForMe;
  /** 내 말이 나갔는데 아무 소식도 없다: 답도, 줄도, 도는 일도. */
  const alone = ready && lastIsMine && lastPending === undefined && lastRow !== undefined && turn === undefined;

  // ---- 에이전트에게 가지 못했다 ---------------------------------------------------
  // 서버는 같은 까닭의 줄을 10분에 한 번만 남긴다. 그 안에 또 시키면 줄도 일도 없으므로, 이 대화로 말이 가는지를 직접 묻는다.
  const delivery = useDelivery(workspaceId, channelId, session.asks.length, !isDefaultIdentity(agent));
  const shut = delivery !== null && delivery.state !== null && !dmDeliveryAnswers(delivery.state) ? delivery.state : null;
  const unheard = useAfter(alone && shut !== null, sentAtMs, CUT_WAIT_MS) ? shut : null;
  const skipped = lastPending === undefined ? hostedSkip(lastRow) : null;
  const cut = skipped !== null || unheard !== null;
  if (unheard !== null) {
    const name = agent.displayName;
    const owner = delivery?.ownerMemberId ? memberFor(directory, delivery.ownerMemberId)?.displayName : undefined;
    const text =
      unheard === 'connection_unavailable'
        ? formatMessage('quickAsk.cut.connection', {name})
        : unheard === 'awaiting_owner'
          ? owner === undefined
            ? formatMessage('quickAsk.cut.awaitingOwner', {name})
            : formatMessage('quickAsk.cut.awaitingNamedOwner', {name, owner})
          : formatMessage(unheard === 'owner_only' || unheard === 'not_approvable' ? 'quickAsk.cut.closed' : 'quickAsk.cut.off', {name});
    drafts.push({key: `cut-${lastRow?.id ?? ''}`, kind: 'notice', text, atMs: Date.now()});
  }

  // ---- 답 없이 멈췄다 -------------------------------------------------------------
  // 신호가 없다는 것은 끝났다는 뜻이 아니다. 끝난 것을 본 일(원장의 끝난 줄 · 끝났다는 신호)만 끝났다고 한다.
  const runs = useChannelRuns(channelId);
  const endedRuns = useEndedRuns();
  // 마지막에 시킨 말 뒤에 본 일이다. 앞의 일이 끝난 것을 방금 시킨 일의 끝으로 읽지 않는다.
  const lastRun = useRef({id: '', after: ''});
  if (turn?.runId !== undefined) lastRun.current = {id: turn.runId.toLowerCase(), after: lastRow?.id ?? ''};
  const ofLast = runs.filter(
    run =>
      idKey(run.agentMemberId) === key &&
      lastRow !== undefined &&
      (run.triggerMessageId === undefined ? run.createdAtMs >= lastRow.createdAtMs : idKey(run.triggerMessageId) === idKey(lastRow.id)),
  );
  const sawEnd =
    (ofLast.length > 0 && ofLast.every(run => !isOpenRunPhase(run.phase))) || (lastRun.current.after === lastRow?.id && endedRuns.has(lastRun.current.id));
  const ended = useHeldFor(alone && !cut && sawEnd, ENDED_WAIT_MS);
  // 줄에서 기다린 시간은 오래 걸리는 것으로 치지 않는다. 차례가 온 때부터 다시 센다.
  const [line, setLine] = useState({waiting: false, changedAtMs: 0});
  const turnCameAtMs = Math.max(sentAtMs, line.changedAtMs);
  // 한참 아무 소식이 없으면 답하는 중이라고 하지 않는다.
  const silent = useAfter(alone && !cut && !ended, turnCameAtMs, UNCOLLECTED_AFTER_MS);
  const stopped = ended ? 'ended' : silent ? 'silent' : null;

  // ---- 지금 어디에 있나 -------------------------------------------------------------
  const facts = working ? turn.server : undefined;
  const waiting = !failedLoad && !sendFailed && !cut && stopped === null && (lastIsMine || working);
  const inLine = waiting && facts?.phase === 'queued' ? queuedAhead(facts) ?? 0 : 0;
  // 우리 서버의 에이전트는 차례가 오면 스스로 시작한다. 앞의 수가 0이거나 없으면 줄에 있다고 하지 않고 「답하는 중」이다(ADR-0245 CQ7).
  const queued = waiting && facts?.phase === 'queued' && (facts.ours === undefined || inLine > 0);
  const taken = waiting && facts?.phase === 'claimed';
  const uncollected = waiting && isUncollected(facts, nowMs);
  const phase: AskPhase = cut ? 'cut' : !waiting ? 'rest' : uncollected ? 'late' : queued || taken ? 'wait' : 'work';
  const answering = waiting;
  const stage = phase === 'work' && turn?.state === 'working' ? turn.headlines[0]?.replace(/\s+/g, ' ').trim() || null : null;
  const {liveness} = useAgentLiveness(agent.id, uncollected);
  if (line.waiting !== queued) setLine({waiting: queued, changedAtMs: Date.now()});
  const slow = useAfter(phase === 'work', turnCameAtMs, SLOW_ANSWER_MS);

  const newestSeq = useMemo(() => messages.reduce((top, message) => Math.max(top, message.seq), 0), [messages]);
  useEffect(() => {
    if (ready) book.newest.set(key, Math.max(book.newest.get(key) ?? 0, newestSeq));
  }, [ready, newestSeq, book, key]);

  // ---- 봤나 -----------------------------------------------------------------------
  // 층에서 봤거나, 그 1:1 을 직접 열어 읽었다(다른 기기에서도).
  const reads = useReadStates(workspaceId);
  const seen = Math.max(seenSeq, channelId === null ? 0 : unreadFor(reads.byChannel, channelId)?.lastReadSeq ?? 0);
  const lastTheirs = rows.reduce((top, message) => (mine(message) ? top : Math.max(top, message.seq)), 0);
  const unseen = lastTheirs > seen;
  // 글이 되지 않은 소식(직접 물어 안 끊김 · 답 없이 멈춤 · 못 보냄)은 층이 보여 준 적이 있으면 본 것이다.
  const silentNews = unheard !== null || stopped !== null || sendFailed;
  const told = useRef(false);
  if (!silentNews) told.current = false;
  else if (shown) told.current = true;
  const news = unseen || (silentNews && !told.current);

  // 새 글은 실시간으로 오지만, 오지 않았을 수 있는 때에는 꼬리를 다시 읽는다: 이 자리 앞에 설 때 · 앱으로 돌아올 때 · 돌던 일이 사라졌는데 답이 없을 때.
  const {catchUp} = timeline;
  const foreground = useAppForeground();
  const settled = useRef(false);
  useEffect(() => {
    if (!ready || !foreground) return;
    if (settled.current) catchUp().catch(() => undefined);
    settled.current = true;
  }, [ready, foreground, shown, alone, catchUp]);
  useEffect(() => {
    if (!failedLoad || shown) return undefined;
    const timer = setTimeout(timeline.reload, RELOAD_MS);
    return () => clearTimeout(timer);
  }, [failedLoad, shown, timeline.reload]);

  return {
    session,
    turns: shaped(drafts, member.id, directory, radius),
    ready,
    failedLoad,
    phase,
    answering,
    answered: drafts.some(each => each.kind === 'answer'),
    unsent: pending.some(row => row.status === 'failed'),
    ahead: inLine,
    queued,
    taken,
    stage,
    slow,
    offline: skipped?.offline === true || unheard === 'connection_unavailable',
    stopped,
    liveness,
    ...(facts?.waitingReason === undefined ? {} : {waitingReason: facts.waitingReason}),
    lastSeq: lastRow?.seq ?? 0,
    unseen,
    news,
    timeline,
    approvals,
    checking,
  };
}

/** 층이 이 자리를 보여 주고 있다: 여기서 본 답은 읽은 것이고 배너를 띄울 까닭이 없다. */
export function useAskSeen(data: AskTurns | null, book: AskBook): void {
  const {workspaceId} = useSession();
  const session = data?.session ?? null;
  const channelId = session?.channelId ?? null;
  const key = session === null ? '' : deskKey(session.agent);
  useReportViewedConversation(workspaceId, channelId ?? '', null);
  const foreground = useAppForeground();
  // 우리 워커의 줄에서 기다리는 일은 진행 저장소가 스스로 다시 읽는다(core `watchWaitingRuns`). 두 번 읽지 않는다.
  const ours = useChannelRuns(channelId).some(run => run.ours !== undefined);
  const inLine = foreground && !ours && (data?.ahead ?? 0) > 0;
  useEffect(() => {
    if (channelId === null || !inLine) return undefined;
    const timer = setInterval(() => nudgeRunProgress(channelId), AHEAD_REREAD_MS);
    return () => clearInterval(timer);
  }, [channelId, inLine]);
  const markRead = useMarkRead();
  // 시키기 전에 안 읽은 글이 있었으면 읽음은 옮기지 않는다.
  const hadUnread = session?.hadUnread ?? true;
  const lastSeq = data?.lastSeq ?? 0;
  /** 대화마다 어디까지 알렸나. 대화의 차례는 저마다 따로라 하나로 견주면 둘째 대화의 읽음이 멈춘다. */
  const toldRef = useRef(new Map<string, number>());
  useEffect(() => {
    if (channelId === null || !foreground || lastSeq === 0) return;
    book.see(key, lastSeq);
    if (hadUnread || lastSeq <= (toldRef.current.get(key) ?? 0)) return;
    toldRef.current.set(key, lastSeq);
    markRead(channelId, lastSeq, 'arrival_flush').catch(() => {
      // 못 옮겼으면 대화에 안 읽음으로 남는다. 다음 글이 다시 옮긴다.
      toldRef.current.delete(key);
    });
  }, [book, key, channelId, hadUnread, foreground, lastSeq, markRead]);
}

/** 말풍선이 아니라 폭을 다 쓰는 덩어리인가. */
function wide(card: boolean, code: boolean): 'fullCard' | 'codeBlock' | undefined {
  if (card) return 'fullCard';
  return code ? 'codeBlock' : undefined;
}

/** 대화를 열지 못해 어느 대화에도 없는 말을 못 보낸 줄로 그릴 재료. */
export function unsentTurns(bodies: readonly string[], memberId: string, directory: Directory, radius: number): {pending: PendingMessage; shape: PhoneShape | undefined}[] {
  const rows = bodies.map((body, at): PendingMessage => ({
    clientMsgId: `unsent-${at}-${body}`, channelId: '', authorMemberId: memberId, body, createdAtMs: 0, sinceSeq: null, status: 'failed',
  }));
  const turns = shaped(rows.map(pending => ({key: pending.clientMsgId, kind: 'failed', pending, atMs: 0})), memberId, directory, radius);
  return rows.map((pending, at) => ({pending, shape: turns[at]?.shape}));
}

/** 대화와 같은 말풍선 모양(ADR-0189 증보 8): 같은 쪽이 이어 말하면 맞닿는 모서리만 작다. 1:1 이라 얼굴과 이름은 없다. */
function shaped(drafts: readonly Draft[], memberId: string, directory: Directory, radius: number): AskTurn[] {
  const rows = drafts.map((draft): BubbleLayoutRow & {kind: 'message' | 'pending'} => {
    // 서버의 줄은 어느 쪽의 말도 아니라 폭을 다 쓰는 덩어리처럼 양쪽 말풍선을 끊는다.
    if (draft.kind === 'notice') return {kind: 'message', authorMemberId: '', createdAtMs: draft.atMs, content: wide(true, false)};
    if (draft.kind !== 'answer') return {kind: 'pending', authorMemberId: memberId, createdAtMs: draft.atMs};
    const {message} = draft;
    const {card, artifact} = rowPresentation(message, memberFor(directory, message.authorMemberId)?.kind);
    const body = message.body ?? '';
    const code = !isPlainText(body) && parseMarkdown(body).some(block => block.kind === 'code');
    return {
      kind: 'message',
      authorMemberId: message.authorMemberId,
      createdAtMs: message.createdAtMs,
      content: wide(card !== null || artifact !== null, code),
    };
  });
  const shapes = bubbleLayout({rows, viewerMemberId: memberId, conversation: 'dm', screen: 'phone', radius});
  return drafts.map((draft, at): AskTurn => {
    const core = shapes[at];
    const row = rows[at];
    const shape = core ? {...core, conversation: 'dm' as const, mine: draft.kind !== 'answer'} : undefined;
    if (draft.kind === 'notice') return {key: draft.key, kind: 'notice', text: draft.text, shape: undefined, card: false};
    const card = row !== undefined && 'content' in row && row.content === 'fullCard';
    if (draft.kind === 'said') return {key: draft.key, kind: 'said', text: draft.text, shape, card};
    if (draft.kind === 'failed') return {key: draft.key, kind: 'failed', pending: draft.pending, shape, card};
    return {key: draft.key, kind: 'answer', message: draft.message, shape, card};
  });
}
