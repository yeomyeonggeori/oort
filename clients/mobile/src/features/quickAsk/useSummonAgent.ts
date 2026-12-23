import {askTarget} from '@momo/core/features/quickAsk/model';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {useMemo} from 'react';

import {useSession} from '../../session/useSession';
import {useDirectory} from '../workspace/queries';
import {useChosenAskAgent} from './askAgentStore';

/** 하단 줄의 부르기 칸이 그리는 것 (#8126). */
export interface SummonSlot {
  agent: RosterMember;
  directory: Directory;
  /** 쉬는 중(쓸 AI 가 없거나 일시정지). 칸은 흐리게 남고, 누르면 시트가 까닭을 말한다. */
  resting: boolean;
  onPress: () => void;
}

/** 지금 부르기 칸에 설 에이전트. 아무도 없는 공간이면 `null` 이고 칸도 없다. */
export function useSummonAgent(onPress: () => void): SummonSlot | null {
  const {member, workspaceId} = useSession();
  const {directory} = useDirectory(workspaceId);
  const [chosen] = useChosenAskAgent(workspaceId, member.id);
  return useMemo(() => {
    const target = askTarget(directory.members, member.id, chosen);
    return target.kind === 'none' ? null : {agent: target.agent, directory, resting: target.kind === 'resting', onPress};
  }, [directory, member.id, chosen, onPress]);
}
