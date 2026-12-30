import type {Member} from '@momo/core/lib/api';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import {personalExternalRegistrationQueryKey} from '@momo/core/features/hostedAgents/api';
import {contrast} from '@momo/core/design/color';
import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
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
import {AccessibilityInfo, Animated, Dimensions, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {BAR_CONTROL_MAX_SCALE} from '../src/design/atoms';
import {DS2_COMBOS} from '../src/design/ds2Tokens';
import {EASE_OUT, TAB_FADE_MS} from '../src/design/motion';
import {GlassSurface, LiquidGlassAllowed, resetBlurSupportForTests, resetLiquidGlassSupportForTests} from '../src/design/glass';
import {HOME_ICONS} from '../src/design/icons';
import {__resetEntryDrafts} from '../src/lib/entryDrafts';
import {setHapticMode} from '../src/lib/haptics';
import {SHEET_RADIUS, SHEET_TOP} from '../src/design/PageSheet';
import {GroupCard, InputPill} from '../src/design/sheetParts';
import {
  FAR_SLOW_DRAG,
  describeCloseContract,
  dragBody,
  imageSources,
  radioRows,
  releaseReduceMotion,
  setReduceMotion as setSheetReduceMotion,
} from './fixtures/sheetContract';
import {captureNativeDismiss, finishNativeDismiss, isModalDown} from './fixtures/nativeDismiss';
import {Avatar} from '../src/features/conversation/Avatar';
import {
  darkPalette,
  lightPalette,
  paletteFrom,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../src/design/tokens';
import AppShell from '../src/shell/AppShell';
import {PLUS_MENU, plusMenuGeometry} from '../src/shell/PlusMenu';
import {
  barWidthFor,
  CAPSULE_SPRING,
  PLUS_ICON,
  SHELL,
  shellGeometry,
  tabWidthFor,
} from '../src/shell/ShellChrome';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {
  installAppClock,
  SHELL_WAIT_TEST_TIMEOUT_MS,
} from './fixtures/fakeClock';

// =============================================================================
// DS2-2 (#2714) — 폰 셸: 알약 탭바 + 페이지 시트 (ADR-0189 D1)
// DS2-2b (#2750) — 가운데 정렬된 작은 알약 + 옆의 작은 + 원 + 가벼운 + 메뉴
//
// 이 파일이 재는 것은 수용기준 다섯이다:
//
//   1. 탭(홈 · 내 업무 · 인박스, #8126) + 「+」, 그리고 옛 FAB 시트의 기능(에이전트 부르기, 작업 콘솔, 사람 골라
//      DM)이 + 메뉴(에이전트 부르기는 AI 시트 안)에서 손실 없이 닿는다. 새 채널은 소유자·관리자에게만 선다.
//   2. + 메뉴는 팝오버다: 바깥·escape·탭 전환으로 닫히고, 무거운 일만 시트로 넘긴다.
//   3. 유리가 투명도 줄이기에 반응한다(불투명), 블러가 없으면 94% 로 대체한다.
//   4. 탭바·+·메뉴의 대비가 바닥 **정지점 전부**에서 선다. 터치 44pt, VoiceOver 라벨.
//   5. (캡처는 PR 본문의 몫이다.)
//
// 기하는 `ShellChrome`·`PlusMenu` 머리의 사양 표(Buzz 실측, 시안 A 재질)와 **같은
// 숫자**인지 렌더 트리에서 읽는다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = 'cccccccc-1111-4111-8111-cccccccccccc';
const PERSON_ID = 'dddddddd-1111-4111-8111-dddddddddddd';
const BASE = 'https://api.example.com';
const registrationUrl = `${BASE}/v1/workspaces/${WS}/members/me/personal-external-registration`;

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '한지후',
  handle: 'jihu',
};

function rosterMember(fields: Record<string, unknown>) {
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
    ...fields,
  };
}

const ROSTER = [
  rosterMember({id: SELF_ID, displayName: '한지후', handle: 'jihu'}),
  rosterMember({id: AGENT_ID, kind: 'agent', displayName: '김인턴', handle: 'kim-intern'}),
  rosterMember({id: PERSON_ID, displayName: '박세은', handle: 'seeun'}),
];

