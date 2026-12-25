import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { WorkspaceIdentity } from "@momo/core/features/settings/api";
import { documentForeground, useDocumentForeground } from "@/features/chat/useChannelViewingBeat";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { dropAppRuns, sendUnsent } from "./appRuns";
import { useAppRunsStep, useAppRunsSwitch } from "./useAppRuns";

/** 창이 앞에 올 때마다 끝난 몫을 보내거나, 받지 않는 서버면 버린다(#8174). 아무것도 그리지 않는다. */
export function AppRunsSync({ workspaceId }: { workspaceId: string }) {
  return useAppRunsSwitch().counts ? <Sync workspaceId={workspaceId} /> : null;
}

function Sync({ workspaceId }: { workspaceId: string }): null {
  const queryClient = useQueryClient();
  const front = useDocumentForeground();
  const { step, unread, refetch } = useAppRunsStep(workspaceId);
  useEffect(() => {
    if (!front) return;
    if (step === "drop") dropAppRuns();
    if (step !== "send") return;
    void sendUnsent().then((taken) => {
      // 켜져 있던 서버가 그 사이에 껐다. 설정 줄도 버리기도 이 답을 따른다.
      if (taken) return;
      queryClient.setQueryData<WorkspaceIdentity>(
        workspaceIdentityKey(workspaceId),
        (known) => known && { ...known, appRunsEnabled: false }
      );
    });
  }, [front, step, workspaceId, queryClient]);
  // 서버의 답을 못 읽은 채였으면 앞에 올 때 다시 읽는다.
  useEffect(() => {
    if (!unread) return;
    return documentForeground.subscribe((inFront) => {
      if (inFront) void refetch();
    });
  }, [unread, refetch]);
  return null;
}
