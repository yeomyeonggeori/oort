import {FIXTURE_LIST, FIXTURE_WORKSPACE_ID} from '@momo/core/features/expressions/fixtures';
import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {createFakeHuddleRuntime} from '../measure/huddleFakeRuntime';
import {__resetBackgroundStoreForTests} from '../src/design/background/store';
import {ThemeProvider} from '../src/design/theme';
import {space} from '../src/design/tokens';
import {CONV} from '../src/features/conversation/convDesign';
import {BAND} from '../src/features/huddle/HuddleBand';
import {huddleBandClearance} from '../src/features/huddle/HuddleHost';
import * as productionRuntime from '../src/features/huddle/productionRuntime';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {pinReduceMotion} from './fixtures/reduceMotion';

// =============================================================================
// 실제 `AppShell` → `HuddleRoot` → `Shell` → `TopBandInsetProvider` → 화면(`SidebarScreen` · `ConversationScreen`)
// 배선이 살아 있는지 잰다(#2768 1단계).
//
// `huddleSurfaces.test.tsx`의 단정은 시험 안에 따로 세운 그릇으로 띠와 스페이서를 잇기 때문에,
// `AppShell.tsx`의 `bandShown` · `bandClearance` 배선이 끊겨도 초록으로 남는다.
// 여기서는 실제 `AppShell`을 그대로 그리고 런타임 자리(`productionHuddleRuntime`)에만 가짜 런타임을 꽂아
// ① 통화 없음 ② 다른 대화 통화 띠 ③ 띠 없이 알림만 설 때 세 경우의 비켜 서기 값을 화면 쪽(`huddle-band-spacer`,
// `timeline-list` 위 여백)에서 직접 잰다.
// =============================================================================

const WS = FIXTURE_WORKSPACE_ID;
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const PEER_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const CH_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const CH_B = 'cccccccc-1111-4111-8111-cccccccccccc';
const HUDDLE_ID = 'hhhhhhhh-1111-4111-8111-hhhhhhhhhhhh';
const BASE = 'https://api.example.com';

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '이도현',
  handle: 'dohyun',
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
    role: 'member',
    displayName: '이름',
    handle: 'handle',
    channelCount: 2,
    channelIds: [CH_A, CH_B],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const ROSTER = [
  rosterMember({id: SELF_ID, displayName: '이도현', handle: 'dohyun', role: 'owner'}),
  rosterMember({id: PEER_ID, displayName: '박서연', handle: 'seoyeon'}),
];

const CHANNELS = [
  {id: CH_A, workspaceId: WS, kind: 'public', name: 'general', muted: false},
  {id: CH_B, workspaceId: WS, kind: 'public', name: 'random', muted: false},
];

const ACTIVE_HUDDLE = {
  id: HUDDLE_ID,
  workspaceId: WS,
  channelId: CH_A,
  startedBy: PEER_ID,
  startedAtMs: Date.now() - 120_000,
  participants: [{memberId: PEER_ID, displayName: '박서연', joinedAtMs: 0}],
};

const JOINED_HUDDLE = {
  ...ACTIVE_HUDDLE,
  participants: [
    ...ACTIVE_HUDDLE.participants,
    {memberId: SELF_ID, displayName: '이도현', joinedAtMs: 1_000},
  ],
};

const CH_A_MESSAGES = [
  {
    id: 'msg-huddle-live',
    seq: 1,
    channelId: CH_A,
    authorMemberId: PEER_ID,
    body: '박서연 님이 허들을 시작했어요',
    hlcTs: 1,
    hlcCount: 0,
    type: 'system',
    state: 'sent',
    createdAtMs: 1_700_000_001_000,
    props: {
      kind: 'huddle',
      v: 1,
      huddle_id: HUDDLE_ID,
      state: 'live',
      started_by: PEER_ID,
      started_at: '2026-12-06T01:00:00Z',
      ended_at: null,
      duration_s: null,
      participant_count: 1,
      participant_ids: [PEER_ID],
    },
  },
];

const CH_B_MESSAGES = [
  {
    id: 'msg-b-1',
    seq: 1,
    channelId: CH_B,
    authorMemberId: PEER_ID,
    body: '다른 대화 첫 줄이에요.',
    hlcTs: 1,
    hlcCount: 0,
    type: 'text',
    state: 'sent',
    createdAtMs: 1_700_000_002_000,
  },
];

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {get: () => null},
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

interface FetchOptions {
  joinResponse?: () => Response;
}

