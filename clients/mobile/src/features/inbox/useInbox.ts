import {agentOwnerName} from '@momo/core/features/agents/agentOwner';
import {missingMemberLabelKey} from '@momo/core/features/workspace/directory';
import {
  fetchAgentRuns,
  fetchApprovals,
  updateReadState,
  uuidEq,
  type ApprovalStatus,
  type Channel,
} from '@momo/core/lib/api';
import {
  approvalItem,
  mentionItem,
  orderFeed,
  runItem,
  type ActorNames,
  type FeedItem,
} from '@momo/core/features/inbox/model';
import {serverSaysAbsent} from '@momo/core/features/capabilities/serverSurfaces';
import {canDecideApproval} from '@momo/core/features/approvals/canDecide';
import {agentCallItem, isOthersAgentCall} from '@momo/core/features/inbox/agentCallItem';
import {
  mailboxPlace,
  type MailboxPlace,
  type MailboxWireChannel,
} from '@momo/core/features/inbox/source';
import {
  channelLabel,
  memberFor,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {useQueries, useQuery, useQueryClient} from '@tanstack/react-query';
import {useCallback, useMemo, useSyncExternalStore} from 'react';
import {
  runProgressSnapshot,
  subscribeRunProgress,
} from '../agents/agentRunProgressStore';
import {useNow} from '../../lib/useNow';
import {invalidateAndReport} from '../../query/invalidateReport';
import {
  readIntentWire,
  type ReadAdvertisementReason,
} from '../readState/advertise';
import {useSession} from '../../session/useSession';
import {
  useChannels,
  useDirectory,
  useInvalidateReadStates,
  useReadStates,
  workspaceKeys,
} from '../workspace/queries';
import {fetchMentionsAfter} from './mentions';
import {useMaskItem, useMaskRun} from '../moderation/maskInbox';

import {useFormatMessage} from '../../i18n/useFormatMessage';
// =============================================================================
// The inbox feeds.
//
// Host wiring by ADR-0137 D3 (react-query hooks are explicitly not in the core),
// built to the same shape as `clients/web/src/features/inbox/useInbox.ts` —
// same query keys, same `combine` policy, same staleness. **Every row is built
// by the core**: `approvalItem`, `mentionItem`, `runItem` and `orderFeed` decide
// the sentence, the outcome word, the tone and the order. Nothing in this file
// writes user-facing copy about a row.
//
// ## `error` means EVERY source failed
//
// Not "a source failed". The three feeds fan out over channels, and on a phone
// one of eight requests failing on a lift ride is normal. Rendering the whole
// inbox as broken because of it would hide the seven answers that arrived. A
// partial result renders, and the aggregate only reports failure when there is
// genuinely nothing to show.
//
// ## 세 피드 중 어두운 것은 이제 없다
//
// **이 문단은 두 번 정정됐다.** 첫 판(2026-08-02 측정)은 `approvals` 와
// `agentRunHistory` 가 둘 다 `provided: false` 라고 적었다. 2026-08-05 에
// `approvals` 를 지웠다 — #979 가 그 라우트를 올렸고, `InboxScreen` 머리말은 이미
// 그 사실을 알고 있어서 **같은 저장소 안에서 두 주석이 반대를 말하고 있었다.**
// 2026-08-10 에 `agentRunHistory` 도 지운다: #1223 이 읽기 3경로를 올렸다.
//
// 그래서 이 문단이 지금 남기는 것은 상태가 아니라 **규율**이다. 판정은 언제나
// `@momo/core/features/capabilities/serverSurfaces` 표가 하고, 화면은
// `availableInboxFilters` 로 탭을 감춘다 — 사람은 언제나 비어 있을 탭을 보지
// 않고, 어떤 경로가 랜딩하는 날 바뀌는 것은 표의 한 줄뿐이다. 두 번 다 그랬다.
// 여기에 상태를 다시 적지 말 것: 그러면 세 번째 낡은 주석이 된다.
//
// (U4-4 M1 이 이 표면 위에 타임라인 승인 컨트롤을 세우면서 첫 정정을 했다 — 그
// goal 이 「승인 경로가 어둡다」는 낡은 주석을 근거로 취소될 뻔했다.)
// =============================================================================

/** Feeds hold their answers this long before a refetch is considered. */
const FEED_STALE_MS = 15_000;
/** How many channels the work-run fan-out may touch. */
const RUN_CHANNEL_CAP = 12;

export interface Feed {
  items: FeedItem[];
  isLoading: boolean;
  /** True only when every source failed; a partial result still renders. */
  error: boolean;
  /**
   * 서버가 이 목록의 경로를 **모른다고 직접 답했다**(404/405/501) — goal M-AP1 3R N-A.
   *
   * `error`와 따로 있어야 하는 이유는 정적 판정이 방금 뒤집혔기 때문이다:
   * `serverSurfaces`의 승인 줄은 이제 `provided: true`이고(라우트가 코드에 올라갔다),
   * 그러니 아직 그 라우트를 **배포하지 않은** 서버에 붙으면 이 목록은 404를 받는다.
   * 그 404를 `error`로만 세면 화면은 "인박스를 불러오지 못했습니다 / 다시 시도"를
   * 그리고, 다시 시도해도 영영 같은 답이 온다. 아직 없는 기능은 장애가 아니다.
   *
   * 판정은 발명하지 않고 웹과 **같은 한 벌**(`serverSaysAbsent`)을 쓴다.
   */
  absent: boolean;
  /** Newest successful fetch across the sources. */
  updatedAtMs: number;
  /**
   * 이 피드를 다시 읽는다. **끝날 때 이행되는** 프로미스를 돌려준다 — 당겨서
   * 새로고침(goal RN-B4b / #1026)의 스피너가 그것을 기다린다. `void` 였다면
   * 스피너는 요청이 아니라 시계를 기다리게 되고, 그것은 진행률의 모양을 한 거짓말이다.
   */
  refetch: () => Promise<unknown>;
}

const SETTLED_STATUSES: ApprovalStatus[] = ['approved', 'rejected', 'expired'];

/**
 * 없는 경로는 다시 물어보지 않는다 (3R N-A).
 *
 * 404/405/501은 두 번 물어도 같은 답이 온다. 그 한 번의 재시도는 미제공 판정을
 * 왕복 하나만큼 늦추면서 아무것도 바꾸지 못하고, 폰에서는 그 왕복이 라디오를 켠다.
 * 그 밖의 실패(네트워크 블립·5xx)는 기본 정책 그대로 한 번 더 물어본다.
 */
function retryUnlessAbsent(failureCount: number, error: unknown): boolean {
  if (serverSaysAbsent(error)) return false;
  return failureCount < 1;
}

// ---- shared resolution ----------------------------------------------------

export interface FeedContext {
  directory: Directory;
  /** 내 채널 목록. */
  channels: readonly Channel[];
  labelFor: (channelId: string) => string;
  /**
   * 받은함 출처 줄의 장소(#5696, 코어 `mailboxPlace` — 웹과 같은 판정). 내 채널 목록에 있으면 그 채널로, 없으면
   * `wire`(서버 항목이 준 채널 사실)만으로 짓는다 — 목록에 없는 채널의 이름을 다른 곳에서 끌어오지 않는다.
   */
  placeFor: (channelId: string, wire?: MailboxWireChannel) => MailboxPlace;
  actorFor: (memberId: string) => ActorNames;
  isLoading: boolean;
}

export function useFeedContext(): FeedContext {
  const {member, workspaceId} = useSession();
  const channelsQuery = useChannels(workspaceId);
  const directoryQuery = useDirectory(workspaceId);
  const {directory} = directoryQuery;
  const selfId = member.id;

  const formatMessage = useFormatMessage();
  const channels = useMemo(
    () => [...channelsQuery.groups.channels, ...channelsQuery.groups.dms],
    [channelsQuery.groups],
  );

  const labelFor = useCallback(
    (channelId: string) => {
      const channel = channels.find(candidate => uuidEq(candidate.id, channelId));
      // An id we cannot resolve is shown as an id, never as a made-up name.
      if (!channel) return channelId.slice(0, 8);
      return channelLabel(formatMessage, channel, directory, selfId);
    },
    [formatMessage, channels, directory, selfId],
  );

  const placeFor = useCallback(
    (channelId: string, wire?: MailboxWireChannel): MailboxPlace =>
      mailboxPlace({
        formatMessage,
        channel: channels.find(candidate => uuidEq(candidate.id, channelId)),
        ...(wire === undefined ? {} : {wire}),
        directory,
        selfMemberId: selfId,
      }),
    [formatMessage, channels, directory, selfId],
  );

  const actorFor = useCallback(
    (memberId: string): ActorNames => {
      const found = memberFor(directory, memberId);
      if (!found) {
        return {
          name: formatMessage(missingMemberLabelKey(directory)),
          isAgent: false,
        };
      }
      return {
        name: found.displayName,
        handle: found.kind === 'agent' ? found.handle : undefined,
        isAgent: found.kind === 'agent',
        // 코메토처럼 팀이 함께 쓰는 에이전트에는 주인이 없다(#8092).
        ownerName: agentOwnerName(found, directory) ?? undefined,
      };
    },
    [formatMessage, directory],
  );

  const isLoading = channelsQuery.isLoading || directoryQuery.isLoading;

  // Stable identity: each feed memoises its rows against this object, so a fresh
  // one per render would rebuild every row on every keystroke elsewhere.
  return useMemo(
    () => ({directory, channels, labelFor, placeFor, actorFor, isLoading}),
    [directory, channels, labelFor, placeFor, actorFor, isLoading],
  );
}

// ---- 결정 대기 -------------------------------------------------------------

/**
 * 결정이 기록된 뒤 원장을 다시 읽는다 (goal M-AP1, web의 같은 이름과 같은 규칙).
 *
 * `pending` 페이지만이 아니라 **모든 status 페이지**를 무효화한다: 결정은 행을 한
 * 페이지에서 다른 페이지로 옮기므로, 떠난 쪽만 새로 읽으면 에이전트 피드가 이미
 * 끝난 결정을 계속 대기 중으로 그린다. 행이 어디로 갔는지는 서버의 답이고, 이
 * 클라이언트는 행을 스스로 옮기지 않는다.
 */
export function useInvalidateApprovals(): () => void {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries({queryKey: ['approvals', workspaceId]});
  }, [client, workspaceId]);
}

