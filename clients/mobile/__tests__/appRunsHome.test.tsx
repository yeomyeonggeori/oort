import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AppState, Dimensions, StyleSheet, type AppStateStatus, type StyleProp, type ViewStyle} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ThemeProvider} from '../src/design/theme';
import {AppRunsCard} from '../src/features/appRuns/AppRunsCard';
import {resetAppRunsForTest} from '../src/features/appRuns/appRuns';
import {useAppRunsServer} from '../src/features/appRuns/useAppRuns';
import {useAppUpdateOffer} from '../src/features/appUpdate/useAppUpdateOffer';
import {LATEST_HOME} from '../src/features/home/latest/layout';
import {homeTopTurn} from '../src/features/home/useHomeTop';
import {resetPhoneOnboardingMarksForTest} from '../src/features/onboarding/phoneOnboardingMarks';
import AppShell from '../src/shell/AppShell';
import {ledger} from './fixtures/appRunsLedger';
import {installAppClock, OTHER_ID, resetSession, SELF_ID, selfMember, SHELL_WAIT_TEST_TIMEOUT_MS, signIn, WS_ID} from './testkit';

// 「앱이 꺼진 횟수를 보내요」 카드와 설정 줄 (#8174, 시안 crash-notice A · ADR-0238 증보 1 · 2). 재는 것은 틀리면 약속이 깨지는 것이다: 답하기 전에 나가는
// 요청, 끈 뒤에 나가는 요청, 받지 않는 서버에서 서는 카드, 서버의 답을 못 읽었을 때 지워지는 셈, 읽던 줄을 미는 카드.

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) =>
    name === 'MomoAppRuns' ? jest.requireActual<{ledger: unknown}>('./fixtures/appRunsLedger').ledger : null,
  requireNativeViewManager: () => jest.requireActual<{View: unknown}>('react-native').View,
}));
jest.mock('../src/features/appUpdate/useAppUpdateOffer', () => ({useAppUpdateOffer: jest.fn(() => null)}));
/** 카드가 그려질 때마다의 `off`. 걷히는 사이에 단추가 한 번 돌아오는 것은 다 가라앉은 화면만 봐서는 안 보인다. */
const mockDrawn: boolean[] = [];
jest.mock('../src/features/appRuns/AppRunsCard', () => {
  const real = jest.requireActual<typeof import('../src/features/appRuns/AppRunsCard')>('../src/features/appRuns/AppRunsCard').AppRunsCard;
  return {
    AppRunsCard: (props: Parameters<typeof real>[0]) => {
      mockDrawn.push(props.off);
      return real(props);
    },
  };
});
const offer = useAppUpdateOffer as jest.Mock;
const notifications = jest.requireMock<{getPermissionsAsync: jest.Mock}>('expo-notifications');

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

/** 이 서버가 받는가. `null` 이면 그 읽기가 실패한다. */
let takes: boolean | undefined | null;
let answer: number;
let sent: string[];
let identityReads: number;
/** 서버가 받는지의 답이 오기까지 걸리는 시간. */
let slow = 0;
const heard = new Set<(state: AppStateStatus) => void>();
const appState = AppState as unknown as {currentState: AppStateStatus; addEventListener: jest.Mock};

