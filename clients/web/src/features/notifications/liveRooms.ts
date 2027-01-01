import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import type { Channel, ReadState } from "@momo/core/lib/api";
import type { MessageDeletedEvent, MessageNewEvent, RealtimeHandle } from "@/lib/realtime";
import { useChannels } from "@/features/workspace/useWorkspace";

// =============================================================================
// 앱이 사는 동안 늘 듣는 방 (#8126). 배너(`DesktopNotifications`)와 승인(`ApprovalsLiveSync`)이 **같은 목록**을 듣는다.
//
// Centrifugo는 한 연결에 구독 128개까지만 받는다(`client.channel_limit`의 기본값). 넘친 구독은 `106 limit exceeded`로 혼자
// 끝나고 다시 시도하지 않는다. 그래서 자리에 상한이 있고, 상한이 있으면 **무엇을 앞에 세우는가**가 곧 무엇이 울리는가다.
//
// 전에는 두 곳이 [채널들, DM들]의 앞에서 따로 잘랐다. 채널이 30개를 넘으면 DM은 하나도 듣지 못했고 DM 배너가 소리 없이
// 사라졌다. 두 목록이 서로 다르면 같은 자리를 두 번 쓰기도 한다. 이제 한 순서를 함께 쓴다.
// =============================================================================

/**
 * 늘 듣는 방의 수. 한 연결의 128에서 다른 구독의 몫을 뺀 값이다(`DesktopNotifications.rooms.test.tsx`가 합을 잰다): 에이전트 진행 32, 사람 하나에
 * 하나뿐인 통로 4(개인 · 작업 호스트 · 출석부 · 이모티콘), 화면이 여는 몫 36(보드 24 · 에이전트 칸 8 · 「바로 시키기」 2 · 허들 1 · 부른
 * 에이전트 1). 화면의 몫을 남기지 않으면 넘치는 것은 배너가 아니라 **지금 연 대화**다: 늘 듣는 방이 먼저 붙는다.
 */
export const LIVE_ROOM_CAP = 56;

/** DM이 아무리 많아도 채널에 남기는 몫(1/3). 채널에서 나를 부른 글도 배너가 된다. */
const CHANNEL_SHARE = 1 / 3;

type Room = Pick<Channel, "id" | "muted">;

/** 이번 실행에서 그 방이 마지막으로 살아 있던 때: 안 읽은 글이 있었거나, 열었거나, 글이 왔다. 기기에 남기지 않는다. */
const lastActive = new Map<string, number>();

export function noteRoomActive(channelId: string, atMs: number = Date.now()): void {
  lastActive.set(channelId.toLowerCase(), atMs);
}

export function forgetActiveRoomsForTest(): void {
  lastActive.clear();
}

/**
 * 들을 방을 앞에서부터. 순서: 나를 부른 방 → 안 읽은 방 → 이번 실행에서 최근에 살아 있던 방 → 글이 많이 오간 방 → 목록의 차례.
 * DM이 채널보다 앞이고(채널의 몫은 남긴다) 음소거한 방은 맨 뒤다. 채널 목록에는 마지막 글의 시각이 없어서, 처음 켰을 때의
 * 「최근」은 오간 글의 수(`latestSeq`)로 어림한다.
 */
export function pickLiveRooms(input: {
  channels: readonly Room[];
  dms: readonly Room[];
  readStates: readonly ReadState[];
  activeAt?: (channelId: string) => number;
  cap?: number;
}): string[] {
  const cap = input.cap ?? LIVE_ROOM_CAP;
  const activeAt = input.activeAt ?? ((id: string) => lastActive.get(id.toLowerCase()) ?? 0);
  const states = new Map(input.readStates.map((state) => [state.channelId.toLowerCase(), state]));
  const order = (rooms: readonly Room[]): string[] =>
    rooms
      .map((room, index) => {
        const state = states.get(room.id.toLowerCase());
        return {
          id: room.id,
          index,
          called: (state?.mentionCount ?? 0) > 0 ? 1 : 0,
          unread: (state?.unreadCount ?? 0) > 0 ? 1 : 0,
          at: activeAt(room.id),
          seq: state?.latestSeq ?? 0,
        };
      })
      .sort(
        (a, b) =>
          b.called - a.called || b.unread - a.unread || b.at - a.at || b.seq - a.seq || a.index - b.index
      )
      .map((room) => room.id);
  const heard = (rooms: readonly Room[]) => order(rooms.filter((room) => !room.muted));
  const channels = heard(input.channels);
  const dms = heard(input.dms);
  const dmRoom = Math.max(0, cap - Math.min(channels.length, Math.floor(cap * CHANNEL_SHARE)));
  const muted = order([...input.dms, ...input.channels].filter((room) => room.muted));
  return [...dms.slice(0, dmRoom), ...channels, ...dms.slice(dmRoom), ...muted].slice(0, cap);
}

