import {isTeamMemoryAdminNotifiedSignal} from '@momo/core/features/inbox/serverInbox';
import {numberOfWorkFrame, projectOfWorkFrame, projectQueryKeys} from '@momo/core/features/projects/api';
import type {Project} from '@momo/core/features/projects/model';
import type {WorkSteps} from '@momo/core/features/projects/steps';
import {workItemFrameInvalidation, workItemQueryKeys} from '@momo/core/features/workItems/api';
import {uuidEq} from '@momo/core/lib/api';
import {focusManager, useQueryClient, type QueryClient} from '@tanstack/react-query';
import {useEffect, useMemo, useRef} from 'react';

import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';

// =============================================================================
// 프로젝트 업무의 실시간 신호와 팀 기억 알림(#8126)을 듣는다 (#8202, ADR-0236 D10). 셸에 하나만 서고 아무것도 그리지 않는다.
//
// 프레임에는 번호와 id뿐이다. **그 값으로 화면을 바꾸지 않는다**: 무엇이 바뀌었는지는 서버에 다시 묻고, 그 답만 그린다. 무엇을 다시 물을지는
// 웹과 같은 코어의 읽기(`projectOfWorkFrame` · `numberOfWorkFrame` · `workItemFrameInvalidation`)가 정한다. 열려 있는 화면의 것만 다시 읽히고,
// 여럿이 한꺼번에 와도 한 번이다.
//
// 앱이 뒤에 있는 동안에는 묻지 않는다. 돌아오면 그동안의 것을 모르니 한 번 다 묻는다. 소켓을 내렸던 만큼 오래 떠나 있었으면 다시 이어진 순간에
// 묻는다: 먼저 물으면 묻고 나서 이어지기까지의 신호를 놓친다. 이어지지 않아도 `RETURN_MS`까지만 기다린다.
// =============================================================================

const WINDOW_MS = 250;
export const RETURN_MS = 2_000;

interface Refresher {
  frame: (frame: unknown) => void;
  everything: (wait?: number) => void;
  stop: () => void;
}

function workRefresher(client: QueryClient, workspaceId: string): Refresher {
  let frames: unknown[] = [];
  let all = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dueAt = 0;
  const reread = (queryKey: readonly unknown[]) => void client.invalidateQueries({queryKey});

  const flush = () => {
    timer = null;
    const seen = frames.filter(frame => projectOfWorkFrame(frame) !== null);
    const noticed = seen.length < frames.length;
    const whole = all;
    frames = [];
    all = false;
    // 그 사이 앱이 뒤로 갔다. 돌아올 때 다 묻는다.
    if (!focusManager.isFocused()) return;
    if (whole) {
      reread(projectQueryKeys.all(workspaceId));
      reread(workItemQueryKeys.all(workspaceId));
      return;
    }
    reread(projectQueryKeys.confirmations(workspaceId));
    // 팀 기억 알림은 인박스의 줄이기도 하다: 줄과 수를 함께 다시 읽는다(#8126).
    if (noticed) reread(['inbox', workspaceId]);
    const keys = new Map(seen.flatMap(frame => workItemFrameInvalidation(workspaceId, frame)).map(key => [key.join('/'), key]));
    keys.forEach(reread);
    const numbers = new Set(seen.flatMap(frame => numberOfWorkFrame(frame) ?? []));
    // 단계 줄과 링크: 그 업무의 것과, 그것을 앞 업무로 둔 것의 것(앞 업무의 이름과 상태가 거기 실려 있다).
    void client.invalidateQueries({
      queryKey: projectQueryKeys.items(workspaceId),
      predicate: ({queryKey, state}) =>
        numbers.has(queryKey[3] as number) || (state.data as Partial<WorkSteps> | undefined)?.needs?.some(need => numbers.has(need.number)) === true,
    });
    // 처음 보는 프로젝트의 신호면 방금 든 것이다.
    const known = client.getQueryData<Project[]>(projectQueryKeys.list(workspaceId));
    if (known !== undefined && seen.some(frame => !known.some(project => uuidEq(project.id, projectOfWorkFrame(frame) ?? '')))) reread(projectQueryKeys.list(workspaceId));
  };
  /** 더 이른 때가 이미 잡혀 있으면 그대로 둔다: 신호가 이어 와도 미뤄지지 않는다. */
  const soon = (wait: number) => {
    const at = Date.now() + wait;
    if (timer !== null && dueAt <= at) return;
    if (timer !== null) clearTimeout(timer);
    dueAt = at;
    timer = setTimeout(flush, wait);
  };
  return {
    frame: frame => {
      if ((projectOfWorkFrame(frame) === null && !isTeamMemoryAdminNotifiedSignal(frame)) || !focusManager.isFocused()) return;
      frames.push(frame);
      soon(WINDOW_MS);
    },
    everything: (wait = WINDOW_MS) => {
      if (!focusManager.isFocused()) return;
      all = true;
      soon(wait);
    },
    stop: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

export function WorkLiveSync(): null {
  const {workspaceId, member} = useSession();
  const {rail, subscriptionsWanted} = useRealtime();
  const client = useQueryClient();
  const memberId = member.id;
  const refresher = useMemo(() => workRefresher(client, workspaceId), [client, workspaceId]);
  /** 개인 채널에 이어져 있나. 소켓을 내린 동안은 아니다. */
  const joined = useRef(false);

  useEffect(() => {
    const away = focusManager.subscribe(focused => {
      if (focused) refresher.everything(joined.current ? WINDOW_MS : RETURN_MS);
    });
    return () => {
      away();
      refresher.stop();
    };
  }, [refresher]);

  useEffect(() => {
    if (!rail?.subscribePersonal || !subscriptionsWanted) return undefined;
    const stop = rail.subscribePersonal(memberId, {
      onFrame: refresher.frame,
      // 끊겼던 동안의 것도, 처음 읽고 나서 이어지기까지의 것도 놓쳤을 수 있다.
      onResync: () => {
        joined.current = true;
        refresher.everything();
      },
    });
    return () => {
      joined.current = false;
      stop();
    };
  }, [rail, subscriptionsWanted, memberId, refresher]);

  return null;
}