/**
 * 인박스가 서 있는 두 원장을 다시 읽는다 (goal RN-B4d / #1020).
 *
 * `useInvalidateApprovals` 와 나란히 있지만 하는 말이 다르다. 그쪽은 **내가 방금
 * 결정했다** — 승인 원장 하나면 충분하다. 이쪽은 **저쪽에서 무언가 움직였다** 이고,
 * 그러면 결정 대기 목록과 에이전트 실행 목록이 둘 다 낡는다. 인박스의 세 탭 중
 * 둘이 이 두 키 위에 서 있다.
 *
 * 키 접두사로 무효화하는 것도 `useAgentFeed.refetch` 와 같은 이유다: 이 피드는 승인
 * 4개 상태 페이지와 채널 12개로 부챗살처럼 퍼지고, 그 모양은 채널 목록이 바뀔 때마다
 * 바뀐다. 접두사는 지금 마운트된 것을 전부 잡는다.
 */
export function useInvalidateInboxLedgers(): () => void {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries({queryKey: ['approvals', workspaceId]});
    void client.invalidateQueries({queryKey: ['agent-runs', workspaceId]});
  }, [client, workspaceId]);
}

/**
 * 결정 대기(승인 원장)의 피드. `isLoading`은 채널·디렉터리(`context`)가 아직 오는 중인 것까지 센다 —
 * 줄의 이름이 id 조각으로 그려지는 순간을 막으려는 값이다. 원장이 **자기** 첫 응답을 기다리는지만
 * 알아야 하는 자리(인박스 목록이 「비어 있어요」를 말해도 되는가)는 `ledgerLoading`을 읽는다(#5116).
 */
