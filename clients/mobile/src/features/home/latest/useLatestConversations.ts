import {markOurRuns} from '@momo/core/features/agents/ourRuns';
import {serverFactsOf} from '@momo/core/features/agents/runPhase';
import type {ServerRunFacts} from '@momo/core/features/agents/workingSignal';
import {serverSaysAbsent} from '@momo/core/features/capabilities/serverSurfaces';
import {
  conversationLineFromFrame,
  fetchLatestConversations,
  type ConversationLine,
  type ConversationLines,
  type LatestConversations,
} from '@momo/core/features/sidebar/latest';
import {ApiError, fetchAllActiveAgentRuns, uuidEq} from '@momo/core/lib/api';
import type {MessageDeletedEvent, MessageNewEvent} from '@momo/core/lib/realtimeEvents';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef} from 'react';
import {AppState} from 'react-native';

import {useGuardedCachedQuery} from '../../../query/useGuardedCachedQuery';
import {useRealtime} from '../../../realtime/RealtimeProvider';
import {knownServer, rememberServer} from '../../../storage/knownServer';
import {useAgentWorkingSignals} from '../../agents/workingSignal';
import {useInvalidateReadStates} from '../../workspace/queries';
import {LATEST_HOME} from './layout';

// =============================================================================
// 첫 화면의 마지막 글 (ADR-0239 D5 · D6, #8126).
//
// - 첫 화면이 **보이는 동안만** 두 칸의 위에서부터 방 40개를 듣고(`listenOrder`), 1분마다 다시 읽는다. 앱으로 돌아올 때 · 다시 이어질 때 · 당겼을 때도 읽는다.
// - 새 글은 프레임으로 바로 바꾼다. 서버가 다듬어야 하는 글(주소 · 참조 · 카드)은 누가 · 언제만 바꾸고 글은 다시 읽는다. 지움은 글을 바로 걷고 다시 읽는다.
// - **글은 기기에 저장하지 않는다.** 이 캐시는 메모리뿐이고, 새 답이 앞의 답을 통째로 바꾼다. 답에 없는 방의 글은 그 자리에서 사라진다.
// - 읽기가 도는 사이 온 프레임은 그 답보다 새것이라 답 위에 다시 얹는다.
// =============================================================================

export const latestConversationsKey = (workspaceId: string) => ['conversations-latest', workspaceId] as const;
export const activeRoomsKey = (workspaceId: string) => ['home-active-rooms', workspaceId] as const;

/** 실시간 서버는 연결 하나에 구독 128개까지다(에이전트 레일이 32개를 쓴다). */
export const LISTEN_ROOMS = 40;
/** 서버가 이 길을 알지만 너무 오래 걸려 못 읽었다(`routes/conversations.rs` 의 `CODE_BUSY`). */
const BUSY = 'conversations_busy';
const POLL_MS = 60_000;
/** 몰려온 까닭(다시 붙은 방 40개 · 고침 여럿)을 한 번으로 모은다. */
const GATHER_MS = 400;
/** 서버는 사람마다 1분에 60번까지다. */
const GAP_MS = 2_000;

/** 방에서 돌고 있거나 아직 아무도 가져가지 않은 일 하나. */
export interface RoomRun {
  runId?: string;
  agentId: string;
  facts?: ServerRunFacts;
  /** 부른 글. 가져가지 않은 요청의 「취소」가 그 글 아래에 있어서, 줄을 누르면 거기로 간다. */
  messageId?: string;
}
/** 방마다 새것부터. */
export type WorkingRooms = Readonly<Record<string, readonly RoomRun[]>>;
const NOBODY: WorkingRooms = {};
const NO_LINES: ConversationLines = {};

/** 부른 글의 앞부분(`triggerSummary`)은 캐시에 닿기 전에 버린다(D5). */
async function fetchWorkingRooms(workspaceId: string): Promise<WorkingRooms | null> {
  try {
    const {runs} = await fetchAllActiveAgentRuns(workspaceId, {maxPages: 1});
    const rooms: Record<string, RoomRun[]> = {};
    for (const run of await markOurRuns(runs)) {
      (rooms[run.channelId.toLowerCase()] ??= []).push({runId: run.id, agentId: run.agentMemberId, facts: serverFactsOf(run), ...(run.triggerMessageId === undefined ? {} : {messageId: run.triggerMessageId})});
    }
    return rooms;
  } catch (error) {
    if (serverSaysAbsent(error)) return null;
    throw error;
  }
}

export interface LatestFeed {
  /** `waiting` 첫 답 전 · `absent` 이 길이 없는(또는 아직 모르는) 서버 — 예전 목록 그대로 · `ready` 새 홈. */
  state: 'waiting' | 'absent' | 'ready';
  /** 새 홈이거나, 지난번 답으로 보아 새 홈이 설 것이다. 첫 답을 기다리는 동안 머리가 이것을 따른다. */
  expected: boolean;
  lines: ConversationLines;
  working: WorkingRooms;
  refetch: () => Promise<unknown>;
}

