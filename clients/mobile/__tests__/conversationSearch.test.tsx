import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Member} from '@momo/core/lib/api';
import {centrifugoChannelName} from '@momo/core/lib/realtimeEvents';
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
// 폰 대화 안 찾기 (#5364 · #6028 → #8126, 확정 시안 4판 A) — 머리가 찾는 칸이 되고, 대화가 찾은 말풍선만 남게 접힌다. 말풍선을 누르면 그 자리에서 앞뒤가
// 펼쳐지고 「4 / 11」 알약으로 넘긴다. 넘기는 규칙(먼 글 읽어 오기 · 이어 찾기 · 자판)은 앞 판 그대로다.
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

interface FakeSubscription {
  __emit: (event: string, ctx: unknown) => void;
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

const centrifugeMock = jest.requireMock('centrifuge') as {
  __clients: {getSubscription: (name: string) => FakeSubscription | null}[];
  __reset: () => void;
};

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

/** 대화(접힌 대화가 아니라)에서 그 속성을 든 줄. */
function timelineIds(mark: 'searchMatch' | 'searchCurrent'): string[] {
  type PropsNode = {props?: Record<string, unknown>};
  const pane = screen.getByTestId('conversation-timeline-pane', {includeHiddenElements: true});
  const ids: string[] = pane
    .findAll((node: PropsNode) => Boolean(node.props?.[mark]) && typeof (node.props?.message as {id?: unknown})?.id === 'string')
    .map((node: PropsNode) => (node.props?.message as {id: string}).id);
  return Array.from(new Set<string>(ids));
}
/** 고리가 선 줄 — 지금 보는 결과 하나. */
const currentIds = () => timelineIds('searchCurrent');

/** 접힌 대화에 보이는 결과, 위에서 아래로. 접힌 대화가 물러나 있으면 비어 있다. */
const foldedIds = (): string[] =>
  screen.queryAllByTestId(/^conversation-search-hit-/).map(node => (node.props.testID as string).replace('conversation-search-hit-', ''));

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
  await waitFor(() => expect(foldedIds().length).toBeGreaterThan(0), {timeout: 5_000});
}

const countText = () => screen.getByTestId('conversation-search-count');
const positionText = (): string =>
  `${screen.getByTestId('conversation-search-position-index').props.children}${screen.getByTestId('conversation-search-position-total').props.children}`;

/** 접힌 대화에서 그 말풍선을 누른다. */
function pick(seq: number): void {
  fireEvent.press(screen.getByTestId(`conversation-search-hit-msg-${seq}`));
}

async function openPanel(kind: 'person' | 'date'): Promise<void> {
  fireEvent.press(screen.getByTestId(`conversation-search-filter-${kind}`));
  await waitFor(() => expect(screen.getByTestId('conversation-search-panel-back')).toBeTruthy());
}

/** 달력에서 하루를 고른다(날짜 알약 → 더 보기 → 시트). */
async function pickDay(day: string): Promise<void> {
  await openPanel('date');
  fireEvent.press(screen.getByTestId('conversation-search-date-more'));
  await waitFor(() => expect(screen.getByTestId('conversation-search-date-sheet')).toBeTruthy());
  fireEvent.press(screen.getByTestId(`conversation-search-date-day-${day}`));
}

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

