import {listMyWork, listProjects, projectQueryKeys} from '@momo/core/features/projects/api';
import type {Project} from '@momo/core/features/projects/model';
import {groupMyWork} from '@momo/core/features/projects/work';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {idKey, memberFor} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import {useQueryClient} from '@tanstack/react-query';
import {useEffect, useRef} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {knownServer, rememberServer} from '../../storage/knownServer';
import {useWorkConfirmations} from '../inbox/useWorkConfirmations';
import {BOARD_POLL_MS} from '../work/teamBoard/useTeamBoard';
import {useDirectory} from '../workspace/queries';

// =============================================================================
// 「내 업무」의 읽기 (#8202, 확정 시안 B). 하단 줄의 칸(#8126)과 목록이 한 읽기를 나눠 쓴다.
//
// 업무의 신호가 올 때와 앱이 앞으로 올 때(`WorkLiveSync`가 한 번에 묻는다), 목록이 보이는 동안 1분마다, 당겨서 새로고침할 때, 이 폰에서 답하거나 고친 뒤에 다시 읽는다.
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
    refetchInterval: polls ? BOARD_POLL_MS : false,
    enabled: enabled && workspaceId !== '',
  });
}

/**
 * 내 업무를 지금 도는 것과 보관한 프로젝트의 것으로 가른다. 웹처럼 보관한 것은 어느 수에도 들지 않고 따로 접혀 선다. 입구의 수와 목록이 이것
 * 하나를 쓴다. 프로젝트를 아직 모르면 보관했다고 하지 않는다. 받지 않은 제안과 끝난 것은 목록에서처럼 세지 않는다.
 */
export function splitMyWork(items: readonly WorkItem[], projects: readonly Project[] | undefined, me: string) {
  const stored = new Set((projects ?? []).filter(project => project.archived).map(project => idKey(project.id)));
  const isStored = (item: WorkItem) => item.projectId !== undefined && stored.has(idKey(item.projectId));
  const archived = groupMyWork(items.filter(isStored), me).flatMap(group => group.items);
  return {
    groups: groupMyWork(items.filter(item => !isStored(item)), me),
    archived,
    archivedProjects: new Set(archived.map(item => idKey(item.projectId ?? ''))).size,
  };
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
 *
 * 인박스가 「들어왔다」고 한 프로젝트가 목록에 없으면 목록이 낡은 것이라 다시 묻는다. 앱을 열어 둔 사이에 서버가 기능을 켜고 나를 처음
 * 프로젝트에 넣으면 그렇다: 묻지 않으면 칸이 없어서 그 줄을 눌러도 갈 곳이 없다.
 */
export function useWorkTab(): WorkTab {
  const {workspaceId, member} = useSession();
  const projects = useProjectList();
  const roster = useDirectory(workspaceId);
  const {arrivals} = useWorkConfirmations();
  const client = useQueryClient();
  const settled = projects.denied || projects.data !== undefined;
  const unlisted = settled ? arrivals.find(row => row.kind === 'joined' && !projects.data?.some(project => uuidEq(project.id, row.projectId)))?.projectId : undefined;
  useEffect(() => {
    if (unlisted !== undefined) void client.invalidateQueries({queryKey: projectQueryKeys.list(workspaceId)});
  }, [client, workspaceId, unlisted]);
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
