import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import * as Notifications from 'expo-notifications';
import React from 'react';
import {Animated, Dimensions, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {EASE_OUT, LAYER_POP_MS, LAYER_PUSH_MS} from '../src/design/motion';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';

// =============================================================================
// #6150 (시안 1 P4) — 대화 · 스레드에 들어갈 때 오른쪽에서 밀려 들어오고, ‹ 는 오른쪽으로 물러난 뒤에 닫는다.
//
// 층 부품 홀로의 약속은 `layerMotion.test.tsx` 가 잰다. 이 파일은 **셸 안의 배선**이다 — 셸 · 대화 화면 · 스레드 판은 전부 진짜이고
// 가짜는 서버(`fetch`)와 expo 의 알림 리스너 둘이다:
//   1. 홈 목록 → 대화(채널): 화면 너비에서 시작해 240ms 로 들어오고, 머리의 ‹ 는 180ms 물러난 **뒤에** 걷는다(한 틱 모자라면 서 있다).
//   2. ‹ 를 두 번 눌러도 물러남은 한 번이다. 물러나는 동안 다른 대화를 열면 물러남의 타이머가 그 대화를 닫지 않는다.
//   3. 대화가 열린 채 다른 대화로 바뀌면(대화 안에서 다른 DM 으로 건너가는 길과 같은 셸 동작 `openConversation`) 새 대화가 밀려 들어온다.
//   4. 알림을 눌러 들어온 대화 · 스레드는 처음부터 자리에 선다(0ms) — 나갈 때는 그대로 물러난다.
//   5. 스레드는 대화 위로 밀려 들어오고, 스레드의 ‹ 는 **스레드 층**을 닫는다(대화는 남는다).
//   6. 「동작 줄이기」면 들어옴 · 나감이 0ms 다.
//
// 네이티브 구동 애니메이션은 시험 환경에서 값을 옮기지 않는다(`edgeSwipeBack.test.tsx` 머리말). 그래서 판의 변환은 **시작 위치**
// 그대로 남고, 그것이 「밀려 들어오기 시작했는가 / 처음부터 자리에 섰는가」를 가르는 숫자다(화면 너비 ↔ 0).
//
// **재지 않는 것**: 실제 화면에서 들어오는 동안 빈 프레임이 있는지 · 긴 대화에서 끊기는지 — 시뮬레이터 녹화와 실기기의 몫이다.
// =============================================================================

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const PEER_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const BASE = 'https://api.example.com';
const T0 = 1_700_000_000_000;
const GENERAL = '33333333-3333-4333-8333-333333333333';
const RANDOM = '44444444-3333-4333-8333-444444444444';
const PLAIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROOT = 'aaaaaaaa-0000-4000-8000-000000000002';
const REPLY = 'aaaaaaaa-0000-4000-8000-000000000003';
const RANDOM_MSG = 'aaaaaaaa-0000-4000-8000-000000000009';

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '한지후',
  handle: 'jihu',
};

const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: SELF,
};

function rosterMember(over: Record<string, unknown>) {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const ROSTER = [
  rosterMember({id: SELF_ID, displayName: '한지후', handle: 'jihu', role: 'owner'}),
  rosterMember({id: PEER_ID, displayName: '김민수', handle: 'minsu'}),
];

const CHANNELS = [
  {id: GENERAL, workspaceId: WS, kind: 'public', name: 'general', muted: false},
  {id: RANDOM, workspaceId: WS, kind: 'public', name: 'random', muted: false},
];

function message(seq: number, id: string, channelId: string, body: string, rootId?: string) {
  return {
    id,
    channelId,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: PEER_ID,
    type: 'text',
    body,
    state: 'sent',
    createdAtMs: T0 + seq * 1000,
    ...(rootId === undefined ? {} : {rootId}),
  };
}

/** general: 평범한 글 하나 + 답글이 하나 달린 루트(본류에 「답글 1개」 롤업이 선다). */
const HEADS: Record<string, unknown[]> = {
  [GENERAL]: [
    message(10, PLAIN, GENERAL, '배포 끝났어요'),
    message(11, ROOT, GENERAL, '금요일 일정 봐 주세요'),
    message(12, REPLY, GENERAL, '좋아요', ROOT),
  ],
  [RANDOM]: [message(3, RANDOM_MSG, RANDOM, '점심 뭐 먹어요')],
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: {get: () => 'application/json'},
  } as unknown as Response;
}

