import { useCallback, useState, type ReactNode } from "react";
import { AgentProfileDialog } from "./LazyAgentProfileDialog";
import { AgentProfileOpenContext, OpenAgentProfileContext } from "./useAgentProfile";

/** 셸 하나가 다이얼로그 하나를 들고, 진입점들에는 여는 동사만 내려보낸다. */
export function AgentProfileProvider({ children }: { children: ReactNode }) {
  const [agentMemberId, setAgentMemberId] = useState<string | null>(null);
  const open = useCallback((id: string) => setAgentMemberId(id), []);
  return (
    <OpenAgentProfileContext.Provider value={open}>
      <AgentProfileOpenContext.Provider value={agentMemberId !== null}>
        {children}
      </AgentProfileOpenContext.Provider>
      <AgentProfileDialog
        agentMemberId={agentMemberId}
        onOpenChange={(next) => {
          if (!next) setAgentMemberId(null);
        }}
      />
    </OpenAgentProfileContext.Provider>
  );
}
