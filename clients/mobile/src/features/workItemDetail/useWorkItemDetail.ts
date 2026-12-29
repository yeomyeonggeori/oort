import {captureSlotGeneration} from '../../storage/secureSession';
import {getProject, listProjectWork, projectQueryKeys} from '@momo/core/features/projects/api';
import {getWorkLinks, getWorkSteps, type WorkSteps} from '@momo/core/features/projects/steps';
import {
  closeWorkItem,
  getWorkItem,
  listWorkItemEvents,
  setWorkItemAssignee,
  workItemQueryKeys,
} from '@momo/core/features/workItems/api';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {uuidEq} from '@momo/core/lib/api';
import {useMutation, useQueryClient} from '@tanstack/react-query';
import {useEffect, useRef} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {BOARD_POLL_MS} from '../work/teamBoard/useTeamBoard';

// =============================================================================
// 폰 업무 상세의 읽기, 그리고 채널 업무의 쓰기(#7267 · #8202). 프로젝트 업무의 쓰기는 `useWorkMoves`다.
//
// 열쇠는 코어의 것이다(`workItemQueryKeys` · `projectQueryKeys`): 목록 · 인박스와 같은 답을 나눠 쓰고, 쓰기 뒤의 무효화와 실시간
// 신호 · 앱이 앞으로 온 때(`WorkLiveSync`)가 함께 닿는다. 채널 업무와 놓친 신호를 위해 보이는 동안 1분마다도 다시 읽는다. 볼 수 없게 된 업무 · 프로젝트는 받아 둔 것까지 걷힌다(보호 조회).
// =============================================================================

const EVENTS_PAGE = 100;
const STALE_MS = 15_000;

export function useWorkItem(workspaceId: string, number: number, polls: boolean) {
  return useGuardedCachedQuery({
    queryKey: workItemQueryKeys.one(workspaceId, number),
    queryFn: () => getWorkItem(workspaceId, number),
    keepPrevious: true,
    refetchInterval: polls ? BOARD_POLL_MS : false,
    enabled: workspaceId !== '',
    retry: false,
  });
}

/** 진행 기록. 채널 업무에만 있다: 프로젝트 업무의 이력은 단계 기록이다. */
export function useWorkItemEvents(workspaceId: string, number: number, enabled: boolean) {
  return useGuardedCachedQuery({
    queryKey: workItemQueryKeys.events(workspaceId, number),
    queryFn: () => listWorkItemEvents(workspaceId, number, {limit: EVENTS_PAGE}),
    keepPrevious: true,
    enabled: enabled && workspaceId !== '',
    retry: false,
  });
}

/** 프로젝트 하나: 사람 · 단계 · 중간 목표와 내 역할. */
export function useProjectDetail(workspaceId: string, projectId: string | undefined) {
  return useGuardedCachedQuery({
    queryKey: projectQueryKeys.one(workspaceId, projectId ?? ''),
    queryFn: () => getProject(workspaceId, projectId ?? ''),
    keepPrevious: true,
    staleTime: STALE_MS,
    enabled: projectId !== undefined && workspaceId !== '',
  });
}

const holds = (steps: WorkSteps, stepId: string) => steps.steps.some(step => step.outcome === 'open' && uuidEq(step.id, stepId));

/** 단계 줄. 업무가 말하는 열린 줄이 받아 둔 줄에 없으면 앞의 것이라 한 번 다시 읽는다. */
export function useWorkSteps(workspaceId: string, item: WorkItem | null | undefined, polls: boolean) {
  const projectId = item?.projectId;
  const number = item?.number ?? 0;
  const read = useGuardedCachedQuery({
    queryKey: projectQueryKeys.steps(workspaceId, number, projectId ?? ''),
    queryFn: () => getWorkSteps(workspaceId, number),
    keepPrevious: true,
    refetchInterval: polls ? BOARD_POLL_MS : false,
    enabled: projectId !== undefined && workspaceId !== '',
  });
  const {data, isFetching, refetch} = read;
  const stepId = item?.flow?.stepId ?? null;
  const behind = stepId !== null && data !== undefined && !holds(data, stepId);
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!behind || isFetching || asked.current === stepId) return;
    asked.current = stepId;
    void refetch();
  }, [behind, isFetching, stepId, refetch]);
  return read;
}

export function useWorkLinks(workspaceId: string, item: WorkItem | null | undefined) {
  const projectId = item?.projectId;
  const number = item?.number ?? 0;
  return useGuardedCachedQuery({
    queryKey: projectQueryKeys.links(workspaceId, number, projectId ?? ''),
    queryFn: () => getWorkLinks(workspaceId, number),
    keepPrevious: true,
    enabled: projectId !== undefined && workspaceId !== '',
  });
}

/** 「먼저 할 업무」를 고를 때만 읽는다. */
export function useProjectWork(workspaceId: string, projectId: string) {
  return useGuardedCachedQuery({
    queryKey: projectQueryKeys.work(workspaceId, projectId),
    queryFn: () => listProjectWork(workspaceId, projectId),
    keepPrevious: true,
    staleTime: STALE_MS,
    enabled: workspaceId !== '',
  });
}

export type WorkItemChange = {kind: 'close'; state: 'done' | 'cancelled'} | {kind: 'assignee'; memberId: string};

/** 채널 업무의 바꾸기 한 벌. 성공하면 받은 업무로 그 자리를 채우고, 목록 · 하나 · 진행 기록을 무효화한다. */
export function useWorkItemChange(workspaceId: string, number: number) {
  const client = useQueryClient();
  return useMutation({
    onMutate: () => captureSlotGeneration(),
    mutationFn: (change: WorkItemChange): Promise<WorkItem | null> =>
      change.kind === 'close'
        ? closeWorkItem(workspaceId, number, change.state)
        : setWorkItemAssignee(workspaceId, number, change.memberId),
    onSuccess: (item, _change, stillHere) => {
      if (!stillHere?.()) return;
      if (item !== null) client.setQueryData(workItemQueryKeys.one(workspaceId, number), item);
      void client.invalidateQueries({queryKey: workItemQueryKeys.lists(workspaceId)});
      void client.invalidateQueries({queryKey: workItemQueryKeys.events(workspaceId, number)});
    },
    // 거절(403) · 이미 닫힘(409) 뒤에는 화면의 업무가 낡았을 수 있다 — 다시 읽어 지금 상태 · 권한으로 줄을 다시 세운다.
    onError: (_error, _change, stillHere) => {
      if (!stillHere?.()) return;
      void client.invalidateQueries({queryKey: workItemQueryKeys.one(workspaceId, number)});
    },
  });
}