async function go(state: AppStateStatus): Promise<void> {
  appState.currentState = state;
  await act(async () => {
    for (const listener of [...heard]) listener(state);
  });
}
const pass = async (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

function Shell({member}: {member: ReturnType<typeof selfMember>}): React.JSX.Element {
  useAppRunsServer('signedIn');
  return <AppShell member={member} />;
}
let client: QueryClient;
async function openHome(member = selfMember(), list = 'sidebar-list') {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  const app = render(
    <ThemeProvider><QueryClientProvider client={client}><Shell member={member} /></QueryClientProvider></ThemeProvider>,
  );
  await waitFor(() => expect(screen.getByTestId(list)).toBeTruthy());
  return app;
}
async function openNotice() {
  const app = await openHome();
  await waitFor(() => expect(screen.getByTestId('home-app-runs')).toBeTruthy());
  return app;
}
const HIDDEN = {includeHiddenElements: true} as const;
const styleOf = (node: {props: {style?: StyleProp<ViewStyle>}}): ViewStyle => StyleSheet.flatten(node.props.style) ?? {};
const scrollTo = (y: number, list = 'sidebar-list') =>
  act(async () => {
    screen.getByTestId(list, HIDDEN).props.onScroll({
      nativeEvent: {contentOffset: {x: 0, y}, contentSize: {width: 390, height: 3000}, layoutMeasurement: {width: 390, height: 700}},
    });
  });

beforeEach(() => {
  LATEST_HOME.on = false;
  installAppClock();
  jest.setSystemTime(Date.parse('2026-12-24T12:00:00Z'));
  heard.clear();
  appState.currentState = 'active';
  appState.addEventListener.mockImplementation((_type: string, listener: (state: AppStateStatus) => void) => {
    heard.add(listener);
    return {remove: () => heard.delete(listener)};
  });
  resetSession();
  resetPhoneOnboardingMarksForTest();
  resetAppRunsForTest();
  ledger.reset();
  signIn(selfMember());
  offer.mockReturnValue(null);
  takes = true;
  answer = 204;
  sent = [];
  identityReads = 0;
  slow = 0;
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const path = new URL(url).pathname;
    const say = (status: number, body: unknown) => ({
      status, ok: status < 300, headers: {get: () => null}, text: async () => (status === 204 ? '' : JSON.stringify(body)),
    });
    if (path === '/v1/app-runs') {
      sent.push(init?.body ?? '');
      return say(answer, {});
    }
    if (path === `/v1/workspaces/${WS_ID}`) {
      identityReads += 1;
      if (slow > 0) await new Promise(resolve => setTimeout(resolve, slow));
      return takes === null ? say(500, {}) : say(200, {workspace: {id: WS_ID, name: '아침상자', slug: 'box', ...(takes === undefined ? {} : {appRunsEnabled: takes})}});
    }
    if (path.endsWith('/channels')) return say(200, {channels: [{id: 'ch-box', workspaceId: WS_ID, kind: 'public', name: '겨울-상자', muted: false}]});
    if (path.endsWith('/roster')) {
      return say(200, {members: [{id: SELF_ID, workspaceId: WS_ID, kind: 'human', status: 'active', displayName: '한여름', handle: 'yeoreum', channelCount: 0, channelIds: ['ch-box'], capabilities: [], createdAtMs: 0, updatedAtMs: 0}]});
    }
    if (path.endsWith('/read-state')) return say(200, {read_states: []});
    // 새 홈은 이 길이 있는 서버에서만 선다. 그 밖의 시험은 예전 목록으로 잰다.
    if (LATEST_HOME.on && path.endsWith('/conversations/latest')) return say(200, {conversations: []});
    if (LATEST_HOME.on && path.endsWith('/sidebar-prefs')) return say(200, {prefs: {version: 1, sections: [], starredChannelIds: []}});
    return say(404, {error: {code: 'not_found', message: 'not found'}});
  }) as unknown as typeof fetch;
});
const shipped = LATEST_HOME.on;
afterEach(() => {
  cleanup();
  client?.clear();
  jest.useRealTimers();
  LATEST_HOME.on = shipped;
});

