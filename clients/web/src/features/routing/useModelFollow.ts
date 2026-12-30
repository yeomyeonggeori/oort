import type { MembershipRole, RosterMember } from "@momo/core/lib/api";
import { modelFollowLabel, namesDefaultAi } from "@momo/core/features/agents/agentModelLine";
import { fetchProviderDefaultAi } from "@momo/core/features/settings/defaultAi";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

/**
 * 모델을 고르지 않은 에이전트가 무엇을 따르는지의 글(#8126). 지금 쓰는 이름은 소유자 · 관리자에게만 묻고, 답할지는 서버가 정한다. 못 받으면
 * 이름 없이 말한다. AI 화면의 「기본 AI」 표와 열쇠를 나누지 않는다: 여기서 거절당한 답이 그 표를 비우지 않게.
 */
export function useModelFollow(agent: RosterMember | null | undefined, viewerRole: MembershipRole | undefined): string {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const asks = agent != null && namesDefaultAi(agent) && (viewerRole === "owner" || viewerRole === "admin");
  const defaultAi = useGuardedCachedQuery({ queryKey: ["agent-model-follow", workspaceId], queryFn: fetchProviderDefaultAi, retry: false, enabled: asks });
  if (agent == null) return formatMessage("directory.hubDetail.followsDefaultAi");
  return modelFollowLabel(formatMessage, agent, asks && !defaultAi.isError ? defaultAi.data : null);
}
