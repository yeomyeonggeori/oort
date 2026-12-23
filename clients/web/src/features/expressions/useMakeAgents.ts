import { useCallback, useEffect, useState } from "react";
import { fetchRoster, type RosterMember } from "@momo/core/lib/api";
import { expressionMakeAgents, preselectedMakeAgent } from "@momo/core/features/expressions/makeAgents";
import { useExpressions } from "./context";

// `error`는 목록 읽기가 던진 오류 객체다(#5279 C): 버리지 않고 들고 있어야 실패 줄이 오프라인인지 서버에 닿지 못했는지를 말한다.
type RosterState = { kind: "loading" } | { kind: "error"; error: unknown } | { kind: "ready"; agents: RosterMember[] };

/** 이모티콘을 부탁할 수 있는 에이전트 목록과 고른 하나. 두 만들기 양식이 같이 쓴다. `initialAgentId`: 양식을 연 쪽이 정한 에이전트(#8153). */
export function useMakeAgents(initialAgentId?: string) {
  const { store } = useExpressions();
  const [roster, setRoster] = useState<RosterState>({ kind: "loading" });
  const [agentId, setAgentId] = useState("");
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!store) return;
    let live = true;
    setRoster({ kind: "loading" });
    void fetchRoster(store.workspaceId).then((members) => {
      if (!live) return;
      const agents = expressionMakeAgents(members, store.memberId);
      setRoster({ kind: "ready", agents });
      setAgentId((current) => agents.some((agent) => agent.id === current) ? current
        : agents.find((agent) => agent.id.toLowerCase() === initialAgentId?.toLowerCase())?.id ?? preselectedMakeAgent(agents));
    }, (error: unknown) => { if (live) setRoster({ kind: "error", error }); });
    return () => { live = false; };
  }, [store, turn, initialAgentId]);
  const agents = roster.kind === "ready" ? roster.agents : [];
  const retry = useCallback(() => setTurn((value) => value + 1), []);
  return { roster, agents, agent: agents.find((entry) => entry.id === agentId) ?? null, agentId, setAgentId, retry };
}
