import {useGuardedCachedQuery, useGuardedInfiniteQuery} from '../../query/useGuardedCachedQuery';
import {
  fetchInbox,
  fetchMessages,
  fetchThreadReplies,
  isInboxAbsent,
  markInboxItemRead,
  threadRollup,
  uuidEq,
  type Message,
} from '@momo/core/lib/api';
import {apiBase} from '@momo/core/runtime/host';
import {
  filterAccessibleSignalItems,
  pruneInaccessibleSignalsFromPage,
  type ServerInboxSignalItem,
} from '@momo/core/features/inbox/signalInbox';
import type {
  InboxServerFilter,
  ServerInboxPage,
  ServerMentionRenotify,
  TeamMemoryAdminNotice,
} from '@momo/core/features/inbox/serverInbox';
import {
  evaluateMentionRenotifyVisibility,
  excludeRenotifiedEntry,
  isRenotifyVisibleInFilter,
  type RenotifyListExclusion,
} from '@momo/core/features/timeline/mentionRenotify';
import {projectQueryKeys} from '@momo/core/features/projects/api';
import {agentTalkIds, foldAgentTalks, foldWantsNextPage} from '@momo/core/features/inbox/agentTalks';
import {mailboxSource} from '@momo/core/features/inbox/source';
import {actorToken, relativeLabel} from '@momo/core/features/inbox/model';
import {idKey} from '@momo/core/features/workspace/directory';
import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import {
  composeMailbox,
  dmEntry,
  isUnreadSeq,
  mailboxFilterHasTasks,
  mentionEntry,
  orderMailbox,
  serverEntry,
  taskEntry,
  threadEntry,
  type MailboxEntry,
  type MailboxFilter,
} from '@momo/core/features/inbox/mailbox';
import {
  focusManager,
  useQueries,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {useNow} from '../../lib/useNow';
import {invalidateAndReport} from '../../query/invalidateReport';
import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';
import {useConnectionGates} from '../connection/useConnectionGates';
import {useChannels, useReadStates} from '../workspace/queries';
import {useOnline} from './useOnline';
import {
  useFeedContext,
  useMentionMessages,
  useNeedsAction,
  type Feed,
} from './useInbox';

import {useFormatMessage} from '../../i18n/useFormatMessage';
// =============================================================================
// 인박스 「전체」 목록의 원천, 폰판 (#3663 → #3684, ADR-0199). 웹 `useMailbox.ts`와
// **같은 원천·같은 판별·같은 core 모델**이다.
//
//   서버 투영   `GET /inbox`: 답글·멘션·스레드·DM, 읽은 것도 30일. 필터와 커서는 서버가 한다.
//   구 서버     `GET /inbox`가 404(v0.1.20 이하)면 아래 `useComposedMailbox`가 이미 있는
//               읽기 계약(DM 최근 페이지, 멘션 수 뒤의 메시지, 안 읽은 채널의 내 글 롤업)을
//               모은다. 읽은 멘션은 못 보여 주는 한계가 있다.
//
// 어느 쪽인지는 세션 동안 **한 번만** 묻는다. 404만 「없는 서버」고 5xx·네트워크 오류는
// 장애로 보여 준다. 인박스가 보이는 동안에는 개인 채널 구독(`subscribeInbox`, 웹과 같은
// 250ms 묶기)으로 새 글·읽음 신호를 듣고, 안 보이는 동안에는 가만히 두었다가 다시 보일 때·
// 앱이 앞으로 돌아올 때(`InboxScreen`)와 당겨서 새로고침할 때 다시 읽는다.
// 대기 중 승인은 어느 쪽에서나 따로 합친다(서버 투영에 저장되지 않는 상태 사실, D2).
//
// ## 점은 두 사실을 합쳐 정한다 (#5331)
//
// 항목의 안 읽음은 목록이 말하는 `readAt`과 **그 채널의 읽음 위치**를 함께 본다(`serverEntry`의
// `lastReadSeq`). 서버는 위치가 전진하는 트랜잭션에서 그 채널의 `seq <= 위치` 항목을 읽음으로 채우지만(D3)
// 폰은 그 일을 따로 듣지 못한다. 목록은 그 전의 스냅샷으로 남는다 — 항목을 눌러 대화를 열면 그 항목의
// 읽음 PUT 직후에 목록을 다시 읽는데 그때 위치는 아직 안 갔고, 홈에서 연 대화·알림 탭에서 읽은 것은 목록이
// 다시 읽히지도 않는다. 읽음 위치(read-state 투영)는 이 폰이 위치를 보낼 때마다 바로, 그 밖에는 30초마다
// 다시 읽힌다. 다른 기기가 항목 하나만 읽음으로 누른 것(채널 위치는 안 움직인다)만 목록을 다시 읽어야 온다.
//
// 폰은 「목록 + 이동」이 범위다: 줄을 누르면 그 대화가 열리고 대화를 여는 것이 채널
// 읽음 광고(`channel_open`)다. 서버 항목은 누를 때 그 항목의 읽음도 함께 보낸다.
// =============================================================================

const DM_CHANNEL_CAP = 30;
const DM_PAGE = 20;
const THREAD_CHANNEL_CAP = 12;
const THREAD_PAGE = 50;
const THREAD_ROOT_CAP = 10;
const STALE_MS = 15_000;
const INBOX_REALTIME_DEBOUNCE_MS = 250;

export type MailboxSource = 'probing' | 'server' | 'composed';

/** 폰 인박스 맨 위 「다시 알림」 한 건 (A2 #7509 · 시안 R3). */
export interface MentionRenotifyMailboxView {
  renotify: ServerMentionRenotify;
  entry: MailboxEntry;
}

export interface Mailbox {
  source: MailboxSource;
  entries: MailboxEntry[];
  /** 서버 투영 첫 페이지의 최신 유효 재알림 1건(필터·만료·읽음·접근 상실 반영). 배지·칩 수에는 더하지 않는다. */
  mentionRenotify?: MentionRenotifyMailboxView | null;
  /**
   * 상단 묶음 중복 제거 또는 연결 끊김·권한 확인 실패·채널 접근 상실로 비노출된 재알림 제외 대상.
   * 멘션 탭(`useMentions`)에서도 같은 미리보기가 일반 줄로 되돌아오지 않게 쓴다.
   */
  mentionRenotifyExclusion?: RenotifyListExclusion | null;
  /** 재허용 전까지 유지해야 하는 확인된 접근 상실 채널 ID 집합(소문자 `idKey`). */
  suppressedChannelIds?: ReadonlySet<string>;
  /**
   * 최신 채널 목록이 불러와진 경우 현재 접근 가능한 채널 ID 집합(소문자 `idKey`).
   * 채널 목록이 아직 없거나 오류·계정 전환 중이면 `null`.
   */
  accessibleChannelIds?: ReadonlySet<string> | null;
  /** 최신 채널 목록 접근 확인이 완료되었는가(재조회 대기·실패·오프라인이면 `false`). */
  channelsAccessVerified?: boolean;
  /** 서버 투영 첫 페이지의 팀 기억 관리자 알림(#7381 · #7411). 구 서버·비어 있으면 `[]`. */
  teamMemoryNotices: TeamMemoryAdminNotice[];
  /** 서버 투영 첫 페이지의 담당 사람 처리할 신호 항목(#7471). 구 서버·비어 있으면 `[]`. */
  signalItems?: ServerInboxSignalItem[];
  hasMore: boolean;
  isFetchingMore: boolean;
  fetchMore: () => void;
  isLoading: boolean;
  /** 시도한 원천이 모두 실패했을 때만. 일부만 실패하면 있는 만큼 그린다. */
  error: boolean;
  capped: boolean;
  updatedAtMs: number;
  refetch: () => Promise<unknown>;
}

const PAGE_SIZE = 30;

/**
 * 첫 쪽 응답이 실제로 현재 마운트·세대·요청 생성(generation)에서 확인되어 `query.data.pages[0]`에
 * 반영된 결과인지 대조하기 위한 검증 표식(High 1).
 * 여러 쪽을 다시 읽을 때 TanStack Query는 모든 쪽이 끝난 뒤 한꺼번에 `query.data`를 교체하므로,
 * 요청 함수 안에서만 성공을 기록하면 둘째 쪽 대기·실패 동안 이전 `pages[0]`이 검증 통과로 잘못 읽힌다.
 */
interface InboxFirstPageVerification {
  readonly mountId: number;
  readonly filterKey: string;
  readonly epoch: number;
  readonly renotifyEpoch: number;
  readonly requestGen: number;
}

type VerifiedServerInboxPage = ServerInboxPage & {
  readonly __firstPageVerification?: InboxFirstPageVerification;
};

let nextMailboxMountId = 0;

function renotifyIdentityKey(renotify: ServerMentionRenotify | undefined): string | null {
  if (renotify === undefined) return null;
  return [
    idKey(renotify.inboxItemId),
    idKey(renotify.messageId),
    idKey(renotify.channelId),
    idKey(renotify.requesterMemberId),
    renotify.requestedAtMs,
    renotify.expiresAtMs,
  ].join('|');
}

/**
 * 같은 계정·공간·세대에서 현재 확인이 살아 있는 다른 재알림 표시 필터의 캐시된 재알림과
 * 새 응답의 재알림이 달라졌는지(사라짐 포함) 확인한다(High 1 r4).
 */
function otherFilterHasConflictingRenotify(
  client: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  currentServerFilter: InboxServerFilter,
  mountId: number,
  epoch: number,
  renotifyEpoch: number,
  nextKey: string | null,
): boolean {
  const entries = client.getQueriesData<
    InfiniteData<VerifiedServerInboxPage, string | undefined>
  >({
    queryKey: ['inbox', workspaceId],
  });
  for (const [queryKey, data] of entries) {
    const otherFilter = queryKey[2];
    if (
      typeof otherFilter !== 'string' ||
      otherFilter === currentServerFilter ||
      !isRenotifyVisibleInFilter(otherFilter)
    ) {
      continue;
    }
    const otherFirstPage = data?.pages?.[0];
    const otherVerify = otherFirstPage?.__firstPageVerification;
    if (
      otherVerify === undefined ||
      otherVerify.mountId !== mountId ||
      otherVerify.epoch !== epoch ||
      otherVerify.renotifyEpoch !== renotifyEpoch
    ) {
      continue;
    }
    if (renotifyIdentityKey(otherFirstPage?.mentionRenotify) !== nextKey) {
      return true;
    }
  }
  return false;
}

/**
 * 계정·공간별 확인된 접근 상실 채널 집합(소문자 `idKey`).
 * 화면을 닫았다 다시 열거나 오프라인·권한 오류가 겹쳐도 재허용이 확인될 때까지 유지한다(High 2).
 */
const confirmedLostChannelsByClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, Set<string>>
>();
const knownAccessibleChannelsByClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, Set<string>>
>();
interface RenotifyFilterOrderState {
  /** 같은 계정·공간에서 재알림을 보여주는 필터(all·unread·mention)의 첫 쪽 요청 공유 순번. */
  seq: number;
  /** 이미 확정(정상 응답·거절·재연결 경계)된 가장 최신 재알림 표시 필터 요청 순번. */
  latestSettledSeq: number;
  /** `latestSettledSeq`가 정상 응답으로 확정한 재알림 식별 키(`undefined`면 미확정/거절). */
  latestSettledKey: string | null | undefined;
}

const lastSeenRenotifyByClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, ServerMentionRenotify>
>();
const renotifyOrderByClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, RenotifyFilterOrderState>
>();

function renotifyOrderStateFor(
  client: ReturnType<typeof useQueryClient>,
  accountScope: string,
): RenotifyFilterOrderState {
  let byScope = renotifyOrderByClient.get(client);
  if (!byScope) {
    byScope = new Map();
    renotifyOrderByClient.set(client, byScope);
  }
  let state = byScope.get(accountScope);
  if (!state) {
    state = {seq: 0, latestSettledSeq: 0, latestSettledKey: undefined};
    byScope.set(accountScope, state);
  }
  return state;
}

function lastRenotifyMapFor(
  client: ReturnType<typeof useQueryClient>,
): Map<string, ServerMentionRenotify> {
  let map = lastSeenRenotifyByClient.get(client);
  if (!map) {
    map = new Map();
    lastSeenRenotifyByClient.set(client, map);
  }
  return map;
}

function scopedChannelSetFor(
  store: WeakMap<ReturnType<typeof useQueryClient>, Map<string, Set<string>>>,
  client: ReturnType<typeof useQueryClient>,
  accountScope: string,
): Set<string> {
  let byScope = store.get(client);
  if (!byScope) {
    byScope = new Map();
    store.set(client, byScope);
  }
  let set = byScope.get(accountScope);
  if (!set) {
    set = new Set();
    byScope.set(accountScope, set);
  }
  return set;
}

function lostChannelSetFor(
  client: ReturnType<typeof useQueryClient>,
  accountScope: string,
): Set<string> {
  return scopedChannelSetFor(confirmedLostChannelsByClient, client, accountScope);
}

function knownChannelSetFor(
  client: ReturnType<typeof useQueryClient>,
  accountScope: string,
): Set<string> {
  return scopedChannelSetFor(knownAccessibleChannelsByClient, client, accountScope);
}

function toServerFilter(filter: MailboxFilter): InboxServerFilter {
  return filter === 'task' ? 'all' : filter;
}

/** 이 서버에 인박스 투영이 있는가. 세션 동안 한 번만 묻는다. */
export function useInboxSurface(enabled: boolean) {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  return useGuardedCachedQuery({
    // A fresh probe only confirms that the API exists. It cannot authorize old pages.
    onDenied: () => {
      for (const page of client.getQueryCache().findAll({queryKey: ['inbox', workspaceId]})) {
        page.reset();
      }
    },
    queryKey: ['inbox-surface', apiBase(), workspaceId],
    queryFn: async (): Promise<'present' | 'absent'> => {
      try {
        await fetchInbox(workspaceId, {limit: 1});
        return 'present';
      } catch (error) {
        if (isInboxAbsent(error)) return 'absent';
        throw error;
      }
    },
    enabled,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnReconnect: false,
  });
}

/** 개인 채널 신호(`inbox_item.*`)를 받으면 목록을 다시 조회한다. 웹 `useMailbox.ts`와 같은 규칙이다(#8126). */
function useInboxRealtime(enabled: boolean): void {
  const {member, workspaceId} = useSession();
  const {rail, subscriptionsWanted} = useRealtime();
  const client = useQueryClient();
  const selfId = member.id;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!enabled || !subscriptionsWanted || !rail?.subscribeInbox) return undefined;
    // 글이 몰아서 오거나 재접속 때 지난 신호가 한꺼번에 재생되면 한 번의 조회로 합친다.
    const refresh = () => {
      if (!focusManager.isFocused()) return;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        if (!focusManager.isFocused()) return;
        void client.invalidateQueries({queryKey: ['inbox', workspaceId]});
      }, INBOX_REALTIME_DEBOUNCE_MS);
    };
    const off = rail.subscribeInbox(selfId, {
      onEvent: refresh,
      onResync: refresh,
    });
    return () => {
      off();
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [enabled, subscriptionsWanted, rail, selfId, workspaceId, client]);
}

