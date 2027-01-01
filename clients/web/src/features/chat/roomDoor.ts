import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { blockedPeerOf } from "@momo/core/features/moderation/blocks";
import { getAgentDmDelivery } from "@momo/core/features/hostedAgents/api";
import { parseAgentDmDelivery } from "@momo/core/features/hostedAgents/dmApproval";
import type { Channel } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { useHidden } from "@/features/moderation/hiddenContext";
import type { Directory } from "@/features/workspace/useWorkspace";
import { useDocumentForeground } from "./useChannelViewingBeat";
import { dmDeliveryQueryKey } from "./dmDeliveryKey";

// =============================================================================
// 1:1의 문 (ADR-0241 D6). 지금 내가 이 대화에 새 말을 할 수 있는가. 대화 · 스레드의 입력칸, 글의 메뉴, 허들이 이 답 하나를 읽는다.
//
//   서버의 답   입력칸이 이미 묻는 `agent-dm-delivery`의 `canSend`. 까닭은 없다. 없으면(옛 서버) 열려 있다.
//   내 목록     상대를 차단한 것이 나면 그 사람이다. 칸 자리에 「차단 풀기」가 선다.
//
// 다시 묻는 때: 방을 열 때 · 창으로 돌아올 때 · 잠긴 방에 새 글이 왔을 때 · 내가 차단하거나 풀었을 때(다른 기기에서 했어도), 그리고 거절을 받았을 때
// (`HiddenProvider`).
// 정해진 간격으로는 묻지 않는다. 지난번 답은 앱이 켜져 있는 동안만 기억한다.
// =============================================================================

/** 처음 연 방에서 답을 기다리는 시간. 지나면 열린 칸으로 시작하고, 답이 오면 그때 잠근다. */
export const DOOR_WAIT_MS = 1_000;

export interface RoomDoor {
  /** 새 말을 할 수 없다: 내가 막았든, 상대가 막았든, 떠났거나 멈췄든. */
  locked: boolean;
  /** 막은 것이 나면 그 사람의 번호. */
  blockedPeerId: string | null;
  /** 처음 연 방이라 아직 모른다(길어도 1초). 입력칸은 자리만 지킨다. */
  waiting: boolean;
  /** 방금 풀었고 이제 보낼 수 있는지 다시 묻는 중이다. 답이 오기 전에는 앞의 칸이 그대로 선다: 옛 답으로 잠긴 문장이 스치지 않게. */
  releasing: boolean;
}

export const OPEN_DOOR: RoomDoor = { locked: false, blockedPeerId: null, waiting: false, releasing: false };
export const RoomDoorContext = createContext<RoomDoor>(OPEN_DOOR);
export const useRoomDoor = (): RoomDoor => useContext(RoomDoorContext);

export function useRoomDoorState(channel: Channel | null | undefined, directory: Directory, newestSeq: number | null = null): RoomDoor {
  const { workspaceId, session } = useSession();
  const { blocks } = useHidden();
  const channelId = channel?.kind === "dm" ? channel.id : null;
  const { data, isError, refetch } = useQuery({
    queryKey: dmDeliveryQueryKey(workspaceId, channelId ?? ""),
    queryFn: async () => parseAgentDmDelivery(await getAgentDmDelivery(workspaceId, channelId!)),
    enabled: channelId !== null,
    staleTime: 0,
    gcTime: Infinity,
    retry: false,
  });
  const locked = channelId !== null && data?.canSend === false;

  const foreground = useDocumentForeground(channelId !== null);
  const wasAway = useRef(false);
  useEffect(() => {
    if (foreground && wasAway.current && channelId !== null) void refetch();
    wasAway.current = !foreground;
  }, [foreground, channelId, refetch]);

  // 잠긴 방에 새 글이 왔다: 상대가 풀었다는 뜻이다.
  const seen = useRef({ channelId, newestSeq });
  useEffect(() => {
    const before = seen.current;
    seen.current = { channelId, newestSeq };
    if (locked && before.channelId === channelId && before.newestSeq !== null && newestSeq !== null && newestSeq > before.newestSeq) void refetch();
  }, [locked, channelId, newestSeq, refetch]);

  const [late, setLate] = useState<string | null>(null);
  useEffect(() => {
    if (channelId === null) return;
    const timer = setTimeout(() => setLate(channelId), DOOR_WAIT_MS);
    return () => clearTimeout(timer);
  }, [channelId]);

  const people = useMemo(() => new Set(blocks.map((block) => block.memberId)), [blocks]);
  const mine = blockedPeerOf(channel, directory, session.member.id, people);
  const [last, setLast] = useState({ channelId, mine, held: null as string | null });
  if (last.channelId !== channelId || last.mine !== mine) {
    setLast({ channelId, mine, held: last.channelId === channelId && mine === null ? last.mine : null });
  }
  const asked = useRef({ channelId, mine });
  useEffect(() => {
    const before = asked.current;
    asked.current = { channelId, mine };
    if (channelId === null || before.channelId !== channelId || before.mine === mine) return;
    void refetch().finally(() => setLast((now) => (now.channelId === channelId && now.mine === mine ? { ...now, held: null } : now)));
  }, [channelId, mine, refetch]);
  const releasing = mine === null && last.held !== null && last.channelId === channelId;
  const blockedPeerId = mine ?? (releasing ? last.held : null);
  const waiting = channelId !== null && blockedPeerId === null && data === undefined && !isError && late !== channelId;
  return useMemo(() => ({ locked: locked || blockedPeerId !== null, blockedPeerId, waiting, releasing }), [locked, blockedPeerId, waiting, releasing]);
}