function installFetch(options: FetchOptions = {}): void {
  globalThis.fetch = jest.fn(async (url: string) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/channels')) return jsonResponse(200, {channels: CHANNELS});
    if (pathname.endsWith('/expressions')) return jsonResponse(200, {...FIXTURE_LIST, items: []});
    if (pathname.includes('/reactions')) return jsonResponse(200, {});
    if (/\/inbox(\/|$)/.test(pathname)) {
      return jsonResponse(404, {error: {code: 'not_found', message: 'not found'}});
    }
    if (pathname.includes('/roster')) return jsonResponse(200, {members: ROSTER});
    if (pathname.includes('/read-state')) return jsonResponse(200, {read_states: []});
    if (pathname.includes(`/channels/${CH_A}/huddles/active`)) {
      return jsonResponse(200, {huddle: ACTIVE_HUDDLE});
    }
    if (pathname.includes('/huddles/active')) {
      return jsonResponse(200, {huddle: null});
    }
    if (pathname.endsWith(`/huddles/${HUDDLE_ID}/join`)) {
      return options.joinResponse
        ? options.joinResponse()
        : jsonResponse(200, {
            huddle: JOINED_HUDDLE,
            livekitUrl: 'wss://call.test',
            token: 'token-1',
            expiresAtMs: Date.now() + 600_000,
            ttlSeconds: 600,
          });
    }
    if (pathname.endsWith(`/huddles/${HUDDLE_ID}/leave`)) {
      return jsonResponse(200, {huddle: ACTIVE_HUDDLE, ended: false});
    }
    if (pathname.includes(`/channels/${CH_A}/messages`)) {
      return jsonResponse(200, {messages: CH_A_MESSAGES});
    }
    if (pathname.includes(`/channels/${CH_B}/messages`)) {
      return jsonResponse(200, {messages: CH_B_MESSAGES});
    }
    if (pathname.includes('/approvals')) return jsonResponse(200, {approvals: []});
    return jsonResponse(404, {error: {code: 'not_found', message: 'not found'}});
  }) as unknown as typeof fetch;
}

let queryClient: QueryClient | null = null;

function renderShell() {
  queryClient = new QueryClient({
    defaultOptions: {
      queries: {retry: false, gcTime: 0},
      mutations: {retry: false, gcTime: 0},
    },
  });
  return render(
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <AppShell member={SELF} />
      </QueryClientProvider>
    </ThemeProvider>,
  );
}

function timelineTopPadding(): number {
  return Number(
    StyleSheet.flatten(screen.getByTestId('timeline-list').props.contentContainerStyle).paddingTop,
  );
}

function spacerHeight(): number {
  return Number(StyleSheet.flatten(screen.getByTestId('huddle-band-spacer').props.style).height);
}

const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
let releaseMotion: (() => void) | null = null;

beforeEach(async () => {
  releaseMotion = await pinReduceMotion(true);
  mmkvStore.clear();
  __resetBackgroundStoreForTests();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin(LOGIN_BODY);
});

afterEach(() => {
  cleanup();
  releaseMotion?.();
  releaseMotion = null;
  queryClient?.clear();
  queryClient = null;
  jest.restoreAllMocks();
});

