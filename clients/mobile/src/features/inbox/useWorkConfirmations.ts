import {agentDefaultAsk} from '@momo/core/features/inbox/needsMe';
import {listWorkWaiting, projectQueryKeys} from '@momo/core/features/projects/api';
import type {HostedSeatInboxRow, ServerWorkArrival, ServerWorkConfirmation, TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';
import type {ServerInboxSignalItem} from '@momo/core/features/inbox/signalInbox';
import {useCallback} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {useInboxSurface} from './useMailbox';

// 「내 확인 차례」와 나에게 온 업무 (#8202, ADR-0236 D10 · 증보 `#work-arrivals`). 둘은 한 응답에서 오고, 인박스 탭의 수와 인박스의 줄이 이 읽기
// 하나를 나눠 쓴다. 나에게 온 신호와 팀 기억 알림의 수도 같은 응답에서 센다(#8126). 업무의 신호가 오거나 앱이 앞으로 올 때는 `WorkLiveSync`가, 인박스가 보이게 될 때와 당겨서 새로고침할 때는 인박스가 다시
// 읽힌다. 프로젝트 기능이 꺼진 서버는 빈 목록이고, 인박스가 없는 옛 서버에는 묻지 않는다.

const NONE: readonly ServerWorkConfirmation[] = [];
const NO_SEATS: readonly HostedSeatInboxRow[] = [];
const NO_ARRIVALS: readonly ServerWorkArrival[] = [];
const NO_SIGNALS: readonly ServerInboxSignalItem[] = [];
const NO_NOTICES: readonly TeamMemoryAdminNotice[] = [];
const STALE_MS = 15_000;

export function useWorkConfirmations(watchAsk = false) {
  const {workspaceId, member} = useSession();
  const surface = useInboxSurface(workspaceId !== '');
  // 인박스가 있는지 아직 모르는 것은 없는 것이 아니다. 못 알아냈으면 메일함(`useMailbox`)처럼 바로 물어 보고, 그것도 실패하면 못 읽었다고 말한다.
  const asks = surface.data === 'present' || (surface.isError && !surface.denied);
  const query = useGuardedCachedQuery({
    queryKey: projectQueryKeys.confirmations(workspaceId),
    queryFn: () => listWorkWaiting(workspaceId, member.id),
    keepPrevious: true,
    staleTime: STALE_MS,
    refetchInterval: q => watchAsk && agentDefaultAsk(q.state.data?.notices) ? 2000 : false,
    enabled: asks,
  });
  const {refetch} = query;
  return {
    seats: query.data?.seatViewer === member.id ? query.data.seats ?? NO_SEATS : NO_SEATS,
    rows: query.data?.confirmations ?? NONE,
    arrivals: query.data?.arrivals ?? NO_ARRIVALS,
    signals: query.data?.signals ?? NO_SIGNALS,
    notices: query.data?.notices ?? NO_NOTICES,
    readAt: query.dataUpdatedAt,
    isPending: surface.isPending || (asks && query.isPending),
    isError: query.isError,
    refetch: useCallback(() => (asks ? refetch() : Promise.resolve()), [asks, refetch]),
  };
}
