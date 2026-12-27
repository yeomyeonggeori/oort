import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { hostedTeamQuickAddQueryKey } from "@momo/core/features/hostedAgents/api";
import {
  isTeamOutsideAgent,
  seatableOutsideAgents,
  seatChannelMember,
  seatedLine,
  seatReadsLine,
  type SeatLineRef,
} from "@momo/core/features/hostedAgents/channelSeat";
import { isChannelMember } from "@momo/core/features/channels/memberAdd";
import { addChannelMember, type RosterMember } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { useAddChannelMember } from "@/features/channels/useAddChannelMember";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { hostedListQuery, hostedListQueryKey } from "./hostedCredentialScope";

/** 바깥 에이전트의 이름 아래 한 줄. `"loading"`은 연결을 읽는 중이고, 말할 것이 없으면 `null`이다. */
export type SeatLine = SeatLineRef | "loading" | null;

/**
 * 멤버 추가 창에서 채널에 앉히는 일(ADR-0162 증보 20, #8092). 창의 두 칸이 이것 하나를 나눠 쓴다: 어느 칸에서 앉혀도 두 칸이 같은 말을 한다.
 *
 * 관리자가 팀의 바깥 에이전트를 앉히는 것은 그 채널의 허락이기도 하다. 그래서 누르기 전에는 무엇을 읽게 되는지, 누른 뒤에는 서버의 답이 선다.
 */
export function useChannelSeats({ channelId, channelName, isAdmin, directory }: {
  channelId: string;
  channelName: string;
  isAdmin: boolean;
  directory: Directory;
}) {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  /** 앉힌 바깥 에이전트 → 서버가 허락됐다고 했는가. */
  const [answers, setAnswers] = useState<ReadonlyMap<string, boolean>>(new Map());
  const send = useCallback(
    async (workspace: string, channel: string, memberId: string) => {
      const member = memberFor(directory, memberId);
      if (member === null || !isTeamOutsideAgent(member)) {
        await addChannelMember(workspace, channel, memberId);
        return;
      }
      const approved = await seatChannelMember(workspace, channel, memberId);
      setAnswers((prev) => new Map(prev).set(memberId, approved));
      void client.invalidateQueries({ queryKey: hostedListQueryKey(workspace) });
      void client.invalidateQueries({ queryKey: hostedTeamQuickAddQueryKey(workspace, channel) });
    },
    [client, directory]
  );
  const { pendingIds, failures, add } = useAddChannelMember(channelId, send);

  const connections = useGuardedCachedQuery({
    ...hostedListQuery(workspaceId),
    // 막 들어온 에이전트는 30초 안에 읽어 둔 목록에 없다. 소켓이 끊겨 도착 신호를 못 받았어도 창을 열면 새로 묻는다.
    staleTime: 0,
    enabled: isAdmin && directory.members.some(isTeamOutsideAgent),
  });

  const { data: rows = null, isPending: unread, isLoading: loading } = connections;
  const line = useCallback(
    (member: RosterMember): SeatLine => {
      if (!isTeamOutsideAgent(member)) return null;
      const approved = answers.get(member.id);
      if (approved !== undefined) return seatedLine(approved, channelName);
      if (!isAdmin || (isChannelMember(member, channelId) && !pendingIds.has(member.id))) return null;
      if (unread) return loading ? "loading" : null;
      return seatReadsLine(rows, member.id, channelName);
    },
    [answers, channelId, channelName, isAdmin, loading, pendingIds, rows, unread]
  );

  return {
    pendingIds,
    failures,
    add,
    line,
    seated: (memberId: string) => answers.has(memberId),
    loading,
    /** 「팀 에이전트」 묶음에서 바로 넣기 카드 다음에 서는 줄. */
    outside: (quickAdds: readonly { agentMemberId: string }[], query: string) =>
      seatableOutsideAgents({
        members: directory.members,
        connections: rows,
        channelId,
        quickAdds,
        held: (memberId) => answers.has(memberId) || pendingIds.has(memberId),
        query,
      }),
  };
}

export type ChannelSeats = ReturnType<typeof useChannelSeats>;