describe('실제 AppShell이 허들 띠 · 알림 비켜 서기 값을 화면에 넘긴다 (#2768)', () => {
  it('① 통화가 없을 때는 비켜 서기 값이 0이다(스페이서 없음 · 대화 목록 추가 여백 0)', async () => {
    const fake = createFakeHuddleRuntime();
    jest.spyOn(productionRuntime, 'productionHuddleRuntime').mockReturnValue(fake.runtime);
    installFetch();

    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

    expect(screen.queryByTestId('huddle-band-host')).toBeNull();
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();

    fireEvent.press(screen.getByTestId(`sidebar-row-channel:${CH_B}`));
    await screen.findByTestId('timeline-list');
    expect(timelineTopPadding()).toBe(CONV.headHeight);
  });

  it('② 다른 대화의 통화 띠가 설 때 셸이 띠 높이 + 위아래 틈만큼 비켜 서기 값을 넘긴다', async () => {
    const fake = createFakeHuddleRuntime();
    jest.spyOn(productionRuntime, 'productionHuddleRuntime').mockReturnValue(fake.runtime);
    installFetch();

    renderShell();
    await waitFor(() => expect(screen.getByTestId(`sidebar-row-channel:${CH_A}`)).toBeTruthy());
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();

    // CH_A 대화 안의 허들 카드에서 참가 → 통화가 CH_A에 열린다
    fireEvent.press(screen.getByTestId(`sidebar-row-channel:${CH_A}`));
    const joinButton = await screen.findByTestId('huddle-record-join');
    fireEvent.press(joinButton);
    await screen.findByTestId('huddle-record-joined');
    // 통화가 열린 그 대화 안에서는 띠가 서지 않는다
    expect(screen.queryByTestId('huddle-band-host')).toBeNull();

    // 홈으로 나오면 다른 대화(CH_A)의 통화 띠가 서고, 셸이 스페이서 높이를 넘긴다
    fireEvent.press(screen.getByTestId('header-back'));
    const bandHost = await screen.findByTestId('huddle-band-host');
    expect(within(bandHost).getByTestId('huddle-band')).toBeTruthy();

    const defaultExpected = space.sm + BAND.height + space.sm;
    expect(defaultExpected).toBe(huddleBandClearance(true, BAND.height));
    expect(spacerHeight()).toBe(defaultExpected);
    expect(spacerHeight()).toBeGreaterThan(0);

    // 띠 그릇의 실측 높이가 바뀌면 셸이 그 값을 화면 비켜 서기에 반영한다
    const measuredBandHeight = BAND.height + 10;
    fireEvent(bandHost, 'layout', {nativeEvent: {layout: {height: measuredBandHeight}}});
    await waitFor(() =>
      expect(spacerHeight()).toBe(huddleBandClearance(true, measuredBandHeight)),
    );

    // 다른 대화(CH_B)를 열어도 대화 목록 위 여백에 같은 비켜 서기 값이 더해진다
    fireEvent.press(screen.getByTestId(`sidebar-row-channel:${CH_B}`));
    await screen.findByTestId('timeline-list');
    expect(timelineTopPadding()).toBe(
      CONV.headHeight + huddleBandClearance(true, measuredBandHeight),
    );

    // 통화를 나가면 띠와 비켜 서기 값이 모두 0으로 돌아온다
    fireEvent.press(screen.getByTestId('huddle-band-leave'));
    await waitFor(() => expect(screen.queryByTestId('huddle-band-host')).toBeNull());
    expect(timelineTopPadding()).toBe(CONV.headHeight);

    fireEvent.press(screen.getByTestId('header-back'));
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();
  });

  it('③ 띠 없이 알림만 설 때(가득 참)도 셸이 알림 높이 + 위아래 틈만큼 비켜 서기 값을 넘기고, 닫으면 0으로 돌아온다', async () => {
    const fake = createFakeHuddleRuntime();
    jest.spyOn(productionRuntime, 'productionHuddleRuntime').mockReturnValue(fake.runtime);
    installFetch({
      joinResponse: () =>
        jsonResponse(409, {error: {code: 'huddle_full', message: 'huddle full'}}),
    });

    renderShell();
    await waitFor(() => expect(screen.getByTestId(`sidebar-row-channel:${CH_A}`)).toBeTruthy());
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();

    // CH_A에서 참가 시도 → 409 huddle_full 실패로 통화는 열리지 않고 알림만 선다
    fireEvent.press(screen.getByTestId(`sidebar-row-channel:${CH_A}`));
    const joinButton = await screen.findByTestId('huddle-record-join');
    fireEvent.press(joinButton);

    const noticeHost = await screen.findByTestId('huddle-band-host');
    expect(within(noticeHost).queryByTestId('huddle-band')).toBeNull();
    expect(within(noticeHost).getByTestId('huddle-notice')).toBeTruthy();
    expect(timelineTopPadding()).toBeGreaterThan(CONV.headHeight);

    // 홈으로 돌아와도 띠 없이 알림만 서 있고, 실측 알림 높이 + 위아래 틈만큼 스페이서가 선다
    fireEvent.press(screen.getByTestId('header-back'));
    const homeNoticeHost = await screen.findByTestId('huddle-band-host');
    expect(within(homeNoticeHost).queryByTestId('huddle-band')).toBeNull();
    expect(within(homeNoticeHost).getByTestId('huddle-notice')).toBeTruthy();

    const noticeHeight = 56;
    fireEvent(homeNoticeHost, 'layout', {nativeEvent: {layout: {height: noticeHeight}}});
    await waitFor(() => expect(spacerHeight()).toBe(huddleBandClearance(true, noticeHeight)));
    expect(spacerHeight()).toBe(space.sm + noticeHeight + space.sm);
    expect(spacerHeight()).toBeGreaterThan(0);

    // 알림을 닫으면 그릇과 스페이서가 모두 걷혀 0으로 돌아온다
    fireEvent.press(screen.getByTestId('huddle-notice-block-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('huddle-band-host')).toBeNull());
    expect(screen.queryByTestId('huddle-band-spacer')).toBeNull();
  });
});
