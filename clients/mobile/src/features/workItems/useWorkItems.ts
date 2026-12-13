import {listWorkItems, workItemQueryKeys} from '@momo/core/features/workItems/api';
import {
  activityViewPrefValue,
  parseActivityViewPref,
  WORK_ITEMS_ACTIVITY_VIEW_STORAGE_KEY,
} from '@momo/core/features/workItems/activityView';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {useInfiniteQuery} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useState} from 'react';

import {nonSecretStore} from '../../storage/kv';
import {BOARD_POLL_MS} from '../work/teamBoard/useTeamBoard';

// =============================================================================
// 폰 업무 목록의 읽기(#7268). 코어 `listWorkItems`(커서 · 크기만 — 서버에 거르기 질의가 아직 없다)를 끝 쪽까지 읽는다:
// 「내 작업」 · 거르기 · 묶음 수가 받은 줄 위에서 정해지므로, 첫 쪽만 읽으면 수가 틀린다. 가려진 층은 읽지 않는다.
// 열쇠는 코어 `workItemQueryKeys.lists` — 얇은 프레임 무효화(`workItemFrameInvalidation`)와 같은 열쇠다.
// =============================================================================

const PAGE = 50;

export function useWorkItemsList(workspaceId: string, enabled: boolean) {
  const query = useInfiniteQuery({
    queryKey: workItemQueryKeys.lists(workspaceId),
    queryFn: ({pageParam}) => listWorkItems(workspaceId, {cursor: pageParam, limit: PAGE}),
    initialPageParam: null as string | null,
    getNextPageParam: last => last.nextCursor,
    refetchInterval: enabled ? BOARD_POLL_MS : false,
    enabled: enabled && workspaceId !== '',
  });
  const {hasNextPage, isFetchingNextPage, fetchNextPage} = query;
  useEffect(() => {
    if (enabled && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [enabled, hasNextPage, isFetchingNextPage, fetchNextPage]);
  const items = useMemo<WorkItem[]>(() => query.data?.pages.flatMap(page => page.items) ?? [], [query.data]);
  return {...query, items};
}

function readActivityPref(): boolean {
  try {
    return parseActivityViewPref(nonSecretStore().getString(WORK_ITEMS_ACTIVITY_VIEW_STORAGE_KEY));
  } catch {
    return false;
  }
}

/** 눈 단추 켬/끔 — 기기마다 기억한다(코어 열쇠 · 값). 저장소가 실패해도 화면은 선다. */
export function useActivityViewPref(initial?: boolean) {
  const [on, setOn] = useState<boolean>(() => initial ?? readActivityPref());
  const choose = useCallback((next: boolean) => {
    setOn(next);
    try {
      nonSecretStore().set(WORK_ITEMS_ACTIVITY_VIEW_STORAGE_KEY, activityViewPrefValue(next));
    } catch {
      // 기기 기억은 편의다.
    }
  }, []);
  return [on, choose] as const;
}
