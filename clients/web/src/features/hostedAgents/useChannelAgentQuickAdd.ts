import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import {
  approveHostedTeamAgentQuickAdd,
  hostedSeatRequestsQueryKey,
  hostedTeamQuickAddQueryKey,
  listAddableHostedTeamAgents,
  listOwnHostedAgentSeatRequests,
} from "@momo/core/features/hostedAgents/api";
import {
  buildPersonalAgentInviteRows,
  canViewTeamQuickAdd,
  confirmPersonalSeatStatus,
  confirmTeamQuickAddSeated,
  filterQuickAddTeamCandidates,
  hasChannelGuests,
  hasOtherChannelAdmin,
  quickAddRefusalFeedback,
  type PersonalAgentInviteRow,
  type QuickAddCandidate,
  type QuickAddListResult,
} from "@momo/core/features/hostedAgents/quickAdd";
import { isMyExternalAgent } from "@momo/core/features/hostedAgents/entry";
import type { HostedSeatRequestRow } from "@momo/core/features/hostedAgents/seatRequest";
import type { MembershipRole, RosterMember } from "@momo/core/lib/api";
import { uuidEq } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import type { Directory } from "@/features/workspace/useWorkspace";
import { hostedListQuery, hostedListQueryKey } from "./hostedCredentialScope";
import { seatRequestSucceeded, useSendHostedSeatRequest } from "./seatRequests";

// =============================================================================
// 채널 에이전트 빠른 추가 · 개인 1탭 요청 훅 (AI-U1 #7506).
//
// - 일반 팀원/게스트에게는 팀 빠른 추가 API를 절대 호출하지 않는다(관리자 연결 노출 0).
// - 채널이 바뀌면 진행 중이던 이전 응답을 모두 버린다(AC #5).
// - 중복 탭은 inFlight ref로 1회 요청으로 합친다(I4-3).
// - 응답 유실 시 서버를 다시 읽어 승인 + 멤버십이 둘 다 확인된 뒤에만 완료로 바꾼다(AC #4).
// - 개인 요청은 기존 `hostedListQuery` · `hostedSeatRequestsQueryKey`를 공유해
//   SeatRequestDialog · SeatRequestCard와 상태를 함께 쓴다(AC #4).
// =============================================================================

export type TeamCardLocalState =
  | { kind: "added"; agentHandle: string }
  | { kind: "already_seated" }
  | { kind: "unconfirmed" }
  | { kind: "rechecking" }
  | { kind: "disconnected"; messageKey: PlainMessageKey }
  | { kind: "permission_changed"; messageKey: PlainMessageKey }
  | { kind: "locked"; messageKey: PlainMessageKey }
  | { kind: "error"; messageKey: PlainMessageKey };

export type PersonalCardLocalState =
  | { kind: "pending" }
  | { kind: "unconfirmed" }
  | { kind: "rechecking" }
  | { kind: "error"; messageKey: PlainMessageKey };

