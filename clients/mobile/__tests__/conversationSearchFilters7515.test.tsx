import {createLocaleService, resolveLocaleContext, supportedLocales} from '@momo/core/i18n';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Member, RosterMember} from '@momo/core/lib/api';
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
import * as RN from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {FixedScheme} from '../src/design/theme';
import {ConversationSearchBar, ConversationSearchNotePill, type ConversationSearchBarProps} from '../src/features/conversation/ConversationSearchBar';
import {ConversationSearchDateSheet} from '../src/features/conversation/ConversationSearchFilterSheets';
import {ConversationSearchRow} from '../src/features/conversation/ConversationSearchRow';
import {__resetSearchRecentsCache} from '../src/features/search/searchRecents';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import AppShell from '../src/shell/AppShell';
import {sessionPort} from '../src/storage/secureSession';
import {setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';
import {resetSession} from './testkit';

// =============================================================================
// #7515 (IFS-5) → #8126 폰 대화 안 찾기 — 사람 · 날짜 좁히기와 정확한 건수.
//
// AC1: 자판 위 알약 2개(사람 → 날짜 순), 사람 알약에는 나를 포함한 이 대화 멤버만(대화 밖 0명)
// AC2: 오늘·어제·지난 7일·지난 30일 4개와 달력(하루·기간), 계약 시간대와 양끝 경계 범위 밖 결과 0건
// AC3: 조건 없음·사람만·날짜만·둘 다 4가지에서 개수 = 서버 totalCount, 늦은 이전 응답 덮어쓰기 0건
// AC4: 켜진 알약 한 번은 조건 1개만 해제, 0건이면 ‘결과 없음’, ‘조건 지우기’ 1회로 두 조건만 풀고 검색어 유지
// AC6: 7개 언어 사전, 영어 화면 한글 0글자, AX5 가장 큰 글자에서도 조작이 모두 선다
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const OUTSIDER_ID = 'cccccccc-1111-4111-8111-cccccccccccc';
const GENERAL = 'ch-general';
const BASE = 'https://api.example.com';

const DAY_NOV_20 = new Date(2026, 10, 20, 12, 0, 0).getTime();
const DAY_NOV_19 = new Date(2026, 10, 19, 12, 0, 0).getTime();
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

// 워크스페이스 전체 명부에는 대화 밖 멤버(OUTSIDER_ID)가 섞여 있다.
const ROSTER = [
  rosterMember({id: SELF_ID, displayName: '한지후', handle: 'jihu'}),
  rosterMember({id: OTHER_ID, displayName: '김민수', handle: 'minsu'}),
  rosterMember({id: OUTSIDER_ID, displayName: '외부사람', handle: 'outsider'}),
];

const CHANNELS = [
  {id: GENERAL, workspaceId: WS, kind: 'public', name: 'general', muted: false, memberIds: [SELF_ID, OTHER_ID]},
];

function makeMessage(seq: number, author: string, createdAtMs: number) {
  return {
    id: `msg-${seq}`,
    channelId: GENERAL,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: author,
    type: 'text',
    body: `${seq}번 배포 일정 확인`,
    state: 'sent',
    createdAtMs,
  };
}

const MESSAGES = [
  makeMessage(100, OTHER_ID, DAY_NOV_15),
  makeMessage(101, OTHER_ID, DAY_NOV_19),
  makeMessage(102, SELF_ID, DAY_NOV_20 - 10_000),
  makeMessage(103, OTHER_ID, DAY_NOV_20),
];

function makeHit(seq: number, author: string, createdAtMs: number) {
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

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: {get: () => 'application/json'},
  } as unknown as Response;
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

async function openSearch(): Promise<void> {
  renderShell();
  await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
  fireEvent.press(screen.getByTestId(`sidebar-row-channel:${GENERAL}`));
  await waitFor(() => expect(screen.getByTestId('conversation-search')).toBeTruthy());
  fireEvent.press(screen.getByTestId('conversation-search'));
  await waitFor(() => expect(screen.getByTestId('conversation-search-row')).toBeTruthy());
}

const countText = (): string => String(screen.getByTestId('conversation-search-count').props.children);
const positionText = (): string =>
  `${screen.getByTestId('conversation-search-position-index').props.children}${screen.getByTestId('conversation-search-position-total').props.children}`;

async function pickPerson(memberId: string): Promise<void> {
  fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
  await waitFor(() => expect(screen.getByTestId('conversation-search-panel-back')).toBeTruthy());
  fireEvent.press(screen.getByTestId(`conversation-search-person-${memberId}`));
}

async function openDatePanel(): Promise<void> {
  fireEvent.press(screen.getByTestId('conversation-search-filter-date'));
  await waitFor(() => expect(screen.getByTestId('conversation-search-date-today')).toBeTruthy());
}

function installCustomSearch(
  handler: (url: URL, init?: RequestInit) => Promise<Response> | Response,
  {roster = ROSTER, channels = CHANNELS}: {roster?: readonly unknown[]; channels?: readonly unknown[]} = {},
) {
  const mock = jest.fn(async (rawUrl: string, init?: RequestInit) => {
    const url = new URL(rawUrl);
    if (url.pathname.includes('/search/messages')) {
      return handler(url, init);
    }
    if (url.pathname.includes('/pins')) return jsonResponse(200, {pins: []});
    if (url.pathname.includes('/channels') && !url.pathname.includes('/messages')) {
      return jsonResponse(200, {channels});
    }
    if (url.pathname.includes('/roster')) return jsonResponse(200, {members: roster});
    if (url.pathname.includes('/read-state')) return jsonResponse(200, {read_states: []});
    if (url.pathname.includes('/work-sessions')) return jsonResponse(200, {workSessions: []});
    if (url.pathname.includes('/work-hosts')) return jsonResponse(200, {workHosts: []});
    if (url.pathname.includes('/messages')) return jsonResponse(200, {messages: MESSAGES});
    if (url.pathname.includes('/reactions')) return jsonResponse(200, {});
    if (url.pathname.includes('/approvals')) return jsonResponse(200, {approvals: []});
    throw new Error(`unrouted request: ${rawUrl}`);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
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

describe('#7515 AC1 — 자판 위 사람→날짜 알약 순서 · 대화 밖 멤버 0명', () => {
  it('알약 2개가 사람 → 날짜 순이고, 사람을 누르면 이 대화 멤버만 그 자리에 선다', async () => {
    installCustomSearch(() => jsonResponse(200, {hits: [], totalCount: 0}));
    await openSearch();

    const dock = within(screen.getByTestId('composer-dock'));
    expect(dock.getAllByTestId(/^conversation-search-filter-(person|date)$/).map(node => node.props.testID)).toEqual([
      'conversation-search-filter-person',
      'conversation-search-filter-date',
    ]);

    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId(`conversation-search-person-${OTHER_ID}`)).toBeTruthy());
    expect(screen.getByTestId(`conversation-search-person-${SELF_ID}`)).toBeTruthy();
    // 워크스페이스 명부에는 있지만 이 대화에 없는 멤버는 0명이다.
    expect(screen.queryByTestId(`conversation-search-person-${OUTSIDER_ID}`)).toBeNull();
    // 여섯까지는 알약에 다 서므로 시트로 가는 단추가 없다.
    expect(screen.queryByTestId('conversation-search-person-more')).toBeNull();

    fireEvent.press(screen.getByTestId('conversation-search-panel-back'));
    expect(screen.getByTestId('conversation-search-filter-person')).toBeTruthy();
  });

  it('일곱이 넘는 대화는 알약에 여섯만 서고 나머지는 시트에서 고른다', async () => {
    const ids = Array.from({length: 8}, (_, at) => `dddddddd-1111-4111-8111-00000000000${at}`);
    const many = ids.map((id, at) => rosterMember({id, displayName: `동료${at}`, handle: `mate${at}`}));
    installCustomSearch(() => jsonResponse(200, {hits: [], totalCount: 0}), {
      roster: [...ROSTER, ...many],
      channels: [{...CHANNELS[0], memberIds: [SELF_ID, OTHER_ID, ...ids]}],
    });
    await openSearch();
    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-more')).toBeTruthy());
    expect(screen.getAllByTestId(/^conversation-search-person-[0-9a-f-]{36}$/)).toHaveLength(6);

    fireEvent.press(screen.getByTestId('conversation-search-person-more'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-sheet')).toBeTruthy());
    expect(screen.getByTestId('conversation-search-person-all')).toHaveTextContent('모든 사람');
    fireEvent.press(screen.getByTestId(`conversation-search-person-${ids[7]}`));
    await waitFor(() => expect(screen.getByTestId('conversation-search-token-person')).toBeTruthy());
    expect(screen.getByTestId('conversation-search-filter-person')).toHaveTextContent(/동료7$/);
  });
});

describe('#7515 AC2 & AC3 — 4개 프리셋 · 기간 전송 · 4조합 서버 총수 · 늦은 응답 차단', () => {
  it('날짜 알약에 오늘·어제·지난 7일·지난 30일과 달력이 있고, 4조합에서 서버 totalCount 를 그대로 보여 준다', async () => {
    const first20 = Array.from({length: 20}, (_, idx) =>
      makeHit(103 - (idx % 4), idx % 2 === 0 ? OTHER_ID : SELF_ID, DAY_NOV_20 - idx * 1000),
    );
    const seenParams: Array<{author: string | null; from: string | null; to: string | null}> = [];

    installCustomSearch(url => {
      const author = url.searchParams.get('author');
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      seenParams.push({author, from, to});

      if (author === null && from === null) {
        return jsonResponse(200, {hits: first20, nextCursor: 'c2', totalCount: 204});
      }
      if (author === SELF_ID && from === null) {
        return jsonResponse(200, {hits: [makeHit(102, SELF_ID, DAY_NOV_20 - 10_000)], totalCount: 37});
      }
      if (author === null && from !== null) {
        return jsonResponse(200, {hits: [makeHit(103, OTHER_ID, DAY_NOV_20)], totalCount: 51});
      }
      return jsonResponse(200, {hits: [makeHit(102, SELF_ID, DAY_NOV_20 - 10_000)], totalCount: 12});
    });

    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    // 1) 조건 없음: 첫 묶음 20건에 총 204건.
    await waitFor(() => expect(countText()).toBe('204'), {timeout: 5_000});

    // 2) 사람만: 37건.
    await pickPerson(SELF_ID);
    await waitFor(() => expect(countText()).toBe('37'), {timeout: 5_000});

    // 3) 날짜 알약의 프리셋 4개 확인 후 「지난 7일」 → 둘 다 12건. 펼치면 분모도 12다.
    await openDatePanel();
    for (const [preset, label] of [['today', '오늘'], ['yesterday', '어제'], ['last7Days', '지난 7일'], ['last30Days', '지난 30일']]) {
      expect(screen.getByTestId(`conversation-search-date-${preset}`)).toHaveTextContent(label);
    }
    fireEvent.press(screen.getByTestId('conversation-search-date-last7Days'));
    await waitFor(() => expect(countText()).toBe('12'), {timeout: 5_000});
    fireEvent.press(screen.getByTestId('conversation-search-hit-msg-102'));
    await waitFor(() => expect(positionText()).toBe('1 / 12'));
    fireEvent.press(screen.getByTestId('conversation-search-position'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-filter-person')).toBeTruthy());

    // 4) 켜진 사람 알약을 눌러 사람만 풀기 → 날짜만(51건), 날짜 알약은 켜진 채다.
    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(countText()).toBe('51'), {timeout: 5_000});
    expect(screen.queryByTestId('conversation-search-token-person')).toBeNull();
    expect(screen.getByTestId('conversation-search-filter-date')).toHaveTextContent('지난 7일');
    expect(screen.getByTestId('conversation-search-filter-date').props.accessibilityState).toMatchObject({selected: true});

    // 마지막 요청에 지난 7일 정확한 양끝 경계(from/to)가 실렸다.
    const lastReq = seenParams[seenParams.length - 1]!;
    expect(lastReq.author).toBeNull();
    expect(Number(lastReq.from)).toBe(new Date(2026, 10, 14, 0, 0, 0, 0).getTime());
    expect(Number(lastReq.to)).toBe(new Date(2026, 10, 21, 0, 0, 0, 0).getTime());
  });

  it('늦게 도착한 이전 조건의 응답이 새 조건의 결과를 덮어쓰지 않는다', async () => {
    let releaseFirst: (() => void) | null = null;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    installCustomSearch(async url => {
      const author = url.searchParams.get('author');
      if (author === null) {
        // 조건 없음 요청은 늦게 도착하도록 묶어 둔다.
        await firstGate;
        return jsonResponse(200, {
          hits: [makeHit(103, OTHER_ID, DAY_NOV_20)],
          totalCount: 204,
        });
      }
      // 새 조건(사람=SELF_ID) 응답은 즉시 도착한다.
      return jsonResponse(200, {
        hits: [makeHit(102, SELF_ID, DAY_NOV_20 - 10_000)],
        totalCount: 12,
      });
    });

    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(300);
    });

    // 이전 요청이 응답하기 전에 사람 조건을 건다.
    await pickPerson(SELF_ID);
    await waitFor(() => expect(countText()).toBe('12'), {timeout: 5_000});

    // 이제 늦은 이전 응답(204건)을 풀어 준다 — 새 조건(12건)을 덮어쓰면 안 된다.
    await act(async () => {
      releaseFirst?.();
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(countText()).toBe('12');
    expect(screen.queryByTestId('conversation-search-hit-msg-103')).toBeNull();
  });
});

describe('#8126 새 답을 기다리는 동안 누른 말풍선', () => {
  /** 첫 말의 답은 바로, 다음 말의 답은 문을 열 때 온다. */
  async function pressWhileWaiting(answer: readonly unknown[]) {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    installCustomSearch(async url => {
      if (url.searchParams.get('q') === '배포') {
        return jsonResponse(200, {hits: [makeHit(103, OTHER_ID, DAY_NOV_20), makeHit(102, SELF_ID, DAY_NOV_20 - 10_000)], totalCount: 2});
      }
      await gate;
      return jsonResponse(200, {hits: answer, totalCount: answer.length});
    });
    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    await waitFor(() => expect(countText()).toBe('2'), {timeout: 5_000});
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포 일정');
    await waitFor(() => expect(screen.getByTestId('conversation-search-searching')).toBeTruthy(), {timeout: 5_000});
    fireEvent.press(screen.getByTestId('conversation-search-hit-msg-102'));
    return async () => {
      await act(async () => {
        release();
        await jest.advanceTimersByTimeAsync(50);
      });
    };
  }

  it('새 답에도 있으면 답이 오는 대로 그 글이 펼쳐진다', async () => {
    const arrive = await pressWhileWaiting([makeHit(103, OTHER_ID, DAY_NOV_20), makeHit(102, SELF_ID, DAY_NOV_20 - 10_000), makeHit(101, OTHER_ID, DAY_NOV_19)]);
    expect(screen.queryByTestId('conversation-search-nav')).toBeNull();
    await arrive();
    await waitFor(() => expect(positionText()).toBe('2 / 3'));
  });

  it('새 답에 없으면 펼치지 않고, 그 뒤에 온 답에도 끌려가지 않는다', async () => {
    const arrive = await pressWhileWaiting([makeHit(103, OTHER_ID, DAY_NOV_20)]);
    await arrive();
    await waitFor(() => expect(countText()).toBe('1'));
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    await waitFor(() => expect(countText()).toBe('2'), {timeout: 5_000});
    expect(screen.queryByTestId('conversation-search-nav')).toBeNull();
  });

  it('누른 뒤에 말을 더 치면 그 누름은 없던 일이다', async () => {
    const arrive = await pressWhileWaiting([makeHit(102, SELF_ID, DAY_NOV_20 - 10_000)]);
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포 일정 확인');
    await arrive();
    // 앞 말의 답이 이제 왔다. 새로 친 말로 다시 찾기 전의 이 틈에 펼쳐지면 안 된다.
    expect(screen.getByTestId('conversation-search-hit-msg-102')).toBeTruthy();
    expect(screen.queryByTestId('conversation-search-nav')).toBeNull();
    await waitFor(() => expect(countText()).toBe('1'), {timeout: 5_000});
    expect(screen.queryByTestId('conversation-search-nav')).toBeNull();
  });
});

describe('#7515 AC4 — 0건 안내 · 조건 지우기 1회로 두 조건만 해제하고 검색어 유지', () => {
  it('두 조건으로 0건이면 결과 없음이 서고, 조건 지우기 1회로 두 조건만 풀고 검색어를 남긴다', async () => {
    installCustomSearch(url => {
      const author = url.searchParams.get('author');
      const from = url.searchParams.get('from');
      if (author !== null && from !== null) {
        return jsonResponse(200, {hits: [], totalCount: 0});
      }
      return jsonResponse(200, {
        hits: [makeHit(103, OTHER_ID, DAY_NOV_20), makeHit(102, SELF_ID, DAY_NOV_20 - 10_000)],
        totalCount: 2,
      });
    });

    await openSearch();
    fireEvent.changeText(screen.getByTestId('conversation-search-input'), '배포');
    await waitFor(() => expect(countText()).toBe('2'), {timeout: 5_000});

    // 사람 + 날짜 두 조건 걸기 → 0건.
    await pickPerson(SELF_ID);
    await waitFor(() => expect(screen.getByTestId('conversation-search-token-person')).toBeTruthy());
    await openDatePanel();
    fireEvent.press(screen.getByTestId('conversation-search-date-yesterday'));

    await waitFor(() => expect(screen.getByTestId('conversation-search-note-empty')).toBeTruthy(), {timeout: 5_000});
    expect(screen.getByTestId('conversation-search-note-empty')).toHaveTextContent('결과 없음조건 지우기');
    expect(screen.queryByTestId('conversation-search-count')).toBeNull();
    expect(screen.queryByTestId('conversation-search-nav')).toBeNull();

    // 「조건 지우기」 1회 → 사람 · 날짜 두 조건만 풀고 검색어('배포')는 그대로 남는다.
    fireEvent.press(screen.getByTestId('conversation-search-clear-filters'));
    await waitFor(() => expect(countText()).toBe('2'), {timeout: 5_000});
    expect(screen.getByTestId('conversation-search-input').props.value).toBe('배포');
    expect(screen.queryByTestId('conversation-search-token-person')).toBeNull();
    expect(screen.queryByTestId('conversation-search-token-date')).toBeNull();
  });
});

describe('#8126 조건이 없거나 찾지 못했을 때의 한마디', () => {
  const noop = () => {};
  const note = (kind: 'empty' | 'continue' | 'error' | 'offline', over: {filtered?: boolean; onRetry?: () => void} = {}) =>
    render(
      <FixedScheme scheme="dark">
        <ConversationSearchNotePill note={kind} filtered={over.filtered ?? false} onClearFilters={noop} onContinue={noop} onRetry={over.onRetry ?? noop} />
      </FixedScheme>,
    );

  it.each([
    ['empty', '결과 없음'],
    ['continue', '계속 찾기'],
    ['error', '검색하지 못했어요다시 시도'],
    ['offline', '오프라인이에요다시 시도'],
  ] as const)('%s', (kind, words) => {
    note(kind);
    expect(screen.getByTestId(`conversation-search-note-${kind}`)).toHaveTextContent(words);
  });

  it('오프라인에서도 다시 시도를 누를 수 있다', () => {
    const onRetry = jest.fn();
    note('offline', {onRetry});
    fireEvent.press(screen.getByTestId('conversation-search-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

const ALEX = 'dddddddd-1111-4111-8111-dddddddddddd';
const PEOPLE = makeDirectory([rosterMember({id: ALEX, displayName: 'Alex', handle: 'alex'}) as unknown as RosterMember]);
const idle = () => {};
const ROW = {onChangeQuery: idle, onSubmit: idle, onClose: idle, onWipe: idle, onClearPerson: idle, onClearDate: idle, isDm: false};
const BAR: Omit<ConversationSearchBarProps, 'directory'> = {
  open: false,
  position: null,
  canOlder: false,
  canNewer: false,
  loadingMore: false,
  onOlder: idle,
  onNewer: idle,
  onRefold: idle,
  people: [],
  personId: null,
  personLabel: null,
  dateLabel: null,
  onPickPerson: idle,
  onPickDate: idle,
  onOpenSheet: idle,
  recents: [],
  onPickRecent: idle,
};

describe('#7515 AC6 — 7개 언어 사전 · 영어 한글 0글자 · AX5 가려짐 0개', () => {
  const NEW_KEYS: readonly PlainMessageKey[] = [
    'mobile.convSearch.chipPerson',
    'mobile.convSearch.chipDate',
    'mobile.convSearch.datePresetToday',
    'mobile.convSearch.datePresetYesterday',
    'mobile.convSearch.datePresetLast7Days',
    'mobile.convSearch.datePresetLast30Days',
    'mobile.convSearch.dateRangeToggle',
    'mobile.convSearch.dateRangeStartHint',
    'mobile.convSearch.dateRangeEndHint',
    'mobile.convSearch.clearFilters',
    'mobile.convSearch.placeholderTerm',
    'mobile.convSearch.noMatches',
    'mobile.convSearch.errorHeadline',
    'mobile.convSearch.offline',
  ];

  it('새 문구가 7개 언어 사전에서 모두 비어 있지 않게 읽힌다', () => {
    expect(supportedLocales).toHaveLength(7);
    for (const localeTag of supportedLocales) {
      const service = createLocaleService(resolveLocaleContext(localeTag, {languages: [localeTag]}));
      for (const key of NEW_KEYS) {
        expect(service.formatMessage(key).trim().length).toBeGreaterThan(0);
      }
      for (const key of ['mobile.convSearch.countSpoken', 'mobile.convSearch.countSpokenMore'] as const) {
        expect(service.formatMessage(key, {count: 204})).toContain('204');
      }
    }
  });

  it('영어 화면에서 새로 렌더되는 문구와 접근성 라벨에 한글이 0글자다', async () => {
    const noop = () => {};
    const controller = await createMobileLocaleController({
      port: {
        readPreference: () => 'en-US',
        writePreference: () => {},
        readDevice: () => ({languages: ['en-US'], timeZone: 'America/Los_Angeles'}),
      },
    });
    const tree = render(
      <FixedScheme scheme="light">
        <MobileLocaleProvider createController={async () => controller}>
          <ConversationSearchRow {...ROW} query="deploy" count={{total: 204, more: true}} directory={PEOPLE} personId={ALEX} personLabel="Alex" dateLabel="Last 7 days" />
          <ConversationSearchBar {...BAR} directory={PEOPLE} people={[{memberId: ALEX, name: 'Alex', isSelf: false}]} personId={ALEX} personLabel="Alex" dateLabel="Last 7 days" />
          <ConversationSearchBar {...BAR} directory={PEOPLE} open position={{index: 1, total: 204, more: true}} canOlder />
          <ConversationSearchNotePill note="empty" filtered onClearFilters={noop} onContinue={noop} onRetry={noop} />
          <ConversationSearchNotePill note="continue" filtered onClearFilters={noop} onContinue={noop} onRetry={noop} />
          <ConversationSearchNotePill note="error" filtered onClearFilters={noop} onContinue={noop} onRetry={noop} />
          <ConversationSearchNotePill note="offline" filtered onClearFilters={noop} onContinue={noop} onRetry={noop} />
          <ConversationSearchDateSheet
            selectedDate={null}
            nowMs={DAY_NOV_20}
            onPick={noop}
            onClose={noop}
          />
        </MobileLocaleProvider>
      </FixedScheme>,
    );
    await waitFor(() => expect(screen.queryByTestId('locale-boot')).toBeNull());
    const json = JSON.stringify(tree.toJSON());
    expect(json).not.toMatch(/[\u3131-\u318e\uAC00-\uD7A3]/);
  });

  it('가장 큰 글자(AX5)와 좁은 폭(320pt)에서도 알약 · 칸 안의 조건 · 넘기기 · 조건 지우기가 모두 선다', () => {
    jest.spyOn(RN, 'useWindowDimensions').mockReturnValue({width: 320, height: 568, scale: 2, fontScale: 3.571});
    const chosen = {personId: ALEX, personLabel: 'Alex', dateLabel: '지난 30일'};
    render(
      <FixedScheme scheme="dark">
        <ConversationSearchRow {...ROW} {...chosen} query="배포" count={{total: 204, more: false}} directory={PEOPLE} />
        <ConversationSearchBar {...BAR} {...chosen} directory={PEOPLE} />
        <ConversationSearchBar {...BAR} {...chosen} directory={PEOPLE} open position={{index: 1, total: 204, more: false}} canOlder />
        <ConversationSearchNotePill note="empty" filtered onClearFilters={idle} onContinue={idle} onRetry={idle} />
      </FixedScheme>,
    );
    for (const control of ['close', 'token-person', 'token-date', 'input', 'count', 'clear', 'filter-person', 'filter-date', 'older', 'newer', 'position', 'clear-filters']) {
      expect(screen.getByTestId(`conversation-search-${control}`)).toBeTruthy();
    }
    // 칩과 번호는 정해진 높이 안에 서므로 커지는 폭이 막혀 있다.
    expect(screen.getByTestId('conversation-search-position-total').props.maxFontSizeMultiplier).toBeLessThan(2);
  });
});