export function useMailbox(
  enabled: boolean,
  filter: MailboxFilter = 'all',
  displayFilter?: string,
  active = true,
  visible = active,
): Mailbox {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const queryClient = useQueryClient();
  const lastAccountScope = useRef<string>(`${workspaceId.toLowerCase()}|${member.id.toLowerCase()}`);
  const currentAccountScope = `${workspaceId.toLowerCase()}|${member.id.toLowerCase()}`;
  const accountSwitched = lastAccountScope.current !== currentAccountScope;
  const onlineNet = useOnline();
  const connectionGates = useConnectionGates();
  const online = onlineNet && connectionGates.canSend;
  // 현재 마운트·연결·탭 진입 세대. 마운트마다 고유 mountId를 부여하고 연결 상태·탭 재진입·계정 전환 시 세대를 올린다.
  // 실제로 화면에 반영된 `query.data.pages[0]`이 현재 마운트·세대·최신 요청 생성(generation)의 응답이고,
  // 채널 목록 확인 역시 현재 세대·최신 요청 생성으로 완료되어야만 재알림을 허용한다(High 1).
  const mountIdRef = useRef(0);
  if (mountIdRef.current === 0) {
    mountIdRef.current = ++nextMailboxMountId;
  }
  const mountId = mountIdRef.current;
  const [connectionEpoch, setConnectionEpoch] = useState(1);
  const connectionEpochRef = useRef(1);
  const [renotifyEpoch, setRenotifyEpoch] = useState(1);
  const renotifyEpochRef = useRef(1);
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const prevOnlineRef = useRef(online);
  const onlineChanged = prevOnlineRef.current !== online;
  const prevActiveRef = useRef(active);
  const activeReentered = !prevActiveRef.current && active;
  const accountScopeRef = useRef(currentAccountScope);
  accountScopeRef.current = currentAccountScope;
  const currentFilterKeyRef = useRef('');
  const prevFilterKeyRef = useRef('');
  const latestFilterGensRef = useRef<Map<string, number>>(new Map());
  const firstPageRequestGenSeqRef = useRef(0);
  const [channelsVerifiedState, setChannelsVerifiedState] = useState<{
    epoch: number;
    gen: number;
  }>({epoch: 0, gen: 0});
  const channelsVerifiedStateRef = useRef<{epoch: number; gen: number}>({
    epoch: 0,
    gen: 0,
  });
  const [channelsLatestGen, setChannelsLatestGen] = useState(0);
  const channelsRequestGenRef = useRef(0);
  const reverifyInboxRequestedRef = useRef<Map<string, string>>(new Map());
  const channelsReverifyRequestedEpochRef = useRef(0);
  const channelsInFlightGenRef = useRef(0);
  const [lostChannelsVersion, setLostChannelsVersion] = useState(0);
  useEffect(() => {
    if (lastAccountScope.current !== currentAccountScope) {
      const prevOrder = renotifyOrderStateFor(queryClient, lastAccountScope.current);
      prevOrder.latestSettledSeq = ++prevOrder.seq;
      prevOrder.latestSettledKey = undefined;
      const nextOrder = renotifyOrderStateFor(queryClient, currentAccountScope);
      nextOrder.latestSettledSeq = ++nextOrder.seq;
      nextOrder.latestSettledKey = undefined;
      lastAccountScope.current = currentAccountScope;
      connectionEpochRef.current += 1;
      const nextEpoch = connectionEpochRef.current;
      renotifyEpochRef.current += 1;
      const nextRenotifyEpoch = renotifyEpochRef.current;
      latestFilterGensRef.current = new Map();
      const clearedChannels = {epoch: 0, gen: 0};
      channelsVerifiedStateRef.current = clearedChannels;
      channelsRequestGenRef.current += 1;
      reverifyInboxRequestedRef.current = new Map();
      channelsReverifyRequestedEpochRef.current = 0;
      channelsInFlightGenRef.current = 0;
      setConnectionEpoch(nextEpoch);
      setRenotifyEpoch(nextRenotifyEpoch);
      setChannelsVerifiedState(clearedChannels);
      setChannelsLatestGen(0);
      queryClient.removeQueries({queryKey: ['inbox']});
    }
  }, [currentAccountScope, queryClient]);
  useEffect(() => {
    if (prevOnlineRef.current === online) return;
    prevOnlineRef.current = online;
    const orderState = renotifyOrderStateFor(queryClient, accountScopeRef.current);
    orderState.latestSettledSeq = ++orderState.seq;
    orderState.latestSettledKey = undefined;
    connectionEpochRef.current += 1;
    const nextEpoch = connectionEpochRef.current;
    channelsInFlightGenRef.current = 0;
    setConnectionEpoch(nextEpoch);
  }, [online, queryClient]);
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (!wasActive && active) {
      const orderState = renotifyOrderStateFor(queryClient, accountScopeRef.current);
      orderState.latestSettledSeq = ++orderState.seq;
      orderState.latestSettledKey = undefined;
      connectionEpochRef.current += 1;
      const nextEpoch = connectionEpochRef.current;
      channelsInFlightGenRef.current = 0;
      setConnectionEpoch(nextEpoch);
    }
  }, [active, queryClient]);
  const context = useFeedContext();
  const channelsQuery = useChannels(workspaceId);
  const tasksProvided = isSurfaceProvided('approvals');
  const needsAction = useNeedsAction(enabled && tasksProvided);
  const surface = useInboxSurface(enabled);
  const absent = surface.data === 'absent';
  const serverOn = enabled && !absent && (surface.data === 'present' || (surface.isError && !surface.denied));
  useInboxRealtime(enabled && visible && surface.data === 'present');
  const nowMs = useNow();
  const readStates = useReadStates(workspaceId);

  const composed = useComposedMailbox(enabled && absent, needsAction, tasksProvided);

  // 승인(처리할 일)은 투영에 저장되지 않아서 승인 원장은 투영과 **따로** 오고 따로 실패하고 따로 늦는다.
  // 원장이 늦거나 실패했는데 투영만 빈 채로 답했다고 「비어 있어요」라고 말하면 대기 중인 승인을 모르는 채
  // 조용한 게 정상이라고 말하는 일이다(웹 `useMailbox`의 같은 줄, #5092). 구 서버 경로(`useComposedMailbox`)는
  // 이미 승인 원장의 로딩과 실패를 센다: 서버 경로도 같은 원천을 센다.
  //
  // 그 말은 **승인이 섞인 탭에만** 건다(#5116): DM·스레드·답글 칩의 내용은 원장과 무관하다. 로딩은 원장 자신의
  // 첫 응답만 센다 — `needsAction.isLoading`은 채널·디렉터리가 오는 중인 것까지 세는 값이다.
  const tasksInTab = tasksProvided && mailboxFilterHasTasks(filter);
  const ledgerLoading = tasksInTab && needsAction.ledgerLoading;
  // 404(`absent`)는 장애가 아니라 미제공이다: 「결정 대기」 칩이 따로 말한다.
  const ledgerFailed = tasksInTab && !needsAction.absent && needsAction.error;

  const serverFilter = toServerFilter(filter);
  const currentFilterKey = `${currentAccountScope}|${serverFilter}`;
  currentFilterKeyRef.current = currentFilterKey;
  const query = useGuardedInfiniteQuery<VerifiedServerInboxPage>({
    scopeLength: 2,
    queryKey: ['inbox', workspaceId, serverFilter],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({pageParam}) => {
      const startedEpoch = connectionEpochRef.current;
      const startedRenotifyEpoch = renotifyEpochRef.current;
      const startedScope = `${workspaceId.toLowerCase()}|${member.id.toLowerCase()}`;
      const startedFilterKey = `${startedScope}|${serverFilter}`;
      const isRenotifyFilter = isRenotifyVisibleInFilter(serverFilter);
      const orderState = renotifyOrderStateFor(queryClient, startedScope);
      let reqGen = 0;
      let renotifyOrderSeq = 0;
      if (pageParam === undefined) {
        reverifyInboxRequestedRef.current.set(
          startedFilterKey,
          `${startedEpoch}:${startedRenotifyEpoch}`,
        );
        reqGen = ++firstPageRequestGenSeqRef.current;
        latestFilterGensRef.current.set(startedFilterKey, reqGen);
        if (isRenotifyFilter) {
          renotifyOrderSeq = ++orderState.seq;
        }
      }
      let page: ServerInboxPage;
      try {
        page = await fetchInbox(workspaceId, {
          filter: serverFilter,
          limit: PAGE_SIZE,
          ...(pageParam === undefined ? {} : {cursor: pageParam}),
        });
      } catch (error) {
        // 같은 계정·공간에서 받은편지함 조회가 거절·실패하면 다른 필터에 캐시된 재알림 확인도 즉시 무효화한다(High 1 r4).
        if (startedScope === accountScopeRef.current) {
          const settledMark =
            isRenotifyFilter && renotifyOrderSeq > 0 ? renotifyOrderSeq : orderState.seq;
          if (settledMark >= orderState.latestSettledSeq) {
            orderState.latestSettledSeq = settledMark;
            orderState.latestSettledKey = undefined;
          }
          const nextRenotifyEpoch = renotifyEpochRef.current + 1;
          renotifyEpochRef.current = nextRenotifyEpoch;
          if (startedFilterKey === currentFilterKeyRef.current) {
            reverifyInboxRequestedRef.current.set(
              startedFilterKey,
              `${connectionEpochRef.current}:${nextRenotifyEpoch}`,
            );
          }
          setRenotifyEpoch(nextRenotifyEpoch);
        }
        throw error;
      }
      const isStaleRenotifyOrder =
        pageParam === undefined &&
        isRenotifyFilter &&
        renotifyOrderSeq > 0 &&
        renotifyOrderSeq < orderState.latestSettledSeq;
      if (
        pageParam === undefined &&
        startedScope === accountScopeRef.current &&
        !isStaleRenotifyOrder
      ) {
        if (page.mentionRenotify !== undefined) {
          lastRenotifyMapFor(queryClient).set(startedScope, page.mentionRenotify);
        } else if (isRenotifyFilter) {
          lastRenotifyMapFor(queryClient).delete(startedScope);
        }
      }
      if (isStaleRenotifyOrder) {
        // 더 나중에 시작한 같은 계정·공간의 재알림 표시 필터 조회가 이미 확정됐으므로
        // 먼저 시작한 이 응답은 확인 상태를 바꾸지 못하고 현재 필터의 새 확인을 허용한다(High 1 r5).
        reverifyInboxRequestedRef.current.delete(startedFilterKey);
        return page;
      }
      if (
        pageParam === undefined &&
        onlineRef.current &&
        startedEpoch === connectionEpochRef.current &&
        startedScope === accountScopeRef.current &&
        reqGen === latestFilterGensRef.current.get(startedFilterKey)
      ) {
        let verifiedRenotifyEpoch = startedRenotifyEpoch;
        const nextRenotifyKey = renotifyIdentityKey(page.mentionRenotify);
        const hasSettledConflict =
          isRenotifyFilter &&
          orderState.latestSettledKey !== undefined &&
          orderState.latestSettledKey !== nextRenotifyKey;
        if (
          verifiedRenotifyEpoch === renotifyEpochRef.current &&
          isRenotifyFilter &&
          (hasSettledConflict ||
            otherFilterHasConflictingRenotify(
              queryClient,
              workspaceId,
              serverFilter,
              mountId,
              startedEpoch,
              verifiedRenotifyEpoch,
              nextRenotifyKey,
            ))
        ) {
          // 더 최신 응답에서 재알림이 사라졌거나 바뀌었으면 다른 필터의 이전 확인도 무효화한다(High 1 r4·r5).
          const nextRenotifyEpoch = renotifyEpochRef.current + 1;
          renotifyEpochRef.current = nextRenotifyEpoch;
          verifiedRenotifyEpoch = nextRenotifyEpoch;
          reverifyInboxRequestedRef.current.set(
            startedFilterKey,
            `${startedEpoch}:${nextRenotifyEpoch}`,
          );
          setRenotifyEpoch(nextRenotifyEpoch);
        }
        if (verifiedRenotifyEpoch === renotifyEpochRef.current) {
          if (isRenotifyFilter && renotifyOrderSeq >= orderState.latestSettledSeq) {
            orderState.latestSettledSeq = renotifyOrderSeq;
            orderState.latestSettledKey = nextRenotifyKey;
          }
          const verifiedPage: VerifiedServerInboxPage = {
            ...page,
            __firstPageVerification: {
              mountId,
              filterKey: startedFilterKey,
              epoch: startedEpoch,
              renotifyEpoch: verifiedRenotifyEpoch,
              requestGen: reqGen,
            },
          };
          return verifiedPage;
        }
      }
      return page;
    },
    getNextPageParam: (last: ServerInboxPage) => last.nextCursor ?? undefined,
    enabled: serverOn,
    staleTime: STALE_MS,
  });

  const startChannelsRefetch = useCallback(() => {
    if (typeof channelsQuery.refetch !== 'function') return undefined;
    const reqGen = ++channelsRequestGenRef.current;
    const reqEpoch = connectionEpochRef.current;
    const reqScope = accountScopeRef.current;
    channelsReverifyRequestedEpochRef.current = reqEpoch;
    channelsInFlightGenRef.current = reqGen;
    setChannelsLatestGen(reqGen);
    return channelsQuery.refetch().then(
      res => {
        if (channelsInFlightGenRef.current === reqGen) {
          channelsInFlightGenRef.current = 0;
        }
        // 늦게 도착한 이전 세대·이전 요청 응답은 현재 채널 확인 상태를 덮어쓰지 않고 버린다.
        if (
          reqGen !== channelsRequestGenRef.current ||
          reqEpoch !== connectionEpochRef.current ||
          reqScope !== accountScopeRef.current
        ) {
          return res;
        }
        const hasError = res !== undefined && res.isError;
        if (!hasError && onlineRef.current) {
          const verified = {epoch: reqEpoch, gen: reqGen};
          channelsVerifiedStateRef.current = verified;
          setChannelsVerifiedState(verified);
        } else if (hasError) {
          const cleared = {epoch: 0, gen: 0};
          channelsVerifiedStateRef.current = cleared;
          setChannelsVerifiedState(cleared);
        }
        return res;
      },
      () => {
        if (channelsInFlightGenRef.current === reqGen) {
          channelsInFlightGenRef.current = 0;
        }
        if (
          reqGen !== channelsRequestGenRef.current ||
          reqEpoch !== connectionEpochRef.current ||
          reqScope !== accountScopeRef.current
        ) {
          return undefined;
        }
        const cleared = {epoch: 0, gen: 0};
        channelsVerifiedStateRef.current = cleared;
        setChannelsVerifiedState(cleared);
        return undefined;
      },
    );
  }, [channelsQuery]);

  // 채널 조회가 실패하면 현재 세대의 채널 확인을 즉시 무효화한다(High 1).
  useEffect(() => {
    if (channelsQuery.isError && channelsVerifiedStateRef.current.epoch !== 0) {
      const cleared = {epoch: 0, gen: 0};
      channelsVerifiedStateRef.current = cleared;
      setChannelsVerifiedState(cleared);
    }
  }, [channelsQuery.isError]);

  const effectiveRenotifyEpoch = Math.max(renotifyEpoch, renotifyEpochRef.current);
  const currentInboxVerifyToken = `${connectionEpoch}:${effectiveRenotifyEpoch}`;
  const currentFirstPage = query.data?.pages[0] as VerifiedServerInboxPage | undefined;
  const firstPageVerify = currentFirstPage?.__firstPageVerification;
  const latestRequestedFilterGen = latestFilterGensRef.current.get(currentFilterKey) ?? 0;
  const inboxFirstPageRefetching = query.isFetching && !query.isFetchingNextPage;
  const inboxVerified =
    !inboxFirstPageRefetching &&
    firstPageVerify !== undefined &&
    firstPageVerify.mountId === mountId &&
    firstPageVerify.filterKey === currentFilterKey &&
    firstPageVerify.epoch === connectionEpoch &&
    firstPageVerify.renotifyEpoch === effectiveRenotifyEpoch &&
    latestRequestedFilterGen > 0 &&
    firstPageVerify.requestGen === latestRequestedFilterGen;

  useEffect(() => {
    const activeKey = enabled ? currentFilterKey : '';
    if (prevFilterKeyRef.current !== activeKey) {
      if (prevFilterKeyRef.current !== '') {
        reverifyInboxRequestedRef.current.delete(prevFilterKeyRef.current);
      }
      prevFilterKeyRef.current = activeKey;
    }
  }, [enabled, currentFilterKey]);

  // 마운트·탭 재진입·필터 전환·재연결·다른 필터 거절/재알림 소멸 시 현재 세대의 첫 쪽과 채널 확인이 아직 없으면
  // 캐시가 15초 안이어도 새 확인 요청을 보낸다(High 1).
  useEffect(() => {
    if (!enabled || !online || !active || accountSwitched) return;
    if (!inboxVerified) {
      if (surface.isError && !surface.denied) {
        const surfaceKey = `${currentAccountScope}|__surface__`;
        const surfaceEpochToken = String(connectionEpoch);
        if (reverifyInboxRequestedRef.current.get(surfaceKey) !== surfaceEpochToken) {
          reverifyInboxRequestedRef.current.set(surfaceKey, surfaceEpochToken);
          void surface.refetch();
        }
      } else if (
        serverOn &&
        surface.data === 'present' &&
        !query.isPending &&
        !query.isFetching &&
        queryClient.isFetching({
          queryKey: ['inbox', workspaceId, serverFilter],
          exact: true,
        }) === 0 &&
        reverifyInboxRequestedRef.current.get(currentFilterKey) !== currentInboxVerifyToken
      ) {
        reverifyInboxRequestedRef.current.set(currentFilterKey, currentInboxVerifyToken);
        void query.refetch();
      }
    }
    if (
      typeof channelsQuery.refetch === 'function' &&
      !(
        channelsVerifiedState.epoch === connectionEpoch &&
        channelsVerifiedState.gen === channelsLatestGen &&
        channelsLatestGen > 0
      ) &&
      channelsReverifyRequestedEpochRef.current !== connectionEpoch &&
      channelsInFlightGenRef.current === 0
    ) {
      void startChannelsRefetch();
    }
  }, [
    enabled,
    online,
    active,
    accountSwitched,
    serverOn,
    surface,
    query,
    query.isFetching,
    inboxVerified,
    queryClient,
    workspaceId,
    serverFilter,
    currentAccountScope,
    currentFilterKey,
    connectionEpoch,
    currentInboxVerifyToken,
    channelsQuery,
    startChannelsRefetch,
    channelsVerifiedState,
    channelsLatestGen,
  ]);

  const activeChannelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ch of channelsQuery.groups.channels) ids.add(idKey(ch.id));
    for (const ch of channelsQuery.groups.dms) ids.add(idKey(ch.id));
    return ids;
  }, [channelsQuery.groups]);
  const channelsLoaded =
    !channelsQuery.isPending &&
    !channelsQuery.isError &&
    channelsQuery.data !== undefined;
  const channelsFetching = channelsQuery.isFetching === true;
  const channelsNeedsRefetchVerification = typeof channelsQuery.refetch === 'function';
  const channelsVerified =
    channelsLoaded &&
    !channelsFetching &&
    (!channelsNeedsRefetchVerification ||
      (channelsVerifiedState.epoch === connectionEpoch &&
        channelsLatestGen > 0 &&
        channelsVerifiedState.gen === channelsLatestGen));
  const readStatesFailed = readStates.isError === true;
  const accessVerified =
    online &&
    !onlineChanged &&
    !activeReentered &&
    !accountSwitched &&
    surface.data === 'present' &&
    !surface.isError &&
    !query.isError &&
    !channelsQuery.isError &&
    !readStatesFailed &&
    inboxVerified &&
    channelsVerified;
  const effectiveFilter = displayFilter ?? filter;

  // 확인된 접근 상실 채널은 재허용이 확인될 때까지(오프라인·조회 거절·재진입·응답 순서 역전 포함) 유지한다(High 2).
  const storedLostChannelIds = lostChannelSetFor(queryClient, currentAccountScope);
  const storedKnownChannelIds = knownChannelSetFor(queryClient, currentAccountScope);
  const rawRenotifyChannelKey =
    query.data?.pages[0]?.mentionRenotify !== undefined &&
    query.data?.pages[0]?.mentionRenotify !== null
      ? idKey(query.data.pages[0].mentionRenotify.channelId)
      : null;
  const canClearLostChannels =
    online &&
    !onlineChanged &&
    !activeReentered &&
    !accountSwitched &&
    channelsVerified &&
    !channelsQuery.isError;
  const effectiveLostChannelIds = useMemo(() => {
    void lostChannelsVersion;
    const next = new Set<string>();
    for (const chId of storedLostChannelIds) {
      if (canClearLostChannels && activeChannelIds.has(chId)) {
        continue;
      }
      next.add(chId);
    }
    if (!accountSwitched && channelsLoaded) {
      if (rawRenotifyChannelKey !== null && !activeChannelIds.has(rawRenotifyChannelKey)) {
        next.add(rawRenotifyChannelKey);
      }
      // 이전에 접근 가능했던 채널이 최신 채널 목록에서 빠지면 재알림 유무·목록 갱신 순서와 무관하게 차단한다(High 2).
      for (const chId of storedKnownChannelIds) {
        if (!activeChannelIds.has(chId)) {
          next.add(chId);
        }
      }
    }
    return next;
  }, [
    storedLostChannelIds,
    storedKnownChannelIds,
    canClearLostChannels,
    activeChannelIds,
    accountSwitched,
    channelsLoaded,
    rawRenotifyChannelKey,
    lostChannelsVersion,
  ]);
  useEffect(() => {
    if (accountSwitched) return;
    let changed = false;
    if (channelsLoaded) {
      if (
        rawRenotifyChannelKey !== null &&
        !activeChannelIds.has(rawRenotifyChannelKey) &&
        !storedLostChannelIds.has(rawRenotifyChannelKey)
      ) {
        storedLostChannelIds.add(rawRenotifyChannelKey);
        changed = true;
      }
      for (const chId of Array.from(storedKnownChannelIds)) {
        if (!activeChannelIds.has(chId) && !storedLostChannelIds.has(chId)) {
          storedLostChannelIds.add(chId);
          changed = true;
        }
      }
      for (const chId of activeChannelIds) {
        if (!storedKnownChannelIds.has(chId)) {
          storedKnownChannelIds.add(chId);
        }
      }
    }
    if (canClearLostChannels) {
      for (const chId of Array.from(storedLostChannelIds)) {
        if (activeChannelIds.has(chId)) {
          storedLostChannelIds.delete(chId);
          changed = true;
        }
      }
    }
    if (changed) {
      setLostChannelsVersion(v => v + 1);
    }
  }, [
    accountSwitched,
    channelsLoaded,
    rawRenotifyChannelKey,
    activeChannelIds,
    canClearLostChannels,
    storedLostChannelIds,
    storedKnownChannelIds,
  ]);

  // 만료 시각에 1분 틱을 기다리지 않고 즉시 숨기도록 예약한다.
  const rawRenotifyExpiresAtMs = query.data?.pages[0]?.mentionRenotify?.expiresAtMs ?? null;
  const [expiryTick, setExpiryTick] = useState(0);
  useEffect(() => {
    if (rawRenotifyExpiresAtMs === null) return;
    const delayMs = rawRenotifyExpiresAtMs - Date.now();
    if (delayMs <= 0) return;
    const waitMs = Math.min(delayMs, 2_147_483_000);
    const timer = setTimeout(() => {
      setExpiryTick(tick => tick + 1);
    }, waitMs);
    return () => clearTimeout(timer);
  }, [rawRenotifyExpiresAtMs, expiryTick]);

  const talks = useMemo(() => agentTalkIds(channelsQuery.groups.dms, context.directory), [channelsQuery.groups.dms, context.directory]);
  const {entries, rowCount, folded, mentionRenotify, mentionRenotifyExclusion, mentionRenotifyMatched} = useMemo(() => {
    void expiryTick;
    const evalNowMs = Math.max(nowMs, Date.now());
    const tasks = needsAction.items
      .map(item => taskEntry(formatMessage, item, nowMs))
      .filter((entry): entry is MailboxEntry => entry !== null);
    const pages = query.data?.pages ?? [];
    const allItems = pages.flatMap(page => page.items);
    const visibility = accountSwitched
      ? null
      : evaluateMentionRenotifyVisibility({
          source: serverOn ? 'server' : 'probing',
          renotify: pages[0]?.mentionRenotify,
          filter: effectiveFilter,
          nowMs: evalNowMs,
          items: allItems,
          readStatesByChannel: readStates.byChannel,
          activeChannelIds,
          channelsLoaded,
          online,
          accessVerified,
          confirmedAccessLostChannelIds: effectiveLostChannelIds,
        });
    const visible = visibility?.visible ?? null;
    const listExclusion = visibility?.excludeFromList ?? null;

    const server: MailboxEntry[] = [];
    for (const item of allItems) {
      const resolved = context.labelFor(item.channel.id);
      const unresolved = resolved === item.channel.id.slice(0, 8);
      server.push(
        serverEntry(item, {
          formatMessage,
          channelLabel:
            unresolved && item.channel.name !== null
              ? `#${item.channel.name}`
              : resolved,
          place: context.placeFor(item.channel.id, item.channel),
          actor: context.actorFor(item.actorMemberId),
          nowMs,
          lastReadSeq: readStates.byChannel.get(item.channel.id.toLowerCase())
            ?.lastReadSeq,
        }),
      );
    }

    let renotifyView: MentionRenotifyMailboxView | null = null;
    if (visible !== null) {
      const {renotify, matchedItem} = visible;
      if (matchedItem !== null) {
        const resolved = context.labelFor(matchedItem.channel.id);
        const unresolved = resolved === matchedItem.channel.id.slice(0, 8);
        const entry = serverEntry(matchedItem, {
          formatMessage,
          channelLabel:
            unresolved && matchedItem.channel.name !== null
              ? `#${matchedItem.channel.name}`
              : resolved,
          place: context.placeFor(matchedItem.channel.id, matchedItem.channel),
          actor: context.actorFor(matchedItem.actorMemberId),
          nowMs,
          lastReadSeq: readStates.byChannel.get(matchedItem.channel.id.toLowerCase())
            ?.lastReadSeq,
        });
        renotifyView = {renotify, entry};
      } else {
        const channelLabel = context.labelFor(renotify.channelId);
        const place = context.placeFor(renotify.channelId);
        const actor = context.actorFor(renotify.requesterMemberId);
        renotifyView = {
          renotify,
          entry: {
            key: `inbox:${renotify.inboxItemId.toLowerCase()}`,
            itemId: renotify.inboxItemId,
            kind: 'mention',
            reasons: ['mention'],
            channelId: renotify.channelId,
            channelLabel,
            typeLabel: formatMessage('inbox.mailboxType.mention', {channel: channelLabel}),
            source: mailboxSource('mention', place, false),
            actor: actorToken(actor),
            actorMemberId: renotify.requesterMemberId,
            actorIsAgent: actor.isAgent,
            preview: formatMessage('inbox.renotify.previewFallback'),
            atMs: renotify.requestedAtMs,
            timeLabel: relativeLabel(formatMessage, renotify.requestedAtMs, nowMs),
            unread: true,
            unreadCount: 0,
            messageId: renotify.messageId,
            reason: formatMessage('inbox.reason.mentionServer'),
          },
        };
      }
    }

    // 서버가 준 순서가 정본이다. 처리할 일만 맨 위에 두고, 에이전트가 든 대화는 한 줄로 접는다(#8126, 웹과 같은 코어 함수).
    const listed = excludeRenotifiedEntry(server, listExclusion, effectiveLostChannelIds);
    const rows = foldAgentTalks(listed, talks, formatMessage);
    return {
      entries: [...orderMailbox(tasks), ...rows],
      rowCount: rows.length,
      folded: rows.length < listed.length,
      mentionRenotify: renotifyView,
      mentionRenotifyExclusion: listExclusion,
      mentionRenotifyMatched: visible !== null && visible.matchedItem !== null,
    };
  }, [
    needsAction.items,
    query.data,
    serverOn,
    accountSwitched,
    effectiveFilter,
    context,
    nowMs,
    readStates.byChannel,
    activeChannelIds,
    channelsLoaded,
    online,
    accessVerified,
    effectiveLostChannelIds,
    expiryTick,
    formatMessage,
    talks,
  ]);

  // 접고 나니 줄이 모자라면 다음 쪽을 이어 읽는다(`foldWantsNextPage`, #8126). 목록의 높이가 그대로면 끝에 닿았다는 말이 다시 오지 않아서, 접힌 쪽
  // 아래의 글이 영영 안 보인다. 끝에 닿거나 「더 보기」를 누르면 거기서부터 다시 센다.
  const grownFrom = useRef({filter: serverFilter, rows: 0, pages: 0});
  const pageCount = query.data?.pages.length ?? 0;
  const {fetchNextPage} = query;
  useEffect(() => {
    if (grownFrom.current.filter !== serverFilter) grownFrom.current = {filter: serverFilter, rows: 0, pages: 0};
    if (!enabled || !serverOn || !query.hasNextPage || query.isFetching || query.isFetchNextPageError) return;
    const from = grownFrom.current;
    if (foldWantsNextPage({rows: rowCount - from.rows, pages: pageCount - from.pages}, folded)) void fetchNextPage();
  }, [enabled, serverOn, serverFilter, query.hasNextPage, query.isFetching, query.isFetchNextPageError, fetchNextPage, rowCount, pageCount, folded]);
  const fetchMore = useCallback(() => {
    grownFrom.current = {filter: serverFilter, rows: rowCount, pages: pageCount};
    void fetchNextPage();
  }, [serverFilter, rowCount, pageCount, fetchNextPage]);

  // 첫 쪽에 원문 멘션 줄이 없어 순번을 모를 때, 해당 채널 읽음 위치가 전진하면 서버에 다시 확인한다.
  const unmatchedRenotifyRead = useMemo(() => {
    if (mentionRenotify === null || mentionRenotifyMatched) return null;
    const seq =
      readStates.byChannel.get(idKey(mentionRenotify.renotify.channelId))
        ?.lastReadSeq ?? null;
    return {
      itemId: idKey(mentionRenotify.renotify.inboxItemId),
      seq,
    };
  }, [mentionRenotify, mentionRenotifyMatched, readStates.byChannel]);
  const seenUnmatchedReadRef = useRef<{itemId: string; seq: number | null} | null>(null);
  const {refetch: rereadInbox} = query;
  useEffect(() => {
    if (!enabled || !serverOn || !online || unmatchedRenotifyRead === null) {
      seenUnmatchedReadRef.current = null;
      return;
    }
    const prev = seenUnmatchedReadRef.current;
    if (prev === null || prev.itemId !== unmatchedRenotifyRead.itemId) {
      seenUnmatchedReadRef.current = unmatchedRenotifyRead;
      return;
    }
    const nextSeq = unmatchedRenotifyRead.seq;
    if (nextSeq !== null && (prev.seq === null || nextSeq > prev.seq)) {
      if (query.isFetching) return;
      seenUnmatchedReadRef.current = unmatchedRenotifyRead;
      void rereadInbox();
    }
  }, [enabled, serverOn, online, unmatchedRenotifyRead, query.isFetching, rereadInbox]);

  const channelsReady =
    !channelsQuery.isPending && !channelsQuery.isLoading && !channelsQuery.isError;
  const accessibleChannels = useMemo(
    () => channelsQuery.data ?? channelsQuery.groups.channels,
    [channelsQuery.data, channelsQuery.groups.channels],
  );

  // 채널 목록에서 빠진 방의 신호는 이전 받은함 캐시에서도 즉시 빼서 갱신 지연·실패 시 재노출을 막는다(#7471 보안 수리).
  useEffect(() => {
    if (!channelsReady) return;
    const rawSignals = query.data?.pages.flatMap(page => page.signalItems ?? []) ?? [];
    if (rawSignals.length === 0) return;
    const allowed = filterAccessibleSignalItems(rawSignals, accessibleChannels, channelsReady);
    if (allowed.length === rawSignals.length) return;
    queryClient.setQueriesData<InfiniteData<ServerInboxPage>>(
      {queryKey: ['inbox', workspaceId]},
      data =>
        data === undefined || !Array.isArray(data.pages)
          ? data
          : {
              ...data,
              pages: data.pages.map(page =>
                pruneInaccessibleSignalsFromPage(page, accessibleChannels, channelsReady),
              ),
            },
    );
  }, [accessibleChannels, channelsReady, queryClient, query.data, workspaceId]);

  const teamMemoryNotices = useMemo<TeamMemoryAdminNotice[]>(
    () => query.data?.pages?.[0]?.teamMemoryNotices ?? [],
    [query.data],
  );
  const signalItems = useMemo<ServerInboxSignalItem[]>(
    () =>
      filterAccessibleSignalItems(
        query.data?.pages?.[0]?.signalItems ?? [],
        accessibleChannels,
        channelsReady,
      ),
    [query.data, accessibleChannels, channelsReady],
  );

  const refetch = useCallback((): Promise<unknown> => {
    const tasks: Promise<unknown>[] = [
      surface.isError ? surface.refetch() : query.refetch(),
      needsAction.refetch(),
    ];
    const channelsTask = startChannelsRefetch();
    if (channelsTask !== undefined) {
      tasks.push(channelsTask);
    }
    return Promise.all(tasks);
  }, [surface, query, startChannelsRefetch, needsAction]);

  if (absent) return {...composed, source: 'composed'};

  const listed = serverOn && !(query.isError && !query.data);

  const deniedRenotifyFallback: RenotifyListExclusion | null =
    !accountSwitched && (query.denied || (!listed && query.isError))
      ? (() => {
          const prev = lastRenotifyMapFor(queryClient).get(currentAccountScope);
          return prev !== undefined ? {renotify: prev, suppressChannel: false} : null;
        })()
      : null;

  return {
    source: serverOn ? 'server' : 'probing',
    // 투영이 답하지 못했는데 승인만 그리면 그것이 인박스 전부로 읽힌다: 오류를 말한다.
    entries: listed ? entries : [],
    mentionRenotify: listed && online && accessVerified ? mentionRenotify : null,
    mentionRenotifyExclusion:
      (listed ? mentionRenotifyExclusion : null) ?? deniedRenotifyFallback,
    suppressedChannelIds: effectiveLostChannelIds,
    accessibleChannelIds:
      channelsLoaded && !accountSwitched ? activeChannelIds : null,
    channelsAccessVerified:
      online && !onlineChanged && !activeReentered && !accountSwitched && channelsVerified,
    teamMemoryNotices: listed ? teamMemoryNotices : [],
    signalItems: listed ? signalItems : [],
    hasMore: query.hasNextPage,
    isFetchingMore: query.isFetchingNextPage,
    fetchMore,
    isLoading:
      enabled &&
      (surface.isPending || (serverOn && (query.isLoading || ledgerLoading))),
    error: surface.isError || (serverOn && (query.isError || ledgerFailed)),
    capped: false,
    updatedAtMs: Math.max(query.dataUpdatedAt, needsAction.updatedAtMs),
    refetch,
  };
}

