import {WAIT_SHOW_MS} from '@momo/core/features/waiting/ladder';
import {onlineManager} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import App from '../App';
import {resetLaunchForTest} from '../src/boot/launch';
import {__resetSessionStore, keychainSettled, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock} from './fixtures/fakeClock';
import {goTo, installAppState, pass, setOnline} from './fixtures/waitWorld';

// =============================================================================
// 서버만 잠깐 멈췄다 돌아오면 켜던 앱이 스스로 다시 잇는다 (#8126, `boot/useRejoin`). 진짜 App · 진짜 로그인 잇기이고 서버와 시계만 가짜다.
// =============================================================================

jest.mock('../src/shell/AppShell', () => {
  const {Text} = require('react-native');
  return {__esModule: true, default: () => <Text testID="shell">홈</Text>};
});
jest.mock('../src/screens/ConnectScreen', () => ({__esModule: true, default: () => null}));

const MEMBER = {id: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222', kind: 'human' as const, displayName: '한지후', handle: 'jihu'};
const session = (n: number) => ({accessToken: `access-${n}`, refreshToken: `refresh-${n}`, realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket', member: MEMBER});
const stores = [
  (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store,
  (jest.requireMock('react-native-keychain') as {__items: Map<string, unknown>}).__items,
];

/** 반 초씩 보낸다: 한 번에 보내면 그사이의 화면 바뀜이 끝에 몰려, 물음이 이어 부른 것이 제때 나가지 않는다. */
const spend = async (ms: number) => {
  for (let gone = 0; gone < ms; gone += 500) await pass(500);
};
/** 서버가 내는 상태. `null` 이면 닿지 못한다. 살아 있음 확인과 로그인 잇기를 따로 둔다. */
let server: {health: number | null; refresh: number | null};
let from = 0;
let calls: {what: 'health' | 'refresh'; at: number}[] = [];
const at = (what: string) => calls.filter(call => call.what === what).map(call => Math.floor((call.at - from) / 1_000));

beforeEach(async () => {
  stores.forEach(store => store.clear());
  installAppClock();
  installAppState();
  resetLaunchForTest();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin(session(1));
  await keychainSettled();
  __resetSessionStore();
  onlineManager.setOnline(true);
  server = {health: null, refresh: null};
  calls = [];
  globalThis.fetch = jest.fn(async (url: string) => {
    const what = String(url).endsWith('/healthz') ? 'health' : 'refresh';
    calls.push({what, at: Date.now()});
    const status = server[what];
    if (status === null) throw new TypeError('Network request failed');
    return {status, ok: status < 300, text: async () => JSON.stringify(what === 'refresh' ? session(2) : {})} as unknown as Response;
  }) as unknown as typeof fetch;
  render(<App />);
  await pass(100);
  await setOnline(true);
  expect(screen.getByTestId('session-unreachable')).toBeTruthy();
  from = Date.now();
  calls = [];
});
afterEach(async () => {
  await act(async () => cleanup());
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('3 · 6 · 12 · 24 · 30초 간격으로 서버를 조용히 묻는다: 그동안 화면의 말은 그대로이고 다시 읽지 않는다', async () => {
  // 말이 설 때까지. 그때 한 번 읽어 주고, 그 뒤로는 읽지 않는다.
  await pass(WAIT_SHOW_MS);
  const heard = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear();
  await spend(110_000);
  expect(at('health')).toEqual([3, 9, 21, 45, 75, 105]);
  expect(at('refresh')).toEqual([]);
  expect(screen.getByText('서버에 닿지 못했어요')).toBeTruthy();
  expect(heard).not.toHaveBeenCalled();
});

it('서버가 돌아오면 다음 물음에서 로그인을 이어 홈으로 간다', async () => {
  await spend(4_000);
  server = {health: 200, refresh: 200};
  await spend(6_000);
  expect(at('refresh')).toEqual([9]);
  expect(screen.getByTestId('shell')).toBeTruthy();
  await spend(60_000);
  expect(at('health')).toEqual([3, 9]);
});

it('앱이 뒤에 있으면 묻지 않고, 돌아오면 처음 간격부터 다시 묻는다', async () => {
  await spend(4_000);
  await goTo('background');
  await spend(60_000);
  expect(at('health')).toEqual([3]);
  await goTo('active');
  await spend(3_500);
  expect(at('health')).toEqual([3, 67]);
});

it('기기가 끊겨 있으면 서버를 묻지 않는다', async () => {
  await setOnline(false);
  await spend(60_000);
  expect(at('health')).toEqual([]);
});

it('앞의 장비가 대신 한 답(502)은 서버가 돌아온 것이 아니다', async () => {
  server.health = 502;
  await spend(10_000);
  expect([at('health'), at('refresh')]).toEqual([[3, 9], []]);
});

it('서버는 산 듯한데 로그인은 못 이으면 간격이 이어서 는다. 사람이 누르면 바로 잇고 처음 간격부터다', async () => {
  server.health = 200;
  await spend(22_000);
  expect([at('health'), at('refresh')]).toEqual([[3, 9, 21], [3, 9, 21]]);
  fireEvent.press(screen.getByTestId('restore-retry'));
  await spend(3_500);
  expect([at('health'), at('refresh')]).toEqual([[3, 9, 21, 25], [3, 9, 21, 22, 25]]);
});
