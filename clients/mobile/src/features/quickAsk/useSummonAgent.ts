import {askTarget} from '@momo/core/features/quickAsk/model';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {useMemo} from 'react';

import {useSession} from '../../session/useSession';
import {useDirectory} from '../workspace/queries';
import {useChosenAskAgent} from './askAgentStore';
import type {AskBook} from './askBook';

/** 하단 줄의 부르기 칸이 그리는 것 (#8126). */
export interface SummonSlot {
  agent: RosterMember;
  directory: Directory;
  /** 쉬는 중(쓸 AI 가 없거나 일시정지). 칸은 흐리게 남고, 누르면 층이 까닭을 말한다. */
  resting: boolean;
  /** 시킨 일들. 층이 닫힌 뒤에는 일하는 쪽이 여기서 고개를 내민다. */
  book: AskBook;
  onPress: () => void;
}

/**
 * 지금 부르기 칸에 설 에이전트. 아무도 없는 공간이면 `null` 이고 칸도 없다. 명부를 아직 못 받았으면 `pending` 이고 자리만 비워 둔다 —
 * 받고 나서 칸이 끼어들면 앱을 켤 때마다 하단 줄의 단추가 모두 옆으로 움직인다. 읽기가 실패한 것도 「아직 못 받음」이다: 「없음」으로 읽으면
 * 실패할 때 한 번, 다시 읽혀 돌아올 때 한 번 더 움직인다.
 */
export function useSummonAgent(book: AskBook, onPress: () => void): SummonSlot | 'pending' | null {
  const {member, workspaceId} = useSession();
  const {data: roster, directory} = useDirectory(workspaceId);
  const [chosen] = useChosenAskAgent(workspaceId, member.id);
  return useMemo(() => {
    if (roster === undefined) return 'pending';
    const target = askTarget(directory.members, member.id, chosen);
    return target.kind === 'none' ? null : {agent: target.agent, directory, resting: target.kind === 'resting', book, onPress};
  }, [directory, roster, member.id, chosen, book, onPress]);
}