/**
 * 서버 목록을 서버 답으로 다시 맞춘다(탭이 보이게 될 때·앱이 앞으로 돌아올 때, 항목 읽음 PUT 뒤). 날아가는
 * 조회가 있으면 끊고 새로 보낸다. 다른 기기가 **항목 하나만** 읽음으로 누른 것(채널 위치는 안 움직인다)은
 * 이 길로만 폰에 온다. 서버 투영이 아닌 경로(구 서버 조합)는 쿼리가 꺼져 있어 다시 읽을 것이 없다.
 */
export function useInvalidateMailbox() {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  return useCallback(
    () => client.invalidateQueries({queryKey: ['inbox', workspaceId]}),
    [workspaceId, client],
  );
}

/**
 * 서버 항목을 눌렀을 때 그 항목을 읽음으로 보낸다(채널 읽음 위치는 안 움직인다).
 * 실패해도 대화는 열린다: 읽음은 다음 조회가 바로잡는다.
 *
 * 에이전트가 든 대화의 줄(`talk`, #8126)은 보내지 않는다: 글 하나가 아니라 대화이고, 여는 대화가 읽음 위치를 올리면 접힌 글이 모두 함께 읽힌다.
 * 여기서 먼저 올리면 대화가 「여기부터 안 읽음」을 잃는다.
 */