const DM_CHANNEL = {
  id: 'ch-dm-seeun',
  workspaceId: WS,
  kind: 'dm',
  name: null,
  muted: false,
  memberIds: [SELF_ID, PERSON_ID],
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** 시험이 명부의 「박세은」 행에 싣는 접속 여부(#4692). `undefined` 는 서버가 말하지 않았다는 뜻이다. */
let personOnline: boolean | undefined;

function installFetch(
  mentions = 0,
  selfRole?: 'owner' | 'admin' | 'member' | 'guest',
  createStatus: number | 'hang' = 201,
): jest.Mock {
  const roster = ROSTER.map(row => {
    const id = (row as {id?: string}).id;
    if (id === SELF_ID && selfRole) return {...row, role: selfRole};
    if (id === PERSON_ID && personOnline !== undefined) return {...row, online: personOnline};
    return row;
  });
  // 만든 뒤의 재조회는 끝나지 않는다 — 새 채널이 캐시에 있다면 그것은 재조회가 아니라
  // 시트의 업서트(`upsertChannel`)가 넣은 것이다. 명부도 같다(#5784): 만든 내가 명부의 그 채널 멤버로
  // 서 있다면 다시 읽기가 아니라 시트가 먼저 넣은 것이고, 추가한 사람이 「멤버」로 서면 낙관적 갱신이다.
  let createdOnce = false;
  const mock = jest.fn(async (url: string, init?: RequestInit) => {
    if (url === registrationUrl && (init?.method ?? 'GET') === 'GET') {
      return jsonResponse(200, {canRegister: true});
    }
    if (url.includes('/dms') && init?.method === 'POST') {
      return jsonResponse(200, {channel: DM_CHANNEL, created: true});
    }
    // 채널에 멤버 추가(#5784) — 멤버십 한 줄로 답한다.
    const added = url.match(/\/channels\/([^/]+)\/members$/);
    if (added && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as {memberId: string; role?: string};
      return jsonResponse(201, {
        membership: {
          id: `m-${body.memberId}`,
          workspaceId: WS,
          channelId: added[1],
          memberId: body.memberId,
          role: body.role ?? 'member',
          joinedAtMs: 0,
        },
      });
    }
    if (url.endsWith('/channels') && init?.method === 'POST') {
      // 서버가 끝내 답하지 않는다 — 만드는 중 상태를 붙든다.
      if (createStatus === 'hang') return new Promise<Response>(() => {});
      if (createStatus !== 201) {
        return jsonResponse(createStatus, {error: 'conflict', message: 'exists'});
      }
      const body = JSON.parse(String(init.body)) as {kind: string; name: string};
      const channel = {id: 'ch-new', workspaceId: WS, kind: body.kind, name: body.name, muted: false};
      createdOnce = true;
      return jsonResponse(201, {
        channel,
        creatorMembership: {
          id: 'm-1',
          workspaceId: WS,
          channelId: 'ch-new',
          memberId: SELF_ID,
          role: 'owner',
          joinedAtMs: 0,
        },
      });
    }
    if (url.includes('/reactions')) return jsonResponse(200, {});
    if (url.includes('/work-sessions')) return jsonResponse(200, {sessions: []});
    if (url.includes('/work-hosts')) return jsonResponse(200, {hosts: []});
    // 업무가 켜진 서버다: 하단 줄에 「내 업무」 칸이 있다(#8126).
    if (url.includes('/projects')) return jsonResponse(200, {projects: []});
    if (url.includes('/work-items')) return jsonResponse(200, {workItems: [], counts: {}});
    if (url.includes('/channels') && !url.includes('/messages')) {
      if (createdOnce) return new Promise<Response>(() => {});
      return jsonResponse(200, {
        channels: [
          {id: 'ch-general', workspaceId: WS, kind: 'public', name: 'general', muted: false},
        ],
      });
    }
    if (url.includes('/roster')) {
      if (createdOnce) return new Promise<Response>(() => {});
      return jsonResponse(200, {members: roster});
    }
    if (url.includes('/read-state')) {
      return jsonResponse(200, {
        read_states: [
          {
            channel_id: 'ch-general',
            last_read_seq: 10,
            latest_seq: 13,
            unread_count: 3,
            mention_count: mentions,
          },
        ],
      });
    }
    if (url.includes('/messages')) return jsonResponse(200, {messages: []});
    if (url.includes('/approvals')) return jsonResponse(200, {approvals: []});
    if (url.includes('/agent-runs') || url.includes('/runs')) {
      return jsonResponse(200, {runs: []});
    }
    if (url.includes('/pins')) return jsonResponse(200, {pins: []});
    throw new Error(`unrouted request: ${url}`);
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

/** 업무가 켜진 서버라 「내 업무」 칸까지 서면 다 선 것이다. 게스트에게는 그 칸이 없다. */
async function renderReady({guest = false} = {}) {
  renderShell();
  await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
  await waitFor(() => expect(screen.queryAllByTestId('tab-work')).toHaveLength(guest ? 0 : 1));
}

/** `jest.setup.js` 의 expo-haptics 대역이 기록한 요청들(#3580). */
const hapticCalls = (jest.requireMock('expo-haptics') as {__calls: string[]}).__calls;

const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

beforeEach(() => {
  personOnline = undefined;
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
  resetBlurSupportForTests();
  resetLiquidGlassSupportForTests();
  hapticCalls.length = 0;
});

/**
 * 프리셋의 `AccessibilityInfo` 는 이미 `jest.fn` 이라 `spyOn` 이 같은 함수를 돌려주고,
 * `restoreAllMocks` 는 그 구현을 **지운다**. 그래서 되돌리지 않고 매번 기본값을
 * 다시 세운다 — 한 시험의 「투명도 줄이기 켜짐」이 다음 시험으로 새지 않게.
 */
const a11y = AccessibilityInfo as unknown as {
  isReduceTransparencyEnabled: jest.Mock;
  addEventListener: jest.Mock;
};

beforeEach(() => {
  a11y.isReduceTransparencyEnabled.mockImplementation(() => Promise.resolve(false));
  a11y.addEventListener.mockImplementation(() => ({remove: () => {}}));
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  resetBlurSupportForTests();
  resetLiquidGlassSupportForTests();
  jest.useRealTimers();
});

const flat = (testID: string) =>
  StyleSheet.flatten(screen.getByTestId(testID).props.style);

/** 하단 줄의 탭, 왼쪽부터. 얼굴 칸은 인박스 바로 앞이라 인박스가 넷째 자리다. */
const BAR = [
  ['home', '홈', 0],
  ['inbox', '인박스', 1],
  ['work', '내 업무', 3],
] as const;

// ---- 1. 탭 + FAB, 기능 손실 0 ------------------------------------------------

/** + 를 눌러 메뉴를 연다. */
function openMenu() {
  fireEvent.press(screen.getByTestId('shell-plus'));
  expect(screen.getByTestId('plus-menu')).toBeTruthy();
}

describe('탭과 + (ADR-0189 D1, #2750 · #8126)', () => {
  it('탭은 홈 · 인박스 · 내 업무이고, 검색 · 에이전트 · 채널 탭은 없다', async () => {
    installFetch();
    await renderReady();
    expect(screen.getAllByRole('tab').map(node => node.props.testID)).toEqual(BAR.map(([tab]) => `tab-${tab}`));
    for (const [tab, name] of BAR) {
      // 배지가 있으면 라벨이 그 뜻을 덧붙인다(#3342) — 이름이 앞에 서는 것이 이 시험의 몫이다.
      expect(String(screen.getByTestId(`tab-${tab}`).props.accessibilityLabel)).toMatch(new RegExp(`^${name}`));
    }
    expect(screen.getByTestId('tab-home').props.accessibilityState).toEqual({
      selected: true,
    });
    // + 는 행위다 — 탭 목록의 네 번째 자리가 아니다.
    const plus = screen.getByTestId('shell-plus');
    expect(plus).toHaveProp('accessibilityRole', 'button');
    expect(plus).toHaveProp('accessibilityLabel', '새로 만들기');
    expect(plus.props.accessibilityState).toEqual({expanded: false});
    // 힌트는 행을 읊지 않는다 — 행은 역할·서버 표면에 따라 달라진다(review M2).
    expect(plus).toHaveProp('accessibilityHint', '만들기 메뉴를 열어요.');
    // 조상 사슬을 거슬러 올라가며 tablist 를 찾는다: 탭은 그 안에, + 는 그 밖에.
    type Node = {props: {accessibilityRole?: string}; parent: Node | null};
    const insideTablist = (node: Node | null): boolean => {
      for (let at = node?.parent ?? null; at; at = at.parent) {
        if (at.props.accessibilityRole === 'tablist') return true;
      }
      return false;
    };
    expect(insideTablist(screen.getByTestId('tab-home') as unknown as Node)).toBe(true);
    expect(insideTablist(plus as unknown as Node)).toBe(false);
  });

  it('인박스 알약이 「나에게 필요한 일」 수를 들고, 라벨이 그 수를 말한다 (#3342)', async () => {
    installFetch(2);
    await renderReady();
    await waitFor(() => expect(screen.getByTestId('tab-dot-inbox')).toBeTruthy());
    expect(screen.getByTestId('tab-dot-inbox')).toHaveTextContent('2');
    expect(screen.getByTestId('tab-inbox')).toHaveProp(
      'accessibilityLabel',
      '인박스, 나에게 필요한 일 2개',
    );
  });

  it.each([[1, 1], [1.4, 1.4], [3.1, BAR_CONTROL_MAX_SCALE]])('글자 %d배: 수의 알약이 %d배로 커지고 가운데는 그대로다 (#8126)', async (fontScale, by) => {
    const sizes = {window: Dimensions.get('window'), screen: Dimensions.get('screen')};
    act(() => Dimensions.set({window: {...sizes.window, fontScale}, screen: {...sizes.screen, fontScale}}));
    try {
      installFetch(2);
      await renderReady();
      await waitFor(() => expect(screen.getByTestId('tab-dot-inbox')).toBeTruthy());
      const dot = StyleSheet.flatten(screen.getByTestId('tab-dot-inbox').props.style);
      expect([dot.height, dot.minWidth, dot.borderRadius * 2]).toEqual([SHELL.dot * by, SHELL.dot * by, SHELL.dot * by]);
      expect(dot.top + dot.height / 2).toBe(8 + SHELL.dot / 2);
    } finally {
      act(() => Dimensions.set(sizes));
    }
  });

  it('검색은 홈 머리의 찾기 단추가 열고, 누르기 전에는 마운트되지 않는다 — 보는 동안 하단 줄은 홈을 가리킨다 (#8126)', async () => {
    installFetch();
    await renderReady();
    expect(screen.queryByTestId('search-input')).toBeNull();
    fireEvent.press(screen.getByTestId('home-search'));
    expect(screen.getByTestId('search-input')).toBeTruthy();
    // 탭이라 「닫는」 층이 없다(#5365).
    expect(screen.queryByLabelText(/닫기$/)).toBeNull();
    expect(screen.getByTestId('tab-home').props.accessibilityState).toEqual({selected: true});
    for (const tab of ['work', 'inbox']) expect(screen.getByTestId(`tab-${tab}`).props.accessibilityState).toEqual({selected: false});
  });

  it('검색은 칸 안 지우기로 검색어만 지우고, 하단 줄의 홈이나 오른쪽 X 로 홈에 돌아간다 (#7513 Q10 · #8126)', async () => {
    installFetch();
    await renderReady();
    fireEvent.press(screen.getByTestId('home-search'));
    fireEvent.changeText(screen.getByTestId('search-input'), '배포');

    fireEvent.press(screen.getByTestId('search-clear'));
    expect(screen.getByTestId('search-input').props.value).toBe('');

    for (const out of ['tab-home', 'search-exit']) {
      fireEvent.press(screen.getByTestId(out));
      expect(screen.queryByTestId('search-input')).toBeNull();
      expect(screen.getByTestId('sidebar-list')).toBeTruthy();
      expect(screen.getByTestId('tab-home').props.accessibilityState).toEqual({selected: true});
      fireEvent.press(screen.getByTestId('home-search'));
    }
  });

  it('+ → 「AI」가 AI 시트를 열고, 시트의 「에이전트 부르기」가 에이전트 목록을 연다 (사라진 에이전트 탭의 문)', async () => {
    installFetch();
    await renderReady();
    openMenu();
    expect(
      screen.getByTestId('shell-plus', {includeHiddenElements: true}).props
        .accessibilityState,
    ).toEqual({expanded: true});
    fireEvent.press(screen.getByTestId('plus-menu-ai'));
    // 메뉴가 접히고 AI 시트가 선다. 목록은 아직 열리지 않았다.
    expect(screen.queryByTestId('plus-menu')).toBeNull();
    expect(screen.getByTestId('ai-sheet')).toBeTruthy();
    expect(screen.queryByTestId('agent-list-pane')).toBeNull();
    fireEvent.press(screen.getByTestId('ai-row-agents'));
    // 시트가 먼저 미끄러져 내려간 뒤에 목록이 열린다(#4458) — 누른 순간에는 시트가 아직 서 있고 목록은 없다.
    expect(screen.getByTestId('ai-sheet')).toBeTruthy();
    expect(screen.queryByTestId('agent-list-pane')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('ai-sheet')).toBeNull(), {timeout: 8000});
    await waitFor(() => expect(screen.getByTestId('agent-list-pane')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('agents-title')).toBeTruthy());
    // 층의 나가는 길이 있다.
    fireEvent.press(screen.getByLabelText('에이전트 목록 닫기'));
    expect(screen.getByTestId('tab-home').props.accessibilityState).toEqual({
      selected: true,
    });
  });

  it('「작업」 행은 코드 실행 호스트가 없어도 선다 (ADR-0202 D3·D6, #3842)', async () => {
    installFetch();
    await renderReady();
    openMenu();
    // jest 기본 서버 표면에는 작업 콘솔(호스트)이 없다. 그래도 「작업」은 어느 에이전트에게든 맡긴
    // 일의 결과 화면이라(호스팅 에이전트의 일은 호스트 없이 생긴다) 선다.
    await waitFor(() => expect(screen.getByTestId('plus-menu-work')).toBeTruthy());
    expect(screen.getByTestId('plus-menu-work')).toHaveProp('accessibilityLabel', '작업');
  });

  it('메뉴의 행은 새 DM · 새 채널 · AI · 작업 순서이고, 모두 메뉴 항목이다 — 옛 AI 행들은 없다', async () => {
    installFetch();
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
    const rows = screen
      .UNSAFE_root.findAll(
        (node: {props: {testID?: string; accessibilityRole?: string}}) =>
          /^plus-menu-[a-z]+$/.test(node.props.testID ?? '') &&
          node.props.accessibilityRole === 'menuitem',
      )
      .map((node: {props: {testID?: string}}) => node.props.testID)
      .filter((id: string | undefined, i: number, all: Array<string | undefined>) =>
        all.indexOf(id) === i,
      );
    expect(rows).toEqual([
      'plus-menu-dm',
      'plus-menu-channel',
      'plus-menu-ai',
      'plus-menu-work',
    ]);
    // 옛 세 행은 AI 시트 안으로 들어갔다. 메뉴에 남아 있으면 같은 문이 두 곳에 서는 것이다.
    for (const gone of ['agents', 'delegate', 'ask-mac']) {
      expect([gone, screen.queryByTestId(`plus-menu-${gone}`) !== null]).toEqual([gone, false]);
    }
    expect(screen.getByTestId('plus-menu-ai')).toHaveProp('accessibilityLabel', 'AI');
    expect(screen.getByTestId('plus-menu-dm')).toHaveProp('accessibilityLabel', '새 DM');
    expect(screen.getByTestId('plus-menu-channel')).toHaveProp(
      'accessibilityLabel',
      '새 채널',
    );
  });

  it('새 채널 행은 소유자·관리자에게만 선다 (ADR-0128)', async () => {
    installFetch(0, 'member');
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-dm')).toBeTruthy());
    // 명단이 도착한 뒤에도 없다.
    await waitFor(() => expect(queryClient?.getQueryData(['roster', WS])).toBeTruthy());
    expect(screen.queryByTestId('plus-menu-channel')).toBeNull();
  });

  it('새 DM 의 사람 아바타는 카드 위에서 원이 선다 — 바닥을 muted 로 준다 (카드와 같은 면이면 이니셜만 떠 보인다)', async () => {
    installFetch();
    await renderReady();
    openMenu();
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    await waitFor(() => expect(screen.getByTestId('new-dm-person-seeun')).toBeTruthy());
    // 목록 안의 아바타만 본다(뒤 화면의 것은 이 시트의 일이 아니다).
    const avatars = within(screen.getByTestId('new-dm-list')).UNSAFE_getAllByType(Avatar);
    expect(avatars.length).toBeGreaterThan(0);
    for (const avatar of avatars) expect(avatar.props.ground).toBe('muted');
  });

  describe('새 DM 의 사람 줄: 접속 점 (#4692)', () => {
    const dotOf = () =>
      within(screen.getByTestId('new-dm-person-seeun')).queryByTestId('new-dm-status-dot-seeun', {
        includeHiddenElements: true,
      });
    const openSheet = async () => {
      await renderReady();
      openMenu();
      fireEvent.press(screen.getByTestId('plus-menu-dm'));
      await waitFor(() => expect(screen.getByTestId('new-dm-person-seeun')).toBeTruthy());
    };

    it('접속 중은 채운 초록 점이고, 낭독 라벨이 낱말을 잇는다', async () => {
      personOnline = true;
      installFetch();
      await openSheet();
      await waitFor(() => expect(dotOf()).toBeTruthy());
      expect([lightPalette.ok, darkPalette.ok]).toContain(
        StyleSheet.flatten(dotOf()!.props.style).backgroundColor,
      );
      expect(screen.getByTestId('new-dm-person-seeun')).toHaveProp(
        'accessibilityLabel',
        '박세은, @seeun, 사람, 온라인',
      );
    });

    it('접속 없음은 회색으로 채운 원이다 (#6023) — 채운 초록과 색으로 갈린다', async () => {
      personOnline = false;
      installFetch();
      await openSheet();
      await waitFor(() => expect(dotOf()).toBeTruthy());
      const style = StyleSheet.flatten(dotOf()!.props.style);
      // 채움은 웹 --ink-muted 와 같은 역할(textMuted), 고리는 없다.
      expect([lightPalette.textMuted, darkPalette.textMuted]).toContain(style.backgroundColor);
      expect(style.borderWidth).toBe(0);
      expect(screen.getByTestId('new-dm-person-seeun')).toHaveProp(
        'accessibilityLabel',
        '박세은, @seeun, 사람, 오프라인',
      );
    });

    it('서버가 접속 여부를 말하지 않았으면 점도 낱말도 없다 — 모름은 오프라인이 아니다', async () => {
      installFetch();
      await openSheet();
      expect(dotOf()).toBeNull();
      expect(screen.getByTestId('new-dm-person-seeun')).toHaveProp(
        'accessibilityLabel',
        '박세은, @seeun, 사람',
      );
    });

    it('에이전트 줄에는 점이 없다', async () => {
      personOnline = true;
      installFetch();
      await openSheet();
      expect(
        within(screen.getByTestId('new-dm-person-kim-intern')).queryByTestId(
          'new-dm-status-dot-kim-intern',
          {includeHiddenElements: true},
        ),
      ).toBeNull();
    });
  });

  it('새 DM 의 빈 상태 문장이 `hangul-word` 줄바꿈 전략을 든다 (design-review #4318 r4 M3)', async () => {
    installFetch();
    await renderReady();
    openMenu();
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    await waitFor(() => expect(screen.getByTestId('new-dm-person-seeun')).toBeTruthy());
    fireEvent.changeText(screen.getByTestId('new-dm-search'), '없는사람');
    await waitFor(() => expect(screen.getByTestId('new-dm-empty')).toBeTruthy());
    expect(screen.getByTestId('new-dm-empty').props.lineBreakStrategyIOS).toBe('hangul-word');
    expect(screen.getByTestId('new-dm-empty')).toHaveTextContent("'없는사람'에 맞는 사람이 없어요");
  });

  it('「새 DM」 의 에이전트 줄은 데려온 사람의 이름까지 말하고, 사람의 줄은 지금 그대로다 (#8092)', async () => {
    const agent = ROSTER[1] as {ownerHumanId?: string; executionPlace?: string};
    Object.assign(agent, {ownerHumanId: PERSON_ID, executionPlace: 'external_connection'});
    try {
      installFetch();
      await renderReady();
      openMenu();
      fireEvent.press(screen.getByTestId('plus-menu-dm'));
      const row = await screen.findByTestId('new-dm-person-kim-intern');
      expect(row).toHaveTextContent(/@kim-intern · 에이전트 · 박세은/);
      expect(row.props.accessibilityLabel).toContain('@kim-intern, 에이전트, 박세은');
      expect(screen.getByTestId('new-dm-person-seeun')).toHaveTextContent(/@seeun · 사람$/);
    } finally {
      delete agent.ownerHumanId;
      delete agent.executionPlace;
    }
  });

  it('+ → 「새 DM」 → 사람을 고르면 DM 을 열고 그 대화로 간다', async () => {
    const fetchMock = installFetch();
    await renderReady();
    openMenu();
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    expect(screen.queryByTestId('plus-menu')).toBeNull();
    expect(screen.getByTestId('new-dm-sheet')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('new-dm-person-seeun')).toBeTruthy());
    // 옛 시트의 두 문은 메뉴로 옮겼다 — 시트에는 사람만 있다.
    expect(screen.queryByTestId('new-message-agents')).toBeNull();
    // 나 자신은 목록에 없다.
    expect(screen.queryByTestId('new-dm-person-jihu')).toBeNull();
    fireEvent.changeText(screen.getByTestId('new-dm-search'), '세은');
    expect(screen.queryByTestId('new-dm-person-kim-intern')).toBeNull();
    fireEvent.press(screen.getByTestId('new-dm-person-seeun'));
    await waitFor(() => expect(screen.getByTestId('conversation-pane')).toBeTruthy());
    const post = fetchMock.mock.calls.find(
      ([url, init]) => String(url).includes('/dms') && init?.method === 'POST',
    );
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({memberId: PERSON_ID});
    expect(screen.queryByTestId('new-dm-sheet')).toBeNull();
  });

  it('+ → 「새 채널」 → 이름·공개 범위로 POST 하고 그 채널로 간다', async () => {
    const fetchMock = installFetch();
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
    fireEvent.press(screen.getByTestId('plus-menu-channel'));
    expect(screen.getByTestId('new-channel-sheet')).toBeTruthy();
    // 규칙은 처음부터 칸 밑에 선다(웹과 같은 자리).
    expect(screen.getByTestId('new-channel-name-rule')).toHaveTextContent(
      '글자, 숫자, 하이픈(-), 밑줄(_)로 80자까지. 빈칸은 -로 바뀌고 영문 대문자는 소문자로 저장돼요.',
    );
    // VoiceOver 는 같은 규칙을 힌트로 듣는다.
    expect(screen.getByTestId('new-channel-name')).toHaveProp(
      'accessibilityHint',
      '글자, 숫자, 하이픈(-), 밑줄(_)로 80자까지. 빈칸은 -로 바뀌고 영문 대문자는 소문자로 저장돼요.',
    );
    // 빈 이름으로는 만들 수 없다.
    expect(screen.getByTestId('new-channel-create').props.accessibilityState).toMatchObject(
      {disabled: true},
    );
    fireEvent.changeText(screen.getByTestId('new-channel-name'), '-bad');
    expect(screen.getByTestId('new-channel-name-issue')).toHaveTextContent(
      /처음과 끝은 글자나 숫자/,
    );
    fireEvent.changeText(screen.getByTestId('new-channel-name'), ' Design-Review ');
    expect(screen.queryByTestId('new-channel-name-issue')).toBeNull();
    fireEvent.press(screen.getByTestId('new-channel-kind-private'));
    expect(
      screen.getByTestId('new-channel-kind-private').props.accessibilityState,
    ).toEqual({selected: true});
    // iOS 가 새 채널 시트의 Modal 을 「다 내렸다」고 알릴 핸들러 — Modal 이 서 있을 때 잡는다(`fixtures/nativeDismiss`).
    const signal = captureNativeDismiss('new-channel-sheet');
    fireEvent.press(screen.getByTestId('new-channel-create'));
    // 「멤버 추가」는 다른 Modal 이다(#5417·검수 r1 B1). 슬라이드가 끝나 그릇이 새 채널 Modal 을 내린 순간(= iOS 의 신호 전)에 멤버 추가
    // 시트가 이미 마운트돼 있으면 한 화면 갱신에 두 Modal 이 겹친 것이고, iOS 는 그 제시를 거절해 시트가 영영 안 뜬다(시뮬레이터 4/4).
    await waitFor(() => expect(isModalDown('new-channel-sheet')).toBe(true), {timeout: 8000});
    expect(
      screen.queryByTestId('channel-member-add-sheet', {includeHiddenElements: true}),
    ).toBeNull();
    signal();
    await waitFor(() => expect(screen.getByTestId('conversation-pane')).toBeTruthy());
    const post = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith(`/workspaces/${WS}/channels`) && init?.method === 'POST',
    );
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      kind: 'private',
      name: 'design-review',
    });
    expect(screen.queryByTestId('new-channel-sheet')).toBeNull();
    // 새 채널이 목록 캐시에 바로 들어간다.
    const cached = queryClient?.getQueryData<Array<{id: string}>>(['channels', WS]);
    expect(cached?.some(channel => channel.id === 'ch-new')).toBe(true);

    // 비공개 채널이라 새 채널 안에서 「멤버 추가」 시트가 이어서 선다(#5784). 만든 채널의 이름을 말한다.
    await waitFor(() => expect(screen.getByTestId('channel-member-add-sheet')).toBeTruthy());
    expect(screen.getByTestId('channel-member-add-lead')).toHaveTextContent(
      'design-review 채널을 만들었어요. 비공개 채널은 추가한 멤버에게만 보여요.',
    );
    // 명부에는 만든 내가 이미 이 채널의 멤버로 들어가 있다(머리의 멤버 수 0 → 1).
    const rosterNow = queryClient?.getQueryData<Array<{id: string; channelIds: string[]}>>([
      'roster',
      WS,
    ]);
    expect(rosterNow?.find(row => row.id === SELF_ID)?.channelIds).toContain('ch-new');
    // 나는 고를 사람에 없고, 사람·에이전트가 선다.
    await waitFor(() => expect(screen.getByTestId('channel-member-add-person-seeun')).toBeTruthy());
    expect(screen.queryByTestId('channel-member-add-person-jihu')).toBeNull();
    expect(screen.getByTestId('channel-member-add-person-kim-intern')).toBeTruthy();
    // 누르면 그 사람이 채널에 추가되고, 줄은 그 자리에서 「멤버」가 된다(시트는 닫히지 않는다).
    fireEvent.press(screen.getByTestId('channel-member-add-person-seeun'));
    await waitFor(() =>
      expect(screen.getByTestId('channel-member-add-person-seeun-value')).toHaveTextContent('멤버'),
    );
    const add = fetchMock.mock.calls.find(
      ([url, init]) => String(url).endsWith('/channels/ch-new/members') && init?.method === 'POST',
    );
    expect(JSON.parse(String(add?.[1]?.body))).toEqual({memberId: PERSON_ID, role: 'member'});
    expect(screen.getByTestId('channel-member-add-sheet')).toBeTruthy();
    // X 로 닫으면(건너뛰기와 같은 길) 새 채널이 그대로 선다.
    fireEvent.press(screen.getByTestId('channel-member-add-close'));
    await waitFor(() => expect(screen.queryByTestId('channel-member-add-sheet')).toBeNull());
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
  });

  it('공개 채널도 「멤버 추가」를 잇는다 — 안내 줄이 공개 채널의 뜻을 말한다 (#5784, planner 결정)', async () => {
    installFetch();
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
    fireEvent.press(screen.getByTestId('plus-menu-channel'));
    // 공개 설명은 웹과 같은 사전 키다 — 채널 둘러보기에서 찾아 참여한다(ADR-0224, #5842).
    const publicDetail = '워크스페이스의 정식 멤버 누구나 채널 둘러보기에서 찾아 참여할 수 있어요.';
    expect(screen.getByTestId('new-channel-kind-public')).toHaveTextContent(`공개${publicDetail}`);
    // VoiceOver 도 같은 설명을 듣는다 — 이름은 「공개」, 힌트가 설명(검수 r1 M7).
    expect(screen.getByTestId('new-channel-kind-public')).toHaveProp('accessibilityHint', publicDetail);
    expect(screen.getByTestId('new-channel-kind-private')).toHaveProp(
      'accessibilityHint',
      '추가된 멤버에게만 보여요.',
    );
    fireEvent.changeText(screen.getByTestId('new-channel-name'), 'design-review');
    fireEvent.press(screen.getByTestId('new-channel-create'));
    await finishNativeDismiss('new-channel-sheet');
    await waitFor(() => expect(screen.getByTestId('channel-member-add-sheet')).toBeTruthy());
    expect(screen.getByTestId('channel-member-add-lead')).toHaveTextContent(
      'design-review 채널을 만들었어요. 워크스페이스의 정식 멤버 누구나 채널 둘러보기에서 찾아 참여할 수 있어요.',
    );
    expect(screen.getByTestId('conversation-pane')).toBeTruthy();
    expect(screen.queryByTestId('new-channel-sheet')).toBeNull();
  });

  it('만드는 동안 ✓ 자리에 스피너가 서고 이름이 「채널 만드는 중」이며, 다시 눌러도 요청은 한 번이다', async () => {
    const fetchMock = installFetch(0, undefined, 'hang');
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
    fireEvent.press(screen.getByTestId('plus-menu-channel'));
    fireEvent.changeText(screen.getByTestId('new-channel-name'), 'design-review');
    fireEvent.press(screen.getByTestId('new-channel-create'));
    const posts = () =>
      fetchMock.mock.calls.filter(
        ([url, init]) => String(url).endsWith(`/workspaces/${WS}/channels`) && init?.method === 'POST',
      );
    await waitFor(() => expect(posts()).toHaveLength(1));
    const create = screen.getByTestId('new-channel-create');
    expect(create.props.accessibilityLabel).toBe('채널 만드는 중');
    expect(create.props.accessibilityState).toMatchObject({busy: true, disabled: true});
    expect(imageSources(create)).toEqual([]);
    expect(screen.getByTestId('new-channel-create-busy')).toBeTruthy();
    fireEvent.press(create);
    expect(posts()).toHaveLength(1);
  });

  // #5132(#5099 후속): 만드는 동안 이름 칸은 `editable={!pending}` 으로 잠기는데 알약이 평소 모양 그대로여서 눌러도 자판이 안 오르는 칸이
  // 고칠 수 있는 칸처럼 보였다. 호출하는 쪽은 그대로(`NewChannelSheet` 무변경)이고 `InputPill` 이 잠김을 그린다 — 값은 부품 시험(`sheetKit`
  // 「입력 알약」)이 잠긴 행과의 등식으로 재고, 여기서는 **실제 시트의 만드는 동안**에 그 길이 닿는지 잰다.
  it('만드는 동안 이름 칸이 흐려지고 잠겼다고 말한다 — 보내기 전에는 평소 모양이다 (#5132)', async () => {
    installFetch(0, undefined, 'hang');
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
    fireEvent.press(screen.getByTestId('plus-menu-channel'));
    fireEvent.changeText(screen.getByTestId('new-channel-name'), 'design-review');
    const dimmed = () => StyleSheet.flatten(screen.getByTestId('new-channel-name-pill').props.style)?.opacity;
    const announced = () => screen.getByTestId('new-channel-name').props.accessibilityState;
    // 대조: 보내기 전의 같은 칸은 흐리지 않고 잠겼다고 말하지 않는다(아래가 알약의 평소 모양에서 온 값이 아니라는 증거).
    expect(dimmed()).toBeUndefined();
    expect(announced()).toBeUndefined();
    fireEvent.press(screen.getByTestId('new-channel-create'));
    await waitFor(() => expect(screen.getByTestId('new-channel-create-busy')).toBeTruthy());
    expect(dimmed()).toBeLessThan(1);
    expect(announced()).toMatchObject({disabled: true});
  });

  it('규칙 줄과 이름 오류 줄은 어절 단위로 접는다 — 「대 / 문자는」처럼 어절 가운데서 갈리지 않는다 (design-review r1a M1)', async () => {
    installFetch();
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
    fireEvent.press(screen.getByTestId('plus-menu-channel'));
    expect(screen.getByTestId('new-channel-name-rule').props.lineBreakStrategyIOS).toBe('hangul-word');
    // 규칙을 어기면(처음이 하이픈) 같은 자리가 오류 줄로 바뀐다 — 그 줄도 같다.
    fireEvent.changeText(screen.getByTestId('new-channel-name'), '-release');
    expect(screen.getByTestId('new-channel-name-issue').props.lineBreakStrategyIOS).toBe('hangul-word');
  });

  it('채널 이름의 라벨·입력·규칙(오류) 줄은 한 묶음이다 — 낱개로 두면 섹션 간격(16)이 그 사이에 들어가 규칙 줄이 입력과 다음 섹션의 한가운데 뜬다 (design-review r2 M2)', async () => {
    installFetch();
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
    fireEvent.press(screen.getByTestId('plus-menu-channel'));
    const field = screen.getByTestId('new-channel-name-field');
    // 묶음 안쪽 간격은 형제 시트(작업 맡기기·내 맥에 보내기)의 입력 묶음과 같은 `space.sm` 이다.
    expect(StyleSheet.flatten(field.props.style).gap).toBe(space.sm);
    // 라벨·입력·규칙 줄이 한 묶음 안에 있고, 공개 범위 카드는 묶음 밖(섹션 간격으로 떨어진 다음 섹션)이다.
    expect(within(field).getByText('채널 이름')).toBeTruthy();
    expect(within(field).getByTestId('new-channel-name')).toBeTruthy();
    expect(within(field).getByTestId('new-channel-name-rule')).toBeTruthy();
    expect(within(field).queryByTestId('new-channel-kind')).toBeNull();
    // 규칙을 어겨 오류 줄로 바뀌어도 같은 묶음 안이다.
    fireEvent.changeText(screen.getByTestId('new-channel-name'), '-release');
    expect(within(field).getByTestId('new-channel-name-issue')).toBeTruthy();
    expect(within(field).queryByTestId('new-channel-name-rule')).toBeNull();
  });

  it('같은 이름이 있으면(409) 이름 칸 밑에 말하고 시트를 닫지 않는다', async () => {
    installFetch(0, undefined, 409);
    await renderReady();
    openMenu();
    await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
    fireEvent.press(screen.getByTestId('plus-menu-channel'));
    fireEvent.changeText(screen.getByTestId('new-channel-name'), 'general');
    fireEvent.press(screen.getByTestId('new-channel-create'));
    await waitFor(() =>
      expect(screen.getByTestId('new-channel-name-issue')).toHaveTextContent(
        /같은 이름의 채널이 이미 있어요/,
      ),
    );
    expect(screen.getByTestId('new-channel-sheet')).toBeTruthy();
    expect(screen.queryByTestId('conversation-pane')).toBeNull();
  });
});

