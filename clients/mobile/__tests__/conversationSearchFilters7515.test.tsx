import {createLocaleService, resolveLocaleContext, supportedLocales} from '@momo/core/i18n';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import React from 'react';
import * as RN from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {FixedScheme} from '../src/design/theme';
import {ConversationSearchBar} from '../src/features/conversation/ConversationSearchBar';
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
// #7515 (IFS-5) 폰 대화 안 검색 — 사람 · 날짜 좁히기와 정확한 건수 계약 시험.
//
// AC1: 입력칸 바로 아래 칩 2개(사람 → 날짜 순), 사람 시트에 ‘모든 사람’과 나를 포함한 이 대화 멤버만(대화 밖 0명)
// AC2: 오늘·어제·지난 7일·지난 30일 4개와 달력(하루·기간), 계약 시간대와 양끝 경계 범위 밖 결과 0건
// AC3: 조건 없음·사람만·날짜만·둘 다 4가지에서 분모 = 서버 totalCount (1 / 204, 1 / 12), 늦은 이전 응답 덮어쓰기 0건
// AC4: 칩 ×는 조건 1개만 해제, 0건이면 ‘결과 없음’+조건 안내+양쪽 이동 잠금, ‘조건 지우기’ 1회로 두 조건만 풀고 검색어 유지
// AC5: 가장 최근부터 열기, ▲ 오래된 · ▼ 최근 한 건씩, 첫·끝 경계 초과 이동 0회, 강조·이동 막대 유지
// AC6: 7개 언어 사전, 영어 화면 한글 0글자, AX5 가장 큰 글자 가려짐 0개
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

const positionText = () =>
  screen.getByTestId('conversation-search-position-text').props.children as string;

