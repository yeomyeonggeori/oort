import {projectQueryKeys} from '@momo/core/features/projects/api';
import type {ServerWorkConfirmation} from '@momo/core/features/inbox/serverInbox';
import {evidenceFor, getWorkSteps, type WorkStep} from '@momo/core/features/projects/steps';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';

// 확인할 업무의 근거 (#8202): 앞 단계를 넘긴 에이전트의 쪽지. 웹의 「결정 대기」와 같은 줄(`…/steps`)을 같은 판정(`evidenceFor`)으로 읽는다.
//
// 폰에는 업무를 열어 볼 화면이 없어서 이것이 승인 전에 볼 수 있는 전부다. 그래서 **읽지 못한 것과 쪽지가 없는 것을 가른다**. 열쇠에 확인(`stepId`)을
// 넣어, 같은 업무의 앞 확인 때 읽은 쪽지가 이번 확인의 근거로 서지 않는다.

export type WorkEvidence =
  | {state: 'reading'}
  | {state: 'failed'; retry: () => void}
  /** null은 쪽지 없이 온 확인이다(사람이 옮겨 왔거나 에이전트가 쓰지 않았다). */
  | {state: 'read'; note: WorkStep | null};

export function useWorkEvidence(row: ServerWorkConfirmation, enabled: boolean): WorkEvidence {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  const {data, isFetching, isError, refetch} = useGuardedCachedQuery({
    queryKey: [...projectQueryKeys.steps(workspaceId, row.number, row.projectId), row.stepId],
    queryFn: () => getWorkSteps(workspaceId, row.number),
    keepPrevious: true,
    enabled,
  });
  const retry = useCallback(() => {
    void refetch();
    // 읽은 줄에 이 확인이 없으면 그 사이 정해진 것이다. 줄이 설 까닭도 함께 다시 묻는다.
    void client.invalidateQueries({queryKey: projectQueryKeys.confirmations(workspaceId)});
  }, [refetch, client, workspaceId]);
  const note = evidenceFor(data, row.stepId);
  if (note !== undefined) return {state: 'read', note};
  return isFetching || (data === undefined && !isError) ? {state: 'reading'} : {state: 'failed', retry};
}
