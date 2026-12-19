import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import React from 'react';
import {Keyboard, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {FixedScheme} from '../src/design/theme';
import {ConversationSearchRow} from '../src/features/conversation/ConversationSearchRow';
import {
  __resetSearchRecentsCache,
  recentsFor,
  recentsScope,
  rememberSearch,
} from '../src/features/search/searchRecents';
import {NON_SECRET_KEYS} from '../src/storage/kv';
import {SessionProvider, useSession} from '../src/session/useSession';
import AppShell from '../src/shell/AppShell';
import {sessionPort} from '../src/storage/secureSession';
import {setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';
import {mmkvStore, resetSession} from './testkit';

// =============================================================================
// 폰 대화 안 검색 (#5364 · #6028) — 위에 검색 칸 + 「취소」, 키보드 위 띠에 「사람으로 찾기」 ·
// 「날짜로 찾기」 · 「1/3」 · ▲▼, 대화 안에서 가장 새 결과로 바로 이동해 낱말을 강조한다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const GENERAL = 'ch-general';
const DESIGN = 'ch-design';
const BASE = 'https://api.example.com';

// 고정 시각: 2026-11-20 12:00:00 현지 시각(달력 테스트가 안정적이도록 정오 기준).
const DAY_NOV_20 = new Date(2026, 10, 20, 12, 0, 0).getTime();
const DAY_NOV_19 = new Date(2026, 10, 19, 12, 0, 0).getTime();
const DAY_NOV_18 = new Date(2026, 10, 18, 12, 0, 0).getTime();
const DAY_NOV_15 = new Date(2026, 10, 15, 12, 0, 0).getTime();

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
  rosterMember({id: SELF_ID, displayName: '한지후', handle: 'jihu'}),
  rosterMember({id: OTHER_ID, displayName: '김민수', handle: 'minsu'}),
];

const CHANNELS = [
  {id: GENERAL, workspaceId: WS, kind: 'public', name: 'general', muted: false, memberIds: [SELF_ID, OTHER_ID]},
  {id: DESIGN, workspaceId: WS, kind: 'public', name: 'design', muted: false, memberIds: [SELF_ID, OTHER_ID]},
];

const RECENT_SCOPE = recentsScope(WS, SELF_ID);
const recentLines = () => recentsFor(RECENT_SCOPE).searches;

function message(seq: number, over: Record<string, unknown> = {}) {
  const isNov19 = seq <= 101;
  const createdAtMs = (isNov19 ? DAY_NOV_19 : DAY_NOV_20) + seq * 1000;
  const authorMemberId = seq === 102 ? SELF_ID : OTHER_ID;
  return {
    id: `msg-${seq}`,
    channelId: GENERAL,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId,
    type: 'text',
    body: seq >= 101 && seq <= 103 ? `${seq}번 배포 일정 확인` : `${seq}번째 메시지`,
    state: 'sent',
    createdAtMs,
    ...over,
  };
}

// 타임라인이 불러 둔 창: 100(김민수·11/19), 101(김민수·11/19·배포), 102(나·11/20·배포), 103(김민수·11/20·배포).
const LOADED = [message(100), message(101), message(102), message(103)];

function hit(seq: number, author: string, createdAtMs: number) {
  return {
    channelId: GENERAL,
    messageId: `msg-${seq}`,
    authorMemberId: author,
    seq,
    createdAtMs,
    snippet: `${seq}번 배포 일정 확인`,
    matchOffset: 5,
  };
}

const HIT_103 = hit(103, OTHER_ID, DAY_NOV_20 + 103_000);
const HIT_102 = hit(102, SELF_ID, DAY_NOV_20 + 102_000);
const HIT_101 = hit(101, OTHER_ID, DAY_NOV_19 + 101_000);
const HIT_OLD = hit(40, OTHER_ID, DAY_NOV_19 + 40_000);

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: {get: () => 'application/json'},
  } as unknown as Response;
}

interface Hold {
  promise: Promise<void>;
  release: () => void;
}

function hold(): Hold {
  let release: () => void = () => undefined;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  return {promise, release};
}

