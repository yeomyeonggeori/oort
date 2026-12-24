import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { disconnectHostedConnection } from "@momo/core/features/hostedAgents/api";
import { useSession } from "@/app/session";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { invalidateHostedConnection } from "./hostedDisconnectScope";

/** 초대로 들어온 에이전트 내보내기 = 지금 있는 연결 해제(ADR-0162 D7). 서버가 자격을 그 자리에서 폐기한다. */
export function useEvictHostedAgent() {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const evict = useCallback(
    async (connectionId: string): Promise<boolean> => {
      if (inFlight.current) return false;
      inFlight.current = true;
      setBusy(true);
      try {
        await disconnectHostedConnection(workspaceId, connectionId);
        return true;
      } catch {
        return false;
      } finally {
        // 답을 잃었어도 끊겼을 수 있다. 화면은 서버를 다시 읽어 정한다.
        invalidateHostedConnection(client, workspaceId, connectionId);
        void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
        void client.invalidateQueries({ queryKey: ["hosted-agents", "agent-invites", workspaceId] });
        inFlight.current = false;
        setBusy(false);
      }
    },
    [client, workspaceId]
  );
  return { busy, evict };
}
