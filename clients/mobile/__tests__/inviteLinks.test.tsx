import {act, fireEvent, render, renderHook, screen, waitFor} from '@testing-library/react-native';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import {AccessibilityInfo, Linking} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {fillFromInvite, type JoinFields} from '../src/deeplink/joinFields';
import {installJoinLinkInbox, takeJoinArrival, useJoinArrival} from '../src/deeplink/joinLink';
import ConnectScreen from '../src/screens/ConnectScreen';
import {__resetSessionStore, keychainSettled} from '../src/storage/secureSession';
import {__resetServerBaseCache} from '../src/storage/serverBase';

// =============================================================================
// 폰에 닿는 초대: 누른 링크 · 붙여 넣은 글 · 찍은 QR (ADR-0243 D9 · D10, #4253).
//
// 재는 것은 화면이 고른 서버와 코드다. 두 칸이 모두 초대의 것이면 서버 이름 하나로만 보이므로, 어느 코드인지는 「팀에 참여」가 실제로 보내는
// 요청에서 읽는다. 코드 원문은 사람에게 주어진 열쇠라 마지막 묶음이 콘솔 · 저장소 · 키체인을 훑는다.
// =============================================================================

const FIRST = 'First-Invite-0123456789abcdef';
const SECOND = 'Second-Invite-fedcba9876543210';
const A = 'https://a.example.com';
const B = 'https://b.example.com';
const DEVICE_TOKEN = 'dEv1c3L1nkT0kenF1xtureDoN0tL0gOrSt0reXXXXXX';

const enc = encodeURIComponent;
const inviteLink = (server: string, code: string) => `oort://join?server=${enc(server)}&code=${code}`;
const deviceLink = (server: string) => `oort://link?server=${enc(server)}&token=${DEVICE_TOKEN}`;

const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://a.example.com/connection/websocket',
  member: {
    id: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    kind: 'human',
    displayName: 'Jihu Han',
    handle: 'jihu',
  },
};

/** `POST /v1/join` 의 답에는 새 멤버인지가 더 있다. */
const JOIN_BODY = {...LOGIN_BODY, createdMember: true};

const cameraMock = jest.requireMock('expo-camera') as {
  __reset: () => void;
  __scan: (data: string) => void;
};
const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
const keychainItems = (
  jest.requireMock('react-native-keychain') as {__items: Map<string, {password: string}>}
).__items;

