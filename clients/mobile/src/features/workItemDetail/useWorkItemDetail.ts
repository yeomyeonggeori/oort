import {
  closeWorkItem,
  getWorkItem,
  listWorkItemEvents,
  setWorkItemAssignee,
  workItemQueryKeys,
} from '@momo/core/features/workItems/api';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';

// =============================================================================
// 폰 업무 상세의 읽기 · 쓰기(#7267). 코어 API의 계약 있는 길만 부른다: 하나 읽기 · 진행 기록 · 닫기 · 담당 바꾸기.
// 열쇠는 코어 `workItemQueryKeys` — 얇은 프레임 무효화(`workItemFrameInvalidation`)와 같은 열쇠다.
// 404는 다시 시도하지 않는다(볼 수 없는 번호와 없는 번호는 같은 한 줄, 화면이 정한다).
// =============================================================================

const EVENTS_PAGE = 100;

export function useWorkItem(workspaceId: string, number: number, enabled: boolean) {
  return useQuery({
    queryKey: workItemQueryKeys.one(workspaceId, number),
    queryFn: () => getWorkItem(workspaceId, number),
    enabled: enabled && workspaceId !== '',
    retry: false,
  });
}

export function useWorkItemEvents(workspaceId: string, number: number, enabled: boolean) {
  return useQuery({
    queryKey: workItemQueryKeys.events(workspaceId, number),
    queryFn: () => listWorkItemEvents(workspaceId, number, {limit: EVENTS_PAGE}),
    enabled: enabled && workspaceId !== '',
    retry: false,
  });
}

export type WorkItemChange = {kind: 'close'; state: 'done' | 'cancelled'} | {kind: 'assignee'; memberId: string};

/** 바꾸기 한 벌. 성공하면 받은 업무로 그 자리를 채우고, 목록 · 하나 · 진행 기록을 무효화한다. */
export function useWorkItemChange(workspaceId: string, number: number) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (change: WorkItemChange): Promise<WorkItem | null> =>
      change.kind === 'close'
        ? closeWorkItem(workspaceId, number, change.state)
        : setWorkItemAssignee(workspaceId, number, change.memberId),
    onSuccess: item => {
      if (item !== null) client.setQueryData(workItemQueryKeys.one(workspaceId, number), item);
      void client.invalidateQueries({queryKey: workItemQueryKeys.lists(workspaceId)});
      void client.invalidateQueries({queryKey: workItemQueryKeys.events(workspaceId, number)});
    },
    // 거절(403) · 이미 닫힘(409) 뒤에는 화면의 업무가 낡았을 수 있다 — 다시 읽어 지금 상태 · 권한으로 줄을 다시 세운다.
    onError: () => {
      void client.invalidateQueries({queryKey: workItemQueryKeys.one(workspaceId, number)});
    },
  });
}
