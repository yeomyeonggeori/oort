import type {Member} from '@momo/core/lib/api';
import {createLocaleService, resolveLocaleContext} from '@momo/core/i18n';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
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
import {AccessibilityInfo, Animated, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {BAR_CONTROL_MAX_SCALE} from '../src/design/atoms';
import {FixedScheme} from '../src/design/theme';
import {
  darkPalette,
  font,
  lightPalette,
  line,
  SAFE_GUTTER,
  TOUCH_TARGET,
} from '../src/design/tokens';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {workMenuEntry} from '../src/features/workItems/model';
import AppShell from '../src/shell/AppShell';
import {PLUS_MENU, PlusMenu, plusMenuGeometry, type PlusMenuItem} from '../src/shell/PlusMenu';
import {
  PLUS_ROTATE_MS,
  SHELL,
  ShellBottomBar,
  shellGeometry,
  tabWidthFor,
} from '../src/shell/ShellChrome';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {BottomChromeSurface} from '../measure/bottomChromeSurfaces';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';

// =============================================================================
// #7514 IFS-4 — 하단 탭과 + 를 한 묶음으로 가운데 놓고 작은 팝오버 메뉴를 연다
// (12-15 확정 시안 P3-A · P3-M1~M2 · P3-S1 · Q14~Q17 · Q22 · Q27)
//
// Acceptance 5줄을 모두 실패 가능한 단정으로 검증한다:
//   AC1  390pt 양옆 58pt, plusInset 제거, 좁은 폭 좌우 차이 ≤ 1pt · 겹침 0건
//   AC2  홈·인박스·검색 3곳 스크롤 시 접힘·숨김 0회, 마지막 줄 가리지 않음, VoiceOver 탭 3 + 단추 1
//   AC3  + 위 기본 폭 236 · 줄 48 · 패딩 6 · 회색 타일 0 · 바깥 누름 실행 0회 + 초점 + 복귀
//   AC4  권한(owner/member) × 스위치(WORK_ITEMS_LEDGER_ENABLED false/true) 4조합 3/4항목 및 목적지
//   AC5  7개 언어 사전 · 영어 한글 0글자 · AX5 가려진 조작 0개 · 캡처 표면 렌더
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
const PERSON_ID = 'dddddddd-1111-4111-8111-dddddddddddd';
const CH_ID = '33333333-3333-4333-8333-333333333333';
const BASE = 'https://api.example.com';

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '한지후',
  handle: 'jihu',
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function installFetch(selfRole: 'owner' | 'member' = 'owner'): jest.Mock {
  const mock = jest.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/personal-external-registration')) {
      return jsonResponse(200, {canRegister: false});
    }
    if (url.includes('/work-items')) {
      return jsonResponse(200, {workItems: [], counts: {open: 0, done: 0}});
    }
    if (url.includes('/work-sessions')) {
      return jsonResponse(200, {sessions: [], nextCursor: null});
    }
    if (url.includes('/work-hosts')) {
      return jsonResponse(200, {hosts: []});
    }
    if (url.includes('/channels') && !url.includes('/messages')) {
      return jsonResponse(200, {
        channels: [
          {id: CH_ID, workspaceId: WS, kind: 'public', name: 'general', muted: false},
        ],
      });
    }
    if (url.includes('/roster')) {
      return jsonResponse(200, {
        members: [
          {
            id: SELF_ID,
            workspaceId: WS,
            kind: 'human',
            status: 'active',
            role: selfRole,
            displayName: '한지후',
            handle: 'jihu',
            channelCount: 1,
            channelIds: [CH_ID],
            capabilities: [],
            createdAtMs: 0,
            updatedAtMs: 0,
          },
          {
            id: PERSON_ID,
            workspaceId: WS,
            kind: 'human',
            status: 'active',
            role: 'member',
            displayName: '박세은',
            handle: 'seeun',
            channelCount: 1,
            channelIds: [CH_ID],
            capabilities: [],
            createdAtMs: 0,
            updatedAtMs: 0,
          },
        ],
      });
    }
    if (url.includes('/read-state')) {
      return jsonResponse(200, {
        read_states: [
          {channel_id: CH_ID, last_read_seq: 1, latest_seq: 2, unread_count: 1, mention_count: 0},
        ],
      });
    }
    if (url.includes('/inbox')) {
      return jsonResponse(404, {error: {code: 'not_found', message: 'not found'}});
    }
    if (url.includes('/messages')) {
      return jsonResponse(200, {messages: []});
    }
    if (url.includes('/approvals')) {
      return jsonResponse(200, {
        approvals: [
          {
            id: 'ap-1',
            workspace_id: WS,
            run_id: 'r1',
            channel_id: CH_ID,
            requested_by: PERSON_ID,
            action_type: 'tool_call',
            status: 'pending',
            expires_at_ms: Date.now() + 600_000,
            created_at_ms: Date.now() - 1000,
            payload: {tool_call: {name: 'work.session.end'}},
          },
        ],
      });
    }
    if (url.includes('/agent-runs') || url.includes('/runs')) {
      return jsonResponse(200, {runs: []});
    }
    if (url.includes('/pins')) {
      return jsonResponse(200, {pins: []});
    }
    return jsonResponse(200, {});
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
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
    <QueryClientProvider client={queryClient}>
      <AppShell member={SELF} />
    </QueryClientProvider>,
  );
}

