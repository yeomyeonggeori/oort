import {listMyWork, listProjects, projectQueryKeys} from '@momo/core/features/projects/api';
import {memberFor} from '@momo/core/features/workspace/directory';
import {useQueryClient} from '@tanstack/react-query';
import {useEffect, useRef} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {knownServer, rememberServer} from '../../storage/knownServer';
import {BOARD_POLL_MS} from '../work/teamBoard/useTeamBoard';
import {useDirectory} from '../workspace/queries';

// =============================================================================
// 「내 업무」의 읽기 (#8202, 확정 시안 B). 하단 줄의 칸(#8126)과 목록이 한 읽기를 나눠 쓴다.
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

/** 다시 보일 때, 받아 둔 것이 오래됐으면 다시 읽는다. 탭 화면은 숨어도 마운트된 채라 여는 것이 읽기의 계기가 되지 않는다. */
export function useMyWorkOnReturn(active: boolean): void {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  const came = useRef(false);
  useEffect(() => {
    if (!active) return;
    if (came.current) {
      for (const queryKey of [projectQueryKeys.list(workspaceId), projectQueryKeys.mine(workspaceId)]) {
        void client.refetchQueries({queryKey, exact: true, type: 'active', stale: true});
      }
    }
    came.current = true;
  }, [active, client, workspaceId]);
}

/** 하단 줄의 「내 업무」 칸: 있다 · 없다 · 아직 모른다(자리만 비운다). */
export type WorkTab = 'on' | 'off' | 'pending';

/**
 * 하단 줄에 「내 업무」 칸을 세울지 (#8126). 웹 `useProjectsEntry`와 같은 판정이다: 서버의 스위치는 프로젝트 목록의 답(404)으로만 안다.
 *
 * 답이 오기 전에는 지난번 답으로 시작한다(`storage/knownServer.ts`) — 켤 때마다 칸이 끼어들며 단추가 옆으로 움직이지 않게. 읽기가 실패한 것도
 * 「아직 모른다」이다: 「없다」로 읽으면 칸이 사라졌다 돌아오며 두 번 움직인다.
 */
export function useWorkTab(): WorkTab {
  const {workspaceId, member} = useSession();
  const projects = useProjectList();
  const roster = useDirectory(workspaceId);
  const guest = memberFor(roster.directory, member.id)?.role === 'guest';
  // 서버는 게스트에게도 빈 목록을 준다. 명부가 게스트가 아니라고 하기 전에는 빈 목록만으로 정하지 않는다.
  const known = projects.data !== undefined && (projects.data.length > 0 || roster.data !== undefined);
  const answer = guest || projects.denied ? false : known ? true : undefined;
  useEffect(() => {
    if (answer !== undefined) rememberServer(workspaceId, {work: answer});
  }, [workspaceId, answer]);
  const on = answer ?? knownServer(workspaceId).work;
  return on === undefined ? 'pending' : on ? 'on' : 'off';
}
