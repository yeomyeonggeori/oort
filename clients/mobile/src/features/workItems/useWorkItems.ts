import {listMyWork, listProjects, projectQueryKeys} from '@momo/core/features/projects/api';
import {groupMyWork} from '@momo/core/features/projects/work';
import {memberFor} from '@momo/core/features/workspace/directory';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {BOARD_POLL_MS} from '../work/teamBoard/useTeamBoard';
import {useDirectory} from '../workspace/queries';

// =============================================================================
// 「내 업무」의 읽기 (#8202, 확정 시안 B). 홈의 입구와 목록이 한 읽기를 나눠 쓴다: 입구의 수와 목록의 줄이 어긋나지 않는다.
//
// 폰은 업무의 실시간 신호를 듣지 않는다. 목록이 보이는 동안 1분마다, 앱이 앞으로 올 때, 당겨서 새로고침할 때, 이 폰에서 답하거나 고친 뒤에 다시 읽는다.
// =============================================================================

const STALE_MS = 15_000;

/** 내가 든 프로젝트. 기능을 켜지 않은 서버는 404라 `denied`다. */
export function useProjectList({enabled = true}: {enabled?: boolean} = {}) {
  const {workspaceId} = useSession();
  return useGuardedCachedQuery({
    queryKey: projectQueryKeys.list(workspaceId),
    queryFn: () => listProjects(workspaceId),
    keepPrevious: true,
    staleTime: STALE_MS,
    refetchOnWindowFocus: true,
    enabled: enabled && workspaceId !== '',
  });
}

export function useMyWork({enabled = true, polls = false}: {enabled?: boolean; polls?: boolean} = {}) {
  const {workspaceId} = useSession();
  return useGuardedCachedQuery({
    queryKey: projectQueryKeys.mine(workspaceId),
    queryFn: () => listMyWork(workspaceId),
    keepPrevious: true,
    staleTime: STALE_MS,
    refetchOnWindowFocus: true,
    refetchInterval: polls ? BOARD_POLL_MS : false,
    enabled: enabled && workspaceId !== '',
  });
}

export interface MyWorkEntryState {
  /** 입구를 세우나. 기능이 꺼진 서버와 게스트에게는 없고, 아직 모르면 세우지 않는다. */
  shown: boolean;
  /** 세 묶음의 줄 수. 읽기 전이면 null이다: 모르는 것을 0이라고 하지 않는다. */
  count: number | null;
  refetch: () => Promise<void>;
}

/** 입구가 설지와 그 수. 웹 `useProjectsEntry`와 같은 판정이다: 서버의 스위치는 프로젝트 목록의 답(404)으로만 안다. */
export function useMyWorkEntry({enabled, visible}: {enabled: boolean; visible: boolean}): MyWorkEntryState {
  const {workspaceId, member} = useSession();
  const client = useQueryClient();
  const projects = useProjectList({enabled});
  const roster = useDirectory(workspaceId);
  const guest = memberFor(roster.directory, member.id)?.role === 'guest';
  // 서버는 게스트에게도 빈 목록을 준다. 명부가 게스트라고 하기 전에는 빈 목록만으로 정하지 않는다.
  const shown = enabled && !guest && projects.data !== undefined && (projects.data.length > 0 || !roster.isPending);
  const work = useMyWork({enabled: shown});
  const count = useMemo(
    () => (work.data === undefined ? null : groupMyWork(work.data, member.id).reduce((sum, group) => sum + group.items.length, 0)),
    [work.data, member.id],
  );
  // 다른 화면에서 홈으로 돌아올 때, 받아 둔 것이 오래됐으면 다시 읽는다.
  const came = useRef(false);
  useEffect(() => {
    if (!visible) return;
    if (came.current) {
      for (const queryKey of [projectQueryKeys.list(workspaceId), projectQueryKeys.mine(workspaceId)]) {
        void client.refetchQueries({queryKey, exact: true, type: 'active', stale: true});
      }
    }
    came.current = true;
  }, [visible, client, workspaceId]);
  const refetchProjects = projects.refetch;
  const refetchWork = work.refetch;
  // 이 한 줄을 못 읽은 것으로 홈의 당김이 실패했다고 하지 않는다: 답을 돌려주지 않는다.
  const refetch = useCallback(async () => {
    if (enabled) await Promise.all([refetchProjects(), ...(shown ? [refetchWork()] : [])]);
  }, [enabled, shown, refetchProjects, refetchWork]);
  return {shown, count, refetch};
}
