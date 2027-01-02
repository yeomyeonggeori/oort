import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { upsertChannel } from "@momo/core/features/directory/model";
import { openDirectMessage, type Channel } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { channelsQueryKey } from "@/features/workspace/useWorkspace";

/** 막 들어온 에이전트와의 1:1을 연다. 여는 순간 왼쪽 목록에도 선다. 서버가 이 짝의 DM을 정한다(멱등): 명부가 아직 그 에이전트를 몰라도 열린다. */
export function useOpenAgentDm(agentMemberId: string, onOpened: (channelId: string) => void) {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  // 같은 틱에 두 번 눌러도 요청은 하나다(busy 단추는 다시 그린 뒤에야 누름을 막는다).
  const inFlight = useRef(false);
  async function open() {
    if (inFlight.current) return;
    inFlight.current = true;
    setOpening(true);
    setFailed(false);
    try {
      const opened = await openDirectMessage(workspaceId, agentMemberId);
      client.setQueryData<Channel[]>(channelsQueryKey(workspaceId), (current) =>
        current ? upsertChannel(current, opened.channel) : [opened.channel]
      );
      void client.invalidateQueries({ queryKey: channelsQueryKey(workspaceId) });
      onOpened(opened.channel.id);
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setOpening(false);
    }
  }
  return { open, opening, failed };
}
