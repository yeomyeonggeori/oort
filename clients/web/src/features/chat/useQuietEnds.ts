import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { nextQuietEnd, quietRecheckIn } from "@momo/core/features/channels/quiet";
import { useChannels } from "@/features/workspace/useWorkspace";

/**
 * 조용히 하기가 끝나는 때에 채널 목록을 다시 읽는다 (#4344). 서버는 끝났다고 알리지 않는다. 화면이 스스로 풀지 않고, 줄과 배너는 서버의 새 답을
 * 따른다. 두 시계가 어긋나 서버가 아직 조용하다고 답하면 조금 뒤 다시 묻는다.
 */
export function useQuietEnds(workspaceId: string): void {
  const client = useQueryClient();
  const { groups } = useChannels(workspaceId);
  const end = nextQuietEnd([...groups.channels, ...groups.dms]);
  useEffect(() => {
    if (end === undefined) return;
    let timer = 0;
    const wait = () => {
      timer = window.setTimeout(() => {
        if (Date.now() >= end) void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
        wait();
      }, quietRecheckIn(end, Date.now()));
    };
    wait();
    return () => window.clearTimeout(timer);
  }, [client, workspaceId, end]);
}

export function QuietEndsSync({ workspaceId }: { workspaceId: string }) {
  useQuietEnds(workspaceId);
  return null;
}
