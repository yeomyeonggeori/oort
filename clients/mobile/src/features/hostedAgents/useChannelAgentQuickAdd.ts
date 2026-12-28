import {
  approveHostedTeamAgentQuickAdd,
  getHostedConnection,
  hostedConnectionsQueryKey,
  hostedSeatRequestsQueryKey,
  hostedTeamQuickAddQueryKey,
  listAddableHostedTeamAgents,
  listHostedConnections,
  listOwnHostedAgentSeatRequests,
  requestHostedAgentSeat,
  withdrawHostedAgentSeatRequest,
} from '@momo/core/features/hostedAgents/api';
import {isMyExternalAgent} from '@momo/core/features/hostedAgents/entry';
import {
  parseHostedConnection,
  parseHostedConnections,
  type HostedAgentConnection,
} from '@momo/core/features/hostedAgents/model';
import {
  buildPersonalAgentInviteRows,
  canRequestChannelPersonalAgent,
  canViewTeamQuickAdd,
  confirmPersonalSeatStatus,
  confirmTeamQuickAddSeated,
  filterQuickAddTeamCandidates,
  hasChannelGuests,
  hasOtherChannelAdmin,
  isQuickAddCandidateSafeToApprove,
  isQuickAddChannelEligible,
  quickAddRefusalFeedback,
  resolvePendingPersonalSeatRequestId,
  sortWithStableOrder,
  type PersonalAgentCardLocalState,
  type PersonalAgentInviteRow,
  type QuickAddCandidate,
  type QuickAddListResult,
} from '@momo/core/features/hostedAgents/quickAdd';
import type {HostedSeatRequestRow} from '@momo/core/features/hostedAgents/seatRequest';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {ApiError, fetchRoster, uuidEq, type MembershipRole} from '@momo/core/lib/api';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {useQueries, useQueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {workspaceKeys} from '../workspace/queries';

// =============================================================================
// 폰 채널 에이전트 빠른 추가 · 개인 1탭 요청 훅 (AI-U1 #7506).
//
// 웹 `useChannelAgentQuickAdd`와 같은 코어 · 같은 쿼리 키를 써서 기존 요청 카드
// (`SeatRequestCard`)와 상태를 공유하고, 방 전환 시 이전 응답을 버린다.
// =============================================================================

export type MobileTeamCardState =
  | {kind: 'added'; agentHandle: string}
  | {kind: 'already_seated'}
  | {kind: 'unconfirmed'}
  | {kind: 'rechecking'}
  | {kind: 'disconnected'; messageKey: PlainMessageKey}
  | {kind: 'permission_changed'; messageKey: PlainMessageKey}
  | {kind: 'locked'; messageKey: PlainMessageKey}
  | {kind: 'error'; messageKey: PlainMessageKey};

export type MobilePersonalCardState = PersonalAgentCardLocalState;

export function useMobileChannelAgentQuickAdd({
  workspaceId,
  channelId,
  viewerId,
  viewerRole,
  directory,
  offline,
  query,
}: {
  workspaceId: string;
  channelId: string;
  viewerId: string;
  viewerRole: MembershipRole | undefined;
  directory: Directory;
  offline: boolean;
  query: string;
}) {
  const client = useQueryClient();
  const viewer = useMemo(() => memberFor(directory, viewerId), [directory, viewerId]);
  const canRequestPersonal = canRequestChannelPersonalAgent(viewer, channelId);
  const isAdmin = canViewTeamQuickAdd(viewerRole) && canRequestPersonal;

  const activeChannelRef = useRef<string | null>(channelId);
  const inFlightTeamRef = useRef(new Set<string>());
  const inFlightPersonalRef = useRef(new Set<string>());

  const [pendingTeamIds, setPendingTeamIds] = useState<ReadonlySet<string>>(new Set());
  const [teamStates, setTeamStates] = useState<ReadonlyMap<string, MobileTeamCardState>>(
    new Map(),
  );
  const [retainedTeamCandidates, setRetainedTeamCandidates] = useState<
    ReadonlyMap<string, QuickAddCandidate>
  >(new Map());
  const [pendingPersonalIds, setPendingPersonalIds] = useState<ReadonlySet<string>>(new Set());
  const [withdrawingPersonalIds, setWithdrawingPersonalIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [personalStates, setPersonalStates] = useState<
    ReadonlyMap<string, MobilePersonalCardState>
  >(new Map());
  const teamOrderRef = useRef<Map<string, number>>(new Map());
  const personalOrderRef = useRef<Map<string, number>>(new Map());
  const teamFetchSeqRef = useRef(0);
  const [latestOkListSeq, setLatestOkListSeq] = useState(0);
  const [unsupportedAtListSeq, setUnsupportedAtListSeq] = useState<number | null>(null);

  useEffect(() => {
    const inFlightTeam = inFlightTeamRef.current;
    const inFlightPersonal = inFlightPersonalRef.current;
    activeChannelRef.current = channelId;
    inFlightTeam.clear();
    inFlightPersonal.clear();
    setPendingTeamIds(new Set());
    setTeamStates(new Map());
    setRetainedTeamCandidates(new Map());
    setPendingPersonalIds(new Set());
    setWithdrawingPersonalIds(new Set());
    setPersonalStates(new Map());
    teamOrderRef.current.clear();
    personalOrderRef.current.clear();
    setLatestOkListSeq(0);
    setUnsupportedAtListSeq(null);
    return () => {
      activeChannelRef.current = null;
      inFlightTeam.clear();
      inFlightPersonal.clear();
    };
  }, [channelId]);

  const teamQuery = useGuardedCachedQuery<QuickAddListResult>({
    queryKey: hostedTeamQuickAddQueryKey(workspaceId, channelId),
    queryFn: async () => {
      const requestedChannel = channelId;
      const res = await listAddableHostedTeamAgents(workspaceId, requestedChannel);
      if (res.kind === 'forbidden') throw new ApiError(403, 'forbidden');
      if (res.kind === 'notFound') throw new ApiError(404, 'not found');
      if (res.kind === 'failed') {
        if (res.status !== undefined) throw new ApiError(res.status, 'quick add list failed');
        throw new Error('quick add list failed');
      }
      if (activeChannelRef.current === requestedChannel && res.kind === 'ok') {
        const seq = ++teamFetchSeqRef.current;
        setLatestOkListSeq(seq);
      }
      return res;
    },
    enabled: isAdmin,
    retry: false,
  });

  const myExternalAgents = useMemo(
    () =>
      directory.members.filter(
        m => m.status === 'active' && isMyExternalAgent(m, viewerId),
      ),
    [directory.members, viewerId],
  );

  const connectionsQuery = useGuardedCachedQuery<HostedAgentConnection[]>({
    queryKey: hostedConnectionsQueryKey(workspaceId),
    queryFn: async () => parseHostedConnections(await listHostedConnections(workspaceId)),
    enabled: canRequestPersonal && myExternalAgents.length > 0,
    retry: false,
  });

  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);

  const myConnectionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const agent of myExternalAgents) {
      const conn = connections.find(c => uuidEq(c.agentMemberId, agent.id));
      if (conn) ids.add(conn.id);
    }
    return [...ids];
  }, [myExternalAgents, connections]);

  const ownRequestQueries = useQueries({
    queries: myConnectionIds.map(connectionId => ({
      queryKey: hostedSeatRequestsQueryKey(workspaceId, viewerId, connectionId),
      queryFn: () => listOwnHostedAgentSeatRequests(workspaceId, connectionId),
      enabled: canRequestPersonal,
      retry: false,
    })),
  });

  const ownRequestsByConnection = useMemo(() => {
    const map: Record<string, readonly HostedSeatRequestRow[] | undefined> = {};
    myConnectionIds.forEach((connectionId, index) => {
      const result = ownRequestQueries[index]?.data;
      if (result?.kind === 'ok') {
        map[connectionId] = result.requests;
      }
    });
    return map;
  }, [myConnectionIds, ownRequestQueries]);

  const teamData = teamQuery.data?.kind === 'ok' ? teamQuery.data.data : null;
  const teamFailed = teamQuery.isError && !teamQuery.denied;
  const teamFetching = isAdmin && teamQuery.isFetching;
  const teamRefetch = teamQuery.refetch;
  const retryTeamList = useCallback(async () => {
    if (!isAdmin || offline || teamFetching) return;
    await teamRefetch();
  }, [isAdmin, offline, teamFetching, teamRefetch]);
  // 승인 요청에서 미지원·기능 꺼짐이 돌아오면 새 목록 응답으로 지원을 다시 확인할 때까지 승인을 잠근다.
  const serverUnsupported =
    unsupportedAtListSeq !== null && latestOkListSeq <= unsupportedAtListSeq;
  const teamUnsupported =
    serverUnsupported ||
    teamQuery.data?.kind === 'unsupported' ||
    teamQuery.data?.kind === 'disabled';

  // 제한되거나 일관되지 않거나 미지원 전환된 채널 응답에서는 라이브 승인 후보를 0개로 잠근다.
  const channelEligible =
    !teamUnsupported && teamData !== null && isQuickAddChannelEligible(teamData.channel);
  const liveTeamCandidates = useMemo(
    () => (channelEligible && teamData ? teamData.candidates : []),
    [channelEligible, teamData],
  );
  const liveTeamConnectionIds = useMemo(
    () => new Set(liveTeamCandidates.map(c => c.connectionId)),
    [liveTeamCandidates],
  );

  const filteredTeamCandidates = useMemo(() => {
    const merged: QuickAddCandidate[] = [...liveTeamCandidates];
    const seen = new Set(liveTeamCandidates.map(c => c.connectionId));
    for (const [connectionId, candidate] of retainedTeamCandidates.entries()) {
      if (!seen.has(connectionId) && teamStates.has(connectionId)) {
        merged.push(candidate);
        seen.add(connectionId);
      }
    }
    const compareByName = (a: QuickAddCandidate, b: QuickAddCandidate) =>
      a.agentDisplayName.localeCompare(b.agentDisplayName);
    // 시트가 열려 있는 동안 처음 정해진 카드 순서를 고정한다(I4-Q1): 완료 카드가 제자리를 떠나지 않는다.
    const orderMap = teamOrderRef.current;
    const newlySeen = merged.filter(c => !orderMap.has(c.connectionId)).sort(compareByName);
    for (const candidate of newlySeen) {
      orderMap.set(candidate.connectionId, orderMap.size);
    }
    const list = filterQuickAddTeamCandidates(merged, query);
    return sortWithStableOrder(list, c => c.connectionId, orderMap, compareByName);
  }, [liveTeamCandidates, retainedTeamCandidates, query, teamStates]);

  const personalRows = useMemo(() => {
    const built = buildPersonalAgentInviteRows({
      roster: directory.members,
      connections,
      ownRequestsByConnection,
      channelId,
      viewerId,
      query,
    });
    const orderMap = personalOrderRef.current;
    for (const row of built) {
      if (!orderMap.has(row.agent.id)) {
        orderMap.set(row.agent.id, orderMap.size);
      }
    }
    return sortWithStableOrder(
      built,
      r => r.agent.id,
      orderMap,
      (a, b) => a.agent.displayName.localeCompare(b.agent.displayName),
    );
  }, [directory.members, connections, ownRequestsByConnection, channelId, viewerId, query]);

  const otherAdminPresent = useMemo(
    () => hasOtherChannelAdmin(directory.members, channelId, viewerId),
    [directory.members, channelId, viewerId],
  );

  const channelHasGuests =
    teamData?.channel.hasGuests ?? hasChannelGuests(directory.members, channelId);
  const channelIsConfidential = teamData?.channel.isConfidential ?? false;

  const updateTeamState = useCallback(
    (candidate: QuickAddCandidate, next: MobileTeamCardState) => {
      setRetainedTeamCandidates(prev =>
        prev.has(candidate.connectionId)
          ? prev
          : new Map(prev).set(candidate.connectionId, candidate),
      );
      setTeamStates(prev => new Map(prev).set(candidate.connectionId, next));
    },
    [],
  );

  const recheckTeam = useCallback(
    async (candidate: QuickAddCandidate) => {
      if (offline) return;
      const requestedChannel = channelId;
      updateTeamState(candidate, {kind: 'rechecking'});

      // 같은 공간·연결의 최신 approvedChannelIds와 최신 명부의 활성 멤버십을 직접 읽는다.
      // 한쪽이라도 새로 읽지 못하면 이전 캐시로 대체하지 않고 미확인(읽기 전용 재확인)을 유지한다.
      const [freshConnection, freshRoster] = await Promise.all([
        getHostedConnection(workspaceId, candidate.connectionId)
          .then(wire => parseHostedConnection(wire))
          .catch(() => null),
        fetchRoster(workspaceId).catch(() => null),
      ]);
      if (activeChannelRef.current !== requestedChannel) return;

      if (freshRoster !== null) {
        client.setQueryData(workspaceKeys.roster(workspaceId), freshRoster);
      }

      if (
        confirmTeamQuickAddSeated({
          connection: freshConnection,
          roster: freshRoster,
          workspaceId,
          channelId: requestedChannel,
          connectionId: candidate.connectionId,
          agentMemberId: candidate.agentMemberId,
        })
      ) {
        void client.invalidateQueries({queryKey: hostedConnectionsQueryKey(workspaceId)});
        void client.invalidateQueries({
          queryKey: hostedTeamQuickAddQueryKey(workspaceId, requestedChannel),
        });
        updateTeamState(candidate, {
          kind: 'added',
          agentHandle: candidate.handle,
        });
        return;
      }
      updateTeamState(candidate, {kind: 'unconfirmed'});
    },
    [offline, channelId, updateTeamState, workspaceId, client],
  );

  const approveTeam = useCallback(
    async (candidate: QuickAddCandidate) => {
      if (!isAdmin || offline || teamUnsupported || !channelEligible) return;
      if (!liveTeamConnectionIds.has(candidate.connectionId)) return;
      if (!isQuickAddCandidateSafeToApprove(candidate)) return;
      if (inFlightTeamRef.current.has(candidate.connectionId)) return;
      const requestedChannel = channelId;
      inFlightTeamRef.current.add(candidate.connectionId);
      setPendingTeamIds(prev => new Set(prev).add(candidate.connectionId));

      try {
        const result = await approveHostedTeamAgentQuickAdd(
          workspaceId,
          requestedChannel,
          candidate.connectionId,
          candidate.previewToken,
        );
        if (activeChannelRef.current !== requestedChannel) return;

        if (result.kind === 'ok') {
          void client.invalidateQueries({queryKey: workspaceKeys.roster(workspaceId)});
          void client.invalidateQueries({queryKey: hostedConnectionsQueryKey(workspaceId)});
          void client.invalidateQueries({
            queryKey: hostedTeamQuickAddQueryKey(workspaceId, requestedChannel),
          });
          updateTeamState(candidate, {
            kind: 'added',
            agentHandle: candidate.handle,
          });
          return;
        }

        if (result.kind === 'unsupported') {
          setUnsupportedAtListSeq(teamFetchSeqRef.current);
          return;
        }

        if (result.kind === 'refused') {
          const feedback = quickAddRefusalFeedback(result.code);
          if (feedback.recovery === 'already_seated') {
            void client.invalidateQueries({queryKey: workspaceKeys.roster(workspaceId)});
            updateTeamState(candidate, {kind: 'already_seated'});
          } else if (feedback.recovery === 'refresh') {
            void client.invalidateQueries({
              queryKey: hostedTeamQuickAddQueryKey(workspaceId, requestedChannel),
            });
            updateTeamState(candidate, {
              kind: 'permission_changed',
              messageKey: feedback.messageKey,
            });
          } else if (feedback.recovery === 'disconnected') {
            updateTeamState(candidate, {
              kind: 'disconnected',
              messageKey: feedback.messageKey,
            });
          } else if (feedback.recovery === 'locked') {
            updateTeamState(candidate, {
              kind: 'locked',
              messageKey: feedback.messageKey,
            });
          } else if (feedback.recovery === 'unsupported') {
            setUnsupportedAtListSeq(teamFetchSeqRef.current);
          } else {
            updateTeamState(candidate, {
              kind: 'error',
              messageKey: feedback.messageKey,
            });
          }
          return;
        }

        await recheckTeam(candidate);
      } finally {
        inFlightTeamRef.current.delete(candidate.connectionId);
        if (activeChannelRef.current === requestedChannel) {
          setPendingTeamIds(prev => {
            const next = new Set(prev);
            next.delete(candidate.connectionId);
            return next;
          });
        }
      }
    },
    [
      isAdmin,
      offline,
      teamUnsupported,
      channelEligible,
      liveTeamConnectionIds,
      channelId,
      workspaceId,
      client,
      updateTeamState,
      recheckTeam,
    ],
  );

  const updatePersonalState = useCallback(
    (agentId: string, next: MobilePersonalCardState) => {
      setPersonalStates(prev => new Map(prev).set(agentId, next));
    },
    [],
  );

  const recheckPersonal = useCallback(
    async (row: PersonalAgentInviteRow) => {
      if (offline || !row.connection) return;
      const requestedChannel = channelId;
      updatePersonalState(row.agent.id, {kind: 'rechecking'});
      const [listRes, freshRoster] = await Promise.all([
        listOwnHostedAgentSeatRequests(workspaceId, row.connection.id),
        fetchRoster(workspaceId).catch(() => null),
      ]);
      if (activeChannelRef.current !== requestedChannel) return;
      if (freshRoster !== null) {
        client.setQueryData(workspaceKeys.roster(workspaceId), freshRoster);
      }
      client.setQueryData(
        hostedSeatRequestsQueryKey(workspaceId, viewerId, row.connection.id),
        listRes,
      );

      const status = confirmPersonalSeatStatus({
        requests: listRes.kind === 'ok' ? listRes.requests : undefined,
        roster: freshRoster,
        workspaceId,
        channelId: requestedChannel,
        agentMemberId: row.agent.id,
      });
      if (status === 'approved') {
        void client.invalidateQueries({queryKey: hostedConnectionsQueryKey(workspaceId)});
        setPersonalStates(prev => {
          const next = new Map(prev);
          next.delete(row.agent.id);
          return next;
        });
      } else if (
        status === 'pending' ||
        status === 'declined' ||
        status === 'withdrawn' ||
        status === 'cancelled'
      ) {
        // 최신 서버 요청 목록을 쿼리 캐시에 방금 기록했으므로 로컬 대기 상태를 지우고 서버 상태를 우선한다.
        setPersonalStates(prev => {
          const next = new Map(prev);
          next.delete(row.agent.id);
          return next;
        });
      } else {
        updatePersonalState(row.agent.id, {kind: 'unconfirmed'});
      }
    },
    [offline, channelId, updatePersonalState, workspaceId, client, viewerId],
  );

  const requestPersonal = useCallback(
    /** 요청이 서버에 섰으면(이미 서 있던 것도) 참이다. 까닭은 그 줄의 상태가 말한다. */
    async (row: PersonalAgentInviteRow): Promise<boolean> => {
      if (!canRequestPersonal || offline || !row.connection || !row.ready) return false;
      if (inFlightPersonalRef.current.has(row.agent.id)) return false;
      const requestedChannel = channelId;
      inFlightPersonalRef.current.add(row.agent.id);
      setPendingPersonalIds(prev => new Set(prev).add(row.agent.id));

      try {
        const result = await requestHostedAgentSeat(
          workspaceId,
          row.connection.id,
          requestedChannel,
        );
        if (activeChannelRef.current !== requestedChannel) return false;

        if (result.kind === 'sent' || result.kind === 'alreadyPending') {
          void client.invalidateQueries({
            queryKey: hostedSeatRequestsQueryKey(workspaceId, viewerId, row.connection.id),
          });
          updatePersonalState(row.agent.id, {
            kind: 'pending',
            sentRequestId: result.seatRequestId,
            priorRequestId: row.latestRequest?.seatRequestId ?? null,
          });
          return true;
        }
        if (result.kind === 'unavailable') {
          updatePersonalState(row.agent.id, {
            kind: 'error',
            messageKey: 'hostedAgents.entry.sendUnavailable',
          });
          return false;
        }
        if (result.kind === 'conflict') {
          updatePersonalState(row.agent.id, {
            kind: 'error',
            messageKey: 'hostedAgents.entry.sendConflict',
          });
          return false;
        }
        await recheckPersonal(row);
        return false;
      } finally {
        inFlightPersonalRef.current.delete(row.agent.id);
        if (activeChannelRef.current === requestedChannel) {
          setPendingPersonalIds(prev => {
            const next = new Set(prev);
            next.delete(row.agent.id);
            return next;
          });
        }
      }
    },
    [
      canRequestPersonal,
      offline,
      channelId,
      workspaceId,
      client,
      viewerId,
      updatePersonalState,
      recheckPersonal,
    ],
  );

  const withdrawPersonal = useCallback(
    async (row: PersonalAgentInviteRow) => {
      if (!canRequestPersonal || offline || !row.connection) return;
      const currentLocal = personalStates.get(row.agent.id);
      const seatRequestId = resolvePendingPersonalSeatRequestId(row, currentLocal);
      if (!seatRequestId) return;
      if (inFlightPersonalRef.current.has(row.agent.id)) return;
      const requestedChannel = channelId;
      inFlightPersonalRef.current.add(row.agent.id);
      setWithdrawingPersonalIds(prev => new Set(prev).add(row.agent.id));

      const setWithdrawError = (messageKey: PlainMessageKey) => {
        setPersonalStates(prev => {
          const next = new Map(prev);
          const existing = next.get(row.agent.id);
          if (existing?.kind === 'pending') {
            next.set(row.agent.id, {...existing, withdrawErrorKey: messageKey});
          } else {
            next.set(row.agent.id, {
              kind: 'withdraw_error',
              messageKey,
              seatRequestId,
            });
          }
          return next;
        });
      };

      try {
        const result = await withdrawHostedAgentSeatRequest(
          workspaceId,
          row.connection.id,
          seatRequestId,
        );
        if (activeChannelRef.current !== requestedChannel) return;

        if (result.kind === 'withdrawn') {
          updatePersonalState(row.agent.id, {
            kind: 'withdrawn',
            withdrawnRequestId: result.seatRequestId,
          });
          void client.invalidateQueries({
            queryKey: hostedSeatRequestsQueryKey(workspaceId, viewerId, row.connection.id),
          });
          return;
        }
        if (result.kind === 'unsupported') {
          setWithdrawError('hostedAgents.quickAdd.withdrawUnsupported');
          return;
        }
        if (result.kind === 'alreadyClosed' || result.kind === 'notFound') {
          await recheckPersonal(row);
          return;
        }
        setWithdrawError('hostedAgents.quickAdd.withdrawFailed');
      } finally {
        inFlightPersonalRef.current.delete(row.agent.id);
        if (activeChannelRef.current === requestedChannel) {
          setWithdrawingPersonalIds(prev => {
            const next = new Set(prev);
            next.delete(row.agent.id);
            return next;
          });
        }
      }
    },
    [
      canRequestPersonal,
      offline,
      personalStates,
      channelId,
      workspaceId,
      updatePersonalState,
      client,
      viewerId,
      recheckPersonal,
    ],
  );

  const loading =
    (isAdmin && teamQuery.isPending) ||
    (canRequestPersonal && myExternalAgents.length > 0 && connectionsQuery.isPending);

  return {
    isAdmin,
    canRequestPersonal,
    loading,
    teamData,
    teamFailed,
    teamFetching,
    teamUnsupported,
    retryTeamList,
    channelEligible,
    liveTeamConnectionIds,
    filteredTeamCandidates,
    pendingTeamIds,
    teamStates,
    personalRows,
    pendingPersonalIds,
    withdrawingPersonalIds,
    personalStates,
    otherAdminPresent,
    channelHasGuests,
    channelIsConfidential,
    approveTeam,
    recheckTeam,
    requestPersonal,
    withdrawPersonal,
    recheckPersonal,
  };
}