export interface NeedsActionFeed extends Feed {
  ledgerLoading: boolean;
}

export function useNeedsAction(enabled: boolean): NeedsActionFeed {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const context = useFeedContext();
  const progress = useSyncExternalStore(
    subscribeRunProgress,
    runProgressSnapshot,
    runProgressSnapshot,
  );
  const query = useQuery({
    queryKey: ['approvals', workspaceId, 'pending'],
    queryFn: () => fetchApprovals(workspaceId, 'pending'),
    enabled,
    staleTime: FEED_STALE_MS,
    retry: retryUnlessAbsent,
  });

  const nowMs = useNow();
  const mask = useMaskItem();
  const items = useMemo(() => {
    return orderFeed(
      (query.data ?? []).flatMap(approval => {
        // 막 끝난 승인은 원장을 다시 읽을 때까지 결과를 말하며 남는다.
        if (approval.status === 'pending' && !canDecideApproval(approval, member.id)) return [];
        const item = agentCallItem(
          approvalItem(
            formatMessage,
            approval,
            context.actorFor(approval.requestedBy),
            context.labelFor(approval.channelId),
            nowMs,
            {
              run: progress
                .get(approval.channelId.toLowerCase())
                ?.find(run => uuidEq(run.id, approval.runId)),
              viewerId: member.id,
            },
          ),
          approval,
          {formatMessage, viewerId: member.id, channels: context.channels, directory: context.directory, nowMs},
        );
        return item === null ? [] : [mask(item, approval.requestMessageId, null)];
      }),
    );
  }, [query.data, context, nowMs, progress, formatMessage, mask, member.id]);

  return {
    items,
    isLoading: query.isLoading || context.isLoading,
    ledgerLoading: query.isLoading,
    error: query.isError,
    absent: serverSaysAbsent(query.error),
    updatedAtMs: query.dataUpdatedAt,
    refetch: () => query.refetch(),
  };
}

