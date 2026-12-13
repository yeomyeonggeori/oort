import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// =============================================================================
// 업무 목록의 입구와 연결(#7268). 셸 전체를 세우고 가짜는 서버의 답(`fetch`)뿐이다.
//   ① 원장 표시가 꺼져 있으면 + 메뉴 줄은 「작업」이고 옛 작업 화면이 선다(바뀌는 것 0).
//   ② 켜져 있으면 같은 줄이 「업무」이고, 목록 응답이 묶음으로 서고, 거르기 · 새 업무 시트가 실제로 돈다.
// 표시는 코어 상수라 시험이 그 값만 바꿔 끼운다(나머지 코어 모형은 진짜).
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
const OTHER_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const CH = '33333333-3333-4333-8333-333333333333';
const CH2 = '44444444-4444-4444-8444-444444444444';
const BASE = 'https://api.example.com';
const NOW = Date.now();

const SELF: Member = {id: SELF_ID, workspaceId: WS, kind: 'human', displayName: '김도현', handle: 'dohyun'};
const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: SELF,
};

function wireItem(number: number, over: Record<string, unknown> = {}) {
  return {
    id: `wi-${number}`,
    number,
    title: `업무 ${number}`,
    homeChannelId: CH,
    state: 'open',
    assigneeMemberId: SELF_ID,
    requestedByMemberId: SELF_ID,
    onBehalfOfMemberId: SELF_ID,
    createdAtMs: NOW - 60_000,
    ...over,
  };
}

const EMPTY_DIFF = {added: null, deleted: null, files: null, ahead: null, behind: null, uncommitted: null};
/** 업무에 붙지 않은 에이전트 작업 하나(지금 「작업」 화면이 읽는 보드 줄 그대로). */
const LOOSE_RUN = {
  source: 'run',
  runId: 'RUN-LOOSE',
  requestedBy: {memberId: SELF_ID, displayName: '김도현'},
  stepCount: 1,
  origin: 'agent_run',
  label: '온보딩 문구 다듬기',
  folderLabel: null,
  status: 'done',
  owner: {memberId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', displayName: '그록봇'},
  homeChannel: {id: CH, name: 'general'},
  startedAtMs: NOW - 25 * 60_000,
  endedAtMs: NOW - 60_000,
  sharedAtMs: null,
  repo: null,
  branch: null,
  harness: 'hosted',
  state: 'done',
  stages: [],
  diff: EMPTY_DIFF,
  prUrl: null,
  lastActivityAt: Math.floor((NOW - 60_000) / 1000),
  trigger: 'work',
  phase: 'succeeded',
};
const ITEMS = [wireItem(101), wireItem(103, {state: 'done', closedAtMs: NOW}), wireItem(104, {assigneeMemberId: OTHER_ID, homeChannelId: CH2})];

function jsonResponse(status: number, body: unknown): Response {
  return {status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body)} as unknown as Response;
}

function installFetch(): jest.Mock {
  const mock = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url).pathname;
    if (path.endsWith('/work-items') && init?.method === 'POST') {
      await new Promise(resolve => setTimeout(resolve, 20));
      return jsonResponse(201, {workItem: wireItem(105, JSON.parse(String(init.body)))});
    }
    if (path.endsWith('/work-items')) return jsonResponse(200, {workItems: ITEMS, nextCursor: null});
    if (url.includes('/work-sessions/shared')) {
      return jsonResponse(200, {sessions: [LOOSE_RUN], nextCursor: null, who: new URL(url).searchParams.get('who')});
    }
    if (url.includes('/channels') && !url.includes('/messages')) {
      return jsonResponse(200, {
        channels: [
          {id: CH, workspaceId: WS, kind: 'public', name: 'general', muted: false},
          {id: CH2, workspaceId: WS, kind: 'public', name: 'design', muted: false},
        ],
      });
    }
    if (url.includes('/messages')) return jsonResponse(200, {messages: []});
    if (url.includes('/roster')) return jsonResponse(200, {members: []});
    if (url.includes('/read-state')) return jsonResponse(200, {read_states: []});
    if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
    return jsonResponse(404, {error: {code: 'not_found', message: 'not found'}});
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

let queryClient: QueryClient | null = null;
function renderShell() {
  queryClient = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  return render(
    <QueryClientProvider client={queryClient}>
      <AppShell member={SELF} />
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
});
afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  mockLedger = false;
  jest.restoreAllMocks();
});

async function openPlusWork(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('shell-plus')).toBeTruthy(), SETTLE);
  fireEvent.press(screen.getByTestId('shell-plus'));
  await waitFor(() => expect(screen.getByTestId('plus-menu-work')).toBeTruthy(), SETTLE);
}

test('① 표시가 꺼져 있으면 「작업」 줄이 옛 작업 화면을 연다', async () => {
  installFetch();
  renderShell();
  await openPlusWork();
  expect(within(screen.getByTestId('plus-menu-work')).getByText('작업')).toBeTruthy();
  fireEvent.press(screen.getByTestId('plus-menu-work'));
  await waitFor(() => expect(screen.getByTestId('work-title')).toBeTruthy(), SETTLE);
  expect(screen.queryByTestId('work-items-title')).toBeNull();
});

async function openLedger(): Promise<void> {
  await openPlusWork();
  expect(within(screen.getByTestId('plus-menu-work')).getByText('업무')).toBeTruthy();
  fireEvent.press(screen.getByTestId('plus-menu-work'));
  await waitFor(() => expect(screen.getByTestId('work-items-title')).toBeTruthy(), SETTLE);
  await waitFor(() => expect(screen.getByTestId('work-item-row-101')).toBeTruthy(), SETTLE);
}

