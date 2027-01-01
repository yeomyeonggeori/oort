import { useEffect } from "react";
import { useSession } from "@/app/session";
import { useLiveRoomRail, useLiveRooms } from "@/features/notifications/liveRooms";
import { forgetLatestLines, noteDeleted, noteFrame } from "./latestLineStore";

/** 늘 듣는 방의 새 글 · 고침 · 지움을 `latestLineStore` 에 적는다. 승인(`ApprovalsLiveSync`)과 같은 방이라 구독이 늘지 않는다. 아무것도 그리지 않는다. */
export function LatestLinesSync() {
  const { workspaceId, realtime } = useSession();
  const rooms = useLiveRooms(workspaceId, { muted: true });
  useLiveRoomRail({ realtime, workspaceId, rooms }, noteFrame, undefined, noteDeleted);
  useEffect(() => forgetLatestLines, [workspaceId]);
  return null;
}
