import {captureSlotGeneration} from '../../storage/secureSession';
import {withTaken} from '@momo/core/features/inbox/workArrivals';
import {projectQueryKeys, type WorkWaiting} from '@momo/core/features/projects/api';
import {cameLate, MOVE_SETTLES, moveFailureKey, type MoveKind, type Settled} from '@momo/core/features/projects/words';
import {workItemQueryKeys} from '@momo/core/features/workItems/api';
import type {WorkItem} from '@momo/core/features/workItems/model';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {ApiError} from '@momo/core/lib/api';
import {useQueryClient, type QueryClient} from '@tanstack/react-query';
import {useCallback, useRef, useState} from 'react';
import {AccessibilityInfo} from 'react-native';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useOnline} from '../inbox/useOnline';

// =============================================================================
// 프로젝트 업무 하나를 움직이는 일 (#8202, ADR-0236 D5 ~ D8). 규칙은 웹 `useWorkMoves`와 같다.
//
// - 두 번 눌러도 한 번이다. 업무마다 하나만 보내고, 답한 확인(`stepId`)은 다시 보내지 않는다. 보내는 `stepId`는 누른 화면에 있던 것이라, 바로 뒤의
//   확인도 같은 사람이어도 그 확인에 닿지 않는다.
// - 늦게 닿은 답(이미 끝난 줄)은 실패가 아니라 정해진 것이다. 놓을 것이 이미 없으면 지금의 사실만 다시 읽는다.
// - 통과를 먼저 그리지 않는다. 서버의 답이 온 뒤에만 화면이 바뀐다.
// =============================================================================

/** `edit`는 우선순위 · 중간 목표 · 날짜 · 담당이다. */
export type WorkMoveKind = MoveKind | 'edit';
/** `false`는 보내지 않았거나 거절된 것이다. */
export type MoveResult = Settled | 'done' | false;

export interface WorkMoves {
  offline: boolean;
  busy: WorkMoveKind | null;
  failure: {kind: WorkMoveKind; key: PlainMessageKey} | null;
  dismiss: () => void;
  run: (kind: WorkMoveKind, call: () => Promise<WorkItem | null>, stepId?: string) => Promise<MoveResult>;
}

/** 업무를 움직인 뒤 다시 읽을 것: 그 업무 · 목록과 「내 업무」 · 단계 줄(이 업무를 앞에 둔 업무의 것까지) · 프로젝트 · 내 확인 차례. */
export function refreshWork(client: QueryClient, workspaceId: string, number: number, projectId: string): void {
  for (const queryKey of [
    workItemQueryKeys.one(workspaceId, number),
    workItemQueryKeys.lists(workspaceId),
    projectQueryKeys.items(workspaceId),
    projectQueryKeys.one(workspaceId, projectId),
    projectQueryKeys.confirmations(workspaceId),
  ]) {
    void client.invalidateQueries({queryKey});
  }
}

export function useWorkMoves(workspaceId: string, number: number, projectId: string): WorkMoves {
  const client = useQueryClient();
  const offline = !useOnline();
  const formatMessage = useFormatMessage();
  // 같은 틱의 두 번째 누름을 거르는 동기 문. 상태는 다음 렌더에야 바뀐다.
  const running = useRef(false);
  const spent = useRef(new Set<string>());
  const [busy, setBusy] = useState<WorkMoveKind | null>(null);
  const [failure, setFailure] = useState<WorkMoves['failure']>(null);

  const run: WorkMoves['run'] = async (kind, call, stepId) => {
    if (running.current || (stepId !== undefined && spent.current.has(stepId))) return false;
    const fail = (key: PlainMessageKey): false => {
      setFailure({kind, key});
      AccessibilityInfo.announceForAccessibility(formatMessage(key));
      return false;
    };
    if (offline) return fail('workItems.offline.writeBlocked');
    running.current = true;
    setBusy(kind);
    setFailure(null);
    const holds = captureSlotGeneration();
    const settles = kind === 'edit' ? undefined : MOVE_SETTLES[kind];
    try {
      const saved = await call();
      if (!holds()) return false;
      if (stepId !== undefined) spent.current.add(stepId);
      // 인박스의 줄과 수는 다시 읽는 답을 기다리지 않는다. 목록이 온 때는 그대로 둔다: 서버의 답이 아니다.
      if (kind === 'take') {
        const queryKey = projectQueryKeys.confirmations(workspaceId);
        client.setQueryData<WorkWaiting>(queryKey, was => was && withTaken(was, [number]), {updatedAt: client.getQueryState(queryKey)?.dataUpdatedAt});
      }
      if (saved !== null) {
        const queryKey = workItemQueryKeys.one(workspaceId, number);
        await client.cancelQueries({queryKey, exact: true});
        if (!holds()) return false;
        // 답에는 `activity`가 없다. 하고 있던 업무가 잠깐 쉬는 것으로 보이지 않게 앞의 것을 지킨다. 놓은 업무는 예외다.
        client.setQueryData<WorkItem | null>(queryKey, old => (old && kind !== 'release' ? {...saved, dots: old.dots} : saved));
      }
      return settles ?? 'done';
    } catch (error) {
      if (!holds()) return false;
      if (settles && cameLate(error)) {
        if (stepId !== undefined) spent.current.add(stepId);
        return 'already';
      }
      if (kind === 'release' && error instanceof ApiError && error.code === 'work_item_step_closed') return 'done';
      return fail(moveFailureKey(error, kind === 'edit' ? 'move' : kind));
    } finally {
      running.current = false;
      setBusy(null);
      // 거절은 「이제 못 봄」이나 「그 사이 바뀜」일 수 있다. 어느 쪽이든 지금의 사실을 다시 읽는다.
      if (holds()) refreshWork(client, workspaceId, number, projectId);
    }
  };
  const dismiss = useCallback(() => setFailure(null), []);
  return {offline, busy, failure, dismiss, run};
}
