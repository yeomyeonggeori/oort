import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {resetLaunchForTest} from '../src/boot/launch';
import {LaunchLayer} from '../src/boot/LaunchLayer';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';
import {resetSky, told, turn} from './fixtures/launchSky';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {driveInJs, flat, HIDDEN, pass} from './fixtures/waitWorld';

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => (name === 'MomoLaunchNative' ? require('./fixtures/launchSky').skyNative : null),
  requireNativeViewManager: () => require('react-native').View,
}));

// =============================================================================
// 느린 망에서 켤 때 홈의 목록은 서버의 답이 온 그 장에 서고, 하늘은 그 순간 열린다 (#8097). 켜는 층과 셸은 제품의 것이고 서버와 시계와 하늘만 가짜다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF: Member = {id: '11111111-1111-4111-8111-111111111111', workspaceId: WS, kind: 'human', displayName: '한지후', handle: 'jihu'};
const GENERAL = '33333333-3333-4333-8333-333333333333';

let client: QueryClient | undefined;
let arrive = (): void => {};
let release = (): void => {};

async function launchSlowly(reduceMotion: boolean): Promise<void> {
  installAppClock();
  driveInJs();
  release = await pinReduceMotion(reduceMotion);
  resetLaunchForTest();
  resetSky();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({accessToken: 'test-access', refreshToken: 'test-refresh', member: SELF, realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket'});
  const held = new Promise<void>(resolve => { arrive = resolve; });
  globalThis.fetch = jest.fn(async (url: string) => {
    const json = (body: object) => ({status: 200, ok: true, text: async () => JSON.stringify(body)} as unknown as Response);
    if (String(url).includes('/roster')) {
      return json({members: [{id: SELF.id, workspace_id: WS, kind: 'human', role: 'owner', status: 'active', displayName: SELF.displayName, handle: SELF.handle}]});
    }
    if (/\/channels(\?|$)/.test(String(url))) {
      await held;
      return json({channels: [{id: GENERAL, workspaceId: WS, kind: 'public', name: 'general', muted: false}]});
    }
    return json({});
  }) as unknown as typeof fetch;
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  render(<QueryClientProvider client={client}><LaunchLayer><AppShell member={SELF} /></LaunchLayer></QueryClientProvider>);
  await pass(2_000);
}
afterEach(() => {
  cleanup();
  release();
  jest.restoreAllMocks();
  client?.clear();
  resetLaunchForTest();
  __resetSessionStore();
  __resetServerBaseCache();
  jest.useRealTimers();
});
jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

it.each([['동작 줄이기', true], ['보통', false]])('%s: 목록은 온 그 장에 보이고 눌리고 읽히며, 그때 하늘이 열린다', async (_name, reduceMotion) => {
  await launchSlowly(reduceMotion);
  expect(screen.queryByTestId('sidebar-list', HIDDEN)).toBeNull();
  expect(told('open')).toEqual([]);
  await act(async () => arrive());
  await pass(20);
  expect(told('open')).toHaveLength(1);
  const {style, pointerEvents, accessibilityElementsHidden} = screen.getByTestId('home-body', HIDDEN).props;
  expect([flat(style).opacity ?? 1, pointerEvents ?? 'auto', accessibilityElementsHidden ?? false]).toEqual([1, 'auto', false]);
  // 숨은 것을 빼고 찾아도 있다: 하늘이 걷히기를 기다리지 않는다.
  expect(screen.getByTestId('sidebar-list').props.nativeID).toBe('launch-rows');
  await turn('end');
  expect(screen.getByTestId('sidebar-list')).toBeTruthy();
});
