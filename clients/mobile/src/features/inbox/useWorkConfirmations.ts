import {listWorkConfirmations, projectQueryKeys} from '@momo/core/features/projects/api';
import type {ServerWorkConfirmation} from '@momo/core/features/inbox/serverInbox';
import {useCallback} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {useInboxSurface} from './useMailbox';

// 「내 확인 차례」 (#8202, ADR-0236 D10). 인박스 탭의 수와 인박스의 줄이 이 읽기 하나를 나눠 쓴다. 폰은 업무의 실시간 신호를 듣지 않아서,
// 인박스가 보이게 될 때 · 앱이 앞으로 올 때 · 당겨서 새로고침할 때 다시 읽는다(`useInvalidateMailbox`). 프로젝트 기능이 꺼진 서버는 빈 목록이고, 인박스가
// 없는 옛 서버에는 묻지 않는다.

const NONE: readonly ServerWorkConfirmation[] = [];
const STALE_MS = 15_000;

export function useWorkConfirmations() {
  const {workspaceId} = useSession();
  const present = useInboxSurface(workspaceId !== '').data === 'present';
  const query = useGuardedCachedQuery({
    queryKey: projectQueryKeys.confirmations(workspaceId),
    queryFn: () => listWorkConfirmations(workspaceId),
    keepPrevious: true,
    staleTime: STALE_MS,
    enabled: present,
  });
  const {refetch} = query;
  return {
    rows: query.data ?? NONE,
    isPending: present && query.isPending,
    isError: query.isError,
    refetch: useCallback(() => (present ? refetch() : Promise.resolve()), [present, refetch]),
  };
}