describe('찾기를 열고 닫기', () => {
  it('돋보기를 누르면 머리가 찾는 칸이 되고 자판 위에 좁히기 알약이 서며, 닫으면 자판을 내리고 입력창이 제자리로 돌아온다 (#6028)', async () => {
    installFetch();
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss');
    await openConversation();

    const end = screen.getByTestId('conversation-header-end');
    expect(within(end).getByTestId('conversation-search')).toBeTruthy();
    expect(StyleSheet.flatten(screen.getByTestId('conversation-composer-stack').props.style)?.display).not.toBe('none');
    const bottomInsetBefore = screen.getByTestId('conversation-layout').props.bottomInset;

    fireEvent.press(screen.getByTestId('conversation-search'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-row')).toBeTruthy());

    expect(screen.getByTestId('conversation-search-input').props.placeholder).toBe('이 채널에서 찾기');
    // 알약 줄은 네이티브 KeyboardPane 안에 서서 자판과 함께 움직인다. 입력창은 마운트된 채 숨는다.
    const dock = screen.getByTestId('composer-dock');
    expect(within(dock).getByTestId('conversation-search-filter-person')).toBeTruthy();
    expect(within(dock).getByTestId('conversation-search-filter-date')).toBeTruthy();
    expect(screen.queryByTestId('conversation-search-nav')).toBeNull();
    const hidden = screen.getByTestId('conversation-composer-stack', {includeHiddenElements: true});
    expect(StyleSheet.flatten(hidden.props.style)?.display).toBe('none');
    // 아직 찾은 것이 없으니 대화가 그대로 보인다.
    expect(screen.getByTestId('timeline-list')).toBeTruthy();
    expect(foldedIds()).toEqual([]);

    dismissSpy.mockClear();
    fireEvent.press(screen.getByTestId('conversation-search-close'));
    await waitFor(() => expect(screen.getByTestId('conversation-menu')).toBeTruthy());
    expect(dismissSpy).toHaveBeenCalled();
    expect(screen.queryByTestId('conversation-search-row')).toBeNull();
    expect(screen.queryByTestId('conversation-search-bar')).toBeNull();
    expect(StyleSheet.flatten(screen.getByTestId('conversation-composer-stack').props.style)?.display).not.toBe('none');
    expect(screen.getByTestId('conversation-layout').props.bottomInset).toBe(bottomInsetBefore);
  });

  it('최근에 찾은 말은 둘까지 알약으로 서고, 누르면 그 말로 찾는다', async () => {
    for (const query of ['오래된 말', '일정', '배포']) rememberSearch(RECENT_SCOPE, query, GENERAL);
    installFetch();
    await openSearch();
    expect(screen.getAllByTestId('conversation-search-recent').map(node => node.props.accessibilityLabel)).toEqual(['다시 찾기: 배포', '다시 찾기: 일정']);
    fireEvent.press(screen.getAllByTestId('conversation-search-recent')[0]);
    await waitFor(() => expect(foldedIds()).toEqual(['msg-102', 'msg-103']), {timeout: 5_000});
    expect(screen.getByTestId('conversation-search-input').props.value).toBe('배포');
    expect(screen.queryByTestId('conversation-search-recent')).toBeNull();
  });
});

describe('접힌 대화와 펼친 대화', () => {
  it('낱말을 치면 찾은 말풍선만 남고, 누르면 그 글이 대화 안에서 펼쳐지며 위아래로 넘긴다', async () => {
    const fetchMock = installFetch();
    await search('배포');

    const searchCalls = fetchMock.mock.calls.map(call => call[0] as string).filter(url => url.includes('/search/messages'));
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]).toContain(`channel=${GENERAL}`);
    expect(searchCalls[0]).toContain(`q=${encodeURIComponent('배포')}`);

    // 접힌 대화: 옛 글이 위, 낱말이 칠해져 있고, 대화는 어디로도 뛰지 않았다.
    expect(foldedIds()).toEqual(['msg-102', 'msg-103']);
    expect(screen.getAllByTestId('message-search-match').map(node => node.props.children)).toEqual(['배포', '배포']);
    expect(countText()).toHaveTextContent('2+');
    expect(countText().props.accessibilityLabel).toBe('검색 결과 2개 이상');
    expect(screen.queryByTestId('timeline-list')).toBeNull();
    expect(screen.queryByTestId('conversation-search-nav')).toBeNull();
    expect(jumpTargetOf()).toBeNull();

    // 말풍선을 누르면 대화가 그 글에서 펼쳐지고 자판이 내려간다.
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss');
    pick(102);
    await waitFor(() => expect(screen.getByTestId('conversation-search-nav')).toBeTruthy());
    expect(jumpTargetOf()).toMatchObject({messageId: 'msg-102', seq: 102});
    expect(dismissSpy).toHaveBeenCalled();
    expect(screen.getByTestId('timeline-list')).toBeTruthy();
    expect(foldedIds()).toEqual([]);
    expect(currentIds()).toEqual(['msg-102']);
    expect(timelineIds('searchMatch').sort()).toEqual(['msg-101', 'msg-102', 'msg-103']);
    expect(positionText()).toBe('2 / 2+');
    expect(screen.queryByTestId('conversation-search-count')).toBeNull();
    expect(screen.queryByTestId('conversation-search-filter-chips')).toBeNull();

    // 불러온 끝에서 위로 — 다음 쪽(cursor-2)을 불러온 뒤 msg-101 로 간다.
    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(currentIds()).toEqual(['msg-101']));
    expect(fetchMock.mock.calls.some(call => (call[0] as string).includes('cursor=cursor-2'))).toBe(true);
    expect(positionText()).toBe('3 / 3');
    expect(screen.getByTestId('conversation-search-older').props.accessibilityState.disabled).toBe(true);

    fireEvent.press(screen.getByTestId('conversation-search-newer'));
    await waitFor(() => expect(positionText()).toBe('2 / 3'));
    fireEvent.press(screen.getByTestId('conversation-search-newer'));
    await waitFor(() => expect(positionText()).toBe('1 / 3'));
    expect(currentIds()).toEqual(['msg-103']);
    expect(screen.getByTestId('conversation-search-newer').props.accessibilityState.disabled).toBe(true);

    // 펼친 채 닫으면 보던 자리에 남고 표시만 걷힌다.
    const token = jumpTargetOf()?.token;
    fireEvent.press(screen.getByTestId('conversation-search-close'));
    await waitFor(() => expect(screen.getByTestId('conversation-menu')).toBeTruthy());
    expect(timelineIds('searchMatch')).toEqual([]);
    expect(jumpTargetOf()?.token).toBe(token);
  });

  it('번호를 누르거나 찾는 칸을 누르면 다시 접힌다', async () => {
    installFetch({hasSecondPage: false});
    await search('배포');
    for (const refold of [
      () => fireEvent.press(screen.getByTestId('conversation-search-position')),
      () => fireEvent(screen.getByTestId('conversation-search-input'), 'focus'),
    ]) {
      pick(102);
      await waitFor(() => expect(positionText()).toBe('2 / 2'));
      refold();
      await waitFor(() => expect(foldedIds()).toEqual(['msg-102', 'msg-103']));
      expect(screen.queryByTestId('conversation-search-nav')).toBeNull();
      expect(countText()).toHaveTextContent('2');
    }
  });

  it('자판의 「찾기」는 가장 새 결과를 펼친다', async () => {
    installFetch();
    await search('배포');
    fireEvent(screen.getByTestId('conversation-search-input'), 'submitEditing');
    await waitFor(() => expect(positionText()).toBe('1 / 2+'));
    expect(currentIds()).toEqual(['msg-103']);
  });

  it('펼쳐 보다 다시 접고 닫으면, 대화가 찾기 전 자리로 돌아간 뒤에 선다', async () => {
    installFetch({hasSecondPage: false});
    await search('배포');
    pick(102);
    await waitFor(() => expect(positionText()).toBe('2 / 2'));
    fireEvent.press(screen.getByTestId('conversation-search-position'));
    await waitFor(() => expect(foldedIds()).toHaveLength(2));
    const token = jumpTargetOf()?.token ?? 0;

    fireEvent.press(screen.getByTestId('conversation-search-close'));
    // 끝을 보고 있었으므로 끝으로 돌아가고, 돌아간 뒤에는 옮겨 갈 곳이 남지 않는다.
    await waitFor(() => expect(screen.getByTestId('timeline-list')).toBeTruthy());
    await waitFor(() => expect(jumpTargetOf()?.token).not.toBe(token));
    expect(jumpTargetOf()?.messageId ?? '').not.toBe('msg-102');
    expect(foldedIds()).toEqual([]);
    expect(screen.getByTestId('conversation-menu')).toBeTruthy();
  });

  it('접힌 동안 온 글은 읽은 것으로 치지 않고, 닫으면 읽음이 나간다', async () => {
    const fetchMock = installFetch({hasSecondPage: false});
    const readUpTo = () =>
      (fetchMock.mock.calls as unknown as [string, RequestInit?][])
        .filter(([url, init]) => url.endsWith(`/channels/${GENERAL}/read-state`) && init?.method === 'PUT')
        .map(([, init]) => (JSON.parse(String(init?.body)) as {last_read_seq: number}).last_read_seq);
    const pass = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
    await search('배포');
    await pass(5_000);
    expect(readUpTo()).not.toContain(104);

    const {__clients: clients} = centrifugeMock;
    act(() => {
      clients[clients.length - 1].getSubscription(centrifugoChannelName(WS, GENERAL))?.__emit('publication', {
        data: {
          type: 'message.new',
          v: 1,
          ts: DAY_NOV_20,
          seq: 104,
          payload: {
            id: 'msg-104',
            channel_id: GENERAL,
            seq: 104,
            hlc_ts: 104,
            hlc_count: 0,
            author_member_id: OTHER_ID,
            type: 'text',
            state: 'sent',
            body: '방금 온 글',
            props: {},
            root_id: null,
            reply_to_id: null,
            run_id: null,
            client_msg_id: null,
            created_at_ms: DAY_NOV_20 + 104_000,
            edited_at_ms: null,
            deleted_at_ms: null,
          },
        },
      });
    });
    await pass(5_000);
    expect(readUpTo()).not.toContain(104);

    fireEvent.press(screen.getByTestId('conversation-search-close'));
    await waitFor(() => expect(readUpTo()).toContain(104), {timeout: 5_000});
  });

  it('접혀 있는 동안 화면 낭독은 접힌 대화만 읽고, 펼치면 대화만 읽는다', async () => {
    installFetch({hasSecondPage: false});
    await search('배포');
    const hidden = (id: string) => screen.getByTestId(id, {includeHiddenElements: true}).props.accessibilityElementsHidden;
    expect([hidden('conversation-timeline-pane'), hidden('conversation-search-pane')]).toEqual([true, false]);
    expect(screen.getByTestId('conversation-search-hit-msg-103').props.accessibilityRole).toBe('button');
    expect(screen.getByTestId('conversation-search-hit-msg-103').props.accessibilityLabel).toContain('김민수의 메시지');
    pick(103);
    await waitFor(() => expect(positionText()).toBe('1 / 2'));
    expect([hidden('conversation-timeline-pane'), hidden('conversation-search-pane')]).toEqual([false, true]);
    expect(screen.getByTestId('conversation-search-position').props.accessibilityLabel).toBe('검색 결과 2개 중 1번째');
  });

  it('두 글자 미만은 칸 안에서 알리고(요청 없음), 결과가 없으면 가운데에 한마디 선다', async () => {
    const fetchMock = installFetch({firstPage: [], hasSecondPage: false});
    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배');
    await waitFor(() => expect(screen.getByTestId('conversation-search-too-short')).toHaveTextContent('2자 이상'));
    expect(fetchMock.mock.calls.some(call => (call[0] as string).includes('/search/messages'))).toBe(false);

    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    await waitFor(() => expect(screen.getByTestId('conversation-search-note-empty')).toBeTruthy(), {timeout: 5_000});
    expect(screen.getByTestId('conversation-search-note-empty')).toHaveTextContent('결과 없음');
    // 건 조건이 없으니 지울 것도 없다.
    expect(screen.queryByTestId('conversation-search-clear-filters')).toBeNull();
  });

  it('찾지 못하면 다시 시도가 서고, 누르면 다시 찾아 결과를 보여 준다', async () => {
    const fetchMock = installFetch({searchStatus: 500});
    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    await waitFor(() => expect(screen.getByTestId('conversation-search-note-error')).toBeTruthy(), {timeout: 5_000});

    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/search/messages')
        ? jsonResponse(200, {hits: [HIT_103]})
        : jsonResponse(200, {messages: LOADED, channels: CHANNELS, members: ROSTER, pins: [], read_states: []}),
    );
    fireEvent.press(screen.getByTestId('conversation-search-retry'));
    await waitFor(() => expect(foldedIds()).toEqual(['msg-103']), {timeout: 5_000});
    expect(screen.queryByTestId('conversation-search-note-error')).toBeNull();
  });

  it('#5383 불러오지 않은 글을 고르면 읽는 줄이 알약 위에 서고, 읽고 착지한 뒤에야 펼쳐진다', async () => {
    const gate = hold();
    installFetch({firstPage: [HIT_OLD], hasSecondPage: false, olderExists: true, olderHold: gate});
    await search('배포');
    expect(foldedIds()).toEqual(['msg-40']);
    pick(40);

    await waitFor(() => expect(screen.getByTestId('jump-seek')).toBeTruthy(), {timeout: 5_000});
    expect(within(screen.getByTestId('composer-dock')).getByTestId('jump-seek-cancel')).toBeTruthy();
    // 착지 전에는 접힌 채다.
    expect(screen.queryByTestId('conversation-search-nav')).toBeNull();
    expect(foldedIds()).toEqual(['msg-40']);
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

  it('옮겨 가다 취소하면 번호와 고리가 앞 결과에 그대로 남는다', async () => {
    const gate = hold();
    installFetch({firstPage: [HIT_103, HIT_OLD], hasSecondPage: false, olderExists: true, olderHold: gate});
    await search('배포');
    pick(103);
    await waitFor(() => expect(positionText()).toBe('1 / 2'));

    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(screen.getByTestId('jump-seek')).toBeTruthy());
    expect(positionText()).toBe('1 / 2');

    fireEvent.press(screen.getByTestId('jump-seek-cancel'));
    await waitFor(() => expect(screen.queryByTestId('jump-seek')).toBeNull());
    await act(async () => {
      gate.release();
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(positionText()).toBe('1 / 2');
    expect(currentIds()).toEqual(['msg-103']);
  });

  it('300줄 경계 밖의 오래된 결과도 주변 창을 불러와 실제 말풍선과 낱말 강조까지 보여 준다', async () => {
    const farHead = [
      message(1000, {body: '1000번째 메시지', createdAtMs: DAY_NOV_20 + 1000}),
      message(1001, {body: '1001번째 메시지', createdAtMs: DAY_NOV_20 + 2000}),
      message(1002, {body: '1002번째 메시지', createdAtMs: DAY_NOV_20 + 3000}),
      message(1003, {body: '1003번 배포 완료', createdAtMs: DAY_NOV_20 + 4000}),
    ];
    installFetch({
      firstPage: [hit(1003, OTHER_ID, DAY_NOV_20 + 4000), hit(500, OTHER_ID, DAY_NOV_18 + 500_000), hit(40, OTHER_ID, DAY_NOV_15 + 40_000)],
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
    pick(1003);
    await waitFor(() => expect(positionText()).toBe('1 / 3'));
    expect(currentIds()).toEqual(['msg-1003']);

    // 위로 → seq 500 (보유 최솟값 1000보다 500줄 앞 — 300줄 경계 밖) → seq 40 (다른 먼 창).
    for (const [seq, position] of [[500, '2 / 3'], [40, '3 / 3']] as const) {
      fireEvent.press(screen.getByTestId('conversation-search-older'));
      await waitFor(() => expect(positionText()).toBe(position), {timeout: 5_000});
      expect(screen.queryByTestId('jump-missed')).toBeNull();
      expect(screen.queryByTestId('jump-seek')).toBeNull();
      await waitFor(() => expect(currentIds()).toEqual([`msg-${seq}`]));
      expect(screen.getByText(new RegExp(`${seq}번 .* 일정 확인`))).toBeTruthy();
      expect(screen.getAllByTestId('message-search-match').map(node => node.props.children)).toEqual(['배포']);
    }

    // 아래로 → seq 500 → seq 1003(라이브 타임라인 복귀).
    for (const [seq, position] of [[500, '2 / 3'], [1003, '1 / 3']] as const) {
      fireEvent.press(screen.getByTestId('conversation-search-newer'));
      await waitFor(() => expect(positionText()).toBe(position), {timeout: 5_000});
      await waitFor(() => expect(currentIds()).toEqual([`msg-${seq}`]));
    }
    expect(screen.getByText(/1003번 .* 완료/)).toBeTruthy();
  });

  it('펼친 대화에서 메시지를 길게 눌러 「인용」을 걸면 찾기가 끝나고 입력창이 돌아온다', async () => {
    installFetch();
    await search('배포');
    pick(103);
    await waitFor(() => expect(positionText()).toBe('1 / 2+'));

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

describe('사람 · 날짜로 좁히기', () => {
  it('사람을 고르면 그 사람이 쓴 결과만 남고, 알약을 다시 누르면 풀린다', async () => {
    installFetch({firstPage: [HIT_103, HIT_102, HIT_101], hasSecondPage: false});
    await search('배포');
    expect(foldedIds()).toEqual(['msg-101', 'msg-102', 'msg-103']);

    await openPanel('person');
    // 상대가 먼저, 나는 끝에.
    expect(screen.getAllByTestId(/^conversation-search-person-(?!.*glass)/).map(node => node.props.accessibilityLabel)).toEqual(['김민수', '나']);
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));

    await waitFor(() => expect(foldedIds()).toEqual(['msg-102']));
    const chip = screen.getByTestId('conversation-search-filter-person');
    expect(chip).toHaveTextContent(/나$/);
    expect(chip.props.accessibilityState).toMatchObject({selected: true});
    expect(screen.getByTestId('conversation-search-token-person').props.accessibilityLabel).toBe('나 지우기');

    fireEvent.press(chip);
    await waitFor(() => expect(foldedIds()).toHaveLength(3));
    expect(screen.queryByTestId('conversation-search-token-person')).toBeNull();
  });

  it('날짜를 고르면 그 날의 결과만 남고, 칸 안의 날짜를 누르면 풀린다', async () => {
    installFetch({firstPage: [HIT_103, HIT_102, HIT_101], hasSecondPage: false});
    await search('배포');
    await pickDay('2026-11-19');
    await waitFor(() => expect(foldedIds()).toEqual(['msg-101']));
    fireEvent.press(screen.getByTestId('conversation-search-token-date'));
    await waitFor(() => expect(foldedIds()).toHaveLength(3));
  });

  it('낱말 없이 날짜만으로 찾아도 불러온 대화에서 바로 접히고 개수가 맞는다', async () => {
    installFetch();
    await openSearch();
    // 2026-11-19 → LOADED 중 100, 101.
    await pickDay('2026-11-19');
    await waitFor(() => expect(foldedIds()).toEqual(['msg-100', 'msg-101']));
    expect(screen.getByTestId('conversation-search-input').props.placeholder).toBe('찾을 말');

    pick(101);
    await waitFor(() => expect(positionText()).toBe('1 / 2'));
    fireEvent.press(screen.getByTestId('conversation-search-older'));
    await waitFor(() => expect(positionText()).toBe('2 / 2'));
    expect(currentIds()).toEqual(['msg-100']);
  });

  const SIX_PAGES = {
    '': {hits: [hit(103, OTHER_ID, DAY_NOV_20 + 103_000)], nextCursor: 'p2'},
    p2: {hits: [hit(101, OTHER_ID, DAY_NOV_19 + 101_000)], nextCursor: 'p3'},
    p3: {hits: [hit(99, OTHER_ID, DAY_NOV_19 + 99_000)], nextCursor: 'p4'},
    p4: {hits: [hit(98, OTHER_ID, DAY_NOV_19 + 98_000)], nextCursor: 'p5'},
    p5: {hits: [hit(97, OTHER_ID, DAY_NOV_19 + 97_000)], nextCursor: 'p6'},
    p6: {hits: [hit(96, OTHER_ID, DAY_NOV_19 + 96_000)], nextCursor: 'p7'},
  };

  it('첫 일치가 일곱 번째 쪽에 있으면 자동 한도 뒤 ‘결과 없음’ 대신 「계속 찾기」를 주고, 이어 찾아 보여 준다', async () => {
    const fetchMock = installFetch({searchPages: {...SIX_PAGES, p7: {hits: [HIT_102]}}});
    await openSearch();
    // 나로 좁히고 '배포' → 1~6쪽엔 김민수 글뿐이고 7쪽에 내 글(HIT_102)이 있다.
    await openPanel('person');
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');

    // 첫 쪽 + 자동 5쪽 = 6쪽 확인 후 커서(p7)가 남아 있으므로 '결과 없음'이 아니라 「계속 찾기」가 선다.
    await waitFor(() => expect(screen.getByTestId('conversation-search-note-continue')).toBeTruthy(), {timeout: 5_000});
    expect(screen.getByTestId('conversation-search-continue')).toHaveTextContent('계속 찾기');
    expect(screen.queryByTestId('conversation-search-note-empty')).toBeNull();
    expect(fetchMock.mock.calls.filter(c => (c[0] as string).includes('/search/messages') && (c[0] as string).includes('q='))).toHaveLength(6);

    fireEvent.press(screen.getByTestId('conversation-search-continue'));
    // 이어 찾는 동안 낱말을 치기 전의 답(나로만 좁힌 줄)이 되살아나지 않고, 대화가 펼쳐졌다 접히지도 않는다.
    expect(foldedIds()).toEqual([]);
    expect(screen.queryByTestId('timeline-list')).toBeNull();
    await waitFor(() => expect(foldedIds()).toEqual(['msg-102']), {timeout: 5_000});
    expect(screen.queryByTestId('conversation-search-continue')).toBeNull();
    pick(102);
    await waitFor(() => expect(positionText()).toBe('1 / 1'));
    expect(currentIds()).toEqual(['msg-102']);
  });

  it('끝까지 확인해 다음 커서가 없을 때만 ‘결과 없음’을 보여 준다', async () => {
    installFetch({searchPages: {...SIX_PAGES, p7: {hits: [hit(95, OTHER_ID, DAY_NOV_19 + 95_000)]}}});
    await openSearch();
    await openPanel('person');
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');

    await waitFor(() => expect(screen.getByTestId('conversation-search-continue')).toBeTruthy(), {timeout: 5_000});
    expect(screen.queryByTestId('conversation-search-note-empty')).toBeNull();
    fireEvent.press(screen.getByTestId('conversation-search-continue'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-note-empty')).toBeTruthy(), {timeout: 5_000});
    expect(screen.getByTestId('conversation-search-note-empty')).toHaveTextContent('결과 없음조건 지우기');
  });

  it('낱말 없이 아직 불러오지 않은 과거 날짜를 고르면 이전 이력을 훑어 찾고, 자동 한도 뒤에도 이어 찾아 펼친다', async () => {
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

    // 5쪽(1300→1100→900→700→500→300)까지 훑어도 11/18이라 아직 못 찾았고 더 옛 이력이 남아 있다.
    await pickDay('2026-11-15');
    await waitFor(() => expect(screen.getByTestId('conversation-search-continue')).toBeTruthy(), {timeout: 5_000});
    expect(screen.queryByTestId('conversation-search-note-empty')).toBeNull();

    // 「계속 찾기」 → 6~7번째 쪽에서 seq 40(11/15)을 찾고, 300줄 경계 밖 주변 창을 불러와 실제 말풍선까지 착지한다.
    fireEvent.press(screen.getByTestId('conversation-search-continue'));
    await waitFor(() => expect(foldedIds()).toEqual(['msg-40']), {timeout: 5_000});
    pick(40);
    await waitFor(() => expect(positionText()).toBe('1 / 1'), {timeout: 5_000});
    expect(currentIds()).toEqual(['msg-40']);
    expect(screen.getByText('11월 15일 회의 메모')).toBeTruthy();
    expect(screen.queryByTestId('jump-missed')).toBeNull();
  });
});

describe('#5364 · #6028 DM 안내문과 로그아웃', () => {
  it('입력 안내문이 DM 과 채널에서 갈리고, 비어 있을 때만 글자로 선다', () => {
    const noop = () => {};
    const view = (isDm: boolean, query = '') => (
      <FixedScheme scheme="dark">
        <ConversationSearchRow
          query={query}
          onChangeQuery={noop}
          onSubmit={noop}
          onClose={noop}
          onWipe={noop}
          isDm={isDm}
          directory={makeDirectory([])}
          onClearPerson={noop}
          onClearDate={noop}
        />
      </FixedScheme>
    );
    const mounted = render(view(true));
    expect(screen.getByTestId('conversation-search-input').props.placeholder).toBe('이 대화에서 찾기');
    expect(screen.getByTestId('conversation-search-suggestion')).toHaveTextContent('이 대화에서 찾기');
    expect(screen.getByTestId('conversation-search-close').props.accessibilityLabel).toBe('검색 닫기');
    mounted.rerender(view(false));
    expect(screen.getByTestId('conversation-search-suggestion')).toHaveTextContent('이 채널에서 찾기');
    mounted.rerender(view(false, '배'));
    expect(screen.queryByTestId('conversation-search-suggestion')).toBeNull();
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
