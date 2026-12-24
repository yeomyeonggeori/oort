import {markProjectSeen, projectQueryKeys} from '@momo/core/features/projects/api';
import {uuidEq} from '@momo/core/lib/api';
import {useQueryClient, type QueryClient} from '@tanstack/react-query';
import {useEffect} from 'react';

import {useSession} from '../../session/useSession';
import {useWorkConfirmations} from '../inbox/useWorkConfirmations';

/** 들어간 프로젝트를 열어 보았다 (#8202, ADR-0236 증보 `#work-arrivals` 가8). 끝나면(이제 볼 수 없다는 404여도) 인박스를 다시 읽어 「프로젝트에 들어왔어요」를 걷는다. */
export function seeProject(client: QueryClient, workspaceId: string, projectId: string): void {
  const reread = () => void client.invalidateQueries({queryKey: projectQueryKeys.confirmations(workspaceId)});
  markProjectSeen(workspaceId, projectId).then(reread, reread);
}

/** 지금 연 업무의 프로젝트가 그 줄에 서 있을 때만 한 번 알린다. 알리지 못해 줄이 남아 있어도 다시 읽을 때마다 되풀이하지 않는다. */
export function useProjectSeen(projectId: string | undefined): void {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  const {arrivals} = useWorkConfirmations();
  const unseen = projectId !== undefined && arrivals.some(row => row.kind === 'joined' && uuidEq(row.projectId, projectId)) ? projectId : null;
  useEffect(() => {
    if (unseen !== null) seeProject(client, workspaceId, unseen);
  }, [client, workspaceId, unseen]);
}