/**
 * 이미 결정된 승인 원장(approved · rejected · expired) — 「처리할 일」 칩의
 * 「끝난 일」 묶음(P1-A4 · #7512)에 쓴다. `useAgentFeed`와 같은 쿼리 키를 공유한다.
 */
export function useSettledApprovals(enabled: boolean): Feed {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const context = useFeedContext();
  const client = useQueryClient();
  const progress = useSyncExternalStore(
    subscribeRunProgress,
    runProgressSnapshot,
    runProgressSnapshot,
  );

  const queries = useQueries({
    queries: SETTLED_STATUSES.map(status => ({
      queryKey: ['approvals', workspaceId, status],
      queryFn: () => fetchApprovals(workspaceId, status),
      enabled,
      staleTime: FEED_STALE_MS,
      retry: retryUnlessAbsent,
    })),
    combine: results => ({
      approvals: results.flatMap(result => result.data ?? []),
      isLoading: results.some(result => result.isLoading),
      allFailed: results.length > 0 && results.every(result => result.isError),
      absent: results.length > 0 && results.every(result => serverSaysAbsent(result.error)),
      updatedAtMs: results.reduce((max, result) => Math.max(max, result.dataUpdatedAt), 0),
    }),
  });

  const nowMs = useNow();
  const mask = useMaskItem();
  const items = useMemo(() => {
    return orderFeed(
      // 남이 답한 부르기 요청은 내가 끝낸 일이 아니다(#8126).
      queries.approvals.filter(approval => !isOthersAgentCall(approval, member.id)).map(approval =>
        mask(
          approvalItem(
            formatMessage,
            approval,
            context.actorFor(approval.requestedBy),
            context.labelFor(approval.channelId),
            nowMs,
            {
              run: progress
                .get(approval.channelId.toLowerCase())
                ?.find(run => uuidEq(run.id, approval.runId)),
            },
          ),
          approval.requestMessageId,
          null,
        ),
      ),
    );
  }, [queries.approvals, context, nowMs, progress, formatMessage, mask, member.id]);

  const refetch = useCallback(
    () =>
      invalidateAndReport(client, [['approvals', workspaceId]], {
        ignoreError: serverSaysAbsent,
      }),
    [client, workspaceId],
  );

  return {
    items,
    isLoading: queries.isLoading || context.isLoading,
    error: queries.allFailed,
    absent: queries.absent,
    updatedAtMs: queries.updatedAtMs,
    refetch,
  };
}

