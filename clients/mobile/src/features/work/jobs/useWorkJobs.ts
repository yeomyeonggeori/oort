import {fetchWorkJobs, uuidEq, type SharedWorkSession} from '@momo/core/lib/api';
import {
  initialWorkFilter,
  type WorkFilter,
} from '@momo/core/features/workbench/workJobs';
import {useInfiniteQuery} from '@tanstack/react-query';
import {useCallback, useMemo, useState} from 'react';
import {useSession} from '../../../session/useSession';
import {NON_SECRET_KEYS, nonSecretStore} from '../../../storage/kv';
import {useHiddenVerdict} from '../../moderation/hiddenContext';
import {useHiddenText} from '../../moderation/useHiddenText';
import {BOARD_POLL_MS, teamBoardKey} from '../teamBoard/useTeamBoard';

// =============================================================================
// 폰 「작업」 화면의 읽기 (ADR-0202 D4, U1 #3842, 웹 `jobs/useWorkJobs`의 짝).
//
// 같은 보드 경로를 읽는다. `include=runs,jobs`·`who`로 묻는다. 질의 열쇠는 팀 보드 열쇠 밑이라
// 보드의 실시간 신호·앱 복귀 재조회(`useTeamBoardRail`·`useBoardForegroundRefresh`)가 이 목록도
// 다시 읽게 한다. 가려진 층(`enabled=false`)은 읽지 않는다.
// =============================================================================

const PAGE = 50;

export function workJobsKey(workspaceId: string, filter: WorkFilter) {
  return [...teamBoardKey(workspaceId), 'jobs', filter] as const;
}

export function useWorkJobsList(
  workspaceId: string,
  filter: WorkFilter,
  enabled: boolean,
) {
  const query = useInfiniteQuery({
    queryKey: workJobsKey(workspaceId, filter),
    queryFn: ({pageParam}) =>
      fetchWorkJobs(workspaceId, {who: filter, cursor: pageParam, limit: PAGE}),
    initialPageParam: null as string | null,
    getNextPageParam: last => last.nextCursor,
    refetchInterval: enabled ? BOARD_POLL_MS : false,
    enabled: enabled && workspaceId !== '',
  });
  // 부른 글이 가린 글이면 그 글의 말(제목)과 쓴 사람을 비운다(ADR-0241 D5). 내가 맡긴 일이면 맡긴 사람은 나라서 그대로 둔다.
  const hiddenText = useHiddenText();
  const verdictOf = useHiddenVerdict();
  const me = useSession().member.id;
  const items = useMemo<SharedWorkSession[]>(
    () =>
      (query.data?.pages.flatMap(page => page.sessions) ?? []).map(item =>
        verdictOf(item.triggerMessageId, {requesterMemberId: item.requestedBy?.memberId}) === null
          ? item
          : {
              ...item,
              label: hiddenText(item.triggerMessageId, item.label, {requesterMemberId: item.requestedBy?.memberId}),
              requestedBy: uuidEq(item.requestedBy?.memberId, me) ? item.requestedBy : null,
            },
      ),
    [query.data, hiddenText, verdictOf, me],
  );
  return {...query, items};
}

function readRemembered(): string | null {
  try {
    return nonSecretStore().getString(NON_SECRET_KEYS.workFilter) ?? null;
  } catch {
    return null;
  }
}

/**
 * 필터 상태: 처음 값은 (하네스가 준 값) → 기기 기억 → 「내 것」(ADR-0202 D2). 바꾸면 기기에
 * 기억한다. 저장소가 실패해도 화면은 그대로 선다.
 */
export function useWorkFilter(initial?: WorkFilter) {
  const [filter, setFilter] = useState<WorkFilter>(
    () => initial ?? initialWorkFilter('', readRemembered()),
  );
  const choose = useCallback((next: WorkFilter) => {
    setFilter(next);
    try {
      nonSecretStore().set(NON_SECRET_KEYS.workFilter, next);
    } catch {
      // 기기 기억은 편의다.
    }
  }, []);
  return [filter, choose] as const;
}
