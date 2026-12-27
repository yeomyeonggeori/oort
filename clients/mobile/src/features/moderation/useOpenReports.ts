import {deskKey, fetchCases} from '@momo/core/features/moderation/deskList';
import {memberFor} from '@momo/core/features/workspace/directory';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback} from 'react';

import {invalidateAndReport} from '../../query/invalidateReport';
import {useGuardedInfiniteQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {useDirectory} from '../workspace/queries';

// 처리함에 열려 있는 신고 (ADR-0241 D11). 하단 줄의 수와 인박스의 「신고」 칩이 이 읽기 하나를 나눠 쓴다: 수가 1인데 카드가 없는 일이 생기지 않는다.
// 관리자와 소유자만 묻는다. 바뀌면 개인 통로의 신호로 `HiddenProvider`가 다시 읽힌다.

/** `reports`는 칩이 있다, `none`은 없다(관리자가 아니거나 처리함이 없는 옛 서버), `unknown`은 아직 모른다. */
export type Desk = 'reports' | 'none' | 'unknown';

export function useOpenReports() {
  const {workspaceId, member} = useSession();
  const client = useQueryClient();
  const role = memberFor(useDirectory(workspaceId).directory, member.id)?.role;
  const enabled = role === 'owner' || role === 'admin';
  const query = useGuardedInfiniteQuery({
    queryKey: [...deskKey(workspaceId, member.id), 'open'],
    // 더는 볼 수 없으면(403) 끝난 신고도, 받아 둔 글과 사진도 함께 버린다.
    scopeLength: 2,
    queryFn: ({pageParam}) => fetchCases(workspaceId, 'open', pageParam),
    initialPageParam: undefined,
    getNextPageParam: last => last?.next,
    enabled,
  });
  /** 당겨서 새로고침: 목록과 끝난 신고, 지금 서 있는 카드를 다시 읽는다. */
  const refresh = useCallback(() => invalidateAndReport(client, [deskKey(workspaceId, member.id)]), [client, workspaceId, member.id]);
  const last = query.data?.pages.at(-1);
  // 못 읽은 것은 없는 것이 아니다: 칩을 세우고 그 안에서 말한다.
  const desk: Desk = role === undefined ? 'unknown' : !enabled || query.denied || last === null ? 'none' : last || query.isError ? 'reports' : 'unknown';
  return {...query, refresh, desk, count: enabled ? (last?.openCount ?? 0) : 0};
}