export function useLatestConversations(workspaceId: string, visible: boolean): LatestFeed & {listen: LatestListener} {
  const client = useQueryClient();
  const {on} = LATEST_HOME;
  const clock = useRef(0);
  const arrived = useRef(new Map<string, {line: ConversationLine; at: number}>());
  const query = useGuardedCachedQuery<LatestConversations>({
    queryKey: latestConversationsKey(workspaceId),
    queryFn: async () => {
      clock.current += 1;
      const asked = clock.current;
      const answer = await fetchLatestConversations(workspaceId);
      if (answer === null) return null;
      const lines: Record<string, ConversationLine> = {...answer};
      for (const [channelId, held] of arrived.current) {
        if (held.at < asked) arrived.current.delete(channelId);
        // 고침과 지움은 같은 글이라 차례가 같다. 읽기보다 늦게 왔으면 그것도 프레임이 이긴다.
        else if ((lines[channelId]?.seq ?? -1) <= held.line.seq) lines[channelId] = held.line;
      }
      return lines;
    },
    enabled: on,
    // 바빠서 못 읽은 답(503)에는 앞의 화면을 지킨다.
    keepPrevious: true,
    retry: false,
  });
  const {data, refetch} = query;
  const absent = !on || data === null;

  const signals = useAgentWorkingSignals();
  const runs = useGuardedCachedQuery<WorkingRooms | null>({
    queryKey: activeRoomsKey(workspaceId),
    queryFn: () => fetchWorkingRooms(workspaceId),
    keepPrevious: true,
    retry: false,
    enabled: data !== undefined && !absent,
  });
  const refetchRuns = runs.refetch;
  const working = useMemo<WorkingRooms>(() => {
    const rooms: Record<string, readonly RoomRun[]> = {...(runs.data ?? NOBODY)};
    for (const signal of signals.values()) {
      const id = signal.channelId.toLowerCase();
      const known = rooms[id] ?? [];
      // 레일이 먼저 안 일은 맨 앞에 선다. 기다리는 일은 원장이 부른 글까지 알므로 원장에 없을 때만 더한다.
      if (signal.state === 'working') rooms[id] = [{agentId: signal.memberId}, ...known];
      else if (signal.state === 'queued' && known.length === 0) rooms[id] = [{runId: signal.runId, agentId: signal.memberId, facts: signal.server}];
    }
    return rooms;
  }, [runs.data, signals]);
  // 턴이 서거나 걷힌 순간의 답이 1분 전 것이면 안 된다.
  const turns = [...signals.keys()].sort().join();
  const lastTurns = useRef(turns);
  useEffect(() => {
    if (lastTurns.current === turns || absent || data === undefined) return;
    lastTurns.current = turns;
    void refetchRuns();
  }, [turns, absent, data, refetchRuns]);

  // ---- 다시 읽기를 한 번으로 -------------------------------------------------------
  // 마지막 글과 일하는 에이전트는 늘 함께 읽는다. 부르는 손은 그림마다 바뀌지 않는다 — 바뀌면 방 40개의 구독을 모두 다시 건다.
  const reads = useRef({refetch, refetchRuns, runs: false});
  reads.current = {refetch, refetchRuns, runs: data !== undefined && !absent};
  const readAt = useRef(0);
  const readAll = useCallback(() => {
    // 꺼 둔 배치는 당겨서 새로고침에도 읽지 않는다.
    if (!on) return Promise.resolve([]);
    readAt.current = Date.now();
    const now = reads.current;
    return Promise.all([now.refetch(), ...(now.runs ? [now.refetchRuns()] : [])]);
  }, [on]);
  const live = useRef(false);
  live.current = visible && !absent;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const soon = useCallback(() => {
    if (!live.current || timer.current !== null) return;
    const wait = Math.max(GATHER_MS, readAt.current + GAP_MS - Date.now());
    timer.current = setTimeout(() => {
      timer.current = null;
      if (live.current) void readAll();
    }, wait);
  }, [readAll]);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const wasVisible = useRef(visible);
  useEffect(() => {
    const back = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (back) soon();
    if (!visible) return undefined;
    const subscription = AppState.addEventListener('change', status => {
      if (status === 'active') soon();
    });
    // 쿼리의 주기를 쓰지 않는다: 프레임이 캐시를 고칠 때마다 그 시계가 처음부터 다시 간다 — 바쁜 공간일수록 41번째 아래 방이 영영 늦는다.
    const poll = setInterval(() => {
      if (live.current && AppState.currentState !== 'background') void readAll();
    }, POLL_MS);
    return () => {
      subscription.remove();
      clearInterval(poll);
    };
  }, [visible, soon, readAll]);

  // ---- 프레임 -----------------------------------------------------------------------
  const invalidateReadStates = useInvalidateReadStates(workspaceId);
  const readTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (readTimer.current !== null) clearTimeout(readTimer.current);
  }, []);
  const listen = useMemo<LatestListener>(() => {
    const current = (channelId: string) =>
      client.getQueryData<LatestConversations>(latestConversationsKey(workspaceId))?.[channelId];
    const put = (channelId: string, line: ConversationLine) => {
      clock.current += 1;
      arrived.current.set(channelId, {line, at: clock.current});
      client.setQueryData<LatestConversations>(latestConversationsKey(workspaceId), known =>
        known ? {...known, [channelId]: line} : known,
      );
    };
    // 안 읽은 수는 서버의 것이다. 세지 않고 다시 묻는다.
    const count = () => {
      readTimer.current ??= setTimeout(() => {
        readTimer.current = null;
        invalidateReadStates();
      }, GATHER_MS);
    };
    return {
      // 붙기 전에 온 글이 있을 수 있다. 마지막 글만 다시 읽으면 글은 서는데 굵기와 수가 한참 뒤에 온다.
      again: () => {
        soon();
        count();
      },
      message: event => {
        const made = conversationLineFromFrame(event);
        if (made === null) return;
        const {channelId, line, words} = made;
        const known = current(channelId);
        if (event.type === 'message.edited') {
          if (known === undefined || !uuidEq(known.id, line.id)) return;
          if (words) put(channelId, {...known, text: line.text, edited: true});
          else soon();
          return;
        }
        if (known !== undefined && line.seq <= known.seq) return;
        put(channelId, line);
        if (!words) soon();
        count();
      },
      deleted: (channelId, event) => {
        const known = current(channelId);
        if (known === undefined || !uuidEq(known.id, event.payload.message_id)) return;
        put(channelId, {...known, text: undefined, images: 0, videos: 0, files: 0});
        soon();
      },
    };
  }, [client, workspaceId, soon, invalidateReadStates]);

  // ---- 어느 홈인가 --------------------------------------------------------------------
  // 이 길을 안다고 답한 서버면 새 홈이다. 바빠서 못 읽었다는 답(`BUSY`)도 그 답이라, 그때는 글 없이 이름과 안 읽음만 선다. 서버 앞의 문이 대신 준 502 · 503 은
  // 그 서버의 답이 아니다. 답이 아예 오지 않은 것처럼 지난번에 안 것을 따르고, 그것도 없으면 예전 목록으로 두고 다시 묻는다. **한 번 선 모습은 다른 답이 올 때까지 지킨다**: 다시 묻는 사이 두 모습이 번갈아 서지 않는다.
  const known = useMemo(() => knownServer(workspaceId).latest, [workspaceId]);
  const knows = on && data !== undefined ? data !== null : undefined;
  useEffect(() => {
    if (knows !== undefined) rememberServer(workspaceId, {latest: knows});
  }, [workspaceId, knows]);
  const stood = useRef<{workspaceId: string; state: LatestFeed['state']}>({workspaceId, state: 'waiting'});
  const before = stood.current.workspaceId === workspaceId ? stood.current.state : 'waiting';
  const unreachable = query.isError || query.isPaused;
  const answered = data !== undefined || (query.error instanceof ApiError && query.error.code === BUSY);
  const state = absent ? 'absent' : answered || before === 'ready' || (unreachable && known === true) ? 'ready' : unreachable ? 'absent' : before;
  stood.current = {workspaceId, state};
  return {state, expected: state === 'ready' || (state === 'waiting' && known !== false), lines: data ?? NO_LINES, working, refetch: readAll, listen};
}

