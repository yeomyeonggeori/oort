import type {Channel} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, renderHook} from '@testing-library/react-native';
import React from 'react';
import {AppState, type AppStateStatus} from 'react-native';

import {useQuietEnds} from '../src/features/sidebar/useQuietEnds';

// 조용히 하기가 끝나는 때에 목록을 다시 읽는다 (#4344). 서버는 끝났다고 알리지 않는다.

const HOUR = 3_600_000;
let front: (state: AppStateStatus) => void = () => undefined;

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    front = listener as (state: AppStateStatus) => void;
    return {remove: () => undefined} as ReturnType<typeof AppState.addEventListener>;
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function mount(muted: Partial<Channel>) {
  const client = new QueryClient();
  const asked = jest.spyOn(client, 'invalidateQueries').mockResolvedValue();
  const rows = [{id: 'c1', workspaceId: 'ws', kind: 'public', name: 'one', muted: false, ...muted}] as Channel[];
  const {unmount} = renderHook(() => useQuietEnds('ws', rows), {
    wrapper: ({children}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  return {asked, unmount};
}

it('끝나는 때에 한 번 묻고, 그 전에는 묻지 않는다', () => {
  const {asked, unmount} = mount({muted: true, mutedUntilMs: Date.now() + HOUR});
  act(() => { jest.advanceTimersByTime(HOUR - 1_000); });
  expect(asked).not.toHaveBeenCalled();
  act(() => { jest.advanceTimersByTime(2_000); });
  expect(asked).toHaveBeenCalledTimes(1);
  expect(asked).toHaveBeenCalledWith({queryKey: ['channels', 'ws']});
  unmount();
  act(() => { jest.advanceTimersByTime(HOUR); });
  expect(asked).toHaveBeenCalledTimes(1);
});

it('앱이 뒤에 있는 동안 끝났으면 앞으로 올 때 묻는다', () => {
  const {asked, unmount} = mount({muted: true, mutedUntilMs: Date.now() + HOUR});
  act(() => front('active'));
  expect(asked).not.toHaveBeenCalled();
  jest.setSystemTime(Date.now() + 2 * HOUR);
  act(() => front('active'));
  expect(asked).toHaveBeenCalledTimes(1);
  unmount();
});

it('「계속」에는 기다릴 때가 없다', () => {
  const {asked, unmount} = mount({muted: true});
  act(() => { jest.advanceTimersByTime(100 * HOUR); });
  expect(asked).not.toHaveBeenCalled();
  unmount();
});
