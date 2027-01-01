import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { fetchLatestConversations } from "@momo/core/features/sidebar/latest";
import type { ReadState } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { useLiveRoomRail, useLiveRooms } from "@/features/notifications/liveRooms";
import { useChannels } from "@/features/workspace/useWorkspace";
import { whenIdle } from "@/lib/preloadWhenIdle";
import { forgetLatestLines, keepLatestLines, noteDeleted, noteFrame, seedLatestLines } from "./latestLineStore";

/** 첫 화면의 요청이 먼저 끝나게 두는 여유. */
const SEED_AFTER_MS = 1_000;

/**
 * 늘 듣는 방의 새 글 · 고침 · 지움을 `latestLineStore` 에 적는다. 승인(`ApprovalsLiveSync`)과 같은 방이라 구독이 늘지 않는다. 켜기 전에 쌓인
 * 글은 목록이 온 뒤 한가할 때 서버에 **한 번** 물어 메운다. 아무것도 그리지 않는다.
 */
export function LatestLinesSync() {
  const { workspaceId, realtime } = useSession();
  const client = useQueryClient();
  const rooms = useLiveRooms(workspaceId, { muted: true });
  // 다시 읽기가 실패해도 참으로 남는다: 끊겼다 이어질 때마다 다시 묻지 않는다.
  const listed = useChannels(workspaceId).data !== undefined;
  const live = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    live.current = new Set(rooms.toLowerCase().split(","));
    keepLatestLines((id) => live.current.has(id));
  }, [rooms]);
  useLiveRoomRail({ realtime, workspaceId, rooms }, noteFrame, undefined, noteDeleted);
  useEffect(() => forgetLatestLines, [workspaceId]);

  useEffect(() => {
    if (!listed) return;
    const seed = () => {
      const covered = new Map(
        (client.getQueryData<ReadState[]>(["read-state", workspaceId]) ?? []).map((state) => [
          state.channelId.toLowerCase(),
          state.latestReadableSeq ?? 0,
        ])
      );
      void seedLatestLines(
        () => fetchLatestConversations(workspaceId),
        (id) => covered.get(id) ?? 0,
        (id) => live.current.has(id)
      );
    };
    let cancel = () => {};
    const timer = window.setTimeout(() => {
      cancel = whenIdle(seed);
    }, SEED_AFTER_MS);
    return () => {
      window.clearTimeout(timer);
      cancel();
    };
  }, [client, workspaceId, listed]);
  return null;
}