function installCustomSearch(
  handler: (url: URL, init?: RequestInit) => Promise<Response> | Response,
) {
  const mock = jest.fn(async (rawUrl: string, init?: RequestInit) => {
    const url = new URL(rawUrl);
    if (url.pathname.includes('/search/messages')) {
      return handler(url, init);
    }
    if (url.pathname.includes('/pins')) return jsonResponse(200, {pins: []});
    if (url.pathname.includes('/channels') && !url.pathname.includes('/messages')) {
      return jsonResponse(200, {channels: CHANNELS});
    }
    if (url.pathname.includes('/roster')) return jsonResponse(200, {members: ROSTER});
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

describe('#7515 AC1 — 입력칸 아래 사람→날짜 칩 순서 · 대화 밖 멤버 0명', () => {
  it('입력칸 바로 아래 칩 2개가 사람 → 날짜 순이고, 사람 시트에 모든 사람과 이 대화 멤버만 보인다', async () => {
    installCustomSearch(() => jsonResponse(200, {hits: [], totalCount: 0}));
    await openSearch();

    const chips = screen.getByTestId('conversation-search-filter-chips');
    const chipTestIds = chips.children
      .map((child: unknown) =>
        typeof child === 'object' && child !== null && 'props' in child
          ? (child as {props?: {testID?: unknown}}).props?.testID
          : null,
      )
      .filter((id: unknown): id is string => typeof id === 'string');
    expect(chipTestIds).toEqual([
      'conversation-search-filter-person',
      'conversation-search-filter-date',
    ]);

    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-sheet')).toBeTruthy());

    expect(screen.getByTestId('conversation-search-person-all')).toHaveTextContent('모든 사람');
    expect(screen.getByTestId(`conversation-search-person-${SELF_ID}`)).toBeTruthy();
    expect(screen.getByTestId(`conversation-search-person-${OTHER_ID}`)).toBeTruthy();
    // 워크스페이스 명부에는 있지만 이 대화에 없는 멤버는 0명이다.
    expect(screen.queryByTestId(`conversation-search-person-${OUTSIDER_ID}`)).toBeNull();
  });
});

describe('#7515 AC2 & AC3 — 4개 프리셋 · 기간 전송 · 4조합 서버 총수 분모 · 늦은 응답 차단', () => {
  it('날짜 시트에 오늘·어제·지난 7일·지난 30일과 달력이 있고, 4조합에서 서버 totalCount 로 1 / 204 · 1 / 12 를 보여 준다', async () => {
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
    // 1) 조건 없음: 첫 묶음 20건에 총 204건 → '1 / 204'.
    await waitFor(() => expect(positionText()).toBe('1 / 204'), {timeout: 5_000});

    // 2) 사람만: totalCount 37 → '1 / 37'.
    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));
    await waitFor(() => expect(positionText()).toBe('1 / 37'), {timeout: 5_000});

    // 3) 날짜 시트에 프리셋 4개 확인 후 「지난 7일」 선택 → 둘 다(12건 → '1 / 12').
    fireEvent.press(screen.getByTestId('conversation-search-filter-date'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-date-sheet')).toBeTruthy());
    expect(screen.getByTestId('conversation-search-date-preset-today')).toHaveTextContent('오늘');
    expect(screen.getByTestId('conversation-search-date-preset-yesterday')).toHaveTextContent('어제');
    expect(screen.getByTestId('conversation-search-date-preset-last7Days')).toHaveTextContent('지난 7일');
    expect(screen.getByTestId('conversation-search-date-preset-last30Days')).toHaveTextContent('지난 30일');
    fireEvent.press(screen.getByTestId('conversation-search-date-preset-last7Days'));
    await waitFor(() => expect(positionText()).toBe('1 / 12'), {timeout: 5_000});

    // 4) 사람 칩 × 로 사람만 풀기 → 날짜만(51건 → '1 / 51'), 날짜 칩은 유지.
    fireEvent.press(screen.getByTestId('conversation-search-chip-person-clear'));
    await waitFor(() => expect(positionText()).toBe('1 / 51'), {timeout: 5_000});
    expect(screen.queryByTestId('conversation-search-chip-person')).toBeNull();
    expect(screen.getByTestId('conversation-search-chip-date')).toHaveTextContent('지난 7일');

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
    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));
    await waitFor(() => expect(positionText()).toBe('1 / 12'), {timeout: 5_000});

    // 이제 늦은 이전 응답(204건)을 풀어 준다 — 새 조건(1 / 12)을 덮어쓰면 안 된다.
    await act(async () => {
      releaseFirst?.();
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(positionText()).toBe('1 / 12');
  });
});

describe('#7515 AC4 — 0건 안내 · 양쪽 이동 잠금 · 조건 지우기 1회로 두 조건만 해제하고 검색어 유지', () => {
  it('두 조건으로 0건이면 결과 없음·조건 안내·양쪽 이동 잠금이 서고, 조건 지우기 1회로 두 조건만 풀고 검색어를 남긴다', async () => {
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
    await waitFor(() => expect(positionText()).toBe('1 / 2'), {timeout: 5_000});

    // 사람 + 날짜 두 조건 걸기 → 0건.
    fireEvent.press(screen.getByTestId('conversation-search-filter-person'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-person-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId(`conversation-search-person-${SELF_ID}`));
    await waitFor(() => expect(screen.queryByTestId('conversation-search-person-sheet')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('conversation-search-chip-person')).toBeTruthy());

    fireEvent.press(screen.getByTestId('conversation-search-filter-date'));
    await waitFor(() => expect(screen.getByTestId('conversation-search-date-sheet')).toBeTruthy());
    fireEvent.press(screen.getByTestId('conversation-search-date-preset-yesterday'));

    await waitFor(() => expect(screen.getByTestId('conversation-search-empty-inline')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(screen.getByTestId('conversation-search-empty-inline')).toHaveTextContent('결과 없음');
    expect(screen.getByTestId('conversation-search-empty-guide')).toHaveTextContent(
      '나 · 어제 조건에 맞는 결과가 없어요.',
    );
    expect(screen.getByTestId('conversation-search-older').props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId('conversation-search-newer').props.accessibilityState.disabled).toBe(true);

    // 「조건 지우기」 1회 → 사람 · 날짜 두 조건만 풀고 검색어('배포')는 그대로 남는다.
    fireEvent.press(screen.getByTestId('conversation-search-clear-filters'));
    await waitFor(() => expect(positionText()).toBe('1 / 2'), {timeout: 5_000});
    expect(screen.getByTestId('conversation-search-input').props.value).toBe('배포');
    expect(screen.queryByTestId('conversation-search-chip-person')).toBeNull();
    expect(screen.queryByTestId('conversation-search-chip-date')).toBeNull();
  });
});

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
    'mobile.convSearch.emptyQueryGuide',
    'mobile.convSearch.clearFilters',
  ];

  it('새 문구가 7개 언어 사전에서 모두 비어 있지 않게 읽힌다', () => {
    expect(supportedLocales).toHaveLength(7);
    for (const localeTag of supportedLocales) {
      const service = createLocaleService(resolveLocaleContext(localeTag, {languages: [localeTag]}));
      for (const key of NEW_KEYS) {
        expect(service.formatMessage(key).trim().length).toBeGreaterThan(0);
      }
      expect(
        service.formatMessage('mobile.convSearch.emptyFilterGuide', {filters: 'Alex · Today'}).trim().length,
      ).toBeGreaterThan(0);
      expect(
        service.formatMessage('mobile.convSearch.position', {index: '1', total: '204'}),
      ).toBe('1 / 204');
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
          <ConversationSearchRow
            query="deploy"
            onChangeQuery={noop}
            onSubmit={noop}
            onClose={noop}
            isDm={false}
            authorLabel="Alex"
            dateLabel="Last 7 days"
            onPickPerson={noop}
            onPickDate={noop}
            onClearPerson={noop}
            onClearDate={noop}
          />
          <ConversationSearchBar
            phase="empty"
            position={null}
            canOlder={false}
            canNewer={false}
            loadingMore={false}
            authorLabel="Alex"
            dateLabel="Last 7 days"
            onClearFilters={noop}
            onOlder={noop}
            onNewer={noop}
            onRetry={noop}
          />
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

  it('가장 큰 글자(AX5)와 좁은 폭(320pt)에서도 칩 2개·이동 막대·조건 지우기 조작이 가려지지 않고 모두 선다', () => {
    jest.spyOn(RN, 'useWindowDimensions').mockReturnValue({
      width: 320,
      height: 568,
      scale: 2,
      fontScale: 3.571,
    });
    const noop = () => {};
    render(
      <FixedScheme scheme="dark">
        <ConversationSearchRow
          query="배포"
          onChangeQuery={noop}
          onSubmit={noop}
          onClose={noop}
          isDm={false}
          authorLabel="한지후"
          dateLabel="지난 30일"
          onPickPerson={noop}
          onPickDate={noop}
          onClearPerson={noop}
          onClearDate={noop}
        />
        <ConversationSearchBar
          phase="empty"
          position={null}
          canOlder={false}
          canNewer={false}
          loadingMore={false}
          authorLabel="한지후"
          dateLabel="지난 30일"
          onClearFilters={noop}
          onOlder={noop}
          onNewer={noop}
          onRetry={noop}
        />
      </FixedScheme>,
    );
    expect(screen.getByTestId('conversation-search-filter-person')).toBeTruthy();
    expect(screen.getByTestId('conversation-search-chip-person-clear')).toBeTruthy();
    expect(screen.getByTestId('conversation-search-filter-date')).toBeTruthy();
    expect(screen.getByTestId('conversation-search-chip-date-clear')).toBeTruthy();
    expect(screen.getByTestId('conversation-search-clear-filters')).toBeTruthy();
    expect(screen.getByTestId('conversation-search-older')).toBeTruthy();
    expect(screen.getByTestId('conversation-search-newer')).toBeTruthy();
  });
});