// ---- + 메뉴 — 팝오버의 닫힘 --------------------------------------------------

describe('+ 메뉴는 가벼운 팝오버다 (#2750)', () => {
  it('바깥(스크림)을 누르면 닫힌다', async () => {
    installFetch();
    await renderReady();
    openMenu();
    fireEvent.press(screen.getByTestId('plus-menu-scrim', {includeHiddenElements: true}));
    expect(screen.queryByTestId('plus-menu')).toBeNull();
    expect(screen.getByTestId('shell-plus').props.accessibilityState).toEqual({
      expanded: false,
    });
  });

  it('VoiceOver escape 로 닫히고, 메뉴는 모달이며 스크림은 보조기술에서 숨는다', async () => {
    installFetch();
    await renderReady();
    openMenu();
    // 모달은 레이어 뿌리에 있다: iOS 는 그 뷰의 **형제**(탭바·+·목록)를 무시한다.
    const layer = screen.getByTestId('plus-menu-layer');
    expect(layer).toHaveProp('accessibilityViewIsModal', true);
    // 메뉴가 열린 동안 탭바·+·목록은 보조기술에서 가려진다(VoiceOver 가 메뉴에 갇힌다).
    for (const id of ['shell-plus', 'tab-home', 'sidebar-list']) {
      expect([id, screen.queryByTestId(id)]).toEqual([id, null]);
    }
    expect(screen.getByTestId('plus-menu-dm')).toBeTruthy();
    expect(screen.queryByTestId('plus-menu-scrim')).toBeNull();
    act(() => layer.props.onAccessibilityEscape());
    expect(screen.queryByTestId('plus-menu')).toBeNull();
  });

  // 실기기에서 메뉴가 열린 동안의 손가락은 스크림에 먼저 닿는다(위 시험). 이 시험은
  // 탭 선택 핸들러 자체가 메뉴를 접는지를 잰다 — 코드로 탭이 바뀌는 길(알림 등)의 몫.
  it('탭 선택 핸들러는 메뉴를 접는다', async () => {
    installFetch();
    await renderReady();
    openMenu();
    fireEvent.press(screen.getByTestId('tab-inbox', {includeHiddenElements: true}));
    expect(screen.queryByTestId('plus-menu')).toBeNull();
  });

  it('메뉴가 열린 채 다른 길로 층이 서면 메뉴가 접힌다 — 층을 닫아도 다시 뜨지 않는다', async () => {
    installFetch();
    await renderReady();
    openMenu();
    // 알림 탭 같은 다른 길을 흉내 낸다: 스크림을 거치지 않고 대화 층을 연다.
    fireEvent.press(
      screen.getByTestId('sidebar-row-channel:ch-general', {includeHiddenElements: true}),
    );
    await waitFor(() => expect(screen.getByTestId('conversation-pane')).toBeTruthy());
    fireEvent.press(screen.getByTestId('header-back'));
    await waitFor(() => expect(screen.queryByTestId('conversation-pane')).toBeNull());
    expect(screen.queryByTestId('plus-menu')).toBeNull();
  });

  it('메뉴를 여는 것은 시트가 아니다 — + 한 번에 전면 시트가 서지 않는다', async () => {
    installFetch();
    await renderReady();
    openMenu();
    expect(screen.queryByTestId('page-sheet')).toBeNull();
  });
});