function installFetch(): void {
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: unknown}) => {
    if (url.includes('/reactions')) return jsonResponse(200, {});
    if (url.includes('/pins')) return jsonResponse(200, {pins: []});
    if (url.includes('/replies')) return jsonResponse(200, {messages: [HEADS[GENERAL][2]]});
    if (url.includes('/read-state')) {
      if (init?.method === 'PUT') {
        const channelId = url.split('/channels/')[1]?.split('/')[0] ?? '';
        const {last_read_seq: lastReadSeq = 0} = JSON.parse(String(init.body ?? '{}')) as {
          last_read_seq?: number;
        };
        return jsonResponse(200, {
          channel_id: channelId,
          last_read_seq: lastReadSeq,
          latest_seq: lastReadSeq,
          unread_count: 0,
          mention_count: 0,
        });
      }
      return jsonResponse(200, {read_states: []});
    }
    if (url.includes('/channels') && !url.includes('/messages')) {
      return jsonResponse(200, {channels: CHANNELS});
    }
    if (url.includes('/roster')) return jsonResponse(200, {members: ROSTER});
    if (url.includes('/messages')) {
      const channelId = (url.split('/channels/')[1]?.split('/')[0] ?? '').toLowerCase();
      return jsonResponse(200, {messages: HEADS[channelId] ?? []});
    }
    if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
    if (url.includes('/work-sessions/shared')) {
      return jsonResponse(200, {sessions: [], nextCursor: null});
    }
    if (url.includes('/work-sessions')) return jsonResponse(200, {workSessions: []});
    if (url.includes('/work-hosts')) return jsonResponse(200, {workHosts: []});
    return jsonResponse(404, {error: {code: 'not_found', message: 'not found'}});
  }) as unknown as typeof fetch;
}

// ---- 알림, 릴레이가 만드는 그대로(`notificationEntry.test.tsx` 와 같은 모양) -----------------------

function apnsPayload(aim: {channelId?: string; messageId: string; threadRootId?: string}): Record<string, unknown> {
  const channelId = aim.channelId ?? GENERAL;
  return {
    aps: {
      alert: {title: 'oort', body: '새 알림'},
      badge: 3,
      // 답글 알림은 스레드 루트가 `thread-id` 다(`push/envelope.ts` `threadRootId`).
      'thread-id': aim.threadRootId ?? channelId,
      category: 'momo.mention',
      'mutable-content': 1,
      'content-available': 1,
    },
    momo: {
      schema: 'momo.push.notification.v2',
      server_id: 'srv-1',
      workspace_id: WS,
      channel_id: channelId,
      message_id: aim.messageId,
      collapse_id: `m:${aim.messageId}`,
      reason: 'mention',
    },
  };
}

let responseSerial = 0;

function tapResponse(payload: unknown) {
  responseSerial += 1;
  return {
    actionIdentifier: Notifications.DEFAULT_ACTION_IDENTIFIER,
    notification: {
      date: T0 + responseSerial,
      request: {
        identifier: `apns-${responseSerial}`,
        content: {title: 'oort', body: '새 알림', data: null},
        trigger: {type: 'push', payload},
      },
    },
  } as unknown as Notifications.NotificationResponse;
}

const notificationsMock = Notifications as unknown as {
  addNotificationResponseReceivedListener: jest.Mock;
  getLastNotificationResponse: jest.Mock;
  clearLastNotificationResponse: jest.Mock;
};

let deliver: ((response: Notifications.NotificationResponse) => void) | null = null;