// ---- 멘션 ------------------------------------------------------------------

/**
 * 서버가 멘션이라고 센 채널의 메시지 행들. `useMentions`(피드)와 전체 목록이 같은
 * 쿼리 키를 공유하므로 두 번 가져오지 않는다.
 */
export function useMentionMessages(enabled: boolean) {
  const {member, workspaceId} = useSession();
  const readStates = useReadStates(workspaceId);
  const selfId = member.id;

  // P7: the SERVER says which channels hold unread mentions. This client only
  // fetches the rows behind a count it was given; it never scans for mentions.
  const pending = useMemo(
    () => (readStates.data ?? []).filter(state => state.mentionCount > 0),
    [readStates.data],
  );

  const results = useQueries({
    queries: pending.map(state => ({
      queryKey: [
        'inbox-mentions',
        workspaceId,
        state.channelId,
        state.lastReadSeq,
        state.mentionCount,
      ],
      queryFn: () =>
        fetchMentionsAfter(
          workspaceId,
          state.channelId,
          state.lastReadSeq,
          selfId,
          state.mentionCount,
        ),
      enabled,
      staleTime: FEED_STALE_MS,
    })),
    combine: queryResults => ({
      messages: queryResults.flatMap(result => result.data ?? []),
      isLoading: queryResults.some(result => result.isLoading),
      allFailed:
        queryResults.length > 0 && queryResults.every(result => result.isError),
      updatedAtMs: queryResults.reduce(
        (max, result) => Math.max(max, result.dataUpdatedAt),
        0,
      ),
    }),
  });
  return {results, readStates};
}

export function useMentions(enabled: boolean): Feed {
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const context = useFeedContext();
  const client = useQueryClient();
  const {results, readStates} = useMentionMessages(enabled);

  const nowMs = useNow();
  const mask = useMaskItem();
  const items = useMemo(() => {
    return orderFeed(
      results.messages.map(message =>
        mask(
          mentionItem(
            formatMessage,
            message,
            context.actorFor(message.authorMemberId),
            context.labelFor(message.channelId),
            nowMs,
          ),
          message.id,
          message,
        ),
      ),
    );
  }, [results.messages, context, nowMs, formatMessage, mask]);

  // Depends on the query CLIENT, not on the `readStates` object — that object is
  // `{...query, byChannel}`, a fresh identity every render, which would make this
  // callback unstable and quietly break the first `useEffect` that lists it as a
  // dependency (the next batch's timeline will).
  const refetch = useCallback(
    () =>
      // 실패까지 말해 준다: 당겨서 새로고침이 실패에 성공 햅틱을 내지 않게(#3962).
      invalidateAndReport(client, [
        workspaceKeys.readState(workspaceId),
        ['inbox-mentions', workspaceId],
      ]),
    [client, workspaceId],
  );

  return {
    items,
    isLoading: readStates.isLoading || context.isLoading || results.isLoading,
    error: readStates.isError || results.allFailed,
    // 멘션은 read-state 투영과 메시지 읽기 위에 서 있고 둘 다 어느 세대의 서버에나
    // 있다(`serverSurfaces`에 이 표면의 줄이 없는 이유가 그것이다). 이 탭이
    // 실패했다면 그것은 장애이지 미제공이 아니다.
    absent: false,
    updatedAtMs: Math.max(results.updatedAtMs, readStates.dataUpdatedAt),
    refetch,
  };
}