function answer(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** 답을 나중에 주는 요청 하나. */
function held() {
  let settle: (response: Response) => void = () => {};
  fetchMock.mockReturnValueOnce(
    new Promise<Response>(resolve => {
      settle = resolve;
    }),
  );
  return (status: number, body: unknown) =>
    act(async () => {
      settle(answer(status, body));
    });
}

let fetchMock: jest.Mock;
let openUrl: jest.SpyInstance;
/** 앱 뿌리가 받은함을 걸어 둔 상태(`App.tsx`). 걸지 않으면 화면이 스스로 건다. */
let uninstall: (() => void) | null = null;
const installApp = () => {
  uninstall = installJoinLinkInbox();
};
const urlListeners = new Set<(event: {url: string}) => void>();

beforeEach(() => {
  mmkvStore.clear();
  keychainItems.clear();
  urlListeners.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  cameraMock.__reset();
  fetchMock = jest.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
  openUrl = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
  jest.spyOn(Linking, 'addEventListener').mockImplementation(((
    _type: string,
    listener: (event: {url: string}) => void,
  ) => {
    urlListeners.add(listener);
    return {remove: () => urlListeners.delete(listener)};
  }) as unknown as typeof Linking.addEventListener);
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  jest.restoreAllMocks();
});

/** 켜져 있는 앱에 링크가 온다. */
const arrive = (url: string) =>
  act(async () => {
    for (const listener of [...urlListeners]) listener({url});
  });

const launchedBy = (url: string) => jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(url);

const chip = () => screen.getByTestId('invite-link-chip');
const value = (testID: string) => screen.getByTestId(testID).props.value as string;

/** 「팀에 참여」를 눌러 실제로 나가는 서버와 코드. */
async function submitted(): Promise<{url: string; code: string}> {
  fireEvent.changeText(screen.getByTestId('email-input'), 'new.person@example.com');
  fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
  const before = fetchMock.mock.calls.length;
  fireEvent.press(screen.getByTestId('submit-button'));
  await waitFor(() => expect(fetchMock.mock.calls.length).toBe(before + 1));
  const [url, init] = fetchMock.mock.calls[before];
  return {url: String(url), code: JSON.parse(init.body).code};
}

async function openScanner(): Promise<void> {
  fireEvent.press(screen.getByTestId('qr-connect-button'));
  await waitFor(() => expect(screen.getByTestId('qr-camera-view')).toBeTruthy());
}

const scan = (data: string) => act(async () => cameraMock.__scan(data));

describe('초대 하나가 두 칸에 하는 일 (fillFromInvite)', () => {
  const fields = (over: Partial<JoinFields> = {}): JoinFields => ({
    serverUrl: A,
    serverTyped: false,
    inviteCode: FIRST,
    codeTyped: false,
    ...over,
  });
  const next = {serverUrl: B, inviteCode: SECOND};

  it('링크나 기기가 채운 칸은 새 초대에 자리를 내준다', () => {
    expect(fillFromInvite(fields(), next, null)).toEqual({
      serverUrl: B,
      serverTyped: false,
      inviteCode: SECOND,
      codeTyped: false,
      mode: 'join',
      whole: true,
    });
  });

  it.each<[string, Partial<JoinFields>]>([
    ['서버', {serverTyped: true}],
    ['코드', {codeTyped: true}],
    ['서버와 코드', {serverTyped: true, codeTyped: true}],
  ])('서버와 코드가 함께 든 링크는 손으로 친 칸(%s)도 바꾼다: 둘을 섞지 않는다', (_label, typed) => {
    expect(fillFromInvite(fields(typed), next, null)).toEqual({
      serverUrl: B,
      serverTyped: false,
      inviteCode: SECOND,
      codeTyped: false,
      mode: 'join',
      whole: true,
    });
  });

  it('하나만 든 링크는 손으로 친 칸을 지키고, 비워 둔 칸은 친 칸이 아니다', () => {
    const codeOnly = {serverUrl: '', inviteCode: SECOND};
    const serverOnly = {serverUrl: B, inviteCode: ''};
    expect(fillFromInvite(fields({serverTyped: true}), codeOnly, B)).toMatchObject({
      serverUrl: A,
      serverTyped: true,
      inviteCode: SECOND,
      whole: false,
    });
    expect(fillFromInvite(fields({codeTyped: true}), codeOnly, null)).toMatchObject({
      inviteCode: FIRST,
      codeTyped: true,
    });
    expect(fillFromInvite(fields({serverTyped: true}), serverOnly, null)).toMatchObject({
      serverUrl: A,
      serverTyped: true,
    });
    const blank = fields({serverUrl: ' ', serverTyped: true, inviteCode: '', codeTyped: true});
    expect(fillFromInvite(blank, codeOnly, B)).toMatchObject({
      serverUrl: B,
      serverTyped: false,
      inviteCode: SECOND,
      codeTyped: false,
    });
  });

  it('서버 없는 초대는 앞 초대의 서버가 아니라 이 기기가 쓰던 서버로 간다', () => {
    const codeOnly = {serverUrl: '', inviteCode: SECOND};
    expect(fillFromInvite(fields(), codeOnly, B)).toMatchObject({serverUrl: B, whole: false});
    expect(fillFromInvite(fields(), codeOnly, null)).toMatchObject({serverUrl: '', whole: false});
  });

  it('코드 없는 링크는 로그인이고 앞 초대의 코드를 남기지 않는다', () => {
    expect(fillFromInvite(fields(), {serverUrl: B, inviteCode: ''}, null)).toMatchObject({
      serverUrl: B,
      inviteCode: '',
      mode: 'signIn',
      whole: false,
    });
  });

  it('붙여 넣거나 찍은 코드는 하나만 들었어도 친 코드를 바꾸고, 친 서버는 둔다', () => {
    const typed = fields({serverTyped: true, codeTyped: true});
    expect(fillFromInvite(typed, {serverUrl: '', inviteCode: SECOND}, null, true)).toMatchObject({
      serverUrl: A,
      serverTyped: true,
      inviteCode: SECOND,
      whole: false,
    });
  });
});

describe('새 링크가 올 때마다 (D9)', () => {
  it('둘째 링크의 서버와 코드가 첫 링크의 것을 바꾼다', async () => {
    launchedBy(inviteLink(A, FIRST));
    render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toHaveTextContent('a.example.com'));

    await arrive(inviteLink(B, SECOND));
    expect(chip()).toHaveTextContent('b.example.com');
    fetchMock.mockResolvedValueOnce(answer(200, JOIN_BODY));
    expect(await submitted()).toEqual({url: `${B}/v1/join`, code: SECOND});
    await keychainSettled();
  });

  it('같은 서버의 둘째 링크도 코드를 바꾼다', async () => {
    launchedBy(inviteLink(A, FIRST));
    render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toBeTruthy());
    await arrive(inviteLink(A, SECOND));
    fetchMock.mockResolvedValueOnce(answer(200, JOIN_BODY));
    expect(await submitted()).toEqual({url: `${A}/v1/join`, code: SECOND});
    await keychainSettled();
  });

  it('긴 서버 이름도 자르지 않는다: 뒤가 어느 서버인지를 정한다', async () => {
    const host = 'team.example.com.a-very-long-label-that-fills-the-line.other.example';
    launchedBy(inviteLink(`https://${host}`, FIRST));
    render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toHaveTextContent(host));
    expect(screen.getByText(host).props.numberOfLines).toBeUndefined();
  });

  // 섞으면 링크의 코드가 친 서버로 가서, 멀쩡한 초대를 두고 「쓸 수 없는 초대 코드예요」라고 말한다.
  it('서버와 코드를 손으로 쳤어도 다른 서버의 초대 링크가 오면 둘 다 링크의 것이고, 앞 서버로는 아무것도 가지 않는다', async () => {
    launchedBy(`oort://join?code=${FIRST}`);
    render(<ConnectScreen />);
    fireEvent.changeText(await screen.findByTestId('server-url-input'), A);
    fireEvent.changeText(screen.getByTestId('invite-code-input'), 'typed-by-hand');
    fireEvent.changeText(screen.getByTestId('email-input'), 'jihu@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'for-a-only');
    fireEvent.changeText(screen.getByTestId('display-name-input'), '지후');

    await arrive(inviteLink(B, SECOND));
    expect(chip()).toHaveTextContent('b.example.com');
    expect(value('password-input')).toBe('');
    expect(value('email-input')).toBe('jihu@example.com');
    expect(value('display-name-input')).toBe('지후');

    fetchMock.mockResolvedValueOnce(answer(200, JOIN_BODY));
    expect(await submitted()).toEqual({url: `${B}/v1/join`, code: SECOND});
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith(A))).toEqual([]);
    await keychainSettled();
  });

  it('한 칸에 친 주소로 간 로그인 화면에서도 다른 서버의 초대 링크가 이긴다', async () => {
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.changeText(screen.getByTestId('entry-input'), A);
    fireEvent.press(screen.getByTestId('entry-continue'));
    await arrive(inviteLink(B, SECOND));
    expect(chip()).toHaveTextContent('b.example.com');
  });

  it('코드만 든 링크는 손으로 친 서버를 그대로 둔다', async () => {
    mmkvStore.set('momo.mobile.server.v1', B);
    __resetServerBaseCache();
    launchedBy(`oort://join?code=${FIRST}`);
    render(<ConnectScreen />);
    fireEvent.changeText(await screen.findByTestId('server-url-input'), A);
    fireEvent.changeText(screen.getByTestId('password-input'), 'for-a-only');
    await arrive(`oort://join?code=${SECOND}`);
    expect(value('server-url-input')).toBe(A);
    expect(value('invite-code-input')).toBe(SECOND);
    expect(value('password-input')).toBe('for-a-only');
  });

  it('코드만 다시 붙여 넣으면 손으로 친 코드를 바꾼다', async () => {
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.changeText(screen.getByTestId('entry-input'), FIRST);
    fireEvent.press(screen.getByTestId('entry-continue'));
    fireEvent.changeText(screen.getByTestId('invite-code-input'), 'typed-by-hand');
    fireEvent.press(screen.getByTestId('connect-back'));
    fireEvent.changeText(screen.getByTestId('entry-input'), SECOND);
    fireEvent.press(screen.getByTestId('entry-continue'));
    expect(value('invite-code-input')).toBe(SECOND);
  });

  it('저장된 주소로 그냥 「계속」을 누른 것은 친 것이 아니다', async () => {
    mmkvStore.set('momo.mobile.server.v1', A);
    __resetServerBaseCache();
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.press(screen.getByTestId('entry-continue'));
    expect(value('server-url-input')).toBe(A);
    await arrive(inviteLink(B, SECOND));
    expect(chip()).toHaveTextContent('b.example.com');
  });

  it('참여를 보낸 동안 온 링크는 기다렸다가, 거절되면 칸을 채운다', async () => {
    launchedBy(inviteLink(A, FIRST));
    render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toBeTruthy());
    const settle = held();
    expect(await submitted()).toEqual({url: `${A}/v1/join`, code: FIRST});
    await arrive(inviteLink(B, SECOND));
    expect(chip()).toHaveTextContent('a.example.com');

    await settle(410, {error: {message: 'invite expired'}});
    expect(chip()).toHaveTextContent('b.example.com');
    expect(screen.queryByTestId('failure')).toBeNull();
  });

  it('참여가 되면 그 사이 온 링크는 남아서 로그인한 화면이 가져간다', async () => {
    launchedBy(inviteLink(A, FIRST));
    installApp();
    const first = render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toBeTruthy());
    fetchMock.mockResolvedValueOnce(answer(200, JOIN_BODY));
    await submitted();
    await arrive(inviteLink(B, SECOND));
    first.unmount();
    await keychainSettled();

    render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toHaveTextContent('b.example.com'));
  });

  it('앱을 연 링크는 한 번만 쓴다: 나갔다 돌아온 로그인 화면은 처음 화면이다', async () => {
    launchedBy(inviteLink(A, FIRST));
    installApp();
    const first = render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toBeTruthy());
    first.unmount();
    render(<ConnectScreen />);
    await act(async () => {});
    expect(screen.getByTestId('connect-welcome')).toBeTruthy();
  });

  it('늦게 읽힌 앱을 연 링크가 그 뒤에 온 링크를 덮지 않는다', async () => {
    let launch: (url: string) => void = () => {};
    jest.spyOn(Linking, 'getInitialURL').mockReturnValue(
      new Promise<string>(resolve => {
        launch = resolve;
      }) as Promise<string | null>,
    );
    render(<ConnectScreen />);
    await arrive(inviteLink(B, SECOND));
    await act(async () => launch(inviteLink(A, FIRST)));
    expect(chip()).toHaveTextContent('b.example.com');
  });

  it('받은함은 새 링크에 밀려난 번호로는 아무것도 내주지 않고, 아무도 듣지 않게 되면 쥔 링크를 버린다', async () => {
    installApp();
    const {result, unmount} = renderHook(() => useJoinArrival());
    await arrive(inviteLink(A, FIRST));
    const replaced = result.current!.token;
    await arrive(inviteLink(B, SECOND));
    act(() => takeJoinArrival(replaced));
    expect(result.current?.prefill.inviteCode).toBe(SECOND);

    unmount();
    uninstall?.();
    const later = renderHook(() => useJoinArrival());
    await act(async () => {});
    expect(later.result.current).toBeNull();
  });
});

