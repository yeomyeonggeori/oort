import type {StageHandler} from '@momo/core/features/projects/model';
import {connectionToolName, nowSays} from '@momo/core/features/projects/words';
import {workStateOf} from '@momo/core/features/projects/work';
import type {WorkItem, WorkNeed} from '@momo/core/features/workItems/model';
import {WORK_STATE_KEY} from '@momo/core/features/workItems/workState';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import {useMemo} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';

// 업무가 지금 어떤지의 말과 맡은 쪽의 이름 (#8202). 무엇을 말할지는 코어(`nowSays`)가 정하고 여기서는 이름만 붙인다: 웹 `workWords.tsx`와 같은 말이다.

export interface WorkWords {
  nameOf: (id: string | null | undefined) => string;
  /** 쥔 쪽. 도구가 쥐었으면 그 주인이 한 일이 아니라 「○○ 님의 도구」다(ADR-0236 D8). `short`면 내 것은 「내 도구」다. */
  holderName: (id: string, short?: boolean) => string;
  handlerName: (handler: StageHandler) => string;
  /**
   * 「지금」의 말. 할 말이 없으면 상태의 이름이다. `archived`(보관한 프로젝트)면 웹과 같은 말이되, 아무도 답하거나 맡길 수 없으니 그것을 권하는
   * 말(내 차례 · 맡길 수 있음) 대신 보관했다고 말한다. `taking`은 받는 카드가 같은 화면에 이미 선 자리라, 받지 않았다는 말을 되풀이하지 않는다.
   */
  nowWords: (item: WorkItem, needs?: readonly WorkNeed[], at?: {archived?: boolean; taking?: boolean}) => string;
}

export function useWorkWords(directory: Directory, me: string): WorkWords {
  const formatMessage = useFormatMessage();
  return useMemo(() => {
    const nameOf = (id: string | null | undefined) => (id ? memberFor(directory, id)?.displayName : undefined) ?? formatMessage('workItems.person.unknown');
    return {
      nameOf,
      holderName: (id, short = false) =>
        memberFor(directory, id)?.kind !== 'human' ? nameOf(id)
          : short && uuidEq(id, me) ? formatMessage('workItems.flow.toolMine')
            : formatMessage('workItems.flow.toolOwner', {name: nameOf(id)}),
      handlerName: handler => {
        if (handler.kind === 'any') return formatMessage('workItems.project.anySide');
        if (handler.kind === 'connection') return formatMessage('workItems.project.toolOf', {name: nameOf(handler.ownerMemberId), tool: connectionToolName(handler.tool)});
        return handler.memberId !== null ? nameOf(handler.memberId) : formatMessage('workItems.project.itsAssignee');
      },
      nowWords: (item, needs = [], {archived = false, taking = false} = {}) => {
        if (archived && ['needsReply', 'ready'].includes(workStateOf(item, me))) return formatMessage('workItems.project.archivedNow');
        const says = nowSays(item, me, {needs, plain: taking});
        if (says === null) return formatMessage(WORK_STATE_KEY[workStateOf(item, me)]);
        if ('memberId' in says) return formatMessage(says.key, {name: nameOf(says.memberId)});
        return 'titles' in says ? formatMessage(says.key, {names: says.titles.join(', ')}) : formatMessage(says.key);
      },
    };
  }, [directory, me, formatMessage]);
}
