import { useEffect } from "react";
import { useChannels } from "@/features/workspace/useWorkspace";
import { AddChannelMemberDialog } from "@/features/channels/LazyAddChannelMemberDialog";
import { MemberProfileDialog } from "@/features/directory/LazyMemberProfileDialog";
import { OFTEN_OPENED } from "@/app/screens";
import { preloadWhenIdle } from "@/lib/preloadWhenIdle";
import { RARE_PARTS, TALK_PARTS } from "./pressedParts";

export function PreloadAfterChannels({ workspaceId }: { workspaceId: string }) {
  // 목록은 사이드바가 읽는다. 여기서는 성공 여부만 구독한다.
  const { isSuccess } = useChannels(workspaceId, false);
  useEffect(() => {
    if (!isSuccess) return;
    return preloadWhenIdle([...TALK_PARTS, ...OFTEN_OPENED, MemberProfileDialog, AddChannelMemberDialog, ...RARE_PARTS], 2_000);
  }, [workspaceId, isSuccess]);
  return null;
}