export function useMarkInboxItemRead() {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  const invalidateMailbox = useInvalidateMailbox();
  return useCallback(
    (entry: MailboxEntry) => {
      if (entry.itemId === undefined || !entry.unread || entry.talk === true) return;
      const targetId = entry.itemId.toLowerCase();
      void markInboxItemRead(workspaceId, entry.itemId)
        .then(done => {
          client.setQueriesData<InfiniteData<ServerInboxPage, string | undefined>>(
            {queryKey: ['inbox', workspaceId]},
            data => {
              if (!data) return data;
              return {
                ...data,
                pages: data.pages.map((page, index) => ({
                  ...page,
                  unreadCount: index === 0 ? done.unreadCount : page.unreadCount,
                  mentionRenotify:
                    page.mentionRenotify !== undefined &&
                    page.mentionRenotify.inboxItemId.toLowerCase() === targetId
                      ? undefined
                      : page.mentionRenotify,
                  items: page.items.map(item =>
                    item.id.toLowerCase() === targetId && item.readAtMs === null
                      ? {...item, readAtMs: done.readAtMs}
                      : item,
                  ),
                })),
              };
            },
          );
          return invalidateMailbox();
        })
        .catch(() => undefined);
    },
    [workspaceId, client, invalidateMailbox],
  );
}