function installFetch(
  options: {
    searchStatus?: number;
    firstPage?: unknown[];
    hasSecondPage?: boolean;
    /** 커서별 검색 응답(undefined 키 = 첫 쪽). 주면 기본 2쪽 모형 대신 이 표를 쓴다. */
    searchPages?: Record<string, {hits: unknown[]; nextCursor?: string}>;
    /** 첫 타임라인 페이지 메시지 목록. 생략하면 기본 LOADED(100..103). */
    headMessages?: ReturnType<typeof message>[];
    /** 첫 타임라인 페이지의 nextBefore. olderExists 가 참이면 headMessages 최소 seq 가 기본값. */
    olderExists?: boolean;
    olderPageRows?: number;
    olderHold?: Hold;
    /** seq → 메시지 생성기. 생략하면 기본 message(seq). */
    makeMessage?: (seq: number) => ReturnType<typeof message>;
    /** 과거 이력의 최소 seq(기본 1). */
    firstSeq?: number;
  } = {},
) {
  const headMessages = options.headMessages ?? LOADED;
  const headOldest = headMessages.reduce((min, m) => Math.min(min, m.seq), headMessages[0]?.seq ?? 100);
  const makeMsg = options.makeMessage ?? ((seq: number) => message(seq));
  const firstSeq = options.firstSeq ?? 1;

  const mock = jest.fn(async (url: string) => {
    if (url.includes('/search/messages')) {
      if (options.searchStatus !== undefined && options.searchStatus >= 400) {
        return jsonResponse(options.searchStatus, {error: 'boom'});
      }
      if (options.searchPages !== undefined) {
        const cursorMatch = /[?&]cursor=([^&]+)/.exec(url);
        const key = cursorMatch === null ? '' : decodeURIComponent(cursorMatch[1]);
        const page = options.searchPages[key] ?? {hits: []};
        return jsonResponse(200, page);
      }
      if (url.includes('cursor=')) return jsonResponse(200, {hits: [HIT_101]});
      const hasSecondPage = options.hasSecondPage ?? true;
      return jsonResponse(200, {
        hits: options.firstPage ?? [HIT_103, HIT_102],
        ...(hasSecondPage ? {nextCursor: 'cursor-2'} : {}),
      });
    }
    if (url.includes('/pins')) return jsonResponse(200, {pins: []});
    if (url.includes('/channels') && !url.includes('/messages')) {
      return jsonResponse(200, {channels: CHANNELS});
    }
    if (url.includes('/roster')) return jsonResponse(200, {members: ROSTER});
    if (url.includes('/read-state')) return jsonResponse(200, {read_states: []});
    if (url.includes('/work-sessions')) return jsonResponse(200, {workSessions: []});
    if (url.includes('/work-hosts')) return jsonResponse(200, {workHosts: []});
    if (url.includes('/messages')) {
      const before = /[?&]before=(\d+)/.exec(url);
      if (before === null) {
        return jsonResponse(
          200,
          options.olderExists === true
            ? {messages: headMessages, nextBefore: headOldest}
            : {messages: headMessages},
        );
      }
      if (options.olderHold !== undefined) await options.olderHold.promise;
      const asked = /[?&]limit=(\d+)/.exec(url);
      const rows = Math.min(asked === null ? 50 : Number(asked[1]), 200, options.olderPageRows ?? 200);
      const cursor = Number(before[1]);
      if (cursor <= firstSeq) return jsonResponse(200, {messages: []});
      const lowest = Math.max(firstSeq, cursor - rows);
      const page = [];
      for (let seq = cursor - 1; seq >= lowest; seq -= 1) page.push(makeMsg(seq));
      return jsonResponse(
        200,
        page.length === 0
          ? {messages: []}
          : lowest <= firstSeq
            ? {messages: page}
            : {messages: page, nextBefore: lowest},
      );
    }
    if (url.includes('/reactions')) return jsonResponse(200, {});
    if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
    throw new Error(`unrouted request: ${url}`);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

const centrifugeMock = jest.requireMock('centrifuge') as {__reset: () => void};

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

function jumpTargetOf(): {messageId: string; seq: number | null; token: number} | null {
  const nodes = screen.UNSAFE_root.findAll(
    (node: {props?: Record<string, unknown>}) => node.props?.jumpTarget !== undefined,
  );
  const found = nodes[0]?.props?.jumpTarget;
  return (found as {messageId: string; seq: number | null; token: number}) ?? null;
}

function highlightedIds(): string[] {
  type PropsNode = {props?: Record<string, unknown>};
  const ids: string[] = screen.UNSAFE_root
    .findAll(
      (node: PropsNode) =>
        typeof node.props?.searchMatch === 'string' &&
        typeof (node.props?.message as {id?: unknown})?.id === 'string',
    )
    .map((node: PropsNode) => (node.props?.message as {id: string}).id);
  return Array.from(new Set<string>(ids));
}

async function openConversation(): Promise<void> {
  renderShell();
  await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
  fireEvent.press(screen.getByTestId(`sidebar-row-channel:${GENERAL}`));
  await waitFor(() => expect(screen.getByTestId('conversation-title')).toBeTruthy());
  await waitFor(() => expect(screen.getByTestId('conversation-search')).toBeTruthy());
}

async function openSearch(): Promise<void> {
  await openConversation();
  fireEvent.press(screen.getByTestId('conversation-search'));
  await waitFor(() => expect(screen.getByTestId('conversation-search-row')).toBeTruthy());
}

async function search(text = '배포'): Promise<void> {
  await openSearch();
  fireEvent.changeText(screen.getByTestId('conversation-search-input'), text);
  await waitFor(() => expect(screen.getByTestId('conversation-search-position-text')).toBeTruthy(), {
    timeout: 5_000,
  });
}

const positionText = () => screen.getByTestId('conversation-search-position-text').props.children as string;

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

beforeEach(() => {
  installAppClock();
  jest.setSystemTime(DAY_NOV_20);
  resetSession();
  __resetSearchRecentsCache();
  setServerBase(BASE);
  centrifugeMock.__reset();
  sessionPort.applyLogin(LOGIN_BODY);
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('#6028 대화 안 검색 — 진입과 키보드/입력창 복귀', () => {
  it('돋보기를 누르면 위에 검색 칸과 「취소」, 아래 도크에 키보드 위 띠가 서고, 「취소」를 누르면 키보드를 내리고 입력창이 제자리로 돌아온다', async () => {
    installFetch();
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss');
    await openConversation();

    const end = screen.getByTestId('conversation-header-end');
    expect(within(end).getByTestId('conversation-search')).toBeTruthy();
    expect(within(end).getByTestId('conversation-menu')).toBeTruthy();
    expect(StyleSheet.flatten(screen.getByTestId('conversation-composer-stack').props.style)?.display).not.toBe('none');

    const bottomInsetBefore = screen.getByTestId('conversation-layout').props.bottomInset;

    fireEvent.press(screen.getByTestId('conversation-search'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-row')).toBeTruthy());

    // 위: 검색 칸과 「취소」, 바로 아래 사람 → 날짜 칩 2개(#7515).
    expect(screen.getByTestId('conversation-search-close')).toHaveTextContent('취소');
    expect(screen.getByTestId('conversation-search-input').props.placeholder).toBe('이 채널에서 찾기');
    const chips = screen.getByTestId('conversation-search-filter-chips');
    expect(within(chips).getByTestId('conversation-search-filter-person')).toBeTruthy();
    expect(within(chips).getByTestId('conversation-search-filter-date')).toBeTruthy();
    // 아래: 네이티브 KeyboardPane 안의 composer-dock 에 이동 막대(▲▼)가 서고, 컴포저는 마운트된 채 숨는다.
    const dock = screen.getByTestId('composer-dock');
    expect(within(dock).getByTestId('conversation-search-bar')).toBeTruthy();
    expect(within(dock).getByTestId('conversation-search-older')).toBeTruthy();
    expect(within(dock).getByTestId('conversation-search-newer')).toBeTruthy();
    const hidden = screen.getByTestId('conversation-composer-stack', {includeHiddenElements: true});
    expect(StyleSheet.flatten(hidden.props.style)?.display).toBe('none');
    // 별도 결과 목록 면이 대화를 덮지 않는다.
    expect(screen.queryByTestId('conversation-search-panel')).toBeNull();
    expect(screen.getByTestId('conversation-layout-wrap').props.accessibilityElementsHidden).toBe(false);

    // 「취소」로 닫으면 키보드를 명시적으로 내리고 컴포저와 레이아웃 인셋이 제자리로 돌아온다.
    dismissSpy.mockClear();
    fireEvent.press(screen.getByTestId('conversation-search-close'));
    await waitFor(() => expect(screen.getByTestId('conversation-menu')).toBeTruthy());
    expect(dismissSpy).toHaveBeenCalled();
    expect(screen.queryByTestId('conversation-search-row')).toBeNull();
    expect(screen.queryByTestId('conversation-search-bar')).toBeNull();
    expect(StyleSheet.flatten(screen.getByTestId('conversation-composer-stack').props.style)?.display).not.toBe('none');
    expect(screen.getByTestId('conversation-layout').props.bottomInset).toBe(bottomInsetBefore);
  });
});

describe('#6028 대화 안 검색 — 자동 이동 · 강조 · ▲▼ · 개수', () => {
  it('낱말을 치면 가장 새 결과로 바로 이동해 말풍선 안 낱말을 강조하고, ▲▼로 앞뒤 결과를 오가며 개수가 맞는다', async () => {
    const fetchMock = installFetch();
    await search('배포');

    const searchCalls = fetchMock.mock.calls.map(call => call[0] as string).filter(url => url.includes('/search/messages'));
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]).toContain(`channel=${GENERAL}`);
    expect(searchCalls[0]).toContain(`q=${encodeURIComponent('배포')}`);

    // 가장 새 결과(msg-103)로 자동 점프 + 강조 + 1 / 2+.
    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-103'));
    expect(jumpTargetOf()?.seq).toBe(103);
    await waitFor(() => expect(highlightedIds()).toEqual(['msg-103']));
    expect(screen.getAllByTestId('message-search-match').map(node => node.props.children)).toEqual(['배포']);
    expect(positionText()).toBe('1 / 2+');
    expect(screen.getByTestId('conversation-search-newer').props.accessibilityState.disabled).toBe(true);

    // ▲ — 더 오래된 결과(msg-102)로 이동, 강조 따라감, 2 / 2+.
    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-102'));
    await waitFor(() => expect(highlightedIds()).toEqual(['msg-102']));
    expect(positionText()).toBe('2 / 2+');

    // 불러온 끝에서 ▲ — 다음 쪽(cursor-2)을 불러온 뒤 msg-101로 이동, 정확한 수 3 / 3.
    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-101'));
    expect(
      fetchMock.mock.calls.some(
        call => (call[0] as string).includes('/search/messages') && (call[0] as string).includes('cursor=cursor-2'),
      ),
    ).toBe(true);
    expect(positionText()).toBe('3 / 3');
    expect(screen.getByTestId('conversation-search-older').props.accessibilityState.disabled).toBe(true);

    // ▼ — 더 최근 결과(msg-102)로 돌아감, 2 / 3.
    fireEvent.press(screen.getByTestId('conversation-search-newer'));
    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-102'));
    expect(positionText()).toBe('2 / 3');

    // 닫으면 강조가 걷힌다.
    fireEvent.press(screen.getByTestId('conversation-search-close'));
    await waitFor(() => expect(screen.getByTestId('conversation-menu')).toBeTruthy());
    expect(highlightedIds()).toEqual([]);
  });

  it('상태 셋: 두 글자 미만은 안내(요청 없음), 결과 없음은 띠에 알리고, 오류는 다시 시도를 준다', async () => {
    const fetchMock = installFetch({firstPage: [], hasSecondPage: false});
    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배');
    await waitFor(() => expect(screen.getByTestId('conversation-search-too-short-inline')).toBeTruthy());
    expect(fetchMock.mock.calls.some(call => (call[0] as string).includes('/search/messages'))).toBe(false);

    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    await waitFor(() => expect(screen.getByTestId('conversation-search-empty-inline')).toBeTruthy(), {timeout: 5_000});
    expect(screen.getByTestId('conversation-search-empty-inline')).toHaveTextContent('결과 없음');
  });

  it('검색이 실패하면 띠에 다시 시도가 서고, 누르면 다시 찾아 결과를 보여 준다', async () => {
    const fetchMock = installFetch({searchStatus: 500});
    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    await waitFor(() => expect(screen.getByTestId('conversation-search-retry')).toBeTruthy(), {timeout: 5_000});

    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/search/messages')
        ? jsonResponse(200, {hits: [HIT_103]})
        : jsonResponse(200, {messages: LOADED, channels: CHANNELS, members: ROSTER, pins: [], read_states: []}),
    );
    fireEvent.press(screen.getByTestId('conversation-search-retry'));
    await waitFor(() => expect(positionText()).toBe('1 / 1'), {timeout: 5_000});
  });

  it('#5383 범위 밖 결과로 이동할 때 읽는 줄이 막대 위에 서고, 읽고 착지한 뒤에야 번호를 확정한다', async () => {
    const gate = hold();
    installFetch({firstPage: [HIT_OLD], hasSecondPage: false, olderExists: true, olderHold: gate});
    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');

    await waitFor(() => expect(screen.getByTestId('jump-seek')).toBeTruthy(), {timeout: 5_000});
    expect(within(screen.getByTestId('composer-dock')).getByTestId('jump-seek-cancel')).toBeTruthy();
    // 착지 전에는 1/1로 확정 표시하지 않는다.
    expect(screen.queryByTestId('conversation-search-position-text')).toBeNull();
    const tokenWhileReading = jumpTargetOf()?.token ?? 0;

    await act(async () => {
      gate.release();
      await jest.advanceTimersByTimeAsync(0);
    });

    await waitFor(() => expect(jumpTargetOf()?.token ?? 0).toBeGreaterThan(tokenWhileReading));
    expect(jumpTargetOf()?.messageId).toBe('msg-40');
    await waitFor(() => expect(positionText()).toBe('1 / 1'));
    expect(screen.queryByTestId('jump-seek')).toBeNull();
  });

  it('이동 중 취소하면 선택 번호와 강조가 이전 결과에 그대로 남는다', async () => {
    const gate = hold();
    installFetch({
      firstPage: [HIT_103, HIT_OLD],
      hasSecondPage: false,
      olderExists: true,
      olderHold: gate,
    });
    await search('배포');
    await waitFor(() => expect(positionText()).toBe('1 / 2'));
    await waitFor(() => expect(highlightedIds()).toEqual(['msg-103']));

    // ▲로 범위 밖 결과(msg-40) 이동 시작 — 아직 착지 전이라 1 / 2 유지.
    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(screen.getByTestId('jump-seek')).toBeTruthy());
    expect(positionText()).toBe('1 / 2');

    // 읽기를 취소하면 번호가 2 / 2로 바뀌지 않고 1 / 2과 기존 강조를 유지한다.
    fireEvent.press(screen.getByTestId('jump-seek-cancel'));
    await waitFor(() => expect(screen.queryByTestId('jump-seek')).toBeNull());
    await act(async () => {
      gate.release();
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(positionText()).toBe('1 / 2');
    expect(highlightedIds()).toEqual(['msg-103']);
  });

  it('300줄 경계 밖의 오래된 검색 결과도 주변 창을 불러와 실제 말풍선과 낱말 강조까지 보여 준다', async () => {
    const farHead = [
      message(1000, {body: '1000번째 메시지', createdAtMs: DAY_NOV_20 + 1000}),
      message(1001, {body: '1001번째 메시지', createdAtMs: DAY_NOV_20 + 2000}),
      message(1002, {body: '1002번째 메시지', createdAtMs: DAY_NOV_20 + 3000}),
      message(1003, {body: '1003번 배포 완료', createdAtMs: DAY_NOV_20 + 4000}),
    ];
    const farHit40 = hit(40, OTHER_ID, DAY_NOV_15 + 40_000);
    const farHit500 = hit(500, OTHER_ID, DAY_NOV_18 + 500_000);
    const headHit1003 = hit(1003, OTHER_ID, DAY_NOV_20 + 4000);

    installFetch({
      firstPage: [headHit1003, farHit500, farHit40],
      hasSecondPage: false,
      headMessages: farHead,
      olderExists: true,
      makeMessage: seq =>
        message(seq, {
          body: seq === 40 || seq === 500 ? `${seq}번 배포 일정 확인` : `${seq}번째 메시지`,
          createdAtMs: seq <= 100 ? DAY_NOV_15 + seq * 1000 : DAY_NOV_18 + seq * 1000,
        }),
    });

    await search('배포');
    await waitFor(() => expect(positionText()).toBe('1 / 3'));
    expect(highlightedIds()).toEqual(['msg-1003']);

    // ▲ → seq 500 (보유 최솟값 1000보다 500줄 앞 — 300줄 경계 밖).
    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(positionText()).toBe('2 / 3'), {timeout: 5_000});
    expect(screen.queryByTestId('jump-missed')).toBeNull();
    expect(screen.queryByTestId('jump-seek')).toBeNull();
    await waitFor(() => expect(highlightedIds()).toEqual(['msg-500']));
    expect(screen.getByText(/500번 .* 일정 확인/)).toBeTruthy();
    expect(screen.getAllByTestId('message-search-match').map(node => node.props.children)).toEqual(['배포']);

    // ▲ → seq 40 (보유 최솟값 1000보다 960줄 앞 — 300줄 경계 밖, 주변 창에서 다른 먼 창으로 이동).
    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(positionText()).toBe('3 / 3'), {timeout: 5_000});
    expect(screen.queryByTestId('jump-missed')).toBeNull();
    await waitFor(() => expect(highlightedIds()).toEqual(['msg-40']));
    expect(screen.getByText(/40번 .* 일정 확인/)).toBeTruthy();
    expect(screen.getAllByTestId('message-search-match').map(node => node.props.children)).toEqual(['배포']);

    // ▼ → seq 500 → ▼ → seq 1003(라이브 타임라인 복귀).
    fireEvent.press(screen.getByTestId('conversation-search-newer'));
    await waitFor(() => expect(positionText()).toBe('2 / 3'), {timeout: 5_000});
    await waitFor(() => expect(highlightedIds()).toEqual(['msg-500']));

    fireEvent.press(screen.getByTestId('conversation-search-newer'));
    await waitFor(() => expect(positionText()).toBe('1 / 3'), {timeout: 5_000});
    await waitFor(() => expect(highlightedIds()).toEqual(['msg-1003']));
    expect(screen.getByText(/1003번 .* 완료/)).toBeTruthy();
  });

  it('검색 중 메시지를 길게 눌러 「인용」을 걸면 검색이 끝나고 컴포저가 돌아온다', async () => {
    installFetch();
    await search('배포');
    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-103'));

    const point = {nativeEvent: {pageX: 100, pageY: 200, locationX: 100, locationY: 200}};
    fireEvent(screen.getAllByTestId('message-row')[0], 'touchStart', point);
    fireEvent(screen.getAllByTestId('message-press')[0], 'longPress');
    await waitFor(() => expect(screen.getByTestId('message-action-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId('sheet-quote'));
    await waitFor(() => expect(screen.queryByTestId('conversation-search-row')).toBeNull());
    expect(screen.queryByTestId('conversation-search-bar')).toBeNull();
    expect(StyleSheet.flatten(screen.getByTestId('conversation-composer-stack').props.style)?.display).not.toBe('none');
  });
});

describe('#6028 대화 안 검색 — 사람 · 날짜로 좁히기', () => {
  it('사람으로 좁히면 그 사람이 쓴 결과만 남고 가장 새 결과로 이동하며 칩을 누르면 풀린다', async () => {
    installFetch({firstPage: [HIT_103, HIT_102, HIT_101], hasSecondPage: false});
    await search('배포');
    expect(positionText()).toBe('1 / 3');
    expect(jumpTargetOf()?.messageId).toBe('msg-103');

    // 사람으로 찾기 시트 열기 → 나(SELF_ID) 고르기.
    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));

    await waitFor(() => expect(screen.getByTestId('conversation-search-chip-person')).toBeTruthy());
    expect(screen.getByTestId('conversation-search-chip-person')).toHaveTextContent('나');
    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-102'));
    expect(positionText()).toBe('1 / 1');

    // 사람 칩의 ×를 눌러 해제하면 다시 3건으로 돌아온다.
    fireEvent.press(screen.getByTestId('conversation-search-chip-person-clear'));
    await waitFor(() => expect(positionText()).toBe('1 / 3'));
    expect(screen.queryByTestId('conversation-search-chip-person')).toBeNull();
  });

  it('날짜로 좁히면 그 날의 결과만 남고 가장 새 결과로 이동한다', async () => {
    installFetch({firstPage: [HIT_103, HIT_102, HIT_101], hasSecondPage: false});
    await search('배포');
    expect(positionText()).toBe('1 / 3');

    // 날짜로 찾기 시트 열기 → 2026-11-19 선택(HIT_101 한 건).
    fireEvent.press(screen.getByTestId('conversation-search-filter-date'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-date-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId('conversation-search-date-day-2026-11-19'));

    await waitFor(() => expect(screen.getByTestId('conversation-search-chip-date')).toBeTruthy());
    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-101'));
    expect(positionText()).toBe('1 / 1');
  });

  it('낱말 없이 사람 · 날짜만으로 찾아도 불러온 대화에서 바로 이동하고 개수가 맞는다', async () => {
    installFetch();
    await openSearch();

    // 낱말 없이 2026-11-19 선택 → LOADED 중 101, 100 두 건(최신 순 101 → 100).
    fireEvent.press(screen.getByTestId('conversation-search-filter-date'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-date-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId('conversation-search-date-day-2026-11-19'));

    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-101'));
    expect(positionText()).toBe('1 / 2');

    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(jumpTargetOf()?.messageId).toBe('msg-100'));
    expect(positionText()).toBe('2 / 2');
  });

  it('첫 일치가 일곱 번째 쪽에 있으면 자동 한도 뒤 ‘결과 없음’ 대신 「계속 찾기」를 주고, 이어 찾아 착지한다', async () => {
    const fetchMock = installFetch({
      searchPages: {
        '': {hits: [hit(103, OTHER_ID, DAY_NOV_20 + 103_000)], nextCursor: 'p2'},
        p2: {hits: [hit(101, OTHER_ID, DAY_NOV_19 + 101_000)], nextCursor: 'p3'},
        p3: {hits: [hit(99, OTHER_ID, DAY_NOV_19 + 99_000)], nextCursor: 'p4'},
        p4: {hits: [hit(98, OTHER_ID, DAY_NOV_19 + 98_000)], nextCursor: 'p5'},
        p5: {hits: [hit(97, OTHER_ID, DAY_NOV_19 + 97_000)], nextCursor: 'p6'},
        p6: {hits: [hit(96, OTHER_ID, DAY_NOV_19 + 96_000)], nextCursor: 'p7'},
        p7: {hits: [HIT_102]},
      },
    });
    await openSearch();
    // 사람(나 = SELF_ID) 필터를 먼저 걸고 '배포' 검색 → 1~6쪽엔 김민수 글뿐이고 7쪽에 내 글(HIT_102)이 있다.
    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');

    // 첫 쪽 + 자동 5쪽 = 6쪽 확인 후 커서(p7)가 남아 있으므로 '결과 없음'이 아니라 「계속 찾기」가 선다.
    await waitFor(() => expect(screen.getByTestId('conversation-search-continue')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(screen.getByTestId('conversation-search-continue')).toHaveTextContent('계속 찾기');
    expect(screen.queryByTestId('conversation-search-empty-inline')).toBeNull();
    expect(screen.getByTestId('conversation-search-older').props.accessibilityState.disabled).toBe(false);
    const searchCallsBeforeContinue = fetchMock.mock.calls.filter(c =>
      (c[0] as string).includes('/search/messages'),
    );
    expect(searchCallsBeforeContinue).toHaveLength(6);

    // 「계속 찾기」를 누르면 7번째 쪽(p7)을 읽어 HIT_102에 착지하고 1/1과 강조를 표시한다.
    fireEvent.press(screen.getByTestId('conversation-search-continue'));
    await waitFor(() => expect(positionText()).toBe('1 / 1'), {timeout: 5_000});
    expect(jumpTargetOf()?.messageId).toBe('msg-102');
    await waitFor(() => expect(highlightedIds()).toEqual(['msg-102']));
    expect(screen.queryByTestId('conversation-search-continue')).toBeNull();
  });

  it('끝까지 확인해 다음 커서가 없을 때만 ‘결과 없음’을 보여 준다', async () => {
    installFetch({
      searchPages: {
        '': {hits: [hit(103, OTHER_ID, DAY_NOV_20 + 103_000)], nextCursor: 'p2'},
        p2: {hits: [hit(101, OTHER_ID, DAY_NOV_19 + 101_000)], nextCursor: 'p3'},
        p3: {hits: [hit(99, OTHER_ID, DAY_NOV_19 + 99_000)], nextCursor: 'p4'},
        p4: {hits: [hit(98, OTHER_ID, DAY_NOV_19 + 98_000)], nextCursor: 'p5'},
        p5: {hits: [hit(97, OTHER_ID, DAY_NOV_19 + 97_000)], nextCursor: 'p6'},
        p6: {hits: [hit(96, OTHER_ID, DAY_NOV_19 + 96_000)], nextCursor: 'p7'},
        p7: {hits: [hit(95, OTHER_ID, DAY_NOV_19 + 95_000)]},
      },
    });
    await openSearch();
    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');

    await waitFor(() => expect(screen.getByTestId('conversation-search-continue')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(screen.queryByTestId('conversation-search-empty-inline')).toBeNull();

    fireEvent.press(screen.getByTestId('conversation-search-continue'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-empty-inline')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(screen.getByTestId('conversation-search-empty-inline')).toHaveTextContent('결과 없음');
    expect(screen.getByTestId('conversation-search-older').props.accessibilityState.disabled).toBe(true);
  });

  it('낱말 없이 아직 불러오지 않은 과거 날짜를 고르면 이전 이력을 훑어 찾고, 자동 한도 뒤에도 이어 찾아 착지한다', async () => {
    // 라이브 머리는 1300..1303(11/20). 11/15 글은 6번째 이전 쪽(seq 40, 300줄 경계 밖)에 있다.
    const head = [
      message(1300, {body: '1300번째 메시지', createdAtMs: DAY_NOV_20 + 1000}),
      message(1301, {body: '1301번째 메시지', createdAtMs: DAY_NOV_20 + 2000}),
      message(1302, {body: '1302번째 메시지', createdAtMs: DAY_NOV_20 + 3000}),
      message(1303, {body: '1303번째 메시지', createdAtMs: DAY_NOV_20 + 4000}),
    ];
    installFetch({
      headMessages: head,
      olderExists: true,
      makeMessage: seq =>
        message(seq, {
          body: seq === 40 ? '11월 15일 회의 메모' : `${seq}번째 메시지`,
          createdAtMs: seq === 40 ? DAY_NOV_15 + 40_000 : DAY_NOV_18 + seq * 1000,
        }),
    });
    await openSearch();

    // 낱말 없이 2026-11-15 선택 → 5쪽(1300→1100→900→700→500→300)까지 훑어도 11/18이라 아직 못 찾았고 더 옛 이력이 남아 있다.
    fireEvent.press(screen.getByTestId('conversation-search-filter-date'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-date-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId('conversation-search-date-day-2026-11-15'));

    // 자동 5쪽 뒤에도 끝까지 확인하지 않았으므로 '결과 없음'이 아니라 「계속 찾기」가 선다.
    await waitFor(() => expect(screen.getByTestId('conversation-search-continue')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(screen.queryByTestId('conversation-search-empty-inline')).toBeNull();

    // 「계속 찾기」 → 6~7번째 쪽에서 seq 40(11/15)을 찾고, 300줄 경계 밖 주변 창을 불러와 실제 말풍선까지 착지한다.
    fireEvent.press(screen.getByTestId('conversation-search-continue'));
    await waitFor(() => expect(positionText()).toBe('1 / 1'), {timeout: 5_000});
    expect(jumpTargetOf()?.messageId).toBe('msg-40');
    expect(screen.getByText('11월 15일 회의 메모')).toBeTruthy();
    expect(screen.queryByTestId('jump-missed')).toBeNull();
  });
});

describe('#5364 · #6028 DM 안내문과 로그아웃', () => {
  it('입력 안내문이 DM 과 채널에서 갈리고 「취소」 단추가 선다', () => {
    const noop = () => {};
    const view = (isDm: boolean) => (
      <FixedScheme scheme="dark">
        <ConversationSearchRow query="" onChangeQuery={noop} onSubmit={noop} onClose={noop} isDm={isDm} />
      </FixedScheme>
    );
    const mounted = render(view(true));
    expect(screen.getByTestId('conversation-search-input').props.placeholder).toBe('이 대화에서 찾기');
    expect(screen.getByTestId('conversation-search-close')).toHaveTextContent('취소');
    mounted.rerender(view(false));
    expect(screen.getByTestId('conversation-search-input').props.placeholder).toBe('이 채널에서 찾기');
  });

  it('로그아웃하면 이 기기에 남은 최근 검색이 지워진다', () => {
    rememberSearch(RECENT_SCOPE, '배포', GENERAL);
    rememberSearch(RECENT_SCOPE, '루나');
    expect(recentLines()).toHaveLength(2);
    mmkvStore.set(NON_SECRET_KEYS.conversationSearchRecent, JSON.stringify({'other-ws:ch': ['비밀']}));

    let signOut: (() => void) | null = null;
    function Probe(): React.JSX.Element | null {
      signOut = useSession().signOut;
      return null;
    }
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}});
    render(
      <QueryClientProvider client={client}>
        <SessionProvider member={SELF}>
          <Probe />
        </SessionProvider>
      </QueryClientProvider>,
    );
    if (signOut === null) throw new Error('signOut 을 잡지 못했다');
    (signOut as () => void)();

    expect(recentLines()).toEqual([]);
    expect(mmkvStore.has(NON_SECRET_KEYS.searchRecents)).toBe(false);
    expect(mmkvStore.has(NON_SECRET_KEYS.conversationSearchRecent)).toBe(false);
  });
});