describe('답하기 전', () => {
  it('카드의 글과 단추는 확정한 그대로다. 「보내는 것」은 없다', async () => {
    await openNotice();
    const words = within(screen.getByTestId('home-app-runs')).getAllByText(/./).map(node => node.props.children);
    expect(words.sort()).toEqual(['글이나 이름은 보내지 않아요.', '끄기', '쓴 횟수와 함께 로그인한 서버의 운영자에게만 가요.', '앱이 꺼진 횟수를 보내요', '확인']);
  });

  it('카드가 떠 있기만 할 때는 앱을 몇 번 오가도 보내기가 0이고, 카드는 그대로 있다', async () => {
    await openNotice();
    ledger.used(3);
    for (let turn = 0; turn < 3; turn += 1) {
      await go('background');
      ledger.used(1);
      await go('active');
      await pass(60_000);
    }
    expect(sent).toHaveLength(0);
    expect(screen.getByTestId('home-app-runs')).toBeTruthy();
    expect(ledger.exists).toBe(true);
  });

  it('「확인」을 누르면 그때 처음 보내고, 카드가 걷히고, 다시 열어도 서지 않는다', async () => {
    const app = await openNotice();
    ledger.used(3, {endedUnknown: 1});
    fireEvent.press(screen.getByTestId('home-app-runs-ok'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(JSON.parse(sent[0]).lines).toEqual([
      {day: '2026-12-24', surface: 'ios', app_version: '0.1.52', build: '3120', sessions: 3, crashed: 0, ended_unknown: 1, screen_lost: 0},
    ]);
    await waitFor(() => expect(screen.queryByTestId('home-app-runs')).toBeNull());
    app.unmount();
    await openHome();
    await pass(5_000);
    expect(screen.queryByTestId('home-app-runs')).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('「끄기」를 누르면 한 번도 보내지 않고 파일이 없고, 말한 뒤 걷힌다', async () => {
    await openNotice();
    ledger.used(3);
    mockDrawn.length = 0;
    fireEvent.press(screen.getByTestId('home-app-runs-off'));
    expect(ledger.exists).toBe(false);
    expect(ledger.off).toBe(true);
    expect(screen.getByText('보내지 않을게요')).toBeTruthy();
    expect(screen.queryByTestId('home-app-runs-ok')).toBeNull();
    await pass(1_700);
    expect(screen.queryByTestId('home-app-runs-off-done')).toBeNull();
    expect(new Set(mockDrawn)).toEqual(new Set([true]));
    ledger.used(1);
    await go('background');
    await go('active');
    await pass(60_000);
    expect(sent).toHaveLength(0);
    expect(ledger.exists).toBe(false);
  });

  it('같은 폰에 다른 사람이 들어오면 그 사람에게 다시 묻고, 답하기 전에는 보내지 않는다', async () => {
    const app = await openNotice();
    fireEvent.press(screen.getByTestId('home-app-runs-ok'));
    app.unmount();
    const other = selfMember({id: OTHER_ID});
    signIn(other);
    ledger.used(2);
    await openHome(other);
    await waitFor(() => expect(screen.getByTestId('home-app-runs')).toBeTruthy());
    expect(sent).toHaveLength(0);
  });
});

describe('이 서버가 받는가', () => {
  it.each([['거짓', false], ['칸이 없음', undefined]])('%s: 카드도 보내기도 없고, 안 보낸 것을 버리고, 설정이 그렇게 말한다', async (_why, value) => {
    takes = value;
    ledger.used(3);
    await openHome();
    await pass(5_000);
    expect(screen.queryByTestId('home-app-runs')).toBeNull();
    expect(ledger.exists).toBe(false);
    ledger.used(1);
    await go('background');
    await go('active');
    expect(ledger.exists).toBe(false);
    expect(sent).toHaveLength(0);
    fireEvent.press(screen.getByTestId('profile-avatar'));
    const row = await screen.findByTestId('settings-app-runs-row');
    expect(screen.getByTestId('settings-app-runs-row-detail').props.children).toBe('이 서버는 받지 않아요');
    expect(row.props.accessibilityRole).toBeUndefined();
    expect(row.props.onClick).toBeUndefined();
  });

  it('답을 못 읽었으면 모르는 것이다: 보내지도 버리지도 않고, 앞에 올 때 다시 묻는다', async () => {
    takes = null;
    ledger.used(3);
    await openHome();
    await pass(5_000);
    expect(screen.queryByTestId('home-app-runs')).toBeNull();
    expect(JSON.parse(ledger.unsent(ledger.slot!)!).lines).toHaveLength(1);
    takes = true;
    await go('background');
    await go('active');
    await waitFor(() => expect(screen.getByTestId('home-app-runs')).toBeTruthy());
    expect(sent).toHaveLength(0);
  });

  it('끈 폰은 답을 못 읽었어도 앞에 올 때마다 다시 묻지 않는다', async () => {
    ledger.off = true;
    takes = null;
    await openHome();
    await pass(2_000);
    const before = identityReads;
    expect(before).toBeGreaterThan(0);
    for (let turn = 0; turn < 5; turn += 1) {
      await go('background');
      await go('active');
      await pass(1_000);
    }
    expect(identityReads).toBe(before);
    expect(sent).toHaveLength(0);
  });

  it('그 사이에 꺼져 404를 받으면 버리고, 설정이 바로 그렇게 말하고, 다시 보내지 않는다', async () => {
    await openNotice();
    ledger.used(3);
    answer = 404;
    fireEvent.press(screen.getByTestId('home-app-runs-ok'));
    await waitFor(() => expect(sent).toHaveLength(1));
    await waitFor(() => expect(ledger.exists).toBe(false));
    ledger.used(1);
    await go('background');
    await go('active');
    expect(ledger.exists).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

describe('앞에 있을 때만', () => {
  it('푸시로 뒤에서만 깨어난 실행은 보내지 않고, 앞에 오면 보낸다', async () => {
    const app = await openNotice();
    fireEvent.press(screen.getByTestId('home-app-runs-ok'));
    await pass(1_000);
    app.unmount();
    ledger.used(2);
    appState.currentState = 'background';
    await openHome();
    await pass(5_000);
    expect(sent).toHaveLength(0);
    await go('active');
    await waitFor(() => expect(sent).toHaveLength(1));
  });
});

describe('홈 맨 위의 차례', () => {
  it('알림 권한 안내 → 이 카드 → 새 버전 카드', () => {
    expect(homeTopTurn({primer: true, tell: true, asking: false})).toBe('none');
    expect(homeTopTurn({primer: false, tell: true, asking: false})).toBe('notice');
    expect(homeTopTurn({primer: false, tell: false, asking: true})).toBe('none');
    expect(homeTopTurn({primer: false, tell: false, asking: false})).toBe('update');
  });

  it('둘 다 있으면 이 카드가 먼저이고, 답하면 새 버전 카드가 선다', async () => {
    offer.mockReturnValue({version: '0.1.53', latestBuild: 3130, currentBuild: 3120, testflight: true});
    await openHome();
    expect(screen.queryByTestId('home-update-banner')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('home-app-runs')).toBeTruthy());
    expect(screen.queryByTestId('home-update-banner')).toBeNull();
    fireEvent.press(screen.getByTestId('home-app-runs-ok'));
    await waitFor(() => expect(screen.getByTestId('home-update-banner')).toBeTruthy());
    expect(screen.queryByTestId('home-app-runs')).toBeNull();
  });

  it('알림 권한 안내가 서 있는 동안은 서지 않는다', async () => {
    notifications.getPermissionsAsync.mockResolvedValue({granted: false, canAskAgain: true, status: 'undetermined'});
    try {
      await openHome();
      await pass(5_000);
      expect(screen.queryByTestId('home-app-runs')).toBeNull();
    } finally {
      notifications.getPermissionsAsync.mockResolvedValue({granted: true, canAskAgain: true, status: 'granted'});
    }
  });

  it('내려가 읽는 동안은 자리를 펴지 않고, 맨 위로 돌아오면 편다', async () => {
    await openHome();
    await scrollTo(200);
    await pass(5_000);
    expect(screen.queryByTestId('home-app-runs')).toBeNull();
    await scrollTo(0);
    expect(screen.queryByTestId('home-app-runs')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('home-app-runs')).toBeTruthy());
    // 한 번 선 카드는 내려가도 사라지지 않는다.
    await scrollTo(200);
    await pass(5_000);
    expect(screen.getByTestId('home-app-runs')).toBeTruthy();
  });

  it('새 버전 카드도 내려가 읽는 동안은 서지 않고, 맨 위로 돌아오면 선다', async () => {
    takes = false;
    slow = 10_000;
    offer.mockReturnValue({version: '0.1.53', latestBuild: 3130, currentBuild: 3120, testflight: true});
    await openHome();
    await scrollTo(200);
    await pass(60_000);
    expect(screen.queryByTestId('home-update-banner')).toBeNull();
    await scrollTo(0);
    await waitFor(() => expect(screen.getByTestId('home-update-banner')).toBeTruthy());
    // 한 번 선 카드는 내려가도 사라지지 않는다.
    await scrollTo(200);
    await pass(5_000);
    expect(screen.getByTestId('home-update-banner')).toBeTruthy();
  });

  // 두 칸 홈(#8126)에서는 칸마다 제 목록이 있고(`home-list-people` · `home-list-rooms`) 카드는 두 칸에 함께 선다. 화면 하나의 자리만 보면 늘 맨 위로 안다.
  it.each(['people', 'rooms'])('새 홈에서도 그렇다. 카드가 설 목록이 하나라도(%s) 내려가 있으면 기다린다', async pane => {
    LATEST_HOME.on = true;
    await openHome(selfMember(), 'home-list');
    const list = screen.queryByTestId(`home-list-${pane}`, HIDDEN) === null ? 'home-list' : `home-list-${pane}`;
    const cards = () => screen.queryAllByTestId('home-app-runs', HIDDEN).length;
    await scrollTo(400, list);
    await pass(5_000);
    expect(cards()).toBe(0);
    await scrollTo(0, list);
    await pass(1_200);
    expect(cards()).toBeGreaterThan(0);
    // 양옆 여백은 한 겹이다: 목록이 주면 카드는 주지 않는다.
    const card = screen.getAllByTestId('home-app-runs', HIDDEN)[0];
    const sides = [styleOf(card).marginHorizontal];
    for (let up = card.parent; up !== null && !String(up.props.testID).startsWith('home-list'); up = up.parent) {
      if (typeof up.type === 'string') sides.push(styleOf(up).marginHorizontal, styleOf(up).paddingHorizontal);
    }
    expect(sides.filter(side => Number(side) > 0)).toHaveLength(1);
  });
});

describe('설정 줄', () => {
  const openSettings = async () => {
    fireEvent.press(screen.getByTestId('profile-avatar'));
    return screen.findByTestId('settings-app-runs-row');
  };
  const detail = () => screen.getByTestId('settings-app-runs-row-detail').props.children;

  it('켜고 끄는 말이 다르고, 끄면 보내기가 0이고 파일이 없다', async () => {
    await openNotice();
    ledger.used(3);
    const row = await openSettings();
    expect(row.props.accessibilityState).toMatchObject({checked: true});
    expect(detail()).toBe('글이나 이름은 보내지 않아요');
    fireEvent.press(row);
    expect(detail()).toBe('이미 보낸 것은 누구 것인지 몰라 지울 수 없어요');
    expect(ledger.exists).toBe(false);
    await go('background');
    await go('active');
    expect(sent).toHaveLength(0);
    // 여기서 켠 것은 알림에 답한 것이 아니다: 카드가 다시 서고, 답한 뒤에야 켠 때부터 센 것만 간다.
    fireEvent.press(screen.getByTestId('settings-app-runs-row'));
    ledger.used(1);
    await go('background');
    await go('active');
    await pass(5_000);
    expect(sent).toHaveLength(0);
    fireEvent.press(screen.getByTestId('settings-close'));
    await waitFor(() => expect(screen.getByTestId('home-app-runs')).toBeTruthy());
    fireEvent.press(screen.getByTestId('home-app-runs-ok'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(JSON.parse(sent[0]).lines).toMatchObject([{sessions: 1}]);
  });

  it('답한 사람은 여기서 끄고 켜도 카드가 다시 묻지 않는다', async () => {
    await openNotice();
    fireEvent.press(screen.getByTestId('home-app-runs-ok'));
    const row = await openSettings();
    fireEvent.press(row);
    fireEvent.press(row);
    ledger.used(1);
    await go('background');
    await go('active');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(screen.queryByTestId('home-app-runs')).toBeNull();
  });

  it('받는지 아직 모르면 이 기기의 스위치가 그대로 선다', async () => {
    takes = null;
    await openHome();
    const row = await openSettings();
    expect(row.props.accessibilityRole).toBe('switch');
  });
});

describe('단추의 차례', () => {
  it.each([[1, ['home-app-runs-off', 'home-app-runs-ok']], [2, ['home-app-runs-ok', 'home-app-runs-off']]])(
    '글자 %d배: 나란하면 주 단추가 오른쪽 끝이고, 위아래로 서면 위다',
    (fontScale, order) => {
      const sizes = {window: Dimensions.get('window'), screen: Dimensions.get('screen')};
      act(() => Dimensions.set({window: {...sizes.window, fontScale}, screen: {...sizes.screen, fontScale}}));
      render(<ThemeProvider><AppRunsCard off={false} onOff={() => {}} onOk={() => {}} /></ThemeProvider>);
      const buttons = screen.getAllByRole('button');
      expect(buttons.map(button => button.props.testID)).toEqual(order);
      act(() => Dimensions.set(sizes));
    },
  );
});