async function tapWhileRunning(payload: unknown): Promise<void> {
  expect(deliver).not.toBeNull();
  await act(async () => {
    deliver?.(tapResponse(payload));
  });
}

// ---- 셸 ---------------------------------------------------------------------

let queryClient: QueryClient | null = null;

function renderShell() {
  queryClient = new QueryClient({
    defaultOptions: {
      queries: {retry: false, gcTime: 0},
      mutations: {retry: false, gcTime: 0},
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AppShell member={SELF} />
    </QueryClientProvider>,
  );
}

const SETTLE = {timeout: 10_000};
const WIDTH = Dimensions.get('window').width;
/** 낭독에서 빠진 요소까지 찾는다 — 대화가 덮은 홈 목록 행을 누를 때만 쓴다(셸 동작은 같다). */
const HIDDEN = {includeHiddenElements: true} as const;

const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

let releaseMotion: (() => void) | null = null;
let timing: jest.SpyInstance;

beforeEach(async () => {
  installAppClock();
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin(LOGIN_BODY);
  deliver = null;
  notificationsMock.addNotificationResponseReceivedListener.mockImplementation(
    (fn: (response: Notifications.NotificationResponse) => void) => {
      deliver = fn;
      return {remove: jest.fn()};
    },
  );
  notificationsMock.getLastNotificationResponse.mockReset().mockReturnValue(null);
  notificationsMock.clearLastNotificationResponse.mockReset();
  installFetch();
  releaseMotion = await pinReduceMotion(false);
  timing = jest.spyOn(Animated, 'timing');
});

// 먼저 내리고(층의 퇴장 타이머는 언마운트가 거둔다) 남은 가짜 타이머를 비운 뒤 진짜 시계로 돌아간다(`settingsPage.test.tsx` 와 같은 순서).
afterEach(() => {
  cleanup();
  act(() => {
    jest.runOnlyPendingTimers();
  });
  jest.useRealTimers();
  releaseMotion?.();
  releaseMotion = null;
  queryClient?.clear();
  queryClient = null;
  jest.restoreAllMocks();
});

/** 앱 시계를 `ms` 만큼 밀어 그 사이의 타이머를 한 번의 act 안에서 끝낸다. */
const advance = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

/** 판이 지금 그려지는 가로 위치 — 호스트 뷰에 풀려 내려온 숫자다(`layerMotion.test.tsx` 의 `transformOf`). */
function paneX(testID: string): number {
  const style = StyleSheet.flatten(screen.getByTestId(testID, HIDDEN).props.style);
  const parts = Object.assign({}, ...((style.transform ?? []) as object[])) as {translateX?: number};
  return parts.translateX ?? 0;
}

/** 시킨 움직임 중 이 모양(목적지 · 길이)인 것의 수. 판의 들어옴 · 나감은 강한 ease-out 하나다. */
function motions(toValue: number, duration: number): number {
  return timing.mock.calls.filter(
    ([, config]) => config.toValue === toValue && config.duration === duration && config.easing === EASE_OUT,
  ).length;
}

async function openFromHome(channelId: string, title: string) {
  fireEvent.press(screen.getByTestId(`sidebar-row-channel:${channelId}`, HIDDEN));
  await waitFor(() => expect(screen.getByTestId('conversation-title')).toHaveTextContent(title), SETTLE);
}

async function startShell() {
  renderShell();
  await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy(), SETTLE);
}

/** 층이 `ms` 에 정확히 걷힌다: 한 틱 모자라면 아직 서 있고, 마지막 한 틱이 걷는다. */
async function standsUntil(ms: number, testID: string) {
  await advance(ms - 1);
  expect(screen.getByTestId(testID, HIDDEN)).toBeTruthy();
  await advance(1);
  expect(screen.queryByTestId(testID, HIDDEN)).toBeNull();
}

describe('대화 층 — 홈 목록에서 들어오고 ‹ 로 물러난다 (#6150)', () => {
  it('채널: 화면 너비에서 240ms 로 들어오고, ‹ 는 180ms 물러난 뒤에야 대화를 걷는다', async () => {
    await startShell();
    timing.mockClear();
    await openFromHome(GENERAL, 'general');
    expect(paneX('conversation-pane')).toBe(WIDTH);
    await waitFor(() => expect(motions(0, LAYER_PUSH_MS)).toBeGreaterThanOrEqual(1), SETTLE);

    timing.mockClear();
    fireEvent.press(screen.getByTestId('header-back'));
    expect(motions(WIDTH, LAYER_POP_MS)).toBe(1);
    // 물러나는 동안에는 아직 서 있다 — 누른 즉시 사라지지 않는다.
    expect(screen.getByTestId('conversation-pane', HIDDEN)).toBeTruthy();
    await standsUntil(LAYER_POP_MS, 'conversation-pane');
    expect(screen.getByTestId('sidebar-list')).toBeTruthy();
  });

  it('‹ 를 두 번 눌러도 물러남은 한 번이고, 대화는 한 번만 걷힌다', async () => {
    await startShell();
    await openFromHome(GENERAL, 'general');
    timing.mockClear();
    const back = screen.getByTestId('header-back');
    fireEvent.press(back);
    fireEvent.press(back);
    expect(motions(WIDTH, LAYER_POP_MS)).toBe(1);
    await standsUntil(LAYER_POP_MS, 'conversation-pane');
    await advance(LAYER_POP_MS * 3);
    expect(screen.getByTestId('sidebar-list')).toBeTruthy();
    expect(motions(WIDTH, LAYER_POP_MS)).toBe(1);
  });

  it('물러나는 동안 다른 대화를 열면 물러남의 타이머가 그 대화를 닫지 않고, 새 대화가 밀려 들어온다', async () => {
    await startShell();
    await openFromHome(GENERAL, 'general');
    fireEvent.press(screen.getByTestId('header-back'));
    await advance(LAYER_POP_MS / 2);
    timing.mockClear();
    await openFromHome(RANDOM, 'random');
    expect(paneX('conversation-pane')).toBe(WIDTH);
    expect(motions(0, LAYER_PUSH_MS)).toBe(1);
    await advance(LAYER_POP_MS * 3);
    // 물러나던 대화의 타이머가 뒤늦게 `back` 을 불렀다면 여기서 대화가 걷혀 있다.
    expect(screen.getByTestId('conversation-pane', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('conversation-title')).toHaveTextContent('random');
  });

  it('열린 채 다른 대화로 바뀌면(대화 안에서 다른 DM 으로 건너가는 셸 동작) 새 대화가 오른쪽에서 다시 밀려 들어온다', async () => {
    await startShell();
    await openFromHome(GENERAL, 'general');
    await advance(LAYER_PUSH_MS * 2);
    timing.mockClear();
    await openFromHome(RANDOM, 'random');
    expect(paneX('conversation-pane')).toBe(WIDTH);
    expect(motions(0, LAYER_PUSH_MS)).toBe(1);
    // 뒤로는 지금처럼 한 겹이다 — 앞 대화로 돌아가지 않고 홈으로 간다.
    fireEvent.press(screen.getByTestId('header-back'));
    await standsUntil(LAYER_POP_MS, 'conversation-pane');
    expect(screen.getByTestId('sidebar-list')).toBeTruthy();
  });
});

describe('알림 입구는 움직임 없이 선다 (#6150)', () => {
  it('알림을 눌러 들어온 대화는 처음부터 자리에 서고(0ms) 들어오는 움직임이 없다 — ‹ 는 그대로 물러난다', async () => {
    await startShell();
    timing.mockClear();
    await tapWhileRunning(apnsPayload({messageId: PLAIN}));
    await waitFor(() => expect(screen.getByTestId('conversation-title')).toHaveTextContent('general'), SETTLE);
    expect(paneX('conversation-pane')).toBe(0);
    expect(motions(0, LAYER_PUSH_MS)).toBe(0);

    fireEvent.press(screen.getByTestId('header-back'));
    expect(motions(WIDTH, LAYER_POP_MS)).toBe(1);
    await standsUntil(LAYER_POP_MS, 'conversation-pane');
  });

  it('대화가 열린 채 다른 대화의 알림을 눌러도 밀려 들어오지 않는다', async () => {
    await startShell();
    await openFromHome(RANDOM, 'random');
    await advance(LAYER_PUSH_MS * 2);
    timing.mockClear();
    await tapWhileRunning(apnsPayload({messageId: PLAIN}));
    await waitFor(() => expect(screen.getByTestId('conversation-title')).toHaveTextContent('general'), SETTLE);
    expect(paneX('conversation-pane')).toBe(0);
    expect(motions(0, LAYER_PUSH_MS)).toBe(0);
  });

  it('답글 알림이 연 스레드도 처음부터 자리에 선다', async () => {
    await startShell();
    timing.mockClear();
    await tapWhileRunning(apnsPayload({messageId: REPLY, threadRootId: ROOT}));
    await waitFor(() => expect(screen.getByTestId('thread-title', HIDDEN)).toBeTruthy(), SETTLE);
    expect(paneX('edge-swipe-pane')).toBe(0);
    expect(paneX('conversation-pane')).toBe(0);
    expect(motions(0, LAYER_PUSH_MS)).toBe(0);
  });
});

describe('스레드 층 — 대화 위로 밀려 들어오고 ‹ 는 스레드만 닫는다 (#6150)', () => {
  it('「답글」을 누르면 240ms 로 들어오고, 스레드의 ‹ 는 180ms 물러난 뒤 스레드만 걷는다(대화는 남는다)', async () => {
    await startShell();
    await openFromHome(GENERAL, 'general');
    await advance(LAYER_PUSH_MS * 2);
    timing.mockClear();
    fireEvent.press(await screen.findByTestId('thread-rollup', undefined, SETTLE));
    await waitFor(() => expect(screen.getByTestId('thread-title')).toBeTruthy(), SETTLE);
    expect(paneX('edge-swipe-pane')).toBe(WIDTH);
    await waitFor(() => expect(motions(0, LAYER_PUSH_MS)).toBe(1), SETTLE);

    timing.mockClear();
    fireEvent.press(screen.getByLabelText('스레드 닫기'));
    // 물러나는 것은 스레드 판 하나다 — 바깥 대화 층의 닫기를 잘못 받으면 대화 판의 물러남이 시작된다.
    expect(motions(WIDTH, LAYER_POP_MS)).toBe(1);
    expect(screen.getByTestId('thread-title', HIDDEN)).toBeTruthy();
    await advance(LAYER_POP_MS - 1);
    expect(screen.getByTestId('thread-title', HIDDEN)).toBeTruthy();
    await advance(1);
    expect(screen.queryByTestId('thread-title', HIDDEN)).toBeNull();
    await advance(LAYER_POP_MS * 3);
    expect(screen.getByTestId('conversation-pane', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('conversation-title')).toHaveTextContent('general');
    expect(paneX('conversation-pane')).toBe(WIDTH); // 대화 판은 물러나지 않았다(시작 위치 그대로)
  });
});

describe('「동작 줄이기」면 0ms (#6150)', () => {
  it('대화는 처음부터 자리에 서고, ‹ 는 누르는 즉시 걷는다', async () => {
    releaseMotion?.();
    releaseMotion = await pinReduceMotion(true);
    await startShell();
    timing.mockClear();
    await openFromHome(GENERAL, 'general');
    expect(paneX('conversation-pane')).toBe(0);
    expect(motions(0, LAYER_PUSH_MS)).toBe(0);
    fireEvent.press(screen.getByTestId('header-back'));
    await advance(0);
    expect(screen.queryByTestId('conversation-pane', HIDDEN)).toBeNull();
    expect(motions(WIDTH, LAYER_POP_MS)).toBe(0);
  });
});
