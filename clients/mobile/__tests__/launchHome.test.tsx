import type {Member} from '@momo/core/lib/api';
import {LEAP} from '@momo/core/features/waiting/roller';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, renderHook, screen} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {LAUNCH_LEAVE_LIMIT_MS, resetLaunchForTest, useLaunchHold, useLaunchLeaving} from '../src/boot/launch';
import {LaunchLayer} from '../src/boot/LaunchLayer';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {decoded, driveInJs, flat, HIDDEN, pass} from './fixtures/waitWorld';

// =============================================================================
// 느린 망에서 켤 때 큰 코메토가 물러난 뒤에 홈의 목록이 선다 (#8126). 켜는 층과 셸은 제품의 것이고 서버와 시계만 가짜다.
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
  decoded('launch-cometto-roll');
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

const cometto = () => screen.queryByTestId('launch-cometto', HIDDEN) !== null;
const list = () => screen.queryByTestId('sidebar-list', HIDDEN) !== null;
/** 목록이 보이고 눌리고 읽히는가. */
const shown = () => {
  const {style, pointerEvents, accessibilityElementsHidden} = screen.getByTestId('home-body', HIDDEN).props;
  return [flat(style).opacity !== 0, pointerEvents !== 'none', accessibilityElementsHidden !== true];
};

it.each([['동작 줄이기', true], ['보통', false]])('%s: 목록은 다 그려진 채 코메토가 물러날 때까지 가려져 있고, 물러난 그 장에 선다', async (_name, reduceMotion) => {
  await launchSlowly(reduceMotion);
  expect([cometto(), list()]).toEqual([true, false]);
  await act(async () => arrive());
  await pass(60);
  expect([cometto(), list(), shown()]).toEqual([true, true, [false, false, false]]);
  for (let gone = 0; gone < LEAP.delayMs + LEAP.ms + 200; gone += 20) {
    await pass(20);
    // 어느 장에서도 둘이 함께 보이지 않고, 둘 다 없는 장도 없다.
    expect(shown()).toEqual(Array(3).fill(!cometto()));
  }
  expect(cometto()).toBe(false);
});

it('물러났다는 소식이 오지 않아도 목록을 더 가리지 않는다', async () => {
  installAppClock();
  resetLaunchForTest();
  // 층이 없으므로 물러났다고 말해 줄 이가 없다.
  const {result, rerender} = renderHook(({on}: {on: boolean}) => {
    useLaunchHold(on);
    return useLaunchLeaving();
  }, {initialProps: {on: true}});
  expect(result.current).toBe(false);
  rerender({on: false});
  await pass(LEAP.delayMs + LEAP.ms);
  expect(result.current).toBe(true);
  await pass(LAUNCH_LEAVE_LIMIT_MS);
  expect(result.current).toBe(false);
  // 다시 켜면 한도도 처음부터다.
  rerender({on: true});
  await pass(20);
  rerender({on: false});
  await pass(20);
  expect(result.current).toBe(true);
});
