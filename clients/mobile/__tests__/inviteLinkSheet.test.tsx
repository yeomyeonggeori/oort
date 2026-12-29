import type {Member} from '@momo/core/lib/api';
import {onEntryDismiss} from '@momo/core/features/notifications/entryDismiss';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Linking, StyleSheet, Text} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import App from '../App';
import {installJoinLinkInbox} from '../src/deeplink/joinLink';
import {InviteLinkSheet, useInviteLink} from '../src/features/invite/InviteLinkSheet';
import {setNotifyPrimerHeld} from '../src/features/onboarding/phoneFlow';
import {resetReleaseNotesSeenForTest} from '../src/features/releaseNotes/seenStore';
import ConnectScreen from '../src/screens/ConnectScreen';
import {AccountsOverride} from '../src/session/accounts';
import AppShell from '../src/shell/AppShell';
import {
  __resetSessionStore,
  getPersistedSession,
  keychainSettled,
  sessionPort,
} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {accountsDoor, phoneAccount} from './fixtures/accountsDoor';
import {describeCloseContract, releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';

// =============================================================================
// 로그인된 폰에 온 초대 링크 (ADR-0243 D9, #4253): 「초대를 받았어요」, 서버 주소, 다음 할 일.
//
// 지키는 약속은 넷이다. 스스로 로그아웃시키지 않는다. 초대의 서버로 아무것도 보내지 않는다. 코드를 들고 있지 않는다. 다른 시트 위로 와도 반드시
// 뜬다: iOS 는 겹친 Modal 을 말없이 거절하므로(#5417) 떴다는 신호가 없으면 다시 세운다. 그 거절 자체는 jest 가 모른다(시뮬레이터에서 봤다).
// =============================================================================

// 업데이트 소식이 붙는 빌드(v0.1.51): 두 시트가 한 번에 서려고 하는 판을 만든다.
jest.mock('expo-application', () => ({nativeBuildVersion: '3115', nativeApplicationVersion: '0.1.51'}));

const CODE = 'Invite-Code-0123456789abcdef';
const link = (server: string, code: string = CODE) =>
  `oort://join?server=${encodeURIComponent(server)}${code ? `&code=${code}` : ''}`;
const TEAM = 'https://team.example.com';

const urlListeners = new Set<(event: {url: string}) => void>();
const arrive = (url: string) =>
  act(async () => {
    for (const listener of [...urlListeners]) listener({url});
  });

const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
let uninstall: () => void = () => {};
let fetchMock: jest.Mock;

beforeEach(async () => {
  mmkvStore.clear();
  urlListeners.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  resetReleaseNotesSeenForTest();
  fetchMock = jest.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
  jest.spyOn(Linking, 'addEventListener').mockImplementation(((
    _type: string,
    listener: (event: {url: string}) => void,
  ) => {
    urlListeners.add(listener);
    return {remove: () => urlListeners.delete(listener)};
  }) as unknown as typeof Linking.addEventListener);
  uninstall = installJoinLinkInbox();
  await setReduceMotion(true);
});

afterEach(() => {
  cleanup();
  uninstall();
  setNotifyPrimerHeld(false);
  releaseReduceMotion();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

/** 셸이 하는 배선 그대로. */
function Host({onOpenSettings = () => {}}: {onOpenSettings?: () => void}): React.JSX.Element | null {
  const invite = useInviteLink();
  return invite.server === null ? null : (
    <InviteLinkSheet server={invite.server} onClose={invite.close} onOpenSettings={onOpenSettings} />
  );
}

const sheet = () => screen.queryByTestId('invite-link-sheet');
/** iOS 가 시트를 정말 띄웠다. */
const shown = () => fireEvent(screen.getByTestId('invite-link-sheet'), 'show');

const closed = jest.fn();
describeCloseContract({
  name: 'InviteLinkSheet',
  open: async () => {
    closed.mockClear();
    render(<InviteLinkSheet server={TEAM} onClose={closed} onOpenSettings={() => {}} />);
    await screen.findByTestId('invite-link-sheet');
    shown();
  },
  closedCount: () => closed.mock.calls.length,
  closeTestID: 'invite-link-close',
  closeLabel: '초대 안내 닫기',
  scrimTestID: 'invite-link-sheet-backdrop',
  scrimLabel: '초대 안내 닫기',
});

describe('초대 링크 하나', () => {
  it('어느 서버인지와 다음 할 일을 말하고, 코드는 버리며, 아무것도 보내지 않는다', async () => {
    render(<Host />);
    await arrive(link(TEAM));
    expect(screen.getByText('초대를 받았어요')).toBeTruthy();
    expect(screen.getByTestId('invite-link-server')).toHaveTextContent('team.example.com');
    expect(screen.getByTestId('invite-link-next')).toHaveTextContent(
      '설정에서 로그아웃한 뒤 이 링크를 다시 열면 참여할 수 있어요.',
    );
    expect(JSON.stringify(screen.toJSON())).not.toContain(CODE);
    expect(fetchMock).not.toHaveBeenCalled();

    // 시트를 닫고 로그아웃해도 그 초대가 되살아나지 않는다: 사람이 링크를 다시 연다.
    screen.unmount();
    render(<ConnectScreen />);
    await act(async () => {});
    expect(screen.getByTestId('connect-welcome')).toBeTruthy();
  });

  it('긴 주소도 자르지 않는다: 뒤가 어느 서버인지를 정한다', async () => {
    render(<Host />);
    await arrive(link('https://oort.our-team.example.com.a-very-long-label.other.example'));
    const server = screen.getByTestId('invite-link-server');
    expect(server).toHaveTextContent('oort.our-team.example.com.a-very-long-label.other.example');
    expect(server.props.numberOfLines).toBeUndefined();
    expect(StyleSheet.flatten(server.props.style).height).toBeUndefined();
  });

  it('서버를 적지 않은 초대는 주소 줄 없이 선다', async () => {
    render(<Host />);
    await arrive(`oort://join?code=${CODE}`);
    expect(sheet()).toBeTruthy();
    expect(screen.queryByTestId('invite-link-server')).toBeNull();
  });

  it('코드가 없는 링크(서버만)에는 서지 않고, 로그아웃한 뒤에도 남지 않는다', async () => {
    render(<Host />);
    await arrive(link(TEAM, ''));
    expect(sheet()).toBeNull();
    screen.unmount();
    render(<ConnectScreen />);
    await act(async () => {});
    expect(screen.getByTestId('connect-welcome')).toBeTruthy();
  });

  it('첫 연결 흐름이 화면을 쥔 동안은 기다렸다가 선다', async () => {
    setNotifyPrimerHeld(true);
    render(<Host />);
    await arrive(link(TEAM));
    expect(sheet()).toBeNull();
    await act(async () => setNotifyPrimerHeld(false));
    expect(sheet()).toBeTruthy();
  });

  it('서기 전에 열려 있던 시트를 걷고, 서 있는 동안 온 둘째 초대는 그 자리에서 주소만 바꾼다', async () => {
    const dismissed = jest.fn();
    const off = onEntryDismiss(dismissed);
    render(<Host />);
    await arrive(link(TEAM));
    expect(dismissed).toHaveBeenCalledTimes(1);
    shown();
    const first = screen.getByTestId('invite-link-sheet');
    await arrive(link('https://other.example.com'));
    expect(screen.getByTestId('invite-link-server')).toHaveTextContent('other.example.com');
    expect(screen.getByTestId('invite-link-sheet')).toBe(first);
    expect(dismissed).toHaveBeenCalledTimes(1);
    off();
  });

  it('떴다는 신호가 없으면 다시 세우고, 신호가 오면 그대로 둔다 (#5417)', async () => {
    jest.useFakeTimers();
    render(<Host />);
    await arrive(link(TEAM));
    const refused = screen.getByTestId('invite-link-sheet');
    act(() => jest.advanceTimersByTime(700));
    const again = screen.getByTestId('invite-link-sheet');
    expect(again).not.toBe(refused);
    shown();
    act(() => jest.advanceTimersByTime(5_000));
    expect(screen.getByTestId('invite-link-sheet')).toBe(again);
  });

  it('「설정 열기」는 시트를 내린 뒤 설정을 연다', async () => {
    const order: string[] = [];
    function Watch(): null {
      React.useEffect(() => () => void order.push('closed'), []);
      return null;
    }
    function Wired(): React.JSX.Element | null {
      const invite = useInviteLink();
      return invite.server === null ? null : (
        <>
          <Watch />
          <InviteLinkSheet
            server={invite.server}
            onClose={invite.close}
            onOpenSettings={() => order.push('settings')}
          />
        </>
      );
    }
    render(<Wired />);
    await arrive(link(TEAM));
    shown();
    fireEvent.press(screen.getByTestId('invite-link-settings'));
    await waitFor(() => expect(order).toContain('settings'));
    expect(sheet()).toBeNull();
  });
});

describe('초대마다 먼저 묻는다: 이 폰에 함께 들 수 있는가', () => {
  it('들 수 있으면 시트 대신 초대를 그대로 넘긴다. 아무것도 보내지 않는다', async () => {
    const joined = jest.fn(() => true);
    function Wired(): React.JSX.Element {
      const invite = useInviteLink(joined);
      return <Text testID="met">{String(invite.met)}{String(invite.server)}</Text>;
    }
    render(<Wired />);
    const dismissed = jest.fn();
    const off = onEntryDismiss(dismissed);
    await arrive(link(TEAM));
    expect(joined).toHaveBeenCalledTimes(1);
    expect(joined).toHaveBeenCalledWith({serverUrl: TEAM, inviteCode: CODE});
    expect(screen.getByTestId('met')).toHaveTextContent('truenull');
    expect(dismissed).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    // 서버만 적힌 링크는 여기서도 로그인 화면의 일이다.
    await arrive(link(TEAM, ''));
    expect(joined).toHaveBeenCalledTimes(1);
    off();
  });

  it('초대마다 답이 다를 수 있다: 서 있던 시트는 넘겨받은 초대에 자리를 내준다', async () => {
    const joined = jest.fn(({serverUrl}: {serverUrl: string}) => serverUrl === TEAM);
    function Wired(): React.JSX.Element {
      return <Text testID="server">{String(useInviteLink(joined).server)}</Text>;
    }
    render(<Wired />);
    await arrive(link('https://other.example.com'));
    expect(screen.getByTestId('server')).toHaveTextContent('https://other.example.com');
    await arrive(link(TEAM));
    expect(screen.getByTestId('server')).toHaveTextContent('null');
  });
});

describe('셸 위에서', () => {
  const WS = '22222222-2222-4222-8222-222222222222';
  const SELF: Member = {
    id: '11111111-1111-4111-8111-111111111111',
    workspaceId: WS,
    kind: 'human',
    displayName: '한지후',
    handle: 'jihu',
  };
  const SETTLE = {timeout: 10_000};
  jest.setTimeout(30_000);

  let client: QueryClient;
  beforeEach(() => {
    setServerBase('https://api.example.com');
    sessionPort.applyLogin({
      accessToken: 'access-token-1',
      refreshToken: 'refresh-token-1',
      realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
      member: SELF,
    });
    const json = (body: unknown) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
      headers: {get: () => 'application/json'},
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/roster')) return json({members: []});
      if (url.includes('/read-state')) return json({read_states: []});
      if (url.includes('/channels')) return json({channels: []});
      if (url.includes('/approvals')) return json({approvals: []});
      if (url.includes('/work-sessions')) return json({workSessions: []});
      if (url.includes('/work-hosts')) return json({workHosts: []});
      throw new Error('unrouted');
    });
    client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}});
  });
  afterEach(() => client.clear());

  const openShell = () =>
    render(
      <QueryClientProvider client={client}>
        <AppShell member={SELF} />
      </QueryClientProvider>,
    );

  it('열려 있던 AI 시트를 걷고 서며, 로그인은 그대로이고 초대의 서버로는 아무 요청도 가지 않는다', async () => {
    openShell();
    fireEvent.press(await screen.findByTestId('release-notes-close', {}, SETTLE));
    fireEvent.press(screen.getByTestId('shell-plus'));
    fireEvent.press(await screen.findByTestId('plus-menu-ai'));
    await waitFor(() => expect(screen.getByTestId('ai-sheet')).toBeTruthy(), SETTLE);

    await arrive(link(TEAM));
    await waitFor(() => expect(sheet()).toBeTruthy(), SETTLE);
    shown();
    expect(screen.queryByTestId('ai-sheet')).toBeNull();
    expect(getPersistedSession()?.member.id).toBe(SELF.id);
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('team.example.com'))).toBe(false);

    fireEvent.press(screen.getByTestId('invite-link-settings'));
    await waitFor(() => expect(screen.getByTestId('settings-pane')).toBeTruthy(), SETTLE);
    expect(sheet()).toBeNull();
    expect(getPersistedSession()?.member.id).toBe(SELF.id);
  });

  async function shellWith(door: ReturnType<typeof accountsDoor>) {
    render(
      <QueryClientProvider client={client}>
        <AccountsOverride.Provider value={door}>
          <AppShell member={SELF} />
        </AccountsOverride.Provider>
      </QueryClientProvider>,
    );
    fireEvent.press(await screen.findByTestId('release-notes-close', {}, SETTLE));
    return door;
  }

  it('로그인이 하나면 다른 서버의 초대는 로그아웃하고 넘어가는 안내이고(D8), 같은 서버의 초대는 참여하는 장이다', async () => {
    const door = await shellWith(accountsDoor());
    await arrive(link(TEAM));
    await waitFor(() => expect(sheet()).toBeTruthy(), SETTLE);
    shown();
    expect(screen.getByTestId('invite-link-next')).toHaveTextContent('설정에서 로그아웃한 뒤 이 링크를 다시 열면 참여할 수 있어요.');
    expect(screen.queryByTestId('workspace-join')).toBeNull();
    await arrive(link('https://api.example.com'));
    await waitFor(() => expect(screen.getByTestId('workspace-password')).toBeTruthy(), SETTLE);
    expect(sheet()).toBeNull();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('team.example.com'))).toBe(false);
    expect(door.addByInvite).not.toHaveBeenCalled();
  });

  it('더 넣을 자리가 없으면 같은 서버의 초대도 안내 시트다', async () => {
    await shellWith(accountsDoor({canAdd: false, accounts: Array.from({length: 9}, (_, at) => phoneAccount(at + 1))}));
    await arrive(link('https://api.example.com'));
    await waitFor(() => expect(sheet()).toBeTruthy(), SETTLE);
    expect(screen.queryByTestId('workspace-join')).toBeNull();
  });

  it('로그인이 둘 이상이면 다른 서버의 초대에 참여하는 방법을 말하고, ‹ 는 있던 탭으로 돌아온다', async () => {
    const door = await shellWith(accountsDoor({accounts: [phoneAccount(1), phoneAccount(2)]}));
    // 어디인지와 참여하는 방법이 보이고, 그 서버로는 아무것도 가지 않는다.
    await arrive(link(TEAM));
    await waitFor(() => expect(screen.getByTestId('workspace-join')).toBeTruthy(), SETTLE);
    expect(sheet()).toBeNull();
    expect(screen.getByTestId('workspace-invite-server')).toHaveTextContent('team.example.com 초대');
    expect(screen.getByTestId('workspace-invite-problem')).toHaveTextContent('이 앱은 지금 한 서버의 워크스페이스만 함께 써요.');
    expect(screen.getByTestId('workspace-invite-next')).toHaveTextContent('모두 로그아웃한 뒤 이 링크를 다시 열면 참여할 수 있어요.');
    expect(screen.queryByTestId('workspace-password')).toBeNull();
    // 그 사이 온 둘째 초대는 그 자리에서 새로 선다.
    await arrive(link('https://api.example.com'));
    await waitFor(() => expect(screen.getByTestId('workspace-invite-server')).toHaveTextContent('api.example.com 초대'), SETTLE);
    expect(screen.getByTestId('workspace-password')).toBeTruthy();
    fireEvent.press(screen.getByTestId('workspace-join-back'));
    await waitFor(() => expect(screen.queryByTestId('workspace-page-pane')).toBeNull(), SETTLE);
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('team.example.com'))).toBe(false);
    expect(door.addByInvite).not.toHaveBeenCalled();

    // 홈의 로고가 시트를 열고, 시트의 「추가」 가 장을 연다.
    fireEvent.press(screen.getByTestId('home-workspaces'));
    fireEvent.press(await screen.findByTestId('workspace-add', {}, SETTLE));
    await waitFor(() => expect(screen.getByTestId('workspace-add-page')).toBeTruthy(), SETTLE);
    expect(screen.queryByTestId('workspace-sheet')).toBeNull();
  });

  it('설정의 안쪽 장 위에 섰어도 「설정 열기」는 설정의 첫 장으로 데려간다', async () => {
    openShell();
    fireEvent.press(await screen.findByTestId('release-notes-close', {}, SETTLE));
    fireEvent.press(screen.getByTestId('profile-avatar'));
    fireEvent.press(await screen.findByTestId('profile-theme-row', {}, SETTLE));
    await waitFor(() => expect(screen.getByTestId('settings-sub-header')).toBeTruthy(), SETTLE);

    await arrive(link(TEAM));
    // 라이브러리는 `accessibilityViewIsModal` 인 설정의 형제를 가려진 것으로 센다. iOS 의 Modal 은 제 컨트롤러에 서서 가려지지 않는다.
    const over = {includeHiddenElements: true};
    await waitFor(() => expect(screen.queryByTestId('invite-link-sheet', over)).toBeTruthy(), SETTLE);
    fireEvent(screen.getByTestId('invite-link-sheet', over), 'show');
    expect(screen.getByTestId('settings-sub-header')).toBeTruthy();
    fireEvent.press(screen.getByTestId('invite-link-settings', over));
    await waitFor(() => expect(screen.queryByTestId('settings-sub-header')).toBeNull(), SETTLE);
    expect(screen.getByTestId('settings-pane')).toBeTruthy();
    expect(screen.getByTestId('settings-header')).toBeTruthy();
  });

  it('앱을 연 초대로 들어온 뒤에, 로그인한 화면이 같은 링크를 다시 받지 않는다', async () => {
    // 받은함은 앱의 뿌리가 쥔다. 화면만 쥐면 로그인 화면이 떠날 때 비었다가 셸이 앱을 연 링크를 다시 읽는다.
    uninstall();
    await keychainSettled();
    (jest.requireMock('react-native-keychain') as {__items: Map<string, unknown>}).__items.clear();
    __resetSessionStore();
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(link(TEAM));
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('invite-link-chip')).toBeTruthy(), SETTLE);
    await act(async () =>
      sessionPort.applyLogin({
        accessToken: 'access-token-1',
        refreshToken: 'refresh-token-1',
        realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
        member: SELF,
      }),
    );
    await waitFor(() => expect(screen.getByTestId('shell-plus')).toBeTruthy(), SETTLE);
    await act(async () => {});
    expect(sheet()).toBeNull();
  });

  it('초대를 만난 실행에는 업데이트 소식이 함께 올라오지 않는다', async () => {
    // 대조: 초대가 없으면 이 빌드의 소식이 스스로 올라온다.
    openShell();
    await waitFor(() => expect(screen.getByTestId('release-notes-sheet')).toBeTruthy(), SETTLE);
    screen.unmount();

    await arrive(link(TEAM));
    openShell();
    await waitFor(() => expect(sheet()).toBeTruthy(), SETTLE);
    shown();
    fireEvent.press(screen.getByTestId('invite-link-close'));
    await waitFor(() => expect(sheet()).toBeNull(), SETTLE);
    await act(async () => {});
    expect(screen.queryByTestId('release-notes-sheet')).toBeNull();
  });
});