/**
 * 팀 기억 관리자 알림 줄을 눌렀을 때 서버에 읽음으로 보낸다(#7381 · #7411).
 * 실패해도 허용 목록 페이지는 열린다: 읽음은 다음 조회가 바로잡는다.
 */
export function useMarkTeamMemoryNoticeRead() {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  const invalidateMailbox = useInvalidateMailbox();
  return useCallback(
    (notice: TeamMemoryAdminNotice) => {
      if (notice.readAtMs !== null) return;
      void markInboxItemRead(workspaceId, notice.id)
        .then(() => {
          // 「나에게 필요한 일」의 수는 따로 읽은 응답에서 센다(`useWorkConfirmations`).
          void client.invalidateQueries({queryKey: projectQueryKeys.confirmations(workspaceId)});
          return invalidateMailbox();
        })
        .catch(() => undefined);
    },
    [workspaceId, client, invalidateMailbox],
  );
}

/** 구 서버 후퇴 경로: 이미 있는 읽기 계약을 클라이언트에서 모은다. */
function useComposedMailbox(
  enabled: boolean,
  needsAction: Feed,
  tasksProvided: boolean,
): Mailbox {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const selfId = member.id;
  const context = useFeedContext();
  const channelsQuery = useChannels(workspaceId);
  const readStates = useReadStates(workspaceId);
  const client = useQueryClient();
  const {results: mentionResults} = useMentionMessages(enabled);

  const stateOf = useCallback(
    (channelId: string) => readStates.byChannel.get(channelId.toLowerCase()),
    [readStates.byChannel],
  );

  // 서버가 준 순서 그대로 상한까지. 채널 사이에는 비교할 수 있는 최근성이 없다.
  const dmChannels = useMemo(
    () => (enabled ? channelsQuery.groups.dms.slice(0, DM_CHANNEL_CAP) : []),
    [enabled, channelsQuery.groups.dms],
  );
  const dmResults = useQueries({
    queries: dmChannels.map(channel => ({
      queryKey: [
        'inbox-dm',
        workspaceId,
        channel.id,
        stateOf(channel.id)?.latestSeq ?? 0,
      ],
      queryFn: () => fetchMessages(workspaceId, channel.id, {limit: DM_PAGE}),
      enabled,
      staleTime: STALE_MS,
    })),
    combine: results => ({
      pages: results.map(r => r.data?.messages),
      isLoading: results.some(r => r.isLoading),
      allFailed: results.length > 0 && results.every(r => r.isError),
      updatedAtMs: results.reduce((m, r) => Math.max(m, r.dataUpdatedAt), 0),
    }),
  });

  const unreadChannelsAll = useMemo(
    () =>
      enabled
        ? channelsQuery.groups.channels.filter(channel => {
            const state = stateOf(channel.id);
            return state !== undefined && isUnreadSeq(state, state.latestSeq);
          })
        : [],
    [enabled, channelsQuery.groups.channels, stateOf],
  );
  const unreadChannels = useMemo(
    () => unreadChannelsAll.slice(0, THREAD_CHANNEL_CAP),
    [unreadChannelsAll],
  );
  const channelResults = useQueries({
    queries: unreadChannels.map(channel => ({
      queryKey: [
        'inbox-thread-roots',
        workspaceId,
        channel.id,
        stateOf(channel.id)?.latestSeq ?? 0,
      ],
      queryFn: () =>
        fetchMessages(workspaceId, channel.id, {limit: THREAD_PAGE}),
      enabled,
      staleTime: STALE_MS,
    })),
    combine: results => ({
      pages: results.map(r => r.data?.messages),
      isLoading: results.some(r => r.isLoading),
      allFailed: results.length > 0 && results.every(r => r.isError),
      updatedAtMs: results.reduce((m, r) => Math.max(m, r.dataUpdatedAt), 0),
    }),
  });

  const roots = useMemo(() => {
    const found: Message[] = [];
    channelResults.pages.forEach((page, index) => {
      const channel = unreadChannels[index];
      if (!channel || !page) return;
      const state = stateOf(channel.id);
      for (const message of page) {
        if (!uuidEq(message.authorMemberId, selfId)) continue;
        const rollup = threadRollup(message);
        if (rollup === null || !isUnreadSeq(state, rollup.lastReplySeq)) continue;
        found.push(message);
      }
    });
    return found
      .sort(
        (a, b) =>
          (threadRollup(b)?.lastReplySeq ?? 0) -
          (threadRollup(a)?.lastReplySeq ?? 0),
      )
      .slice(0, THREAD_ROOT_CAP);
  }, [channelResults.pages, unreadChannels, stateOf, selfId]);

  const replyResults = useQueries({
    queries: roots.map(root => ({
      queryKey: [
        'inbox-thread-reply',
        workspaceId,
        root.id,
        threadRollup(root)?.lastReplySeq ?? 0,
      ],
      queryFn: () =>
        fetchThreadReplies(workspaceId, root.channelId, root.id, undefined, 200),
      enabled,
      staleTime: STALE_MS,
    })),
    combine: results => ({
      lastReplies: results.map(r => {
        const texts = (r.data?.messages ?? []).filter(m => m.type === 'text');
        return texts.length > 0 ? texts[texts.length - 1] : undefined;
      }),
      isLoading: results.some(r => r.isLoading),
    }),
  });

  const nowMs = useNow();
  const entries = useMemo(() => {
    const dms = dmChannels.map((channel, index) => {
      const messages = dmResults.pages[index];
      if (!messages) return null;
      return dmEntry({ formatMessage,

        channelId: channel.id,
        channelLabel: context.labelFor(channel.id),
        place: context.placeFor(channel.id),
        readState: stateOf(channel.id),
        messages,
        selfMemberId: selfId,
        actorFor: context.actorFor,
        nowMs,
      });
    });
    const mentions = mentionResults.messages.map(message =>
      mentionEntry(
        formatMessage,
        message,
        context.actorFor(message.authorMemberId),
        context.labelFor(message.channelId),
        nowMs,
        context.placeFor(message.channelId),
      ),
    );
    const threads = roots.map((root, index) =>
      threadEntry({ formatMessage,

        root,
        channelLabel: context.labelFor(root.channelId),
        place: context.placeFor(root.channelId),
        readState: stateOf(root.channelId),
        lastReply: replyResults.lastReplies[index],
        selfMemberId: selfId,
        actorFor: context.actorFor,
        nowMs,
      }),
    );
    const tasks = needsAction.items.map(item => taskEntry(formatMessage, item, nowMs));
    const composed = composeMailbox({
      dms,
      mentions,
      threads,
      tasks,
      dmChannelIds: new Set(
        channelsQuery.groups.dms.map(c => c.id.toLowerCase()),
      ),
    });
    return foldAgentTalks(composed, agentTalkIds(channelsQuery.groups.dms, context.directory), formatMessage);
  }, [
    dmChannels,
    dmResults.pages,
    mentionResults.messages,
    roots,
    replyResults.lastReplies,
    needsAction.items,
    channelsQuery.groups.dms,
    context,
    stateOf,
    selfId,
    nowMs,
    formatMessage,
  ]);

  const sources = [
    {attempted: dmChannels.length > 0, failed: dmResults.allFailed},
    {
      attempted: (readStates.data ?? []).some(s => s.mentionCount > 0),
      failed: mentionResults.allFailed,
    },
    {attempted: unreadChannels.length > 0, failed: channelResults.allFailed},
    {
      attempted: tasksProvided && !needsAction.absent,
      failed: needsAction.error,
    },
  ];
  const tried = sources.filter(source => source.attempted);
  const error =
    enabled &&
    (channelsQuery.isError ||
      (tried.length > 0 && tried.every(source => source.failed)));

  const capped =
    channelsQuery.groups.dms.length > DM_CHANNEL_CAP ||
    unreadChannelsAll.length > THREAD_CHANNEL_CAP;

  const refetch = useCallback(() => {
    return Promise.all([
      readStates.refetch(),
      needsAction.refetch(),
      // 무효화는 실패해도 조용히 끝난다: 실패까지 말해 주는 쪽으로 읽는다(#3962).
      invalidateAndReport(
        client,
        ['inbox-dm', 'inbox-mentions', 'inbox-thread-roots', 'inbox-thread-reply'].map(
          key => [key, workspaceId],
        ),
      ),
    ]);
  }, [readStates, needsAction, client, workspaceId]);

  return {
    source: 'composed',
    hasMore: false,
    isFetchingMore: false,
    fetchMore: () => undefined,
    entries,
    mentionRenotify: null,
    mentionRenotifyExclusion: null,
    teamMemoryNotices: [],
    signalItems: [],
    isLoading:
      enabled &&
      (context.isLoading ||
        channelsQuery.isLoading ||
        readStates.isLoading ||
        dmResults.isLoading ||
        mentionResults.isLoading ||
        channelResults.isLoading ||
        (tasksProvided && needsAction.isLoading)),
    error,
    capped,
    updatedAtMs: Math.max(
      dmResults.updatedAtMs,
      mentionResults.updatedAtMs,
      channelResults.updatedAtMs,
      needsAction.updatedAtMs,
      readStates.dataUpdatedAt,
    ),
    refetch,
  };
}