// 서버 이름은 바뀌는데 비밀번호 칸의 점은 그대로여서, 이메일만 넣고 누르면 앞 서버의 비밀번호가 새 초대의 서버로 갔다. 웹은 이미 지운다(#5785).
describe('앞 서버에 치던 비밀번호', () => {
  /** 이 기기가 기억하는 A의 로그인 화면에서 비밀번호를 치고 아직 누르지 않았다. */
  async function typedForA() {
    mmkvStore.set('momo.mobile.server.v1', A);
    __resetServerBaseCache();
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.press(screen.getByTestId('entry-continue'));
    fireEvent.changeText(screen.getByTestId('email-input'), 'jihu@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'for-a-only');
  }
  const pasteEntry = (text: string) => {
    fireEvent.press(screen.getByTestId('connect-back'));
    fireEvent.changeText(screen.getByTestId('entry-input'), text);
    fireEvent.press(screen.getByTestId('entry-continue'));
  };

  it.each<[string, () => Promise<unknown> | void]>([
    ['누른 링크', () => arrive(inviteLink(B, SECOND))],
    ['한 칸에 붙여 넣은 초대', () => pasteEntry(`${B}/join?code=${SECOND}`)],
    ['한 칸에 넣은 주소', () => pasteEntry(B)],
    ['서버만 알려 주는 링크', () => arrive(`oort://join?server=${enc(B)}`)],
  ])('다른 서버로 옮기면(%s) 지워지고 이메일은 남는다', async (_label, move) => {
    await typedForA();
    await move();
    expect(value('password-input')).toBe('');
    expect(value('email-input')).toBe('jihu@example.com');
    // 비어 있으니 새 비밀번호를 넣기 전에는 보낼 수 없다.
    fireEvent.press(screen.getByTestId('submit-button'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('다른 서버의 초대를 찍어도 지워진다', async () => {
    await typedForA();
    fireEvent.press(screen.getByTestId('connect-back'));
    fireEvent.press(screen.getByTestId('entry-back'));
    await openScanner();
    await scan(`${B}/join?code=${SECOND}`);
    expect(chip()).toHaveTextContent('b.example.com');
    expect(value('password-input')).toBe('');
  });

  it('기기 연결이 서버를 옮긴 뒤에도 남지 않는다', async () => {
    await typedForA();
    fetchMock.mockResolvedValueOnce(answer(200, {...LOGIN_BODY, pendingSas: true, sas: '1234'}));
    await arrive(deviceLink(B));
    await waitFor(() => expect(screen.getByTestId('device-link-sas')).toBeTruthy());
    // 확인 번호를 기다리다가, 서버를 적지 않은 코드가 온다: 이 기기가 고른 서버(B)로 간다.
    await arrive(`oort://join?code=${SECOND}`);
    expect(value('server-url-input')).toBe(B);
    expect(value('password-input')).toBe('');
  });

  it('기기 연결이 실패해 앞 서버로 되돌아갈 때, 그 사이 다른 서버에 치던 비밀번호도 따라오지 않는다', async () => {
    await typedForA();
    const settle = held();
    await arrive(deviceLink(B));
    fireEvent.changeText(screen.getByTestId('server-url-input'), 'https://c.example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'for-c-only');
    await settle(401, {error: {message: 'device link token is invalid'}});
    expect(value('server-url-input')).toBe(A);
    expect(value('password-input')).toBe('');
  });

  it.each<[string, () => Promise<unknown> | void]>([
    ['누른 링크', () => arrive(inviteLink(A, SECOND))],
    ['한 칸에 다시 넣은 주소', () => pasteEntry('a.example.com/')],
    [
      '스킴 없이 친 서버 칸에 온 그 서버의 초대',
      () => {
        fireEvent.changeText(screen.getByTestId('server-url-input'), 'a.example.com');
        pasteEntry(`${A}/join?code=${SECOND}`);
      },
    ],
  ])('같은 서버면(%s) 그대로 남는다', async (_label, move) => {
    await typedForA();
    await move();
    expect(value('password-input')).toBe('for-a-only');
  });
});

describe('기기 연결과 겹칠 때', () => {
  const pendingSas = {...LOGIN_BODY, pendingSas: true, sas: '1234'};

  it('확인 번호를 기다리는 화면 위로 온 초대가 화면을 가져간다', async () => {
    launchedBy(deviceLink(A));
    fetchMock.mockResolvedValue(answer(200, pendingSas));
    render(<ConnectScreen />);
    await waitFor(() => expect(screen.getByTestId('device-link-sas')).toBeTruthy());
    await arrive(inviteLink(B, SECOND));
    expect(screen.queryByTestId('device-link-sas')).toBeNull();
    expect(chip()).toHaveTextContent('b.example.com');
  });

  it.each([
    ['실패', 401, {error: {message: 'device link token is invalid'}}],
    ['확인 번호', 200, pendingSas],
  ])('먼저 보낸 기기 연결의 늦은 답(%s)이 초대의 서버를 바꾸지 않는다', async (_label, status, body) => {
    launchedBy(deviceLink(A));
    const settle = held();
    render(<ConnectScreen />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await arrive(inviteLink(B, SECOND));
    await settle(status, body);
    expect(chip()).toHaveTextContent('b.example.com');
    expect(screen.queryByTestId('device-link-sas')).toBeNull();
    expect(screen.queryByTestId('device-link-failure')).toBeNull();
  });

  it('망가진 기기 연결 뒤에 온 초대는 그 실패를 걷고, 실패는 되살아나지 않는다', async () => {
    launchedBy(`oort://link?server=${enc(A)}&token=short`);
    render(<ConnectScreen />);
    await waitFor(() => expect(screen.getByTestId('device-link-failure')).toBeTruthy());
    await arrive(inviteLink(B, SECOND));
    expect(chip()).toHaveTextContent('b.example.com');
    expect(screen.queryByTestId('device-link-failure')).toBeNull();
  });

  it('열려 있던 스캐너도 닫는다', async () => {
    render(<ConnectScreen />);
    await openScanner();
    await arrive(inviteLink(B, SECOND));
    expect(screen.queryByTestId('qr-scanner-sheet')).toBeNull();
    expect(chip()).toBeTruthy();
  });
});

describe('스캐너와 한 칸 입력 (D10)', () => {
  it.each([
    ['https 주소', `${B}/join?code=${SECOND}`],
    ['앱 링크', inviteLink(B, SECOND)],
    ['옛 앱 링크', `momo://join?server=${enc(B)}&code=${SECOND}`],
    ['다른 서버를 적어 붙인 주소', `${B}/join?code=${SECOND}&server=${enc(A)}`],
  ])('찍은 초대(%s)는 참여 화면이고, 누르기 전에는 아무것도 보내거나 열지 않는다', async (_label, qr) => {
    render(<ConnectScreen />);
    await openScanner();
    await scan(qr);
    expect(chip()).toHaveTextContent('b.example.com');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(answer(200, JOIN_BODY));
    expect(await submitted()).toEqual({url: `${B}/v1/join`, code: SECOND});
    await keychainSettled();
  });

  it('기기 연결 QR은 지금 그대로 확인 번호로 간다', async () => {
    fetchMock.mockResolvedValue(answer(200, {...LOGIN_BODY, pendingSas: true, sas: '1234'}));
    render(<ConnectScreen />);
    await openScanner();
    await scan(deviceLink(A));
    await waitFor(() => expect(screen.getByTestId('device-link-sas')).toBeTruthy());
  });

  const UNKNOWN = '이 QR은 oort 초대나 기기 연결 QR이 아니에요.';
  it.each([
    ['코드가 빠진 초대', `${B}/join`, '초대 QR이 온전하지 않아요.'],
    ['코드가 빠진 앱 링크', `oort://join?server=${enc(B)}`, '초대 QR이 온전하지 않아요.'],
    ['데스크탑 로그인', 'oort://desktop-login?request=abc', UNKNOWN],
    ['남의 주소', 'https://example.com/not-a-link', UNKNOWN],
    ['서버를 속이는 주소', `https://a.example.com@b.example.com/join?code=${SECOND}`, UNKNOWN],
    ['코드만', SECOND, UNKNOWN],
  ])('%s: 한 줄로 말하고 다시 찍게 한다', async (_label, qr, sentence) => {
    render(<ConnectScreen />);
    await openScanner();
    await scan(qr);
    expect(screen.getByTestId('device-link-failure')).toHaveTextContent(new RegExp(sentence));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('device-link-failure-retry'));
    await waitFor(() => expect(screen.getByTestId('qr-camera-view')).toBeTruthy());
  });

  it('찍은 초대는 앞서 손으로 친 칸도 바꾼다', async () => {
    launchedBy(`oort://join?code=${FIRST}`);
    render(<ConnectScreen />);
    fireEvent.changeText(await screen.findByTestId('server-url-input'), A);
    fireEvent.changeText(screen.getByTestId('invite-code-input'), 'typed-by-hand');
    fireEvent.press(screen.getByTestId('connect-back'));
    await openScanner();
    await scan(`${B}/join?code=${SECOND}`);
    fetchMock.mockResolvedValueOnce(answer(200, JOIN_BODY));
    expect(await submitted()).toEqual({url: `${B}/v1/join`, code: SECOND});
    await keychainSettled();
  });

  it('붙여 넣은 초대는 친 칸도 바꾸고, 그 뒤에 온 링크에는 자리를 내준다', async () => {
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.changeText(screen.getByTestId('entry-input'), A);
    fireEvent.press(screen.getByTestId('entry-continue'));
    fireEvent.changeText(screen.getByTestId('server-url-input'), 'https://typed.example.com');
    fireEvent.press(screen.getByTestId('connect-back'));
    fireEvent.changeText(screen.getByTestId('entry-input'), `여명거리에 초대해요\n${B}/join?code=${FIRST}`);
    fireEvent.press(screen.getByTestId('entry-continue'));
    expect(chip()).toHaveTextContent('b.example.com');

    await arrive(inviteLink(A, SECOND));
    fetchMock.mockResolvedValueOnce(answer(200, JOIN_BODY));
    expect(await submitted()).toEqual({url: `${A}/v1/join`, code: SECOND});
    await keychainSettled();
  });
});

describe('참여를 눌렀는데 초대가 끝났을 때 (D9)', () => {
  it('쓸 수 없다는 말과 까닭을 함께 보이고 읽어 주며, 채운 칸은 둔다', async () => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    launchedBy(inviteLink(A, FIRST));
    render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toBeTruthy());
    fetchMock.mockResolvedValueOnce(answer(410, {error: {message: 'invite revoked'}}));
    await submitted();
    const banner = await screen.findByTestId('failure');
    expect(banner).toHaveTextContent(/^이 초대는 지금 쓸 수 없어요\.\s회수된 초대/);
    expect(say).toHaveBeenLastCalledWith(expect.stringMatching(/^이 초대는 지금 쓸 수 없어요\.\n회수된/));
    expect(chip()).toHaveTextContent('a.example.com');
    expect(value('email-input')).toBe('new.person@example.com');
  });

  it('그 말은 일곱 사전 모두에서 웹이 쓰는 문장으로 시작한다', () => {
    const catalogs = path.join(__dirname, '../../../packages/momo-core/src/i18n/catalogs');
    const read = (locale: string, name: string) =>
      JSON.parse(fs.readFileSync(path.join(catalogs, locale, name), 'utf8')) as Record<string, string>;
    const locales = fs.readdirSync(catalogs);
    expect(locales).toHaveLength(7);
    for (const locale of locales) {
      expect(read(locale, 'connect.json')['connect.phoneJoin.inviteOver']).toBe(
        `${read(locale, 'auth.json')['auth.join.inviteOver']}\n{reason}`,
      );
    }
  });

  it('초대 탓이 아닌 실패에는 붙지 않는다', async () => {
    launchedBy(inviteLink(A, FIRST));
    render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toBeTruthy());
    fetchMock.mockResolvedValueOnce(answer(500, {error: {message: 'boom'}}));
    await submitted();
    expect(await screen.findByTestId('failure')).not.toHaveTextContent(/지금 쓸 수 없어요/);
  });
});

describe('초대 코드는 어디에도 남지 않는다', () => {
  it('링크 · 스캔 · 붙여 넣기 · 실패 · 참여를 거쳐도 콘솔 · 저장소 · 키체인에 없다', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
    launchedBy(inviteLink(A, FIRST));
    render(<ConnectScreen />);
    await waitFor(() => expect(chip()).toBeTruthy());
    fetchMock.mockResolvedValueOnce(answer(410, {error: {message: 'invite expired'}}));
    await submitted();
    await screen.findByTestId('failure');
    await arrive(inviteLink(B, SECOND));
    fireEvent.press(screen.getByTestId('connect-back'));
    await openScanner();
    await scan(`${B}/join?code=${SECOND.slice(0, 9)}`);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.changeText(screen.getByTestId('entry-input'), `${B}/join?code=${FIRST}`);
    fireEvent.press(screen.getByTestId('entry-continue'));
    fetchMock.mockResolvedValueOnce(answer(200, JOIN_BODY));
    await submitted();
    await keychainSettled();

    // 재는 것이 있었는가: 이 길은 서버와 세션을 실제로 적는다.
    expect(mmkvStore.size).toBeGreaterThan(0);
    expect(keychainItems.size).toBeGreaterThan(0);
    const kept = [
      ...lines,
      ...mmkvStore.keys(),
      ...mmkvStore.values(),
      ...keychainItems.keys(),
      ...[...keychainItems.values()].map(item => item.password),
    ].join('\n');
    for (const code of [FIRST, SECOND]) expect(kept.includes(code)).toBe(false);
  });
});