export function useChannelAgentQuickAddController({
  channelId,
  viewerRole,
  directory,
  offline,
  query,
  onAgentAdded,
}: {
  channelId: string;
  viewerRole: MembershipRole | undefined;
  directory: Directory;
  offline: boolean;
  query: string;
  onAgentAdded?: (handle: string) => void;
}) {
  const { workspaceId, session } = useSession();
  const viewerId = session.member.id;
  const client = useQueryClient();
  const isAdmin = canViewTeamQuickAdd(viewerRole);

  // 채널이 바뀌면 이전 방에서 날아간 응답을 모두 버린다.
  const activeChannelRef = useRef(channelId);
  const inFlightTeamRef = useRef(new Set<string>());
  const inFlightPersonalRef = useRef(new Set<string>());

  const [pendingTeamIds, setPendingTeamIds] = useState<ReadonlySet<string>>(new Set());
  const [teamStates, setTeamStates] = useState<ReadonlyMap<string, TeamCardLocalState>>(
    new Map()
  );
  const [pendingPersonalIds, setPendingPersonalIds] = useState<ReadonlySet<string>>(new Set());
  const [personalStates, setPersonalStates] = useState<
    ReadonlyMap<string, PersonalCardLocalState>
  >(new Map());
  const [serverUnsupported, setServerUnsupported] = useState(false);

  useEffect(() => {
    activeChannelRef.current = channelId;
    inFlightTeamRef.current.clear();
    inFlightPersonalRef.current.clear();
    setPendingTeamIds(new Set());
    setTeamStates(new Map());
    setPendingPersonalIds(new Set());
    setPersonalStates(new Map());
    setServerUnsupported(false);
  }, [channelId]);

  // 팀 빠른 추가 후보 목록: 공간 관리자만 조회한다.
  const teamQuery = useQuery<QuickAddListResult>({
    queryKey: hostedTeamQuickAddQueryKey(workspaceId, channelId),
    queryFn: () => listAddableHostedTeamAgents(workspaceId, channelId),
    enabled: isAdmin,
    retry: false,
  });

  // 내 개인 연결 목록: 기존 SeatRequestDialog와 같은 캐시 키를 쓴다.
  const myExternalAgents = useMemo(
    () =>
      directory.members.filter(
        (m) => m.status === "active" && isMyExternalAgent(m, viewerId)
      ),
    [directory.members, viewerId]
  );

  const connectionsQuery = useQuery({
    ...hostedListQuery(workspaceId),
    enabled: myExternalAgents.length > 0,
  });

  const connections = useMemo(
    () => connectionsQuery.data ?? [],
    [connectionsQuery.data]
  );

  const myConnectionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const agent of myExternalAgents) {
      const conn = connections.find((c) => uuidEq(c.agentMemberId, agent.id));
      if (conn) ids.add(conn.id);
    }
    return [...ids];
  }, [myExternalAgents, connections]);

  // 내 요청 읽기: 기존 SeatRequestCard와 같은 캐시 키를 공유한다.
  const ownRequestQueries = useQueries({
    queries: myConnectionIds.map((connectionId) => ({
      queryKey: hostedSeatRequestsQueryKey(workspaceId, viewerId, connectionId),
      queryFn: () => listOwnHostedAgentSeatRequests(workspaceId, connectionId),
      retry: false,
    })),
  });

  const ownRequestsByConnection = useMemo(() => {
    const map: Record<string, readonly HostedSeatRequestRow[] | undefined> = {};
    myConnectionIds.forEach((connectionId, index) => {
      const result = ownRequestQueries[index]?.data;
      if (result?.kind === "ok") {
        map[connectionId] = result.requests;
      }
    });
    return map;
  }, [myConnectionIds, ownRequestQueries]);

  const sendSeatRequest = useSendHostedSeatRequest();

  const teamData = teamQuery.data?.kind === "ok" ? teamQuery.data.data : null;
  const teamUnsupported =
    serverUnsupported ||
    teamQuery.data?.kind === "unsupported" ||
    teamQuery.data?.kind === "disabled";

  const filteredTeamCandidates = useMemo(() => {
    const list = teamData ? filterQuickAddTeamCandidates(teamData.candidates, query) : [];
    // 이미 이 채널에 있거나 완료된 카드는 목록 아래로 내린다(I4-2).
    return [...list].sort((a, b) => {
      const aDone =
        a.alreadyChannelMember || teamStates.get(a.connectionId)?.kind === "already_seated";
      const bDone =
        b.alreadyChannelMember || teamStates.get(b.connectionId)?.kind === "already_seated";
      if (aDone !== bDone) return aDone ? 1 : -1;
      return a.agentDisplayName.localeCompare(b.agentDisplayName);
    });
  }, [teamData, query, teamStates]);

  const personalRows = useMemo(
    () =>
      buildPersonalAgentInviteRows({
        roster: directory.members,
        connections,
        ownRequestsByConnection,
        channelId,
        viewerId,
        query,
      }),
    [directory.members, connections, ownRequestsByConnection, channelId, viewerId, query]
  );

  const otherAdminPresent = useMemo(
    () => hasOtherChannelAdmin(directory.members, channelId, viewerId),
    [directory.members, channelId, viewerId]
  );

  const channelHasGuests =
    teamData?.channel.hasGuests ?? hasChannelGuests(directory.members, channelId);
  const channelIsConfidential = teamData?.channel.isConfidential ?? false;

  const updateTeamState = useCallback(
    (connectionId: string, next: TeamCardLocalState) => {
      setTeamStates((prev) => new Map(prev).set(connectionId, next));
    },
    []
  );

  const recheckTeam = useCallback(
    async (candidate: QuickAddCandidate) => {
      if (offline) return;
      const requestedChannel = channelId;
      updateTeamState(candidate.connectionId, { kind: "rechecking" });
      const listRes = await listAddableHostedTeamAgents(workspaceId, requestedChannel);
      await client.invalidateQueries({ queryKey: ["roster", workspaceId] });
      const roster = client.getQueryData<RosterMember[]>(["roster", workspaceId]) ?? directory.members;
      if (activeChannelRef.current !== requestedChannel) return;
      client.setQueryData(hostedTeamQuickAddQueryKey(workspaceId, requestedChannel), listRes);

      if (
        confirmTeamQuickAddSeated({
          listResult: listRes,
          roster,
          channelId: requestedChannel,
          connectionId: candidate.connectionId,
          agentMemberId: candidate.agentMemberId,
        })
      ) {
        updateTeamState(candidate.connectionId, {
          kind: "added",
          agentHandle: candidate.handle,
        });
        onAgentAdded?.(candidate.handle);
        return;
      }
      updateTeamState(candidate.connectionId, { kind: "unconfirmed" });
    },
    [offline, channelId, updateTeamState, workspaceId, client, directory.members, onAgentAdded]
  );

  const approveTeam = useCallback(
    async (candidate: QuickAddCandidate) => {
      if (!isAdmin || offline) return;
      if (inFlightTeamRef.current.has(candidate.connectionId)) return;
      const requestedChannel = channelId;
      inFlightTeamRef.current.add(candidate.connectionId);
      setPendingTeamIds((prev) => new Set(prev).add(candidate.connectionId));

      try {
        const result = await approveHostedTeamAgentQuickAdd(
          workspaceId,
          requestedChannel,
          candidate.connectionId,
          candidate.previewToken
        );
        // 방이 바뀌었으면 이전 응답을 즉시 버린다.
        if (activeChannelRef.current !== requestedChannel) return;

        if (result.kind === "ok") {
          void client.invalidateQueries({ queryKey: ["roster", workspaceId] });
          void client.invalidateQueries({ queryKey: hostedListQueryKey(workspaceId) });
          void client.invalidateQueries({
            queryKey: hostedTeamQuickAddQueryKey(workspaceId, requestedChannel),
          });
          updateTeamState(candidate.connectionId, {
            kind: "added",
            agentHandle: candidate.handle,
          });
          onAgentAdded?.(candidate.handle);
          return;
        }

        if (result.kind === "unsupported") {
          setServerUnsupported(true);
          return;
        }

        if (result.kind === "refused") {
          const feedback = quickAddRefusalFeedback(result.code);
          if (feedback.recovery === "already_seated") {
            void client.invalidateQueries({ queryKey: ["roster", workspaceId] });
            updateTeamState(candidate.connectionId, { kind: "already_seated" });
          } else if (feedback.recovery === "refresh") {
            void client.invalidateQueries({
              queryKey: hostedTeamQuickAddQueryKey(workspaceId, requestedChannel),
            });
            updateTeamState(candidate.connectionId, {
              kind: "permission_changed",
              messageKey: feedback.messageKey,
            });
          } else if (feedback.recovery === "disconnected") {
            updateTeamState(candidate.connectionId, {
              kind: "disconnected",
              messageKey: feedback.messageKey,
            });
          } else if (feedback.recovery === "locked") {
            updateTeamState(candidate.connectionId, {
              kind: "locked",
              messageKey: feedback.messageKey,
            });
          } else if (feedback.recovery === "unsupported") {
            setServerUnsupported(true);
          } else {
            updateTeamState(candidate.connectionId, {
              kind: "error",
              messageKey: feedback.messageKey,
            });
          }
          return;
        }

        // 응답 유실 / 서버 오류: 바로 완료로 바꾸지 않고 서버를 다시 읽어 승인과 멤버십을 확인한다.
        await recheckTeam(candidate);
      } finally {
        inFlightTeamRef.current.delete(candidate.connectionId);
        if (activeChannelRef.current === requestedChannel) {
          setPendingTeamIds((prev) => {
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
      channelId,
      workspaceId,
      client,
      updateTeamState,
      onAgentAdded,
      recheckTeam,
    ]
  );

  const updatePersonalState = useCallback(
    (agentId: string, next: PersonalCardLocalState) => {
      setPersonalStates((prev) => new Map(prev).set(agentId, next));
    },
    []
  );

  const recheckPersonal = useCallback(
    async (row: PersonalAgentInviteRow) => {
      if (offline || !row.connection) return;
      const requestedChannel = channelId;
      updatePersonalState(row.agent.id, { kind: "rechecking" });
      const listRes = await listOwnHostedAgentSeatRequests(workspaceId, row.connection.id);
      await client.invalidateQueries({ queryKey: ["roster", workspaceId] });
      const roster = client.getQueryData<RosterMember[]>(["roster", workspaceId]) ?? directory.members;
      if (activeChannelRef.current !== requestedChannel) return;
      client.setQueryData(
        hostedSeatRequestsQueryKey(workspaceId, viewerId, row.connection.id),
        listRes
      );

      const status = confirmPersonalSeatStatus({
        requests: listRes.kind === "ok" ? listRes.requests : undefined,
        roster,
        channelId: requestedChannel,
        agentMemberId: row.agent.id,
      });
      if (status === "pending") {
        updatePersonalState(row.agent.id, { kind: "pending" });
      } else if (status === "approved") {
        setPersonalStates((prev) => {
          const next = new Map(prev);
          next.delete(row.agent.id);
          return next;
        });
      } else {
        updatePersonalState(row.agent.id, { kind: "unconfirmed" });
      }
    },
    [offline, channelId, updatePersonalState, workspaceId, client, directory.members, viewerId]
  );

  const requestPersonal = useCallback(
    async (row: PersonalAgentInviteRow) => {
      if (offline || !row.connection || !row.ready) return;
      if (inFlightPersonalRef.current.has(row.agent.id)) return;
      const requestedChannel = channelId;
      inFlightPersonalRef.current.add(row.agent.id);
      setPendingPersonalIds((prev) => new Set(prev).add(row.agent.id));

      try {
        const result = await sendSeatRequest
          .mutateAsync({ connectionId: row.connection.id, channelId: requestedChannel })
          .catch(() => ({ kind: "failed" as const }));
        if (activeChannelRef.current !== requestedChannel) return;

        if (seatRequestSucceeded(result)) {
          updatePersonalState(row.agent.id, { kind: "pending" });
          return;
        }
        if (result.kind === "unavailable") {
          updatePersonalState(row.agent.id, {
            kind: "error",
            messageKey: "hostedAgents.entry.sendUnavailable",
          });
          return;
        }
        if (result.kind === "conflict") {
          updatePersonalState(row.agent.id, {
            kind: "error",
            messageKey: "hostedAgents.entry.sendConflict",
          });
          return;
        }
        // 응답 유실 시 서버에서 내 요청 목록을 다시 읽어 확인한다.
        await recheckPersonal(row);
      } finally {
        inFlightPersonalRef.current.delete(row.agent.id);
        if (activeChannelRef.current === requestedChannel) {
          setPendingPersonalIds((prev) => {
            const next = new Set(prev);
            next.delete(row.agent.id);
            return next;
          });
        }
      }
    },
    [offline, channelId, sendSeatRequest, updatePersonalState, recheckPersonal]
  );

  const anyBusy = pendingTeamIds.size > 0 || pendingPersonalIds.size > 0;
  const loading =
    (isAdmin && teamQuery.isPending) ||
    (myExternalAgents.length > 0 && connectionsQuery.isPending);

  return {
    isAdmin,
    loading,
    anyBusy,
    teamData,
    teamUnsupported,
    filteredTeamCandidates,
    pendingTeamIds,
    teamStates,
    personalRows,
    pendingPersonalIds,
    personalStates,
    otherAdminPresent,
    channelHasGuests,
    channelIsConfidential,
    approveTeam,
    recheckTeam,
    requestPersonal,
    recheckPersonal,
  };
}
