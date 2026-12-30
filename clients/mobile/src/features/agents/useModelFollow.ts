import type {RosterMember} from '@momo/core/lib/api';
import {modelFollowLabel, namesDefaultAi} from '@momo/core/features/agents/agentModelLine';
import {fetchProviderDefaultAi} from '@momo/core/features/settings/defaultAi';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';

/**
 * 모델을 고르지 않은 에이전트가 무엇을 따르는지의 글(#8126). 웹의 같은 이름의 훅과 같은 질문 · 같은 열쇠다: 지금 쓰는 이름은 소유자 · 관리자에게만
 * 묻고, 답할지는 서버가 정한다. 못 받으면 이름 없이 말한다. `profileRead`는 에이전트가 고른 모델이 있는지까지 읽었는가이다. 읽기 전에 이름을
 * 말하면 고른 모델이 오는 순간 이름이 바뀐다.
 */
export function useModelFollow(
  agent: RosterMember | undefined,
  viewer: Pick<RosterMember, 'role'> | null | undefined,
  profileRead: boolean,
): string {
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const asks =
    agent !== undefined && profileRead && namesDefaultAi(agent) && (viewer?.role === 'owner' || viewer?.role === 'admin');
  const defaultAi = useGuardedCachedQuery({
    queryKey: ['agent-model-follow', workspaceId],
    queryFn: fetchProviderDefaultAi,
    retry: false,
    enabled: asks,
  });
  if (agent === undefined) return formatMessage('directory.hubDetail.followsDefaultAi');
  return modelFollowLabel(formatMessage, agent, asks && !defaultAi.isError ? defaultAi.data : null);
}
