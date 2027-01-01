import {nextQuietEnd, quietRecheckIn} from '@momo/core/features/channels/quiet';
import type {Channel} from '@momo/core/lib/api';
import {useQueryClient} from '@tanstack/react-query';
import {useEffect} from 'react';
import {AppState} from 'react-native';

import {workspaceKeys} from '../workspace/queries';

/**
 * 조용히 하기가 끝나는 때에 채널 목록을 다시 읽는다 (#4344, 웹 `useQuietEnds` 와 같다). 서버는 끝났다고 알리지 않고, 화면이 스스로 풀지 않는다.
 * 앱이 뒤에 있는 동안 타이머는 멈추므로 앞으로 올 때도 한 번 본다.
 */
export function useQuietEnds(workspaceId: string, channels: readonly Channel[]): void {
  const client = useQueryClient();
  const end = nextQuietEnd(channels);
  useEffect(() => {
    if (end === undefined) return undefined;
    const ask = () => {
      if (Date.now() >= end) void client.invalidateQueries({queryKey: workspaceKeys.channels(workspaceId)});
    };
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      timer = setTimeout(() => {
        ask();
        wait();
      }, quietRecheckIn(end, Date.now()));
    };
    wait();
    const back = AppState.addEventListener('change', state => {
      if (state === 'active') ask();
    });
    return () => {
      clearTimeout(timer);
      back.remove();
    };
  }, [client, workspaceId, end]);
}
