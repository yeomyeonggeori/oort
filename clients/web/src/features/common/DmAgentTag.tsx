import { createContext, useContext, type ReactNode } from "react";
import { representativeAgent } from "@momo/core/features/agents/dmAgents";
import { fetchMainAgent, type RosterMember } from "@momo/core/lib/api";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { MemberAvatar } from "@/features/common/MemberAvatar";

const MainAgent = createContext<string | null>(null);

/** 공간과 보는 사람마다 한 번 읽고, 읽기 전이나 실패하면 팀 기본 신원으로 표시한다. */
export function MainAgentProvider({ workspaceId, selfId, enabled, children }: {
  workspaceId: string;
  selfId: string;
  enabled: boolean;
  children: ReactNode;
}) {
  const query = useGuardedCachedQuery({
    queryKey: ["main-agent", workspaceId, selfId],
    queryFn: () => fetchMainAgent(workspaceId),
    enabled,
    retry: false,
    // 다른 기기에서 바꾼 대표를 이 창으로 돌아올 때 따라간다. 폰도 앱으로 돌아올 때 다시 읽는다.
    refetchOnWindowFocus: true,
  });
  return <MainAgent.Provider value={query.isError ? null : query.data ?? null}>{children}</MainAgent.Provider>;
}

/** 대화 머리의 대표 얼굴과 수. 낭독 이름은 감싸는 단추가 맡는다. */
export function DmAgentTag({ agents }: { agents: readonly RosterMember[] }) {
  const face = representativeAgent(agents, useContext(MainAgent));
  if (!face) return null;
  return (
    <span aria-hidden="true" className="agent-tag" data-testid="dm-agent-tag" data-agents={agents.length}>
      <MemberAvatar member={face} size="tag" />
      <span data-numeric>{agents.length}</span>
    </span>
  );
}