// ---- 에이전트 --------------------------------------------------------------

export function useAgentFeed(enabled: boolean, ownedBy: string): Feed {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const context = useFeedContext();
  const progress = useSyncExternalStore(
    subscribeRunProgress,
    runProgressSnapshot,
    runProgressSnapshot,
  );
  const channelsQuery = useChannels(workspaceId);
  const client = useQueryClient();

  const runChannelIds = useMemo(
    () =>
      [...channelsQuery.groups.channels, ...channelsQuery.groups.dms]
        .slice(0, RUN_CHANNEL_CAP)
        .map(channel => channel.id),
    [channelsQuery.groups],
  );

  const approvalQueries = useQueries({
    queries: (['pending' as ApprovalStatus, ...SETTLED_STATUSES]).map(status => ({
      queryKey: ['approvals', workspaceId, status],
      queryFn: () => fetchApprovals(workspaceId, status),
      enabled,
      staleTime: FEED_STALE_MS,
      retry: retryUnlessAbsent,
    })),
    combine: queryResults => ({
      approvals: queryResults.flatMap(result => result.data ?? []),
      isLoading: queryResults.some(result => result.isLoading),
      allFailed: queryResults.every(result => result.isError),
      absent: queryResults.every(result => serverSaysAbsent(result.error)),
      updatedAtMs: queryResults.reduce(
        (max, result) => Math.max(max, result.dataUpdatedAt),
        0,
      ),
    }),
  });

  const runQueries = useQueries({
    queries: runChannelIds.map(channelId => ({
      queryKey: ['agent-runs', workspaceId, channelId],
      queryFn: () => fetchAgentRuns(workspaceId, channelId),
      enabled,
      staleTime: FEED_STALE_MS,
      retry: retryUnlessAbsent,
    })),
    combine: queryResults => ({
      runs: queryResults.flatMap(result => result.data ?? []),
      isLoading: queryResults.some(result => result.isLoading),
      // Vacuously true for an empty fan-out, so a workspace with no channels
      // lets the approval source decide whether the feed is broken.
      allFailed: queryResults.every(result => result.isError),
      // 같은 공허참 규약. 채널이 0개인 워크스페이스에서는 승인 원장 쪽이 이 피드의
      // 제공 여부를 혼자 정한다.
      absent: queryResults.every(result => serverSaysAbsent(result.error)),
      updatedAtMs: queryResults.reduce(
        (max, result) => Math.max(max, result.dataUpdatedAt),
        0,
      ),
    }),
  });

  const nowMs = useNow();
  const mask = useMaskItem();
  const maskRun = useMaskRun();
  const items = useMemo(() => {
    // ADR-0131: an agent has a human who is accountable for it, and this tab is
    // "what did MY agents do" — not "what did every agent in the workspace do".
    const mine = (memberId: string): boolean => {
      const found = memberFor(context.directory, memberId);
      return uuidEq(found?.ownerHumanId, ownedBy);
    };
    const rows: FeedItem[] = [];
    for (const approval of approvalQueries.approvals) {
      if (!mine(approval.requestedBy)) continue;
      rows.push(
        mask(
          approvalItem(
            formatMessage,
            approval,
            context.actorFor(approval.requestedBy),
            context.labelFor(approval.channelId),
            nowMs,
            {
              run: progress
                .get(approval.channelId.toLowerCase())
                ?.find(run => uuidEq(run.id, approval.runId)),
              viewerId: member.id,
            },
          ),
          approval.requestMessageId,
          null,
        ),
      );
    }
    for (const run of runQueries.runs) {
      if (!mine(run.agentMemberId)) continue;
      rows.push(
        runItem(
          formatMessage,
          maskRun(run),
          context.actorFor(run.agentMemberId),
          context.labelFor(run.channelId),
          nowMs,
        ),
      );
    }
    return orderFeed(rows);
  }, [approvalQueries.approvals, runQueries.runs, context, ownedBy, nowMs, progress, formatMessage, mask, maskRun, member.id]);

  // Invalidation rather than a list of `refetch()` calls: this feed fans out
  // over four approval status pages and up to twelve channels, and the fan-out
  // changes shape as the channel list does. Invalidating the two key prefixes
  // catches every query that is actually mounted, including ones added since
  // this callback was created.
  const refetch = useCallback(
    () =>
      invalidateAndReport(
        client,
        [
          ['approvals', workspaceId],
          ['agent-runs', workspaceId],
        ],
        // 이 서버에는 그 원장이 없다는 답은 화면이 미제공 상태로 접는다(`absent`): 실패가 아니다.
        {ignoreError: serverSaysAbsent},
      ),
    [client, workspaceId],
  );

  return {
    items,
    isLoading:
      context.isLoading || approvalQueries.isLoading || runQueries.isLoading,
    error: approvalQueries.allFailed && runQueries.allFailed,
    // 이 피드는 두 원장 위에 서 있다. 한쪽만 없으면 남은 쪽이 답할 수 있으므로
    // 미제공이 아니다 — 둘 다 "그런 경로 없다"고 답했을 때만 표면이 없는 것이다.
    absent: approvalQueries.absent && runQueries.absent,
    updatedAtMs: Math.max(approvalQueries.updatedAtMs, runQueries.updatedAtMs),
    refetch,
  };
}