async function renderReady(selfRole: 'owner' | 'member' = 'owner') {
  installFetch(selfRole);
  renderShell();
  await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
  await waitFor(() => expect(queryClient?.getQueryData(['roster', WS])).toBeTruthy());
}

const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

const a11y = AccessibilityInfo as unknown as {
  isReduceTransparencyEnabled: jest.Mock;
  isReduceMotionEnabled: jest.Mock;
  addEventListener: jest.Mock;
  setAccessibilityFocus: jest.Mock;
};

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

beforeEach(() => {
  mockLedger = false;
  installAppClock();
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin({
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: SELF,
  });
  a11y.isReduceTransparencyEnabled.mockImplementation(() => Promise.resolve(false));
  a11y.isReduceMotionEnabled.mockImplementation(() => Promise.resolve(false));
  a11y.addEventListener.mockImplementation(() => ({remove: () => {}}));
  a11y.setAccessibilityFocus.mockClear();
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  mockLedger = false;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const flat = (testID: string, includeHiddenElements = false) =>
  StyleSheet.flatten(screen.getByTestId(testID, {includeHiddenElements}).props.style);

// -----------------------------------------------------------------------------
// AC1: 탭 알약과 지름 54pt 잉크색 + 원을 한 묶음으로 가운데 배치
// -----------------------------------------------------------------------------
describe('AC1: 하단 크롬 한 묶음 가운데 · 390pt 양옆 58pt · 좁은 폭 균형과 겹침 0', () => {
  it('오른쪽 20pt 고정(plusInset)이 없고, 390pt에서 양옆 여백은 각각 58pt이다', () => {
    expect('plusInset' in SHELL).toBe(false);
    const g = shellGeometry(390);
    expect(g).toEqual({
      tabWidth: 66,
      barWidth: 212,
      barLeft: 58,
      barRight: 270,
      plusLeft: 278,
      plusRight: 332,
      gap: 8,
    });
    expect(390 - g.plusRight).toBe(58);
    expect(tabWidthFor(390)).toBe(66);
    expect(tabWidthFor(280)).toBeLessThan(66);
    expect(tabWidthFor(200)).toBe(TOUCH_TARGET);
  });

  it.each([240, 260, 280, 306, 320, 360, 375, 390, 393, 402, 430])(
    '폭 %ipt에서도 좌우 여백 차이 ≤ 1pt · 겹침 0건 · 터치 ≥ 44pt이다',
    width => {
      const g = shellGeometry(width);
      const leftMargin = g.barLeft;
      const rightMargin = width - g.plusRight;
      expect(Math.abs(leftMargin - rightMargin)).toBeLessThanOrEqual(1);
      expect(g.plusLeft).toBeGreaterThan(g.barRight);
      expect(g.gap).toBe(SHELL.plusGap);
      expect(g.tabWidth).toBeGreaterThanOrEqual(TOUCH_TARGET);
      expect(g.plusRight - g.plusLeft).toBe(54);
    },
  );

  it('실제 렌더에서 알약과 54pt 잉크 + 원이 틈 8pt 한 묶음으로 가운데에 선다', async () => {
    await renderReady();
    const band = flat('shell-bottom');
    expect(band).toMatchObject({
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      gap: 8,
    });
    const plus = flat('shell-plus');
    expect(plus).toMatchObject({
      width: 54,
      height: 54,
      borderRadius: 27,
      backgroundColor: lightPalette.primary,
    });
    expect([plus.position, plus.right, plus.top]).toEqual([undefined, undefined, undefined]);
  });
});

// -----------------------------------------------------------------------------
// AC2: 세 탭 아래 스크롤 시 접힘·숨김 0회 · 마지막 줄 가리지 않음 · VoiceOver
// -----------------------------------------------------------------------------
describe('AC2: 홈·인박스·검색 3곳 스크롤 유지 · 끝 여백 · VoiceOver 구조', () => {
  const scrollEvent = (y: number) => ({
    nativeEvent: {
      contentOffset: {x: 0, y},
      contentSize: {width: 390, height: 2400},
      layoutMeasurement: {width: 390, height: 700},
    },
  });

  function expectBottomChromeIntact() {
    const bar = flat('shell-tabbar');
    const plus = flat('shell-plus');
    expect(bar.height).toBe(54);
    expect(bar.opacity).toBeUndefined();
    expect(plus).toMatchObject({width: 54, height: 54});
    expect(plus.opacity).toBeUndefined();
    for (const tab of ['home', 'inbox', 'search']) {
      expect(screen.getByTestId(`tab-${tab}`)).toBeTruthy();
    }
  }

  it('홈·인박스·검색 3곳에서 아래로 밀어도 접힘·숨김 0회이고 끝 여백이 140pt 이상이다', async () => {
    await renderReady();

    // 1) 홈
    const homeList = screen.getByTestId('sidebar-list');
    expect(StyleSheet.flatten(homeList.props.contentContainerStyle).paddingBottom).toBeGreaterThanOrEqual(
      SHELL.clearance,
    );
    fireEvent.scroll(homeList, scrollEvent(600));
    expectBottomChromeIntact();

    // 2) 인박스
    fireEvent.press(screen.getByTestId('tab-inbox'));
    await waitFor(() => expect(screen.getByTestId('inbox-list')).toBeTruthy());
    const inboxList = screen.getByTestId('inbox-list');
    expect(StyleSheet.flatten(inboxList.props.contentContainerStyle).paddingBottom).toBeGreaterThanOrEqual(
      SHELL.clearance,
    );
    fireEvent.scroll(inboxList, scrollEvent(600));
    expectBottomChromeIntact();

    // 3) 검색
    fireEvent.press(screen.getByTestId('tab-search'));
    await waitFor(() => expect(screen.getByTestId('search-home')).toBeTruthy());
    const searchHome = screen.getByTestId('search-home');
    expect(StyleSheet.flatten(searchHome.props.contentContainerStyle).paddingBottom).toBeGreaterThanOrEqual(
      SHELL.clearance,
    );
    fireEvent.scroll(searchHome, scrollEvent(600));
    expectBottomChromeIntact();

    // 140pt는 하단 크롬(bottom 30 + height 54 = 84)보다 넉넉해 마지막 줄을 가리지 않는다.
    expect(SHELL.clearance).toBeGreaterThan(SHELL.bottom + SHELL.barHeight);
  });

  it('VoiceOver는 탭 3개(tablist 안)와 별도 단추 1개(tablist 밖)로 읽는다', async () => {
    await renderReady();
    type Node = {type: unknown; props: {accessibilityRole?: string; testID?: string}; parent: Node | null};
    const band = screen.getByTestId('shell-bottom');
    const tablists = band.findAll(
      (node: Node) => typeof node.type === 'string' && node.props.accessibilityRole === 'tablist',
      {deep: true},
    );
    expect(tablists).toHaveLength(1);
    const insideTablist = (node: Node | null): boolean => {
      for (let at = node?.parent ?? null; at; at = at.parent) {
        if (at.props.accessibilityRole === 'tablist') return true;
      }
      return false;
    };
    const tabs = ['tab-home', 'tab-inbox', 'tab-search'].map(id => screen.getByTestId(id));
    for (const tab of tabs) {
      expect(tab).toHaveProp('accessibilityRole', 'tab');
      expect(insideTablist(tab as unknown as Node)).toBe(true);
    }
    const plus = screen.getByTestId('shell-plus');
    expect(plus).toHaveProp('accessibilityRole', 'button');
    expect(plus).toHaveProp('accessibilityLabel', '새로 만들기');
    expect(insideTablist(plus as unknown as Node)).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// AC3: + 위 작은 팝오버 (236 · 48 · 6 · 회색 타일 0 · 바깥 누름 실행 0 · 초점 복귀)
// -----------------------------------------------------------------------------
describe('AC3: + 위 작은 팝오버 규격 · 45도 회전 · 바깥 닫힘과 초점 복귀', () => {
  it('폭 236 · 줄 높이 48 · 안 여백 6 · 회색 타일 0개 · + 원 오른쪽 끝 맞춤이다', async () => {
    const rn = jest.requireActual('react-native') as typeof import('react-native');
    const spy = jest.spyOn(rn, 'useWindowDimensions').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });
    await renderReady();
    fireEvent.press(screen.getByTestId('shell-plus'));

    const g = shellGeometry(390);
    const frame = plusMenuGeometry(390);
    expect(frame).toEqual({width: 236, left: 96, right: 58, bottom: 92});
    expect(frame.left + frame.width).toBe(g.plusRight);

    const menu = flat('plus-menu');
    expect(menu).toMatchObject({
      width: 236,
      left: 96,
      bottom: 92,
      padding: 6,
      borderRadius: 20,
      borderWidth: 1,
      borderColor: lightPalette.border,
      backgroundColor: lightPalette.surface,
    });
    expect(menu.gap).toBeUndefined();

    for (const key of ['dm', 'channel', 'ai', 'work']) {
      const row = flat(`plus-menu-${key}`);
      expect([key, row.minHeight]).toEqual([key, 48]);
      // 회색 타일 0개.
      expect([key, row.backgroundColor]).toEqual([key, undefined]);
      const icon = flat(`plus-menu-${key}-icon`);
      expect([key, icon.width, icon.height]).toEqual([key, 20, 20]);
    }
    const labelStyle = StyleSheet.flatten(screen.getByText('새 DM').props.style);
    expect(labelStyle).toMatchObject({fontSize: font.body, lineHeight: line.heading, fontWeight: '600'});
    spy.mockRestore();
  });

  it.each([240, 260, 280, 320, 375, 390, 430])(
    '폭 %ipt에서도 팝오버가 화면 안(SAFE_GUTTER 16pt)에 머문다',
    width => {
      const frame = plusMenuGeometry(width);
      expect(frame.left).toBeGreaterThanOrEqual(SAFE_GUTTER);
      expect(frame.left + frame.width).toBeLessThanOrEqual(width - SAFE_GUTTER);
      if (width >= PLUS_MENU.width + SAFE_GUTTER * 2) {
        expect(frame.width).toBe(236);
      }
    },
  );

  it('열리면 + 글리프가 140ms 애니메이션으로 회전한다', async () => {
    const timing = jest.spyOn(Animated, 'timing');
    await renderReady();
    timing.mockClear();

    fireEvent.press(screen.getByTestId('shell-plus'));
    expect(
      timing.mock.calls.some(
        ([, cfg]) =>
          (cfg as {duration?: number; toValue?: number}).duration === PLUS_ROTATE_MS &&
          (cfg as {toValue?: number}).toValue === 1,
      ),
    ).toBe(true);
    timing.mockRestore();
  });

  it('움직임 줄이기에서는 열면 즉시 45도, 닫으면 0도로 돌아온다', async () => {
    a11y.isReduceMotionEnabled.mockImplementation(() => Promise.resolve(true));
    await renderReady();
    const rotateOf = () =>
      (flat('shell-plus-icon', true).transform as Array<{rotate: string}>)[0].rotate;
    expect(rotateOf()).toBe('0deg');
    fireEvent.press(screen.getByTestId('shell-plus'));
    expect(rotateOf()).toBe('45deg');
    fireEvent.press(screen.getByTestId('plus-menu-scrim', {includeHiddenElements: true}));
    expect(rotateOf()).toBe('0deg');
  });

  it('바깥(스크림) 또는 VoiceOver escape로 닫으면 실행 0회이고 초점이 + 로 돌아간다', async () => {
    const rn = jest.requireActual('react-native') as typeof import('react-native');
    const findHandleSpy = jest
      .spyOn(rn, 'findNodeHandle')
      .mockImplementation((target: unknown) =>
        target !== null && target !== undefined ? 7514 : null,
      );
    const fetchMock = installFetch('owner');
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    await waitFor(() => expect(queryClient?.getQueryData(['roster', WS])).toBeTruthy());
    const callsBefore = fetchMock.mock.calls.length;

    // 1) 바깥 스크림 누름 → 실행 0회, 메뉴 닫힘, 초점 + 복귀.
    fireEvent.press(screen.getByTestId('shell-plus'));
    a11y.setAccessibilityFocus.mockClear();
    fireEvent.press(screen.getByTestId('plus-menu-scrim', {includeHiddenElements: true}));
    expect(screen.queryByTestId('plus-menu')).toBeNull();
    expect(screen.queryByTestId('new-dm-sheet')).toBeNull();
    expect(screen.queryByTestId('new-channel-sheet')).toBeNull();
    expect(screen.queryByTestId('ai-sheet')).toBeNull();
    expect(screen.queryByTestId('work-list-pane')).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(a11y.setAccessibilityFocus).toHaveBeenCalledTimes(1);
    expect(a11y.setAccessibilityFocus).toHaveBeenCalledWith(7514);

    // 2) VoiceOver escape → 실행 0회, 초점 + 복귀.
    fireEvent.press(screen.getByTestId('shell-plus'));
    a11y.setAccessibilityFocus.mockClear();
    act(() => screen.getByTestId('plus-menu-layer').props.onAccessibilityEscape());
    expect(screen.queryByTestId('plus-menu')).toBeNull();
    expect(a11y.setAccessibilityFocus).toHaveBeenCalledTimes(1);
    expect(a11y.setAccessibilityFocus).toHaveBeenCalledWith(7514);

    // 3) 대조: 항목을 골라 닫히면 목적지 시트로 초점이 가므로 + 로 되돌리지 않는다.
    fireEvent.press(screen.getByTestId('shell-plus'));
    a11y.setAccessibilityFocus.mockClear();
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    expect(screen.getByTestId('new-dm-sheet')).toBeTruthy();
    expect(a11y.setAccessibilityFocus).not.toHaveBeenCalled();
    findHandleSpy.mockRestore();
  });
});

// -----------------------------------------------------------------------------
// AC4: 권한(owner/member) × 스위치(WORK_ITEMS_LEDGER_ENABLED) 4조합과 각 목적지
// -----------------------------------------------------------------------------
describe('AC4: 권한과 업무 스위치 4조합에서 항목 3/4개 순서와 각 목적지를 확인한다', () => {
  function visibleMenuItems(): Array<{testID: string; label: string}> {
    const menu = screen.getByTestId('plus-menu');
    return within(menu)
      .getAllByRole('menuitem')
      .map(node => ({
        testID: String(node.props.testID),
        label: String(node.props.accessibilityLabel),
      }));
  }

  it.each([
    {
      name: '권한 있음(owner) · 업무 스위치 끔 → 4항목 (새 DM · 새 채널 · AI · 작업)',
      role: 'owner' as const,
      ledger: false,
      expected: [
        {testID: 'plus-menu-dm', label: '새 DM'},
        {testID: 'plus-menu-channel', label: '새 채널'},
        {testID: 'plus-menu-ai', label: 'AI'},
        {testID: 'plus-menu-work', label: '작업'},
      ],
      workDestinationTestID: 'work-title',
    },
    {
      name: '권한 없음(member) · 업무 스위치 끔 → 3항목 (새 DM · AI · 작업, 새 채널 0개)',
      role: 'member' as const,
      ledger: false,
      expected: [
        {testID: 'plus-menu-dm', label: '새 DM'},
        {testID: 'plus-menu-ai', label: 'AI'},
        {testID: 'plus-menu-work', label: '작업'},
      ],
      workDestinationTestID: 'work-title',
    },
    {
      name: '권한 있음(owner) · 업무 스위치 켬 → 4항목 (새 DM · 새 채널 · AI · 업무)',
      role: 'owner' as const,
      ledger: true,
      expected: [
        {testID: 'plus-menu-dm', label: '새 DM'},
        {testID: 'plus-menu-channel', label: '새 채널'},
        {testID: 'plus-menu-ai', label: 'AI'},
        {testID: 'plus-menu-work', label: '업무'},
      ],
      workDestinationTestID: 'work-items-title',
    },
    {
      name: '권한 없음(member) · 업무 스위치 켬 → 3항목 (새 DM · AI · 업무, 새 채널 0개)',
      role: 'member' as const,
      ledger: true,
      expected: [
        {testID: 'plus-menu-dm', label: '새 DM'},
        {testID: 'plus-menu-ai', label: 'AI'},
        {testID: 'plus-menu-work', label: '업무'},
      ],
      workDestinationTestID: 'work-items-title',
    },
  ])('$name', async ({role, ledger, expected, workDestinationTestID}) => {
    mockLedger = ledger;
    await renderReady(role);

    // 세 탭(홈 · 인박스 · 검색) 어디서나 + 로 같은 메뉴를 열 수 있다.
    for (const tab of ['home', 'inbox', 'search'] as const) {
      fireEvent.press(screen.getByTestId(`tab-${tab}`));
      fireEvent.press(screen.getByTestId('shell-plus'));
      expect(visibleMenuItems()).toEqual(expected);
      if (role === 'member') {
        expect(screen.queryByTestId('plus-menu-channel')).toBeNull();
      }
      fireEvent.press(screen.getByTestId('plus-menu-scrim', {includeHiddenElements: true}));
    }

    // 목적지 ① 새 DM
    fireEvent.press(screen.getByTestId('shell-plus'));
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    expect(screen.getByTestId('new-dm-sheet')).toBeTruthy();
    fireEvent.press(screen.getByTestId('new-dm-close'));
    await waitFor(() => expect(screen.queryByTestId('new-dm-sheet')).toBeNull());

    // 목적지 ② 새 채널 (권한이 있을 때만)
    if (role === 'owner') {
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-channel'));
      expect(screen.getByTestId('new-channel-sheet')).toBeTruthy();
      fireEvent.press(screen.getByTestId('new-channel-close'));
      await waitFor(() => expect(screen.queryByTestId('new-channel-sheet')).toBeNull());
    }

    // 목적지 ③ AI
    fireEvent.press(screen.getByTestId('shell-plus'));
    fireEvent.press(screen.getByTestId('plus-menu-ai'));
    expect(screen.getByTestId('ai-sheet')).toBeTruthy();
    fireEvent.press(screen.getByTestId('page-sheet-scrim', {includeHiddenElements: true}));
    await waitFor(() => expect(screen.queryByTestId('ai-sheet')).toBeNull());

    // 목적지 ④ 작업(스위치 끔) / 업무(스위치 켬)
    fireEvent.press(screen.getByTestId('shell-plus'));
    fireEvent.press(screen.getByTestId('plus-menu-work'));
    await waitFor(() => expect(screen.getByTestId(workDestinationTestID)).toBeTruthy());
  });
});

// -----------------------------------------------------------------------------
// AC5: 7개 언어 사전 · 영어 화면 한글 0글자 · AX5 가려진 조작 0개 · 캡처 표면
// -----------------------------------------------------------------------------
describe('AC5: 7개 언어 사전 · 영어 한글 0글자 · AX5 가려진 조작 0개 · 캡처 표면', () => {
  const LOCALES = ['ko-KR', 'en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;
  const CHROME_KEYS: readonly PlainMessageKey[] = [
    'sidebar.tab.home',
    'sidebar.destinations.inbox',
    'sidebar.tab.search',
    'sidebar.plus.title',
    'sidebar.plus.openHint',
    'sidebar.newDm.title',
    'sidebar.plus.newDmHint',
    'channels.create.phoneTitle',
    'sidebar.plus.newChannelHint',
    'sidebar.ai.title',
    'sidebar.plus.aiHint',
    'sidebar.plus.work',
    'sidebar.plus.workHint',
    'workItems.nav.title',
    'workItems.nav.menuHint',
  ];
  const HANGUL = /[\u3131-\u318e\uac00-\ud7a3]/;

  it('7개 언어 모두에서 하단 탭과 + 메뉴 문구가 비지 않고 읽힌다', () => {
    for (const locale of LOCALES) {
      const svc = createLocaleService(resolveLocaleContext(locale, {languages: [locale]}));
      for (const key of CHROME_KEYS) {
        const text = svc.formatMessage(key);
        expect([locale, key, text.trim().length > 0]).toEqual([locale, key, true]);
      }
      expect(
        svc.formatMessage('sidebar.tab.needsMe', {tab: 'Inbox', count: '3'}).trim().length,
      ).toBeGreaterThan(0);
      expect(
        svc.formatMessage('sidebar.tab.unread', {tab: 'Home'}).trim().length,
      ).toBeGreaterThan(0);
    }
  });

  it('영어 화면(en-US)에 새로 남은 한글 문구는 0글자이다', async () => {
    const controller = await createMobileLocaleController({
      port: {
        readPreference: () => 'en-US',
        writePreference: () => {},
        readDevice: () => ({languages: ['en-US'], timeZone: 'America/Los_Angeles'}),
      },
    });
    const items: readonly PlusMenuItem[] = [
      {key: 'dm', icon: 'dm', labelKey: 'sidebar.newDm.title', hintKey: 'sidebar.plus.newDmHint', onPress: () => {}},
      {key: 'channel', icon: 'channel', labelKey: 'channels.create.phoneTitle', hintKey: 'sidebar.plus.newChannelHint', onPress: () => {}},
      {key: 'ai', icon: 'agent', labelKey: 'sidebar.ai.title', hintKey: 'sidebar.plus.aiHint', onPress: () => {}},
      {key: 'work', icon: 'work', ...workMenuEntry(true), onPress: () => {}},
    ];

    render(
      <FixedScheme scheme="light">
        <MobileLocaleProvider createController={async () => controller}>
          <ShellBottomBar
            current="inbox"
            inboxCount={3}
            homeUnread
            onSelect={() => {}}
            onPlus={() => {}}
            plusOpen
          />
          <PlusMenu items={items} onClose={() => {}} />
        </MobileLocaleProvider>
      </FixedScheme>,
    );
    await waitFor(() => expect(screen.queryByTestId('locale-boot')).toBeNull());

    for (const id of ['tab-home', 'tab-inbox', 'tab-search', 'shell-plus']) {
      const node = screen.getByTestId(id, {includeHiddenElements: true});
      expect([id, String(node.props.accessibilityLabel)]).not.toEqual([
        id,
        expect.stringMatching(HANGUL),
      ]);
      if (node.props.accessibilityHint) {
        expect([id, String(node.props.accessibilityHint)]).not.toEqual([
          id,
          expect.stringMatching(HANGUL),
        ]);
      }
    }
    for (const key of ['dm', 'channel', 'ai', 'work']) {
      const node = screen.getByTestId(`plus-menu-${key}`);
      expect(String(node.props.accessibilityLabel)).not.toMatch(HANGUL);
      expect(String(node.props.accessibilityHint)).not.toMatch(HANGUL);
    }
    expect(screen.getByText('New DM')).toBeTruthy();
    expect(screen.getByText('New channel')).toBeTruthy();
    expect(screen.getByText('AI')).toBeTruthy();
    expect(screen.getByText('Work')).toBeTruthy();
  });

  it.each([320, 375, 390])(
    '가장 큰 글자(AX5 · fontScale 3.571 · 폭 %ipt)에서도 가려진 조작이 0개이고 줄 높이가 비례한다',
    width => {
      const rn = jest.requireActual('react-native') as typeof import('react-native');
      const spy = jest.spyOn(rn, 'useWindowDimensions').mockReturnValue({
        width,
        height: 812,
        scale: 3,
        fontScale: 3.571,
      });
      const items: readonly PlusMenuItem[] = [
        {key: 'dm', icon: 'dm', labelKey: 'sidebar.newDm.title', hintKey: 'sidebar.plus.newDmHint', onPress: () => {}},
        {key: 'channel', icon: 'channel', labelKey: 'channels.create.phoneTitle', hintKey: 'sidebar.plus.newChannelHint', onPress: () => {}},
        {key: 'ai', icon: 'agent', labelKey: 'sidebar.ai.title', hintKey: 'sidebar.plus.aiHint', onPress: () => {}},
        {key: 'work', icon: 'work', ...workMenuEntry(false), onPress: () => {}},
      ];
      render(
        <FixedScheme scheme="dark">
          <ShellBottomBar
            current="home"
            inboxCount={12}
            homeUnread
            onSelect={() => {}}
            onPlus={() => {}}
            plusOpen
          />
          <PlusMenu items={items} onClose={() => {}} />
        </FixedScheme>,
      );

      // 하단 탭 3개 + 원형 + 단추 모두 존재하고 폭이 겹치지 않음.
      const g = shellGeometry(width);
      expect(g.plusLeft).toBeGreaterThan(g.barRight);
      for (const id of ['tab-home', 'tab-inbox', 'tab-search', 'shell-plus']) {
        expect(screen.getByTestId(id, {includeHiddenElements: true})).toBeTruthy();
      }
      // 팝오버가 화면 좌우 여백 안에 들어오고, 4항목 모두 최소 높이 48pt · 상한 배율 비례 줄 높이 유지.
      const menu = flat('plus-menu');
      expect(menu.left).toBeGreaterThanOrEqual(SAFE_GUTTER);
      expect((menu.left as number) + (menu.width as number)).toBeLessThanOrEqual(
        width - SAFE_GUTTER,
      );
      expect(menu.backgroundColor).toBe(darkPalette.surface);
      const expectedLineHeight = Math.round(line.heading * BAR_CONTROL_MAX_SCALE);
      for (const label of ['새 DM', '새 채널', 'AI', '작업']) {
        const textNode = screen.getByText(label);
        expect(textNode.props.maxFontSizeMultiplier).toBe(BAR_CONTROL_MAX_SCALE);
        expect(StyleSheet.flatten(textNode.props.style).lineHeight).toBe(expectedLineHeight);
      }
      for (const key of ['dm', 'channel', 'ai', 'work']) {
        expect(flat(`plus-menu-${key}`).minHeight).toBeGreaterThanOrEqual(48);
      }
      spy.mockRestore();
    },
  );

  it('시뮬레이터 캡처 표면(스크롤 끝 · 업무 켬+권한 없음)이 밝게/어둡게에서 정상 렌더된다', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const scrollEnd = render(
        <FixedScheme scheme={scheme}>
          <BottomChromeSurface which="scroll-end" />
        </FixedScheme>,
      );
      expect(screen.getByTestId('bottom-chrome-scroll-end-list')).toBeTruthy();
      expect(screen.getByTestId('shell-tabbar')).toBeTruthy();
      expect(screen.getByTestId('shell-plus')).toBeTruthy();
      scrollEnd.unmount();

      const workMember = render(
        <FixedScheme scheme={scheme}>
          <BottomChromeSurface which="menu-work-member" />
        </FixedScheme>,
      );
      expect(screen.getByTestId('plus-menu')).toBeTruthy();
      expect(screen.getByTestId('plus-menu-dm')).toBeTruthy();
      expect(screen.queryByTestId('plus-menu-channel')).toBeNull();
      expect(screen.getByTestId('plus-menu-ai')).toBeTruthy();
      expect(within(screen.getByTestId('plus-menu-work')).getByText('업무')).toBeTruthy();
      workMember.unmount();
    }
  });
});
