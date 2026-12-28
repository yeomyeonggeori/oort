import type {RosterMember} from '@momo/core/lib/api';
import {formatFailureWithReason} from '@momo/core/lib/http';
import {
  addChannelMemberFailure,
  isChannelMember,
  withChannelMemberAdded,
} from '@momo/core/features/channels/memberAdd';
import {
  hostedConnectionsQueryKey,
  hostedTeamQuickAddQueryKey,
  listHostedConnections,
} from '@momo/core/features/hostedAgents/api';
import {
  isTeamOutsideAgent,
  seatableOutsideAgents,
  seatChannelMember,
  seatedLine,
  seatReadsLine,
  type SeatLineRef,
} from '@momo/core/features/hostedAgents/channelSeat';
import {parseHostedConnections, type HostedAgentConnection} from '@momo/core/features/hostedAgents/model';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useRef, useState} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {workspaceKeys} from '../workspace/queries';

/** 바깥 에이전트의 이름 아래 한 줄. `'loading'` 은 연결을 읽는 중이고, 말할 것이 없으면 `null` 이다(웹 `useChannelSeats` 와 같다). */
export type SeatLine = SeatLineRef | 'loading' | null;

/** 앉히기의 끝. `asks` 는 앉기는 했지만 처음 부를 때 묻는 바깥 에이전트이고, 실패의 까닭은 `failure` 에 있다. */
export type SeatOutcome = 'seated' | 'asks' | 'failed';

/**
 * 멤버 추가 시트에서 채널에 앉히는 일. 두 칸이 이것 하나를 나눠 쓴다.
 *
 * 추가는 명부 캐시에 먼저 쓰고 실패하면 되돌린다(웹 `useAddChannelMember` 와 같은 순서). 진행 중인 명부 읽기가 낙관적 값을 덮지
 * 않게 먼저 세우고, 서버가 받으면 다시 읽어 진짜 행으로 맞춘다.
 *
 * 관리자가 팀의 바깥 에이전트를 앉히는 것은 그 채널의 허락이기도 하다(ADR-0162 증보 20, #8092). 그래서 누르기 전에는 무엇을 읽게
 * 되는지, 누른 뒤에는 서버의 답이 선다.
 */
export function useChannelSeats({
  workspaceId,
  channelId,
  channelName,
  isAdmin,
  directory,
}: {
  workspaceId: string;
  channelId: string;
  channelName: string;
  isAdmin: boolean;
  directory: Directory;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<{memberId: string; message: string} | null>(null);
  /** 앉힌 바깥 에이전트 → 서버가 허락됐다고 했는가. */
  const [answers, setAnswers] = useState<ReadonlyMap<string, boolean>>(new Map());
  const inFlight = useRef(new Set<string>());

  const add = useCallback(
    async (memberId: string): Promise<SeatOutcome> => {
      if (inFlight.current.has(memberId)) return 'failed';
      inFlight.current.add(memberId);
      setPendingIds(prev => new Set(prev).add(memberId));
      setFailure(null);
      const key = workspaceKeys.roster(workspaceId);
      await client.cancelQueries({queryKey: key});
      const previous = client.getQueryData<RosterMember[]>(key);
      client.setQueryData<RosterMember[]>(key, current =>
        current ? withChannelMemberAdded(current, channelId, memberId) : current,
      );
      try {
        const approved = await seatChannelMember(workspaceId, channelId, memberId, memberFor(directory, memberId));
        if (approved !== null) {
          setAnswers(prev => new Map(prev).set(memberId, approved));
          void client.invalidateQueries({queryKey: hostedConnectionsQueryKey(workspaceId)});
          void client.invalidateQueries({queryKey: hostedTeamQuickAddQueryKey(workspaceId, channelId)});
        }
        void client.invalidateQueries({queryKey: key});
        return approved === false ? 'asks' : 'seated';
      } catch (error) {
        client.setQueryData<RosterMember[]>(key, previous);
        const refused = addChannelMemberFailure(error);
        setFailure({memberId, message: formatFailureWithReason(formatMessage, refused)});
        return 'failed';
      } finally {
        inFlight.current.delete(memberId);
        setPendingIds(prev => {
          const next = new Set(prev);
          next.delete(memberId);
          return next;
        });
      }
    },
    [client, workspaceId, channelId, directory, formatMessage],
  );

  const connections = useGuardedCachedQuery<HostedAgentConnection[]>({
    queryKey: hostedConnectionsQueryKey(workspaceId),
    queryFn: async () => parseHostedConnections(await listHostedConnections(workspaceId)),
    enabled: isAdmin && directory.members.some(isTeamOutsideAgent),
    // 막 들어온 에이전트는 30초 안에 읽어 둔 목록에 없다. 시트를 열면 새로 묻는다.
    staleTime: 0,
    retry: false,
  });
  const rows = connections.data ?? null;

  const line = (member: RosterMember): SeatLine => {
    if (!isTeamOutsideAgent(member)) return null;
    const approved = answers.get(member.id);
    if (approved !== undefined) return seatedLine(approved, channelName);
    if (!isAdmin || (isChannelMember(member, channelId) && !pendingIds.has(member.id))) return null;
    if (connections.isPending) return connections.isLoading ? 'loading' : null;
    return seatReadsLine(rows, member.id, channelName);
  };

  return {
    pendingIds,
    failure,
    add,
    line,
    seated: (memberId: string) => answers.has(memberId),
    loading: connections.isLoading,
    /** 「팀 에이전트」 묶음에서 바로 넣기 카드 다음에 서는 줄. */
    outside: (quickAdds: readonly {agentMemberId: string}[], query: string) =>
      seatableOutsideAgents({
        members: directory.members,
        connections: rows,
        channelId,
        quickAdds,
        held: memberId => answers.has(memberId) || pendingIds.has(memberId),
        query,
      }),
  };
}

export type ChannelSeats = ReturnType<typeof useChannelSeats>;