/** 이미 읽어 둔 읽음 투영. 없으면 `undefined`. */
function useCachedReadStates(workspaceId: string): readonly ReadState[] | undefined {
  const client = useQueryClient();
  return useSyncExternalStore(
    useCallback(
      (notify) =>
        client.getQueryCache().subscribe((event) => {
          const [name, workspace] = event.query.queryKey;
          if (event.type === "updated" && name === "read-state" && workspace === workspaceId) notify();
        }),
      [client, workspaceId]
    ),
    () => client.getQueryData<ReadState[]>(["read-state", workspaceId])
  );
}

/**
 * 지금 들을 방의 열쇠(id를 정렬해 쉼표로 이은 것). 순서만 바뀌면 열쇠가 그대로라 구독을 건드리지 않는다.
 *
 * 상한 밖의 방도 영영 묻히지 않는다: 사이드바가 30초마다 읽는 읽음 투영에 안 읽은 글이 생기면 그 방이 앞으로 와서, 다음 글부터
 * 배너가 뜬다. 여기서는 그 투영을 **보기만** 한다: 읽는 것은 사이드바의 `useReadStates` 하나이고 폴링을 더 만들지 않는다.
 */
export function useLiveRooms(workspaceId: string, options: { muted: boolean }): string {
  const { groups } = useChannels(workspaceId);
  const readStates = useCachedReadStates(workspaceId);
  const openId = /^\/c\/([^/]+)/.exec(useLocation().pathname)?.[1];

  useEffect(() => {
    for (const state of readStates ?? []) if (state.unreadCount > 0) noteRoomActive(state.channelId);
  }, [readStates]);
  useEffect(() => {
    if (openId === undefined) return;
    noteRoomActive(openId);
    // 떠나는 순간이 마지막으로 살아 있던 때다.
    return () => noteRoomActive(openId);
  }, [openId]);

  const withMuted = options.muted;
  return useMemo(() => {
    const muted = new Set([...groups.channels, ...groups.dms].filter((room) => room.muted).map((room) => room.id));
    return pickLiveRooms({ channels: groups.channels, dms: groups.dms, readStates: readStates ?? [] })
      .filter((id) => withMuted || !muted.has(id))
      .sort()
      .join(",");
    // `openId`: 연 대화가 바뀌면 순서도 다시 정한다(위 효과가 적은 때를 읽는다).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, readStates, withMuted, openId]);
}

/**
 * 열쇠의 방들을 듣는다. 목록이 바뀌면 **들고 난 방만** 바꾼다: 모두 끊고 다시 붙이면 그 사이에 온 글의 배너가 빠진다.
 * `onMessage` · `onSubscribed` · `onDeleted`는 안정된 함수여야 한다.
 */
export function useLiveRoomRail(
  rail: { realtime: RealtimeHandle | null; workspaceId: string; rooms: string },
  onMessage: (event: MessageNewEvent) => void,
  onSubscribed?: () => void,
  onDeleted?: (channelId: string, event: MessageDeletedEvent) => void
): void {
  const { realtime, workspaceId, rooms } = rail;
  const held = useRef(new Map<string, () => void>());
  useEffect(() => {
    const stops = held.current;
    return () => {
      for (const stop of stops.values()) stop();
      stops.clear();
    };
  }, [realtime, workspaceId, onMessage, onSubscribed, onDeleted]);
  useEffect(() => {
    const stops = held.current;
    const wanted = new Set(realtime === null || rooms === "" ? [] : rooms.split(","));
    for (const [id, stop] of stops) {
      if (wanted.has(id)) continue;
      stop();
      stops.delete(id);
    }
    if (realtime === null) return;
    for (const id of wanted) {
      if (stops.has(id)) continue;
      stops.set(
        id,
        realtime.subscribeChannel(workspaceId, id, {
          onSubscribed: () => onSubscribed?.(),
          onMessage: (event) => onMessage(event),
          ...(onDeleted === undefined ? {} : { onMessageDeleted: (event) => onDeleted(id, event) }),
        })
      );
    }
  }, [realtime, workspaceId, rooms, onMessage, onSubscribed, onDeleted]);
}