// ---- 기하 — 시안 A 의 숫자 그대로 --------------------------------------------

describe('기하가 사양 표와 같다 — 12-15 확정 시안 P3-A · P3-M1 (#7514 IFS-4)', () => {
  it('띠는 창 전폭이고 알약과 + 원이 틈 8 한 묶음으로 가운데에 선다: 하 30 · 띠는 누름을 받지 않는다 (#7514)', async () => {
    installFetch();
    await renderReady();
    const band = screen.getByTestId('shell-bottom');
    expect(band).toHaveProp('pointerEvents', 'box-none');
    expect(StyleSheet.flatten(band.props.style)).toMatchObject({
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 30,
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      gap: SHELL.plusGap,
    });
  });

  it('탭바: 높이 54 · 반경 27 · 1px 유리 선 · 폭 212, 부르기 칸이 있으면 256', async () => {
    installFetch();
    await renderReady();
    const bar = flat('shell-tabbar');
    expect(bar).toMatchObject({height: 54, borderRadius: 27, borderWidth: 1});
    // 가운데 정렬은 띠가 한다 — 탭바 자신은 한쪽에 붙지 않는다.
    expect([bar.position, bar.left, bar.right]).toEqual([undefined, undefined, undefined]);
    expect(typeof bar.boxShadow).toBe('string');
    expect(barWidthFor(SHELL.tabWidth)).toBe(212);
    expect(barWidthFor(SHELL.tabWidthOfFour, 4)).toBe(256);
    expect(Math.abs(barWidthFor(SHELL.tabWidth) - 211)).toBeLessThanOrEqual(2);
  });

  it('탭 단추 60×46 · 반경 23 — 부르기 칸까지 넷이고 터치 44 를 두 변 모두 넘는다 (#8126)', async () => {
    installFetch();
    await renderReady();
    for (const [tab] of BAR) {
      const style = flat(`tab-${tab}`);
      expect([tab, style.width, style.height, style.borderRadius]).toEqual([
        tab,
        60,
        46,
        23,
      ]);
      expect(style.width).toBeGreaterThanOrEqual(TOUCH_TARGET);
      expect(style.height).toBeGreaterThanOrEqual(TOUCH_TARGET);
    }
  });

  it('+: 54 원(탭바 높이와 같다) · 잉크 채움 · 24pt 더하기 · 알약과 한 묶음으로 나란히 선다', async () => {
    installFetch();
    await renderReady();
    const plus = flat('shell-plus');
    expect(plus).toMatchObject({width: 54, height: 54, borderRadius: 27});
    expect(plus.width).toBe(SHELL.barHeight);
    expect(plus.width).toBeGreaterThanOrEqual(TOUCH_TARGET);
    // 오른쪽 20pt 고정을 없애고 알약과 같은 flex 행 한 묶음으로 선다(#7514).
    expect([plus.position, plus.right, plus.top, plus.bottom]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect('plusInset' in SHELL).toBe(false);
    expect([lightPalette.primary, darkPalette.primary]).toContain(plus.backgroundColor);
    const icon = flat('shell-plus-icon');
    expect([icon.width, icon.height]).toEqual([PLUS_ICON, PLUS_ICON]);
    expect(screen.queryByTestId('shell-fab')).toBeNull();
  });

  it('하단 크롬이 이전(전폭 · 64 높이)보다 가볍다 — 높이 54', () => {
    expect(SHELL.barHeight).toBeLessThan(64);
  });

  // ---- 한 묶음 가운데 산수 (#7514) — 렌더 트리가 쓰는 식과 같은 식을 잰다 --------

  it.each([240, 280, 320, 360, 375, 390, 393, 402, 430])(
    '%ipt 창: 알약+원 묶음 중심 = 창 중심(좌우 차이 ≤ 1pt), 틈 8 · 겹침 0',
    width => {
      const g = shellGeometry(width);
      const leftMargin = g.barLeft;
      const rightMargin = width - g.plusRight;
      expect(Math.abs(leftMargin - rightMargin)).toBeLessThanOrEqual(1);
      expect((g.barLeft + g.plusRight) / 2).toBe(width / 2);
      expect(g.plusRight - g.plusLeft).toBe(SHELL.plus);
      // 겹침 0건, 틈 8pt 유지.
      expect(g.gap).toBe(SHELL.plusGap);
      expect(g.plusLeft).toBeGreaterThan(g.barRight);
      expect(g.tabWidth).toBeGreaterThanOrEqual(TOUCH_TARGET);
    },
  );

  it('390pt 에서 양옆은 각각 58pt, 320pt 도 탭 66 그대로이고 더 좁은 폭은 44 까지 준다', () => {
    const g390 = shellGeometry(390);
    expect(g390).toMatchObject({
      tabWidth: 66,
      barWidth: 212,
      barLeft: 58,
      barRight: 270,
      plusLeft: 278,
      plusRight: 332,
      gap: 8,
    });
    expect(390 - g390.plusRight).toBe(58);
    expect(shellGeometry(375).tabWidth).toBe(66);
    expect(shellGeometry(320).tabWidth).toBe(66);
    expect(tabWidthFor(280)).toBeLessThan(66);
    expect(tabWidthFor(280)).toBeGreaterThanOrEqual(TOUCH_TARGET);
    expect(tabWidthFor(200)).toBe(TOUCH_TARGET);
  });

  it('280pt 좁은 창에서 렌더된 탭이 식과 같은 폭을 든다', async () => {
    const rn = jest.requireActual('react-native') as typeof import('react-native');
    const spy = jest
      .spyOn(rn, 'useWindowDimensions')
      .mockReturnValue({width: 280, height: 568, scale: 2, fontScale: 1});
    installFetch();
    await renderReady();
    expect(flat('tab-home').width).toBe(tabWidthFor(280, 4));
    spy.mockRestore();
  });

  it('+ 메뉴: 기본 폭 236 · + 위 8 · 오른쪽 끝 맞춤 · surface + 1px 선 · 패딩 6 · 줄 48 · 회색 타일 0 (#7514)', async () => {
    const rn = jest.requireActual('react-native') as typeof import('react-native');
    const spy = jest
      .spyOn(rn, 'useWindowDimensions')
      .mockReturnValue({width: 390, height: 844, scale: 3, fontScale: 1});
    installFetch();
    await renderReady();
    openMenu();
    const frame = plusMenuGeometry(390, 4);
    expect(frame).toEqual({width: 236, left: 118, right: 36, bottom: 92});
    const menu = flat('plus-menu');
    expect(menu).toMatchObject({
      position: 'absolute',
      width: 236,
      left: 118,
      bottom: SHELL.bottom + SHELL.barHeight + 8,
      padding: 6,
      borderRadius: 20,
      borderWidth: 1,
    });
    expect(menu.right).toBeUndefined();
    expect(menu.gap).toBeUndefined();
    // 떠 있는 판은 surface 다 — 주 행동 색(primary, 다크에서 밝은 잉크)이 아니다(#5329).
    expect([lightPalette.surface, darkPalette.surface]).toContain(menu.backgroundColor);
    expect([lightPalette.primary, darkPalette.primary]).not.toContain(menu.backgroundColor);
    for (const key of ['dm', 'ai']) {
      const row = flat(`plus-menu-${key}`);
      expect([key, row.minHeight]).toEqual([key, PLUS_MENU.rowHeight]);
      expect(row.minHeight).toBe(48);
      expect(row.minHeight).toBeGreaterThanOrEqual(TOUCH_TARGET);
      expect(row.borderRadius).toBe(14);
      // 회색 타일 0개: 평소 줄에는 바탕 채움이 없다.
      expect(row.backgroundColor).toBeUndefined();
      const icon = flat(`plus-menu-${key}-icon`);
      expect([icon.width, icon.height]).toEqual([20, 20]);
    }
    spy.mockRestore();
  });

  it('층이 열리면 탭바와 + 가 층 **밑**에 있다 (review B1)', async () => {
    // RN 새 아키텍처에서 zIndex 는 트리 순서보다 앞선다. 크롬이 zIndex 를 들면 대화
    // 층 위에 서서 컴포저를 가리고 눌린다. 그래서 두 가지를 잰다: 크롬에 zIndex 가
    // 없고, 층이 트리에서 크롬보다 **뒤**에 있다(= 위에 그려진다).
    installFetch();
    await renderReady();
    fireEvent.press(screen.getByTestId('sidebar-row-channel:ch-general'));
    await waitFor(() => expect(screen.getByTestId('conversation-pane')).toBeTruthy());
    for (const id of ['shell-tabbar', 'shell-plus']) {
      const style = StyleSheet.flatten(
        screen.getByTestId(id, {includeHiddenElements: true}).props.style,
      );
      expect([id, style.zIndex]).toEqual([id, undefined]);
    }
    const order = screen
      .UNSAFE_root.findAll(
        (node: {props: {testID?: string}}) =>
          ['shell-tabbar', 'shell-plus', 'conversation-pane'].includes(
            node.props.testID ?? '',
          ),
        {deep: true},
      )
      .map((node: {props: {testID?: string}}) => node.props.testID)
      .filter((id: string | undefined, i: number, all: Array<string | undefined>) =>
        all.indexOf(id) === i,
      );
    expect(order).toEqual(['shell-tabbar', 'shell-plus', 'conversation-pane']);
    // 층이 크롬을 덮으므로 보조기술 트리에서도 크롬은 가려진다.
    expect(screen.queryByTestId('shell-plus')).toBeNull();
  });

  it('페이지 시트: 위 58 · 반경 30 · 시트 바탕 · 38×5 손잡이', async () => {
    installFetch();
    await renderReady();
    openMenu();
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    const sheet = flat('page-sheet');
    expect(sheet.top).toBe(SHEET_TOP);
    expect(SHEET_TOP).toBe(58);
    expect(SHEET_RADIUS).toBe(30);
    expect(sheet.borderTopLeftRadius).toBe(30);
    expect(sheet.borderTopRightRadius).toBe(30);
    expect([lightPalette.sheet, darkPalette.sheet]).toContain(sheet.backgroundColor);
  });

  it('페이지 시트는 스크림으로 닫힌다', async () => {
    installFetch();
    await renderReady();
    openMenu();
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    // 스크림은 모달 시트의 형제라 보조기술 트리에서 숨는다(VoiceOver 는 escape 로 닫는다).
    fireEvent.press(
      screen.getByTestId('page-sheet-scrim', {includeHiddenElements: true}),
    );
    // 미끄러져 나가는 260ms 를 기다린다. 부하가 높은 러너에서 기본 1s 가 모자란
    // 적이 있어(부하 13, 1.8~4.1s) 넉넉히 준다 — 재는 것은 「닫힌다」이지 속도가 아니다.
    await waitFor(() => expect(screen.queryByTestId('new-dm-sheet')).toBeNull(), {
      timeout: 8000,
    });
  }, 15000);

  it('새 DM 시트의 닫기는 머리 오른쪽의 원형 X 이고 누르면 닫힌다 (#4318)', async () => {
    installFetch();
    await renderReady();
    openMenu();
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    expect(screen.getByTestId('new-dm-close').props.accessibilityLabel).toBe('새 DM 닫기');
    fireEvent.press(screen.getByTestId('new-dm-close'));
    await waitFor(() => expect(screen.queryByTestId('new-dm-sheet')).toBeNull(), {
      timeout: 8000,
    });
  }, 15000);

  it('탭 목록의 끝이 탭바 밑에 숨지 않는다 — 시안 .a-scroll 의 140', async () => {
    installFetch();
    await renderReady();
    const content = StyleSheet.flatten(
      screen.getByTestId('sidebar-list').props.contentContainerStyle,
    );
    expect(content.paddingBottom).toBeGreaterThanOrEqual(SHELL.clearance);
    expect(SHELL.clearance).toBeGreaterThanOrEqual(SHELL.bottom + SHELL.barHeight);
  });
});

// ---- 2. 유리 — 투명도 줄이기·블러 없음 -----------------------------------------

describe('유리 재료 (ADR-0189 D7)', () => {
  it('블러 모듈이 없으면 surface 94% 로 그린다', async () => {
    installFetch();
    await renderReady();
    expect(screen.getByTestId('shell-tabbar-fallback')).toBeTruthy();
    const fill = flat('shell-tabbar-fallback');
    expect([lightPalette.glassFallback, darkPalette.glassFallback]).toContain(
      fill.backgroundColor,
    );
  });

  it('블러가 있으면 BlurView 위에 또렷한 유리의 틴트를 얹는다 — 하단 줄은 뒤가 비친다 (#8126)', async () => {
    resetBlurSupportForTests(true);
    installFetch();
    await renderReady();
    expect(screen.getByTestId('blur-view')).toBeTruthy();
    const tint = flat('shell-tabbar-blur');
    expect([`${lightPalette.glass.slice(0, 7)}85`, `${darkPalette.glass.slice(0, 7)}B3`]).toContain(tint.backgroundColor);
  });

  it('투명도 줄이기가 켜지면 불투명 surface — 블러가 있어도', async () => {
    resetBlurSupportForTests(true);
    a11y.isReduceTransparencyEnabled.mockImplementation(() => Promise.resolve(true));
    installFetch();
    await renderReady();
    await waitFor(() => expect(screen.getByTestId('shell-tabbar-opaque')).toBeTruthy());
    expect(screen.queryByTestId('blur-view')).toBeNull();
    const fill = flat('shell-tabbar-opaque');
    expect([lightPalette.surface, darkPalette.surface]).toContain(fill.backgroundColor);
  });

  it('설정이 앱이 떠 있는 동안 바뀌어도 따라간다', async () => {
    // 탭바와 유리 면이 각자 구독한다(탭바는 재료에 따라 테두리를 가른다 — #3580). 실제
    // 시스템 이벤트는 구독자 전부에게 가므로 시험도 전부에게 보낸다.
    const handlers: Array<(value: boolean) => void> = [];
    a11y.addEventListener.mockImplementation(
      (event: string, handler: (value: boolean) => void) => {
        if (event === 'reduceTransparencyChanged') handlers.push(handler);
        return {remove: () => {}};
      },
    );
    installFetch();
    await renderReady();
    expect(screen.getByTestId('shell-tabbar-fallback')).toBeTruthy();
    expect(handlers.length).toBeGreaterThan(0);
    act(() => handlers.forEach(emit => emit(true)));
    expect(screen.getByTestId('shell-tabbar-opaque')).toBeTruthy();
  });
});

// ---- 3. 비텍스트 대비 3:1 — 바닥 정지점 전부 ------------------------------------

/** `#rrggbbaa` 를 불투명한 `#rrggbb` 위에 합성한다. */
function over(layer: string, base: string): string {
  const alpha = parseInt(layer.slice(7, 9), 16) / 255;
  const channel = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return (
    '#' +
    [0, 1, 2]
      .map(i =>
        Math.round(alpha * channel(layer, i) + (1 - alpha) * channel(base, i))
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}

/** 탭바가 설 수 있는 모든 바탕: 세 재료 × 바닥 세 정지점(유리는 뒤가 비친다). */
function barBackgrounds(p: Palette): Array<[string, string]> {
  const stops: Array<[string, string]> = [
    ['canvasTop', p.canvasTop],
    ['bg', p.bg],
    ['canvasBottom', p.canvasBottom],
  ];
  return [
    ...stops.map(([name, hex]) => [`glass/${name}`, over(p.glass, hex)] as [string, string]),
    ...stops.map(
      ([name, hex]) => [`fallback/${name}`, over(p.glassFallback, hex)] as [string, string],
    ),
    ['opaque/surface', p.surface],
  ];
}

describe.each(DS2_COMBOS)('%s %s — 탭바·+·메뉴 대비', (theme, mode) => {
  const p = paletteFrom(theme, mode);

  it('안 고른 탭 아이콘(textMuted)이 모든 바탕에서 3:1 을 넘는다', () => {
    for (const [where, bg] of barBackgrounds(p)) {
      expect([where, contrast(p.textMuted, bg) >= 3]).toEqual([where, true]);
    }
  });

  it('고른 탭 아이콘(text)이 잉크 8% 채움 위에서 3:1 을 넘는다', () => {
    for (const [where, bg] of barBackgrounds(p)) {
      const selected = over(`${p.text}14`, bg);
      expect([where, contrast(p.text, selected) >= 3]).toEqual([where, true]);
    }
  });

  it('인박스 점(accent)이 모든 바탕에서 3:1, 점 안의 수는 4.5:1', () => {
    for (const [where, bg] of barBackgrounds(p)) {
      expect([where, contrast(p.accent, bg) >= 3]).toEqual([where, true]);
    }
    expect(contrast(p.onAccent, p.accent)).toBeGreaterThanOrEqual(4.5);
  });

  it('+ 잉크(primary)가 바닥 세 정지점 모두에서 3:1, 더하기는 4.5:1', () => {
    for (const stop of ['canvasTop', 'bg', 'canvasBottom'] as const) {
      expect([stop, contrast(p.primary, p[stop]) >= 3]).toEqual([stop, true]);
    }
    expect(contrast(p.onPrimary, p.primary)).toBeGreaterThanOrEqual(4.5);
  });

  it('메뉴 글자·아이콘(text)이 **렌더된** 평소(surface)와 눌림(surfacePressed) 위에서 4.5:1', async () => {
    installFetch();
    renderShell();
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    fireEvent.press(screen.getByTestId('shell-plus'));
    // 합성 `Pressable` 의 style 함수를 두 상태로 불러 읽는다.
    const pressable = screen
      .UNSAFE_getAllByProps({testID: 'plus-menu-dm'})
      .find(node => typeof node.props.style === 'function');
    const styleFor = (pressed: boolean) =>
      StyleSheet.flatten(pressable!.props.style({pressed})).backgroundColor;
    const rest = styleFor(false);
    const down = styleFor(true);
    // 평소에는 회색 타일 없이 그릇(surface) 위, 눌릴 때만 surfacePressed 채움이 선다(#7514).
    expect(rest).toBeUndefined();
    expect([lightPalette.surfacePressed, darkPalette.surfacePressed]).toContain(down);
    expect(contrast(p.text, p.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(p.text, p.surfacePressed)).toBeGreaterThanOrEqual(4.5);
  });
});

// ---- 4. 햅틱 · 탭 전환 · 리퀴드 글래스 (#3580) ----------------------------------

const motionInfo = AccessibilityInfo as unknown as {
  isReduceMotionEnabled: jest.Mock;
};

function setReduceMotion(value: boolean) {
  motionInfo.isReduceMotionEnabled.mockImplementation(() => Promise.resolve(value));
}

afterEach(() => {
  setReduceMotion(false);
});

describe('햅틱 — 사용자가 만든 순간에 한 번 (#3580)', () => {
  it('풍부는 탭 전환에 selection 한 번이고, 같은 탭과 100ms 안 연타에는 추가로 울리지 않는다', async () => {
    installFetch();
    await renderReady();
    expect(hapticCalls).toEqual([]);
    fireEvent.press(screen.getByTestId('tab-inbox'));
    expect(hapticCalls).toEqual(['selection']);
    fireEvent.press(screen.getByTestId('tab-inbox'));
    expect(hapticCalls).toEqual(['selection']);
    fireEvent.press(screen.getByTestId('tab-work'));
    expect(hapticCalls).toEqual(['selection']);
    act(() => jest.advanceTimersByTime(100));
    fireEvent.press(screen.getByTestId('tab-work'));
    expect(hapticCalls).toEqual(['selection']); // 같은 탭 무음은 중복 억제 창 밖에서도 지킨다.
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(hapticCalls).toEqual(['selection', 'selection']);
  });

  it('탭 화면이 렌더되는 것만으로는 햅틱이 나지 않는다 — 입력 없이는 0번', async () => {
    installFetch();
    await renderReady();
    await act(async () => {
      await Promise.resolve();
    });
    expect(hapticCalls).toEqual([]);
  });

  it('+ 를 누르면 light 한 번 — 메뉴가 열리는 그 누름에', async () => {
    installFetch();
    await renderReady();
    fireEvent.press(screen.getByTestId('shell-plus'));
    expect(hapticCalls).toEqual(['impact:light']);
    // 닫는 누름에는 없다(메뉴가 모달이라 + 는 보조기술 조회에서 숨는다).
    fireEvent.press(screen.getByTestId('shell-plus', {includeHiddenElements: true}));
    expect(hapticCalls).toEqual(['impact:light']);
  });

  it('프로필 아바타는 light 한 번, 설정 페이지는 같은 누름에 열린다', async () => {
    installFetch();
    await renderReady();
    fireEvent.press(screen.getByTestId('profile-avatar'));
    expect(hapticCalls).toEqual(['impact:light']);
    await waitFor(() => expect(screen.getByTestId('settings-page')).toBeTruthy());
  });

  it('풍부는 사이드바 접기·펴기의 100ms 안 중복을 막고 100ms 뒤 누름은 울린다', async () => {
    installFetch();
    await renderReady();
    const toggle = screen.getAllByTestId(/^home-section-toggle-/)[0];
    fireEvent.press(toggle);
    fireEvent.press(toggle);
    expect(hapticCalls).toEqual(['selection']);
    act(() => jest.advanceTimersByTime(100));
    fireEvent.press(toggle);
    expect(hapticCalls).toEqual(['selection', 'selection']);
  });

  it('네이티브 햅틱 모듈이 던져도 탭 전환은 그대로 된다 — 햅틱이 기능을 깨지 않는다', async () => {
    const mod = jest.requireMock('expo-haptics') as {selectionAsync: () => Promise<void>};
    const original = mod.selectionAsync;
    mod.selectionAsync = () => {
      throw new Error('햅틱 엔진 없음');
    };
    try {
      installFetch();
      await renderReady();
      fireEvent.press(screen.getByTestId('tab-inbox'));
      expect(screen.getByTestId('tab-inbox')).toHaveProp('accessibilityState', {selected: true});
    } finally {
      mod.selectionAsync = original;
    }
  });
});

describe('탭 전환 모션 — 캡슐과 페이드 (#3580)', () => {
  // 캡슐은 보조기술에서 숨겨져 있으므로(장식) 조회도 숨김을 포함한다.
  const capsule = () => screen.getByTestId('tab-capsule', {includeHiddenElements: true});
  const capsuleStyle = () => StyleSheet.flatten(capsule().props.style);
  const capsuleX = () =>
    (capsuleStyle().transform as Array<{translateX: number}>)[0].translateX;
  const paneOpacity = () => flat('tab-pane-active').opacity as number;

  it('처음 그림은 움직이지 않는다: 캡슐은 홈 자리(0), 활성 칸은 불투명 1', async () => {
    installFetch();
    await renderReady();
    expect(capsuleX()).toBe(0);
    expect(paneOpacity()).toBe(1);
    expect(capsuleStyle().width).toBe(60);
    // 장식이라 보조기술에 없고 누름도 받지 않는다.
    expect(capsule()).toHaveProp('pointerEvents', 'none');
    expect(capsule()).toHaveProp('accessibilityElementsHidden', true);
  });

  it('동작 줄이기: 캡슐은 즉시 자리를 옮기고 칸은 페이드 없이 1 이다', async () => {
    setReduceMotion(true);
    installFetch();
    await renderReady();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    // 한 틱도 기다리지 않는다 — 스프링·페이드가 돌았다면 아직 도중이다. 인박스는 홈 바로 다음이라 둘째 자리다.
    expect(capsuleX()).toBe(60 + SHELL.barGap);
    expect(paneOpacity()).toBe(1);
  });

  // Jest 에서 `useNativeDriver: true` 애니메이션은 JS 값을 진행시키지 않는다(네이티브가 돈다).
  // 그래서 「끝에 1 이 된다」는 이 자리에서 잴 수 없고, **무엇을 요청했는가**(대상 값·길이·곡선·
  // 네이티브 구동)와 **출발점**을 잰다. 실제 매끄러움은 시뮬레이터 영상·실기기의 몫이다.
  it('동작 줄이기가 꺼져 있으면: 새 칸이 0 에서 출발하고, 요청은 150ms ease-out·스프링(임계감쇠)·네이티브 구동이다', async () => {
    const timing = jest.spyOn(Animated, 'timing');
    const spring = jest.spyOn(Animated, 'spring');
    installFetch();
    await renderReady();
    timing.mockClear();
    spring.mockClear();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    // 막 눌린 그림: 칸은 0(깜빡임 없이 그리기 전에 세웠다), 캡슐은 아직 출발점 — 즉시 점프가 아니다.
    expect(paneOpacity()).toBe(0);
    expect(capsuleX()).toBe(0);
    expect(timing).toHaveBeenCalledTimes(1);
    expect(timing.mock.calls[0][1]).toMatchObject({
      toValue: 1,
      duration: TAB_FADE_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
    expect(spring).toHaveBeenCalledTimes(1);
    expect(spring.mock.calls[0][1]).toMatchObject({
      toValue: 60 + SHELL.barGap,
      ...CAPSULE_SPRING,
      useNativeDriver: true,
    });
    // 감쇠비 1 — 오버슈트가 없다: damping = 2·√(stiffness·mass).
    const {stiffness, damping, mass} = CAPSULE_SPRING;
    expect(damping / (2 * Math.sqrt(stiffness * mass))).toBeGreaterThanOrEqual(0.99);
    timing.mockRestore();
    spring.mockRestore();
  });

  it('150ms · 곡선은 ease-in 이 아니다 · 탭 화면에는 이동·확대가 없다(불투명도만)', async () => {
    expect(TAB_FADE_MS).toBeLessThanOrEqual(150);
    // `Easing.bezier(0.23, 1, 0.32, 1)` — 처음 3분의 1 안에 대부분 간다(ease-out).
    expect(EASE_OUT(0.2)).toBeGreaterThan(0.5);
    installFetch();
    await renderReady();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    expect(flat('tab-pane-active').transform).toBeUndefined();
  });

  it('연타해도 입력이 잠기지 않는다: 도중에 다른 탭을 눌러도 마지막 탭에 서고 목표는 마지막 자리다', async () => {
    // 전환 모션 시험은 기본 모드의 각 누름을 보존하는 조건에서 잰다.
    const spring = jest.spyOn(Animated, 'spring');
    installFetch();
    await renderReady();
    setHapticMode('basic');
    spring.mockClear();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    fireEvent.press(screen.getByTestId('tab-work'));
    expect(screen.getByTestId('tab-work')).toHaveProp('accessibilityState', {selected: true});
    expect(spring.mock.calls.map(call => call[1].toValue)).toEqual([
      60 + SHELL.barGap,
      (60 + SHELL.barGap) * 3,
    ]);
    expect(hapticCalls).toEqual(['selection', 'selection']);
    spring.mockRestore();
  });

  it('선택은 모션과 상관없이 VoiceOver 상태로 선다 — 캡슐이 유일한 표시가 아니다', async () => {
    installFetch();
    await renderReady();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    expect(screen.getByTestId('tab-inbox')).toHaveProp('accessibilityState', {selected: true});
    expect(screen.getByTestId('tab-home')).toHaveProp('accessibilityState', {selected: false});
  });
});

describe('리퀴드 글래스 (#3580)', () => {
  it('iOS 26 갈래: GlassView 가 서고 블러·94% 는 없다. 앱 테마를 명시하고 유리 선은 투명이다', async () => {
    resetLiquidGlassSupportForTests(true);
    resetBlurSupportForTests(true);
    installFetch();
    await renderReady();
    const glass = screen.getByTestId('shell-tabbar-liquid');
    expect(glass).toHaveProp('glassEffectStyle', 'regular');
    expect(['light', 'dark']).toContain(glass.props.colorScheme);
    expect(screen.queryByTestId('blur-view')).toBeNull();
    expect(screen.queryByTestId('shell-tabbar-fallback')).toBeNull();
    // 이중선 방지 — 두께는 남겨 안쪽 46 의 산수를 지킨다.
    expect(flat('shell-tabbar')).toMatchObject({borderWidth: 1, borderColor: 'transparent', height: 54});
  });

  it('페이드되는 조상 안의 유리는 리퀴드가 아니라 blur 다(조상 알파가 낮으면 UIKit 이 효과를 버린다)', () => {
    resetLiquidGlassSupportForTests(true);
    resetBlurSupportForTests(true);
    const {Text} = jest.requireActual('react-native') as typeof import('react-native');
    const {ThemeProvider} = jest.requireActual('../src/design/theme') as typeof import('../src/design/theme');
    const Probe = ({allowed}: {allowed: boolean}) => (
      <ThemeProvider>
        <LiquidGlassAllowed.Provider value={allowed}>
          <GlassSurface radius={10} testID="probe">
            <Text>x</Text>
          </GlassSurface>
        </LiquidGlassAllowed.Provider>
      </ThemeProvider>
    );
    const view = render(<Probe allowed />);
    expect(screen.getByTestId('probe-liquid')).toBeTruthy();
    view.rerender(<Probe allowed={false} />);
    expect(screen.queryByTestId('probe-liquid')).toBeNull();
    expect(screen.getByTestId('probe-blur')).toBeTruthy();
  });

  it('탭 칸(페이드)이 정말 그 문맥을 닫는다: 홈 칸 안에서는 리퀴드가 허용되지 않는다', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../src/shell/AppShell.tsx'),
      'utf8',
    ) as string;
    expect(src).toMatch(/<LiquidGlassAllowed\.Provider value=\{false\}>\{children\}/);
  });

  it('투명도 줄이기가 켜지면 리퀴드 글래스도 불투명이다 — 접근성이 먼저다', async () => {
    resetLiquidGlassSupportForTests(true);
    a11y.isReduceTransparencyEnabled.mockImplementation(() => Promise.resolve(true));
    installFetch();
    await renderReady();
    await waitFor(() => expect(screen.getByTestId('shell-tabbar-opaque')).toBeTruthy());
    expect(screen.queryByTestId('shell-tabbar-liquid')).toBeNull();
    expect(flat('shell-tabbar').borderColor).not.toBe('transparent');
  });

  it('iOS 26 아래(리퀴드 없음)는 지금까지의 갈래 그대로다: 블러 → BlurView, 없으면 94%', async () => {
    resetLiquidGlassSupportForTests(false);
    resetBlurSupportForTests(true);
    installFetch();
    await renderReady();
    expect(screen.getByTestId('blur-view')).toBeTruthy();
    expect(screen.queryByTestId('shell-tabbar-liquid')).toBeNull();
    // 또렷한 유리의 모서리 빛은 흐림 갈래에서만 우리가 그린다(리퀴드는 제 것이 있다).
    expect(screen.getByTestId('shell-tabbar-edge')).toBeTruthy();
  });

  it('Jest(네이티브 모듈 없음)의 기본 답은 false 다 — 모듈이 없는 빌드는 던지지 않고 폴백한다', async () => {
    installFetch();
    await renderReady();
    expect(screen.queryByTestId('shell-tabbar-liquid')).toBeNull();
    expect(screen.getByTestId('shell-tabbar-fallback')).toBeTruthy();
  });
});

// ---- 새 채널 시트: 공용 부품 (#4458) -----------------------------------------------------------

async function openNewChannel() {
  installFetch();
  await renderReady();
  openMenu();
  await waitFor(() => expect(screen.getByTestId('plus-menu-channel')).toBeTruthy());
  fireEvent.press(screen.getByTestId('plus-menu-channel'));
  expect(screen.getByTestId('new-channel-sheet')).toBeTruthy();
}

describe('새 채널 시트 — 공용 부품 (#4458)', () => {
  it('머리의 왼쪽 ✓ 가 「채널 만들기」이고(입력 전 회색), 옛 오른쪽 글자 「만들기」 단추는 없다', async () => {
    await openNewChannel();
    const create = screen.getByTestId('new-channel-create');
    expect(create.props.accessibilityRole).toBe('button');
    expect(create.props.accessibilityLabel).toBe('채널 만들기');
    expect(create.props.accessibilityState).toMatchObject({disabled: true});
    expect(screen.queryByText('만들기')).toBeNull();
    fireEvent.changeText(screen.getByTestId('new-channel-name'), 'design-review');
    expect(screen.getByTestId('new-channel-create').props.accessibilityState).toMatchObject({
      disabled: false,
    });
  });

  it('이름은 앞 아이콘(#)이 선 입력 알약이고, 공개 범위는 묶음 카드의 라디오 행 둘이다', async () => {
    await openNewChannel();
    expect(screen.UNSAFE_getAllByType(InputPill)).toHaveLength(1);
    // 그려진 앞 아이콘: 알약 안에 # 글리프가 선다.
    expect(imageSources(screen.getByTestId('new-channel-name-pill'))).toEqual([HOME_ICONS.hash]);
    expect(screen.UNSAFE_getAllByType(GroupCard)).toHaveLength(1);
    // 그려진 라디오 상태: 보조기술이 읽는 selected 와 ✓ 글리프가 함께 한 줄에만 선다. 누르면 둘이 함께 옮겨 간다.
    expect(radioRows(within(screen.getByTestId('new-channel-kind')))).toEqual([
      {testID: 'new-channel-kind-public', selected: true, checks: 1},
      {testID: 'new-channel-kind-private', selected: false, checks: 0},
    ]);
    fireEvent.press(screen.getByTestId('new-channel-kind-private'));
    expect(radioRows(within(screen.getByTestId('new-channel-kind')))).toEqual([
      {testID: 'new-channel-kind-public', selected: false, checks: 0},
      {testID: 'new-channel-kind-private', selected: true, checks: 1},
    ]);
    expect(screen.getAllByTestId('group-divider')).toHaveLength(1);
  });

  it('입력이 하나인 짧은 시트라 중간 단이다 — 큰 단(위 58 에서 바닥까지)이 아니다', async () => {
    await openNewChannel();
    const sheet = StyleSheet.flatten(screen.getByTestId('page-sheet').props.style);
    expect(sheet.top).toBeUndefined();
    expect(sheet.height).toBeGreaterThan(0);
  });
});

// 알림이 새 입구로 들어오면(#4667) + 가 연 시트도 걷힌다. 이름을 쓰던 시트라면 그 이름은 알림이 걷은 것이지 사람이 버린 것이 아니다.
describe('새 채널 시트 — 알림이 걷어도 쓰던 이름은 남는다 (#4667)', () => {
  beforeEach(async () => {
    __resetEntryDrafts();
    await setSheetReduceMotion(true); // 슬라이드 없이 바로 걷혀 「닫혔다」가 동기 단정이 된다
  });
  afterEach(() => {
    releaseReduceMotion();
  });

  async function reopenNewChannel() {
    openMenu();
    fireEvent.press(await screen.findByTestId('plus-menu-channel'));
    expect(screen.getByTestId('new-channel-sheet')).toBeTruthy();
  }

  it('이름과 공개 범위를 쓰던 중 시트가 걷히면, 다시 연 새 채널 시트가 그 이름과 범위로 선다', async () => {
    await openNewChannel();
    fireEvent.changeText(screen.getByTestId('new-channel-name'), 'ops-room');
    fireEvent.press(screen.getByTestId('new-channel-kind-private'));
    act(() => {
      dismissTemporarySurfaces();
    });
    await waitFor(() => expect(screen.queryByTestId('new-channel-sheet')).toBeNull());

    await reopenNewChannel();
    expect(screen.getByTestId('new-channel-name').props.value).toBe('ops-room');
    expect(radioRows(within(screen.getByTestId('new-channel-kind')))).toEqual([
      {testID: 'new-channel-kind-public', selected: false, checks: 0},
      {testID: 'new-channel-kind-private', selected: true, checks: 1},
    ]);
  });

  it('사람이 X 로 닫은 시트는 평소처럼 빈 채로 다시 선다 — 맡기는 것은 알림이 걷을 때뿐이다', async () => {
    await openNewChannel();
    fireEvent.changeText(screen.getByTestId('new-channel-name'), 'ops-room');
    fireEvent.press(screen.getByTestId('new-channel-close'));
    await waitFor(() => expect(screen.queryByTestId('new-channel-sheet')).toBeNull());

    await reopenNewChannel();
    expect(screen.getByTestId('new-channel-name').props.value).toBe('');
  });

  it('이름을 쓰지 않았으면 맡길 것이 없다 — 공개 범위만 고친 시트는 기본값으로 다시 선다', async () => {
    await openNewChannel();
    fireEvent.press(screen.getByTestId('new-channel-kind-private'));
    act(() => {
      dismissTemporarySurfaces();
    });
    await waitFor(() => expect(screen.queryByTestId('new-channel-sheet')).toBeNull());

    await reopenNewChannel();
    expect(screen.getByTestId('new-channel-name').props.value).toBe('');
    expect(radioRows(within(screen.getByTestId('new-channel-kind')))[0]).toMatchObject({
      testID: 'new-channel-kind-public',
      selected: true,
    });
  });
});

describeCloseContract({
  name: 'NewChannelSheet',
  open: openNewChannel,
  closedCount: () => (screen.queryByTestId('new-channel-sheet') === null ? 1 : 0),
  closeTestID: 'new-channel-close',
  closeLabel: '새 채널 닫기',
  scrimTestID: 'page-sheet-scrim',
  scrimLabel: '새 채널 닫기',
});

// ---- 새 DM 시트: 긴 목록은 날 `FlatList` 라 스스로 시트에 알려야 한다 (#4612) ----------------------------------

describe('폰 바깥 연결 입구', () => {
  const koFm = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
  const registrationKey = personalExternalRegistrationQueryKey(WS, SELF_ID);

  it.each(['guest', 'member'] as const)('E-5a 새 DM %s 입구와 검색어 복귀', async role => {
    const fetchMock = installFetch(0, role);
    await renderReady({guest: role === 'guest'});
    openMenu();
    fireEvent.press(await screen.findByTestId('plus-menu-dm'));
    await screen.findByTestId('new-dm-search');
    await waitFor(() => expect(queryClient?.getQueryData(['roster', WS])).toBeTruthy());
    if (role === 'guest') {
      expect(screen.queryByTestId('phone-entry')).toBeNull();
      expect(fetchMock.mock.calls.some(([url]) => url === registrationUrl)).toBe(false);
      return;
    }
    fireEvent.changeText(screen.getByTestId('new-dm-search'), 'nomatch');
    const row = await screen.findByTestId('phone-entry');
    expect(row).toBeEnabled();
    expect(queryClient?.getQueryData(registrationKey)).toBe(true);
    expect(queryClient?.getQueryData(personalExternalRegistrationQueryKey(WS, PERSON_ID))).toBeUndefined();
    expect(queryClient?.getQueryData(personalExternalRegistrationQueryKey('other', SELF_ID))).toBeUndefined();
    fireEvent.press(row);
    const guide = within(screen.getByTestId('desktop-guide'));
    expect(guide.getByText(koFm('hostedAgents.entry.guideDm'))).toBeTruthy();
    expect(guide.queryByText(koFm('hostedAgents.entry.guideChannel'))).toBeNull();
    fireEvent.press(screen.getByTestId('desktop-guide-close'));
    expect(screen.getByTestId('new-dm-search').props.value).toBe('nomatch');
  });

  it('등록 허용을 읽는 동안은 후보만 보인다', async () => {
    const fetchMock = installFetch(0, 'member');
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === registrationUrl ? new Promise<Response>(() => {}) : original(url, init));
    await renderReady();
    fireEvent.press(await screen.findByTestId('sidebar-row-channel:ch-general'));
    fireEvent.changeText(await screen.findByTestId('composer-input'), '@');
    await screen.findByTestId('mention-list');
    expect(queryClient?.getQueryState(registrationKey)?.fetchStatus).toBe('fetching');
    expect(screen.queryByTestId('phone-entry')).toBeNull();
    fireEvent.changeText(screen.getByTestId('composer-input'), '@nomatch');
    expect(screen.queryByTestId('phone-entry')).toBeNull();
  });

  it.each(['member', 'admin'] as const)('등록이 꺼진 %s의 입구는 까닭만 보이고 잠긴다', async role => {
    const fetchMock = installFetch(0, role);
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === registrationUrl ? jsonResponse(200, {canRegister: false}) : original(url, init));
    await renderReady();
    openMenu();
    fireEvent.press(await screen.findByTestId('plus-menu-dm'));
    const row = await screen.findByTestId('phone-entry');
    expect(row).toBeDisabled();
    expect(within(row).getByText(koFm(role === 'admin'
      ? 'hostedAgents.entry.disabledAdmin' : 'hostedAgents.entry.disabledMember'))).toBeTruthy();
    expect(within(row).queryByText(koFm('hostedAgents.entry.settings'))).toBeNull();
    fireEvent.press(row);
    expect(screen.queryByTestId('desktop-guide')).toBeNull();
  });

  it.each([
    [403, {error: {code: 'forbidden'}}],
    [200, {}],
    [200, {canRegister: 'true'}],
  ] as const)('등록 허용 다시 읽기 %i %j이면 이전에 열렸어도 숨긴다', async (status, body) => {
    const fetchMock = installFetch(0, 'member');
    await renderReady();
    fireEvent.press(await screen.findByTestId('sidebar-row-channel:ch-general'));
    // 고를 후보가 있으면 「에이전트 추가」 한 줄만 선다. 연결 안내는 맞는 후보가 없을 때 선다.
    fireEvent.changeText(await screen.findByTestId('composer-input'), '@nomatch');
    expect(await screen.findByTestId('phone-entry')).toBeEnabled();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === registrationUrl ? jsonResponse(status, body) : original(url, init));
    await act(async () => {
      await queryClient?.refetchQueries({queryKey: registrationKey});
      jest.advanceTimersByTime(0);
    });
    expect(queryClient?.getQueryState(registrationKey)?.status).toBe('error');
    expect(screen.getByTestId('mention-list')).toBeTruthy();
    expect(screen.queryByTestId('phone-entry')).toBeNull();
  });

  it.each(['mention', 'dm'] as const)('%s 명부 다시 읽기에 실패해도 입구를 유지한다', async source => {
    const fetchMock = installFetch(0, 'member');
    await renderReady();
    if (source === 'dm') {
      openMenu();
      fireEvent.press(await screen.findByTestId('plus-menu-dm'));
    } else {
      fireEvent.press(await screen.findByTestId('sidebar-row-channel:ch-general'));
      fireEvent.changeText(await screen.findByTestId('composer-input'), '@nomatch');
    }
    await screen.findByTestId('phone-entry');
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url.includes('/roster') ? jsonResponse(500, {}) : original(url, init));
    const queryKey = ['roster', WS];
    await act(async () => {
      await queryClient?.refetchQueries({queryKey});
      // 캐시 갱신 뒤 화면 구독자에게 오류가 전달되는 차례까지 기다린다.
      jest.advanceTimersByTime(0);
    });
    expect(queryClient?.getQueryState(queryKey)?.status).toBe('error');
    expect(screen.getByTestId('phone-entry')).toBeEnabled();
    expect(screen.queryByText(koFm('connection.load.membersTitle'))).toBeNull();
    if (source === 'dm') {
      fireEvent.changeText(screen.getByTestId('new-dm-search'), 'nomatch');
      expect(screen.getByTestId('new-dm-empty')).toBeTruthy();
    }
  });
});

