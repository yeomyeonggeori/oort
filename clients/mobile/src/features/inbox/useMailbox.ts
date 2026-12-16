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
import type {
  InboxServerFilter,
  ServerInboxPage,
  ServerMentionRenotify,
  TeamMemoryAdminNotice,
} from '@momo/core/features/inbox/serverInbox';
import {
  excludeRenotifiedEntry,
  resolveVisibleMentionRenotify,
} from '@momo/core/features/timeline/mentionRenotify';
import {mailboxSource} from '@momo/core/features/inbox/source';
import {actorToken, relativeLabel} from '@momo/core/features/inbox/model';
import {idKey} from '@momo/core/features/workspace/directory';
import type {InfiniteData} from '@tanstack/react-query';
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
  useInfiniteQuery,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef} from 'react';
import {useNow} from '../../lib/useNow';
import {invalidateAndReport} from '../../query/invalidateReport';
import {useSession} from '../../session/useSession';
import {useChannels, useReadStates} from '../workspace/queries';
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
// 장애로 보여 준다. 폰은 개인 채널 구독이 아직 없다(`subscribeInbox` 미연결): 화면이
// 보이게 될 때·앱이 앞으로 돌아올 때(`InboxScreen`)와 당겨서 새로고침할 때 다시 읽는다.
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
  /** 서버 투영 첫 페이지의 팀 기억 관리자 알림(#7381 · #7411). 구 서버·비어 있으면 `[]`. */
  teamMemoryNotices: TeamMemoryAdminNotice[];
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

function toServerFilter(filter: MailboxFilter): InboxServerFilter {
  return filter === 'task' ? 'all' : filter;
}

/** 이 서버에 인박스 투영이 있는가. 세션 동안 한 번만 묻는다. */
function useInboxSurface(enabled: boolean) {
  const {workspaceId} = useSession();
  return useQuery({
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

export function useMailbox(
  enabled: boolean,
  filter: MailboxFilter = 'all',
  displayFilter?: string,
): Mailbox {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const queryClient = useQueryClient();
  const lastAccountScope = useRef<string>(`${workspaceId.toLowerCase()}|${member.id.toLowerCase()}`);
  const currentAccountScope = `${workspaceId.toLowerCase()}|${member.id.toLowerCase()}`;
  const accountSwitched = lastAccountScope.current !== currentAccountScope;
  useEffect(() => {
    if (lastAccountScope.current !== currentAccountScope) {
      lastAccountScope.current = currentAccountScope;
      queryClient.removeQueries({queryKey: ['inbox']});
    }
  }, [currentAccountScope, queryClient]);
  const context = useFeedContext();
  const channelsQuery = useChannels(workspaceId);
  const tasksProvided = isSurfaceProvided('approvals');
  const needsAction = useNeedsAction(enabled && tasksProvided);
  const surface = useInboxSurface(enabled);
  const absent = surface.data === 'absent';
  const serverOn = enabled && !absent && (surface.data === 'present' || surface.isError);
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
  const query = useInfiniteQuery({
    queryKey: ['inbox', workspaceId, serverFilter],
    initialPageParam: undefined as string | undefined,
    queryFn: ({pageParam}) =>
      fetchInbox(workspaceId, {
        filter: serverFilter,
        limit: PAGE_SIZE,
        ...(pageParam === undefined ? {} : {cursor: pageParam}),
      }),
    getNextPageParam: (last: ServerInboxPage) => last.nextCursor ?? undefined,
    enabled: serverOn,
    staleTime: STALE_MS,
  });

  const activeChannelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ch of channelsQuery.groups.channels) ids.add(idKey(ch.id));
    for (const ch of channelsQuery.groups.dms) ids.add(idKey(ch.id));
    return ids;
  }, [channelsQuery.groups]);
  const channelsLoaded = !channelsQuery.isPending && channelsQuery.data !== undefined;
  const effectiveFilter = displayFilter ?? filter;

  const {entries, mentionRenotify} = useMemo(() => {
    const tasks = needsAction.items
      .map(item => taskEntry(formatMessage, item, nowMs))
      .filter((entry): entry is MailboxEntry => entry !== null);
    const pages = query.data?.pages ?? [];
    const allItems = pages.flatMap(page => page.items);
    const visible = accountSwitched
      ? null
      : resolveVisibleMentionRenotify({
          source: serverOn ? 'server' : 'probing',
          renotify: pages[0]?.mentionRenotify,
          filter: effectiveFilter,
          nowMs,
          items: allItems,
          readStatesByChannel: readStates.byChannel,
          activeChannelIds,
          channelsLoaded,
        });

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

    // 서버가 준 순서가 정본이다. 처리할 일만 맨 위에 둔다.
    return {
      entries: [...orderMailbox(tasks), ...excludeRenotifiedEntry(server, visible)],
      mentionRenotify: renotifyView,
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
    formatMessage,
  ]);

  const teamMemoryNotices = useMemo<TeamMemoryAdminNotice[]>(
    () => query.data?.pages?.[0]?.teamMemoryNotices ?? [],
    [query.data],
  );

  const refetch = useCallback((): Promise<unknown> => {
    return Promise.all([
      surface.isError ? surface.refetch() : query.refetch(),
      needsAction.refetch(),
    ]);
  }, [surface, query, needsAction]);

  if (absent) return {...composed, source: 'composed'};

  return {
    source: serverOn ? 'server' : 'probing',
    // 투영이 답하지 못했는데 승인만 그리면 그것이 인박스 전부로 읽힌다: 오류를 말한다.
    entries: serverOn && !(query.isError && !query.data) ? entries : [],
    mentionRenotify:
      serverOn && !(query.isError && !query.data) ? mentionRenotify : null,
    teamMemoryNotices: serverOn && !(query.isError && !query.data) ? teamMemoryNotices : [],
    hasMore: query.hasNextPage,
    isFetchingMore: query.isFetchingNextPage,
    fetchMore: () => void query.fetchNextPage(),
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
 */
export function useMarkInboxItemRead() {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  const invalidateMailbox = useInvalidateMailbox();
  return useCallback(
    (entry: MailboxEntry) => {
      if (entry.itemId === undefined || !entry.unread) return;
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
  const invalidateMailbox = useInvalidateMailbox();
  return useCallback(
    (notice: TeamMemoryAdminNotice) => {
      if (notice.readAtMs !== null) return;
      void markInboxItemRead(workspaceId, notice.id)
        .then(() => invalidateMailbox())
        .catch(() => undefined);
    },
    [workspaceId, invalidateMailbox],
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
    return composeMailbox({
      dms,
      mentions,
      threads,
      tasks,
      dmChannelIds: new Set(
        channelsQuery.groups.dms.map(c => c.id.toLowerCase()),
      ),
    });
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
    teamMemoryNotices: [],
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