export interface LatestListener {
  message: (event: MessageNewEvent) => void;
  deleted: (channelId: string, event: MessageDeletedEvent) => void;
  /** 구독이 (다시) 붙었다: 그 사이 놓친 글이 있을 수 있다. */
  again: () => void;
}

/** 앞에서부터 방 40개를 듣는다. 차례가 바뀌어도 그대로인 방의 구독은 건드리지 않는다. */
export function useListenToRooms(workspaceId: string, channelIds: readonly string[], visible: boolean, listen: LatestListener): void {
  const {rail, subscriptionsWanted} = useRealtime();
  const stops = useRef(new Map<string, () => void>());
  const wanted = visible && rail !== null && subscriptionsWanted;
  const key = wanted ? channelIds.slice(0, LISTEN_ROOMS).join() : '';
  const drop = useCallback(() => {
    for (const stop of stops.current.values()) stop();
    stops.current.clear();
  }, []);
  // 소켓 · 공간 · 받는 손이 바뀌면 모두 새로 건다.
  useEffect(() => drop, [drop, rail, workspaceId, listen]);
  useEffect(() => {
    const next = new Set(key === '' ? [] : key.split(','));
    for (const [id, stop] of stops.current) {
      if (next.has(id)) continue;
      stop();
      stops.current.delete(id);
    }
    if (rail === null) return;
    for (const id of next) {
      if (stops.current.has(id)) continue;
      stops.current.set(id, rail.subscribeChannel(workspaceId, id, {
        onSubscribed: listen.again,
        onMessage: listen.message,
        onMessageDeleted: event => listen.deleted(id.toLowerCase(), event),
      }));
    }
  }, [key, rail, workspaceId, listen]);
}
