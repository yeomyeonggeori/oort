import {idKey, isGroupDm} from '@momo/core/features/workspace/directory';
import {fetchMessages, type Channel, type RosterMember} from '@momo/core/lib/api';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {useChannels} from '../workspace/queries';

/** 몇을 권하나 · 그만큼을 찾으려고 읽는 최근 글의 수. */
const PAST = 2;
const LOOK_BACK = 30;
const NONE: readonly string[] = [];

/** 나와 그 에이전트 둘만의 대화인가. 여럿이 모인 대화에서 한 말은 그 에이전트에게 시킨 말이 아니다. */
function pairWith(channel: Channel, selfId: string, agentId: string): boolean {
  const key = channel.dmKey ?? '';
  if (isGroupDm(channel) || key.startsWith('group:') || key.startsWith('admitted:')) return false;
  const ids = (channel.memberIds ?? []).map(idKey);
  return ids.length === 2 && ids.includes(selfId) && ids.includes(agentId);
}

/**
 * 전에 시킨 일 (#8126, 확정 시안 ask-other): 그 에이전트와의 1:1 에서 **내가 쓴 말** 가운데 새것 둘. 무엇을 할 수 있는 에이전트인지 모르므로 지어내 권하지
 * 않고, 해 본 것만 다시 권한다. 이미 있는 1:1 만 읽는다 — 권하려고 대화를 새로 열지 않는다. 없거나 못 읽으면 비어 있다.
 */
export function useAskPast(agent: RosterMember | null): readonly string[] {
  const {member, workspaceId} = useSession();
  const {groups} = useChannels(workspaceId);
  const selfId = idKey(member.id);
  const agentId = agent === null ? '' : idKey(agent.id);
  const channelId = agent === null ? undefined : groups.dms.find(channel => pairWith(channel, selfId, agentId))?.id;
  const {data} = useGuardedCachedQuery({
    queryKey: ['quick-ask-past', workspaceId, member.id, channelId ?? ''],
    queryFn: async () => {
      const {messages} = await fetchMessages(workspaceId, channelId ?? '', {limit: LOOK_BACK});
      const mine = messages
        .filter(message => message.type === 'text' && idKey(message.authorMemberId) === selfId)
        .sort((a, b) => b.seq - a.seq)
        .map(message => (message.body ?? '').trim());
      return [...new Set(mine)].filter(text => text !== '').slice(0, PAST);
    },
    enabled: channelId !== undefined,
    staleTime: 30_000,
    retry: false,
  });
  return channelId === undefined ? NONE : data ?? NONE;
}