test('② 표시가 켜지면 「업무」 줄 → 목록 묶음 · 탭 · 거르기', async () => {
  mockLedger = true;
  installFetch();
  renderShell();
  await openPlusWork();
  expect(within(screen.getByTestId('plus-menu-work')).getByText('업무')).toBeTruthy();
  fireEvent.press(screen.getByTestId('plus-menu-work'));
  await waitFor(() => expect(screen.getByTestId('work-items-title')).toBeTruthy(), SETTLE);
  expect(screen.queryByTestId('work-title')).toBeNull();

  // 내 작업: 담당이 나인 예정 업무, 완료는 접힘, 남의 업무는 없음.
  await waitFor(() => expect(screen.getByTestId('work-item-row-101')).toBeTruthy(), SETTLE);
  expect(screen.getByTestId('work-items-head-done-down')).toBeTruthy();
  expect(screen.queryByTestId('work-item-row-103')).toBeNull();
  expect(screen.queryByTestId('work-item-row-104')).toBeNull();

  // 팀 작업 + 거르기(채널): 고르면 줄이 줄고, 다시 누르면 풀린다.
  fireEvent.press(screen.getByTestId('work-items-tab-team'));
  await waitFor(() => expect(screen.getByTestId('work-item-row-104')).toBeTruthy(), SETTLE);
  fireEvent.press(screen.getByTestId('work-items-filter'));
  await waitFor(() => expect(screen.getByTestId(`work-item-filter-channel-${CH2}`)).toBeTruthy(), SETTLE);
  fireEvent.press(screen.getByTestId(`work-item-filter-channel-${CH2}`));
  await waitFor(() => expect(screen.queryByTestId('work-item-row-101')).toBeNull(), SETTLE);
  expect(screen.getByTestId('work-item-row-104')).toBeTruthy();
  fireEvent.press(screen.getByTestId(`work-item-filter-channel-${CH2}`));
  await waitFor(() => expect(screen.getByTestId('work-item-row-101')).toBeTruthy(), SETTLE);
  fireEvent.press(screen.getByTestId('work-item-filter-close'));
  await waitFor(() => expect(screen.queryByTestId('work-item-filter-sheet')).toBeNull(), SETTLE);
});

test('③ 새 업무 시트: 본문은 제목 · 채널 둘, 두 번 눌러도 한 번만 간다', async () => {
  mockLedger = true;
  const fetchMock = installFetch();
  renderShell();
  await openLedger();

  // 새 업무: 제목 · 채널을 고르고 두 번 눌러도 POST 는 한 번, 본문은 두 칸뿐.
  fireEvent.press(screen.getByTestId('work-items-new'));
  await waitFor(() => expect(screen.getByTestId('new-work-item-title')).toBeTruthy(), SETTLE);
  fireEvent.changeText(screen.getByTestId('new-work-item-title'), '  1월 공지 초안 쓰기 ');
  fireEvent.press(screen.getByTestId(`new-work-item-channel-${CH}`));
  await act(async () => {
    fireEvent.press(screen.getByTestId('new-work-item-submit'));
    fireEvent.press(screen.getByTestId('new-work-item-submit'));
  });
  await waitFor(() => expect(screen.queryByTestId('new-work-item-sheet')).toBeNull(), SETTLE);
  const posts = fetchMock.mock.calls.filter(
    ([url, init]) => String(url).includes('/work-items') && (init as RequestInit | undefined)?.method === 'POST',
  );
  expect(posts).toHaveLength(1);
  expect(String(posts[0]![0])).toContain(`/v1/workspaces/${WS}/work-items`);
  expect(JSON.parse(String((posts[0]![1] as RequestInit).body))).toEqual({title: '1월 공지 초안 쓰기', homeChannelId: CH});
});

test('④ 눈 켬: 끝남 · 업무 없는 작업(옛 작업 화면의 몫)이 서고, 줄을 누르면 그 대화가 열리고, 눈 상태는 기기에 남는다', async () => {
  mockLedger = true;
  installFetch();
  renderShell();
  await openLedger();
  fireEvent.press(screen.getByTestId('work-items-eye-off'));
  await waitFor(() => expect(screen.getByTestId('work-activity-head-finished')).toBeTruthy(), SETTLE);
  expect(screen.getByTestId('work-item-row-103')).toBeTruthy();
  // 활동이 없는 예정 업무는 활동 보기에 서지 않는다(코어 H8 · 시안 W1b).
  expect(screen.queryByTestId('work-item-row-101')).toBeNull();
  await waitFor(() => expect(screen.getByTestId('work-activity-head-withoutWorkItem-down')).toBeTruthy(), SETTLE);
  fireEvent.press(screen.getByTestId('work-activity-head-withoutWorkItem'));
  await waitFor(() => expect(screen.getByTestId('work-activity-run-RUN-LOOSE')).toBeTruthy(), SETTLE);
  fireEvent.press(screen.getByTestId('work-activity-run-RUN-LOOSE'));
  await waitFor(() => expect(screen.getByTestId('conversation-pane', {includeHiddenElements: true})).toBeTruthy(), SETTLE);

  // 눈 켬은 이 기기에 남는다(코어 열쇠 · 값).
  expect([...mmkvStore.values()]).toContain('on');
  expect([...mmkvStore.entries()].find(([key]) => key.endsWith('oort.workItems.activityView'))?.[1]).toBe('on');
});
