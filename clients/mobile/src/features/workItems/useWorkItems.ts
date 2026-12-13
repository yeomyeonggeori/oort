import {workItemQueryKeys, type WorkItemListQuery} from '@momo/core/features/workItems/api';
import {
  activityViewPrefValue,
  parseActivityViewPref,
  WORK_ITEMS_ACTIVITY_VIEW_STORAGE_KEY,
} from '@momo/core/features/workItems/activityView';
import {listWorkItemsFiltered, type WorkItemListFilter} from '@momo/core/features/workItems/listFilter';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {keepPreviousData, useInfiniteQuery} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useState} from 'react';

import {nonSecretStore} from '../../storage/kv';
import {BOARD_POLL_MS} from '../work/teamBoard/useTeamBoard';

// =============================================================================
// 폰 업무 목록의 읽기(#7268). 서버 목록(#7266)을 보기 · 묶음 · 거르기 질의로 읽는다 — 열린 묶음과 완료 묶음은 따로
// 읽는다(`group=done`). 열쇠는 코어 `workItemQueryKeys.lists` 밑이라 얇은 프레임 무효화가 두 묶음을 함께 다시 읽게 한다.
// 다음 쪽은 이어 읽되, 다음 쪽 읽기가 실패하면 멈춘다(실패한 쪽을 곧바로 다시 부르지 않는다 — 당겨서 새로고침이 다시 연다).
// 가려진 층은 읽지 않는다.
// =============================================================================

const PAGE = 50;

export function useWorkItemsGroup(
  workspaceId: string,
  query: WorkItemListQuery & WorkItemListFilter,
  enabled: boolean,
) {
  const result = useInfiniteQuery({
    queryKey: [...workItemQueryKeys.lists(workspaceId), query] as const,
    queryFn: ({pageParam}) => listWorkItemsFiltered(workspaceId, {...query, cursor: pageParam, limit: PAGE}),
    initialPageParam: null as string | null,
    getNextPageParam: last => last.nextCursor,
    // 탭 · 거르기를 바꾸는 동안 앞 목록을 그대로 둔다(빈 「불러오는 중」으로 깜빡이지 않게).
    placeholderData: keepPreviousData,
    refetchInterval: enabled ? BOARD_POLL_MS : false,
    enabled: enabled && workspaceId !== '',
  });
  const {hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage} = result;
  useEffect(() => {
    if (enabled && hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [enabled, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
  const items = useMemo<WorkItem[]>(() => result.data?.pages.flatMap(page => page.items) ?? [], [result.data]);
  /** 서버 `counts.done`(첫 쪽). 남의 담당으로 거른 보기에서는 없다(null). */
  const doneCount = result.data?.pages[0]?.doneCount ?? null;
  return {...result, items, doneCount};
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
