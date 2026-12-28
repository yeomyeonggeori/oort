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
import type { RosterMember } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { useAddChannelMember } from "@/features/channels/useAddChannelMember";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { hostedListQuery, hostedListQueryKey } from "./hostedCredentialScope";

/** 바깥 에이전트의 이름 아래 한 줄. `"loading"`은 연결을 읽는 중이고, 말할 것이 없으면 `null`이다. */
export type SeatLine = SeatLineRef | "loading" | null;

/**
 * 채널에 앉히는 요청과, 누르기 전에 서는 한 줄(ADR-0162 증보 20, #8092). 관리자가 팀의 바깥 에이전트를 앉히는 것은 그 채널의 허락이기도 해서,
 * 앉히는 자리는 모두 둘을 함께 쓴다. `wanted`는 이 자리에 말할 것이 있는가다: 관리자이고, 팀의 바깥 에이전트가 있다.
 */
export function useSeating(wanted: boolean) {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const { data: rows = null, isPending: unread, isLoading: loading } = useGuardedCachedQuery({
    ...hostedListQuery(workspaceId),
    // 막 들어온 에이전트는 30초 안에 읽어 둔 목록에 없다. 소켓이 끊겨 도착 신호를 못 받았어도 창을 열면 새로 묻는다.
    staleTime: 0,
    enabled: wanted,
  });

  /** 서버가 허락됐다고 했는가. 바깥 에이전트가 아니면 `null`이다. */
  const seat = useCallback(
    async (channelId: string, memberId: string, member: RosterMember | null): Promise<boolean | null> => {
      const approved = await seatChannelMember(workspaceId, channelId, memberId, member);
      if (approved !== null) {
        void client.invalidateQueries({ queryKey: hostedListQueryKey(workspaceId) });
        void client.invalidateQueries({ queryKey: hostedTeamQuickAddQueryKey(workspaceId, channelId) });
      }
      return approved;
    },
    [client, workspaceId]
  );
  const reads = useCallback(
    (member: RosterMember, channelName: string): SeatLine => {
      if (!wanted || !isTeamOutsideAgent(member)) return null;
      if (unread) return loading ? "loading" : null;
      return seatReadsLine(rows, member.id, channelName);
    },
    [loading, rows, unread, wanted]
  );
  return { rows, loading, seat, reads };
}

/**
 * 멤버 추가 창에서 채널에 앉히는 일. 창의 두 칸이 이것 하나를 나눠 쓴다: 어느 칸에서 앉혀도 두 칸이 같은 말을 한다.
 * 누르기 전에는 무엇을 읽게 되는지, 누른 뒤에는 서버의 답이 선다.
 */
export function useChannelSeats({ channelId, channelName, isAdmin, directory }: {
  channelId: string;
  channelName: string;
  isAdmin: boolean;
  directory: Directory;
}) {
  /** 앉힌 바깥 에이전트 → 서버가 허락됐다고 했는가. */
  const [answers, setAnswers] = useState<ReadonlyMap<string, boolean>>(new Map());
  const { rows, loading, seat, reads } = useSeating(isAdmin && directory.members.some(isTeamOutsideAgent));
  const send = useCallback(
    async (memberId: string) => {
      const approved = await seat(channelId, memberId, memberFor(directory, memberId));
      if (approved !== null) setAnswers((prev) => new Map(prev).set(memberId, approved));
    },
    [channelId, directory, seat]
  );
  const { pendingIds, failures, add } = useAddChannelMember(channelId, send);

  const line = useCallback(
    (member: RosterMember): SeatLine => {
      const approved = answers.get(member.id);
      if (approved !== undefined) return seatedLine(approved, channelName);
      if (isChannelMember(member, channelId) && !pendingIds.has(member.id)) return null;
      return reads(member, channelName);
    },
    [answers, channelId, channelName, pendingIds, reads]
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