async function openNewDm() {
  installFetch();
  await renderReady();
  openMenu();
  await waitFor(() => expect(screen.getByTestId('plus-menu-dm')).toBeTruthy());
  fireEvent.press(screen.getByTestId('plus-menu-dm'));
  // 목록 컨테이너는 명단이 오기 전에도 서 있다 — 끌기 시험에는 줄이 필요 없다(시트에 알리는 쪽은 목록 컨테이너다).
  await waitFor(() => expect(screen.getByTestId('new-dm-list')).toBeTruthy());
}

describeCloseContract({
  name: 'NewMessageSheet',
  open: openNewDm,
  closedCount: () => (screen.queryByTestId('new-dm-sheet') === null ? 1 : 0),
  closeTestID: 'new-dm-close',
  closeLabel: '새 DM 닫기',
  scrimTestID: 'page-sheet-scrim',
  scrimLabel: '새 DM 닫기',
});

describe('새 DM 시트 — 긴 목록의 끌기 넘겨받기 (#4612)', () => {
  // FlatList 의 `onScroll` 은 `layoutMeasurement`·`contentSize` 까지 읽는다 — 실제 이벤트와 같은 모양으로 보낸다.
  const scrollList = (y: number) =>
    act(() => {
      fireEvent.scroll(screen.getByTestId('new-dm-list'), {
        nativeEvent: {
          contentOffset: {x: 0, y},
          contentSize: {width: 390, height: 2400},
          layoutMeasurement: {width: 390, height: 700},
        },
      });
    });

  it('목록이 맨 위일 때만 본문 끌기가 시트를 가져가고, 중간이면 목록이 스크롤한다 — 맨 위로 돌아오면 다시 가져간다', async () => {
    await openNewDm();
    scrollList(120);
    expect(dragBody(FAR_SLOW_DRAG)).toBe(false);
    expect(screen.getByTestId('new-dm-sheet')).toBeTruthy();
    scrollList(0);
    expect(dragBody(FAR_SLOW_DRAG)).toBe(true);
  });

  it('목록은 시트의 표준 스크롤이다 — 고무줄 없음·16ms 간격 보고(맨 위에서 아래로 끄는 손가락이 목록을 당겨 이중으로 움직이지 않는다)', async () => {
    await openNewDm();
    const list = screen.getByTestId('new-dm-list');
    expect(list.props.bounces).toBe(false);
    expect(list.props.scrollEventThrottle).toBe(16);
  });
});