// ---- read cursor -----------------------------------------------------------

/**
 * Unread mention total, straight off the read-state projection (P7).
 *
 * The sidebar already holds this query, so the tab badge costs no extra request
 * and cannot disagree with the per-channel counts.
 */
export function useMentionCount(): number {
  const {workspaceId} = useSession();
  const readStates = useReadStates(workspaceId);
  return (readStates.data ?? []).reduce(
    (total, state) => total + state.mentionCount,
    0,
  );
}

/**
 * Mark a mention read by advancing the SERVER cursor past it (P7: the client
 * reports a position, the server owns the count). The row leaves the inbox
 * because the projection changed, not because this client hid it.
 *
 * The caller states WHY it is advancing (ADR-0178 D6, #1964) and this hook turns
 * that into the wire discriminator through `readIntentWire` — the one place that
 * decides it. Required rather than defaulted: a default here would be a silent
 * choice made on behalf of the next call site, and both wrong answers are bad
 * ones (a stray `explicit_open` erases a mark set on the desktop; a missing one
 * leaves every channel the phone opens marked forever).
 */
export function useMarkRead(): (
  channelId: string,
  seq: number,
  reason: ReadAdvertisementReason,
  options?: {markUnreadBeforeSeq?: number},
) => Promise<void> {
  const {workspaceId} = useSession();
  const invalidateReadStates = useInvalidateReadStates(workspaceId);
  const client = useQueryClient();
  return useCallback(
    async (
      channelId: string,
      seq: number,
      reason: ReadAdvertisementReason,
      options?: {markUnreadBeforeSeq?: number},
    ) => {
      await updateReadState(workspaceId, channelId, seq, {
        readIntent: readIntentWire(reason),
        ...(options?.markUnreadBeforeSeq !== undefined
          ? {markUnreadBeforeSeq: options.markUnreadBeforeSeq}
          : {}),
      });
      invalidateReadStates();
      await client.invalidateQueries({
        queryKey: ['inbox-mentions', workspaceId],
      });
    },
    [workspaceId, invalidateReadStates, client],
  );
}
