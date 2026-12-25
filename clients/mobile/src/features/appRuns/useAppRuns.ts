import {appRunsStep} from '@momo/core/features/appRuns/model';
import {useQueryClient} from '@tanstack/react-query';
import {useEffect, useLayoutEffect, useSyncExternalStore} from 'react';
import {AppState} from 'react-native';

import type {AuthGate} from '../../session/authGate';
import {useSession} from '../../session/useSession';
import {useAppRunsTold} from '../onboarding/phoneOnboardingMarks';
import {useWorkspaceIdentity, workspaceKeys} from '../workspace/queries';
import {appRunsOn, closeAppRuns, dropAppRuns, openAppRuns, sendUnsent, subscribeAppRuns} from './appRuns';

export function useAppRunsOn(): boolean {
  return useSyncExternalStore(subscribeAppRuns, appRunsOn, appRunsOn);
}

/**
 * 지금 할 일(코어 `appRunsStep`). `unread` 는 이 서버가 받는지 아직 읽지 못했다는 뜻이고, `asking` 은 알릴지를 정하려고 그 답을 기다리는
 * 중이다 — 이미 답한 사람은 기다릴 것이 없다. 끈 기기는 어느 쪽도 아니다.
 */
export function useAppRunsStep(workspaceId: string, memberId: string) {
  const {appRunsEnabled: takes, isPending, refetch} = useWorkspaceIdentity(workspaceId);
  const on = useAppRunsOn();
  const told = useAppRunsTold(memberId);
  return {step: appRunsStep({on, takes, told}), asking: on && !told && isPending, unread: on && takes === null, refetch};
}

/** 어느 서버가 열려 있는지 네이티브에 말한다(D5). 되살리는 중에는 지난번 서버 그대로다. 셸의 효과보다 먼저 돌아야 해서 레이아웃 효과다. */
export function useAppRunsServer(kind: AuthGate['kind']): void {
  useLayoutEffect(() => {
    if (kind === 'signedIn') openAppRuns();
    if (kind === 'signedOut') closeAppRuns();
  }, [kind]);
}

/** 앱이 앞에 올 때마다 끝난 몫을 보내거나, 받지 않는 서버면 버린다. 화면은 없다. */
export function AppRunsSync({workspaceId}: {workspaceId: string}): null {
  const {member} = useSession();
  const queryClient = useQueryClient();
  const {step, unread, refetch} = useAppRunsStep(workspaceId, member.id);
  useEffect(() => {
    const work = () => {
      // 푸시로 뒤에서 깨어난 실행에서는 아무것도 보내지 않는다.
      if (AppState.currentState !== 'active') return;
      if (step === 'drop') dropAppRuns();
      if (step !== 'send') return;
      void sendUnsent().then(taken => {
        // 켜져 있던 서버가 그 사이에 껐다. 설정 줄도 버리기도 이 답을 따른다.
        if (!taken) {
          queryClient.setQueryData(workspaceKeys.identity(workspaceId), (known: object | undefined) => known && {...known, appRunsEnabled: false});
        }
      });
    };
    work();
    const change = AppState.addEventListener('change', work);
    return () => change.remove();
  }, [step, workspaceId, queryClient]);
  // 서버의 답을 못 읽은 채였으면 앞에 올 때 다시 읽는다.
  useEffect(() => {
    if (!unread) return;
    const change = AppState.addEventListener('change', state => {
      if (state === 'active') void refetch();
    });
    return () => change.remove();
  }, [unread, refetch]);
  return null;
}
