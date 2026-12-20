import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {cleanup, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {INITIAL_NAV} from '../src/nav/state';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// =============================================================================
// 셸의 업무 층(#7267). 셸 전체를 세우고 가짜는 서버의 답(`fetch`)뿐이다.
//   ① 원장 표시가 꺼져 있으면 업무 층이 열려 있어도 셸은 그리지 않는다(셸의 표시 가드).
//   ② 켜면 그 층이 서고 상세가 업무를 읽는다. 목록 위에 선 상세 밑의 목록은 모달 경계가 아니다(낭독에서 상세를 빼지 않게).
// 표시는 코어 상수라 시험이 그 값만 바꿔 끼운다.
// =============================================================================

let mockLedger = false;
jest.mock('@momo/core/features/workItems/model', () => {
  const actual = jest.requireActual('@momo/core/features/workItems/model');
  return {
    ...actual,
    get WORK_ITEMS_LEDGER_ENABLED() {
      return mockLedger;
    },
  };
});

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const CH = '33333333-3333-4333-8333-333333333333';
const BASE = 'https://api.example.com';

const SELF: Member = {id: SELF_ID, workspaceId: WS, kind: 'human', displayName: '사람 하나', handle: 'one'};
const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: SELF,
};

const ITEM = {
  id: 'wi-7',
  number: 7,
  title: '업무 일곱',
  homeChannelId: CH,
  state: 'open',
  assigneeMemberId: SELF_ID,
  requestedByMemberId: SELF_ID,
  onBehalfOfMemberId: SELF_ID,
  createdAtMs: 0,
};

function jsonResponse(status: number, body: unknown): Response {
  return {status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body)} as unknown as Response;
}

function installFetch(): void {
  globalThis.fetch = jest.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const path = new URL(url).pathname;
    if (path.endsWith('/work-items/7/events')) return jsonResponse(200, {events: [], nextCursor: null});
    if (path.endsWith('/work-items/7')) return jsonResponse(200, {workItem: ITEM});
    if (path.endsWith('/work-items')) return jsonResponse(200, {workItems: [ITEM], nextCursor: null});
    if (url.includes('/work-sessions/shared')) return jsonResponse(200, {sessions: [], nextCursor: null});
    if (url.includes('/channels') && !url.includes('/messages')) {
      return jsonResponse(200, {channels: [{id: CH, workspaceId: WS, kind: 'public', name: 'general', muted: false}]});
    }
    if (url.includes('/messages')) return jsonResponse(200, {messages: []});
    if (url.includes('/roster')) return jsonResponse(200, {members: []});
    if (url.includes('/read-state')) return jsonResponse(200, {read_states: []});
    if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
    return jsonResponse(404, {error: {code: 'not_found', message: 'not found'}});
  }) as unknown as typeof fetch;
}

let queryClient: QueryClient | null = null;
function renderShell(nav: typeof INITIAL_NAV) {
  queryClient = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  return render(
    <QueryClientProvider client={queryClient}>
      <AppShell member={SELF} initialNav={nav} />
    </QueryClientProvider>,
  );
}

const SETTLE = {timeout: 10_000};
jest.setTimeout(30_000);
const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;

beforeEach(() => {
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin(LOGIN_BODY);
  installFetch();
});
afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  mockLedger = false;
  jest.restoreAllMocks();
});

const OPEN = {...INITIAL_NAV, workItem: {number: 7}};

test('① 원장 표시가 꺼져 있으면 업무 층이 열려 있어도 셸이 그리지 않는다', async () => {
  renderShell(OPEN);
  await waitFor(() => expect(screen.getByTestId('shell-tab-body', {includeHiddenElements: true})).toBeTruthy(), SETTLE);
  expect(screen.queryByTestId('work-item-pane', {includeHiddenElements: true})).toBeNull();
});

test('② 켜면 업무 층이 서고 상세가 그 업무를 읽는다', async () => {
  mockLedger = true;
  renderShell(OPEN);
  await waitFor(() => expect(screen.getByTestId('work-item-pane')).toBeTruthy(), SETTLE);
  await waitFor(() => expect(screen.getByText('업무 일곱')).toBeTruthy(), SETTLE);
});

test('③ 목록 위에 선 상세 밑의 목록은 모달 경계가 아니다', async () => {
  mockLedger = true;
  renderShell({...INITIAL_NAV, workList: true, workItem: {number: 7}});
  await waitFor(() => expect(screen.getByTestId('work-item-pane')).toBeTruthy(), SETTLE);
  const list = screen.getByTestId('work-list-pane', {includeHiddenElements: true});
  expect(list.props.accessibilityViewIsModal).toBe(false);
  expect(screen.getByTestId('work-item-pane').props.accessibilityViewIsModal).toBe(true);
});
