import {fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Image, Linking, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import ConnectScreen from '../src/screens/ConnectScreen';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {__resetSessionStore, keychainSettled} from '../src/storage/secureSession';
import {__resetServerBaseCache} from '../src/storage/serverBase';

// =============================================================================
// The screen a signed-out person meets, exercised as they would use it.
//
// Four things are checked here and they are easy to conflate:
//
//   1. the screen RENDERS the core's answer — the hint under the address field
//      is `normalizeServerUrl`'s `base`, not a second opinion computed locally;
//   2. the screen SPEAKS the core's copy — every failure sentence comes from
//      `signInFailureCopy` / `joinFailureCopy`, so this client and the web client
//      cannot tell one person two different stories about the same 409;
//   3. the screen's input state is SYNCHRONOUS — spike #837 gate 1 case D
//      measured that a single `setTimeout(…, 0)` between a keystroke and the
//      rendered value is enough to sever the iOS IME and stop Korean jamo
//      combining altogether;
//   4. an invite link lands in the invite form, not next to it.
//
// (3) cannot be measured in Jest — there is no IME here. What CAN be measured is
// the property the IME needs: the value is readable immediately after the
// keystroke, with nothing awaited. A rewrite that routed input through a store,
// a query or the network would fail these assertions long before it reached a
// device.
// =============================================================================

const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: {
    id: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    kind: 'human',
    displayName: 'Jihu Han',
    handle: 'jihu',
  },
};

// The in-memory doubles from `jest.setup.js`. Reached through `requireMock` so
// the mock's inspection handles are not pretended to be part of the real
// modules' public API.
const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;
const keychainItems = (
  jest.requireMock('react-native-keychain') as {
    __items: Map<string, {password: string; options: {accessible?: string}}>;
  }
).__items;

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let fetchMock: jest.Mock;

beforeEach(() => {
  mmkvStore.clear();
  keychainItems.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  fetchMock = jest.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const JOIN_SAMPLE_CODE = 'Ab3-_xYz0123456789abcdefghij01';

/**
 * P1a → 한 칸 입력 → M-b (#2819 · #6728). Everything these tests say about the
 * sign-in form itself is unchanged.
 */
function renderSignInForm(server = 'https://api.example.com'): void {
  render(<ConnectScreen />);
  fireEvent.press(screen.getByTestId('welcome-address'));
  fireEvent.changeText(screen.getByTestId('entry-input'), server);
  fireEvent.press(screen.getByTestId('entry-continue'));
}

/** P1a → 한 칸 입력(코드만) → M-a (서버·코드 칸이 모두 열린 참여 폼). */
function openJoinForm(): void {
  fireEvent.press(screen.getByTestId('welcome-address'));
  fireEvent.changeText(screen.getByTestId('entry-input'), JOIN_SAMPLE_CODE);
  fireEvent.press(screen.getByTestId('entry-continue'));
}

describe('the address field renders the core’s answer', () => {
  it('reads a bare host as https, exactly as every other client does', () => {
    renderSignInForm();
    fireEvent.changeText(screen.getByTestId('server-url-input'), 'momo.example.com');
    // `normalizeServerUrl` chose https over http — the safer guess, because a
    // plaintext guess would silently downgrade a TLS server.
    expect(screen.getByTestId('server-url-hint')).toHaveTextContent(
      '요청 주소: https://momo.example.com/v1/…',
    );
  });

  it('keeps a LAN address on its own scheme and port', () => {
    renderSignInForm();
    fireEvent.changeText(
      screen.getByTestId('server-url-input'),
      'http://macbook.local:28000',
    );
    expect(screen.getByTestId('server-url-hint')).toHaveTextContent(
      '요청 주소: http://macbook.local:28000/v1/…',
    );
  });

  it('shows the core’s own rejection copy rather than a local paraphrase', () => {
    renderSignInForm();
    fireEvent.changeText(screen.getByTestId('server-url-input'), 'ws://momo.example.com');
    expect(screen.getByTestId('server-url-hint')).toHaveTextContent(
      '주소는 http:// 또는 https:// 로 시작해야 해요.',
    );
  });
});

describe('input state is synchronous (spike #837 gate 1, case D)', () => {
  it('reflects a keystroke with nothing awaited', () => {
    renderSignInForm();
    const input = screen.getByTestId('server-url-input');

    // No `await`, no `waitFor`. If the value ever has to travel through a store
    // or the network and back, this line is where that shows up.
    fireEvent.changeText(input, 'ㅇ');
    expect(input.props.value).toBe('ㅇ');
  });

  it('carries a composed Korean string through unchanged', () => {
    renderSignInForm();
    const email = screen.getByTestId('email-input');
    // The IME delivers composed text; the screen must not transform it. The
    // spike's failing case turned 안녕하세요 into ㅇㅏㄴㄴㅕㅇㅎㅏㅅㅔㅇㅛ.
    fireEvent.changeText(email, '안녕하세요');
    expect(email.props.value).toBe('안녕하세요');
  });

  it('holds every intermediate value of a jamo-by-jamo sequence', () => {
    renderSignInForm();
    const email = screen.getByTestId('email-input');
    for (const step of ['ㅇ', '아', '안', '안ㄴ', '안녀', '안녕']) {
      fireEvent.changeText(email, step);
      expect(email.props.value).toBe(step);
    }
  });

  it('holds the invite code synchronously too', () => {
    // The composer is the next batch's, but a code pasted from a Korean IME
    // keyboard travels the same path and deserves the same rule.
    render(<ConnectScreen />);
    openJoinForm();
    const code = screen.getByTestId('invite-code-input');
    fireEvent.changeText(code, '초대-CODE-1');
    expect(code.props.value).toBe('초대-CODE-1');
  });
});

describe('the login round trip, mocked', () => {
  function fillForm() {
    fireEvent.changeText(
      screen.getByTestId('server-url-input'),
      'https://api.example.com',
    );
    fireEvent.changeText(screen.getByTestId('email-input'), 'jihu@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
  }

  it('signs in and stores the refresh token in the keychain', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, LOGIN_BODY));
    renderSignInForm();
    fillForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() =>
      expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/auth/login'),
    );
    await keychainSettled();
    expect(keychainItems.get('app.momo.ios.rn.session')?.password).toBe(
      'refresh-token-1',
    );
    // The screen does not announce success or navigate: the session store
    // notified and the gate above swaps the tree. A second source of truth for
    // "am I signed in" is how the two start disagreeing.
    expect(screen.queryByTestId('failure')).toBeNull();
  });

  it('speaks the core’s sentence for a rejected password', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, {error: {message: 'invalid credentials'}}),
    );
    renderSignInForm();
    fillForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() => expect(screen.getByTestId('failure')).toBeTruthy());
    expect(screen.getByTestId('failure')).toHaveTextContent(
      '이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.',
    );
    // …and specifically not the server's English, and not a network story.
    expect(screen.getByTestId('failure')).not.toHaveTextContent(/invalid credentials/);
    expect(screen.getByTestId('failure')).not.toHaveTextContent(/서버에 닿지 못했어요/);
  });

  it('offers no retry for a wrong password, because pressing again cannot help', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(401, {error: {message: 'nope'}}));
    renderSignInForm();
    fillForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() => expect(screen.getByTestId('failure')).toBeTruthy());
    expect(screen.queryByTestId('failure-retry')).toBeNull();
  });

  it('says nothing answered when nothing answered, and offers a retry', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    renderSignInForm();
    fillForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() => expect(screen.getByTestId('failure')).toBeTruthy());
    // The core wrote this copy, deadline included; the screen shows it verbatim.
    expect(screen.getByTestId('failure')).toHaveTextContent(
      /주소와 네트워크를 확인하고 다시 시도해 주세요\./,
    );
    expect(screen.getByTestId('failure-retry')).toBeTruthy();
  });

  it('does not name a suspended account as a wrong password', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(403, {error: {message: 'member is suspended'}}),
    );
    renderSignInForm();
    fillForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() => expect(screen.getByTestId('failure')).toBeTruthy());
    expect(screen.getByTestId('failure')).toHaveTextContent(
      '이 계정은 이용 정지되어 로그인할 수 없어요. 워크스페이스 관리자에게 문의하세요.',
    );
  });

  it('will not submit without a usable address', () => {
    renderSignInForm();
    fireEvent.changeText(screen.getByTestId('server-url-input'), '');
    fireEvent.changeText(screen.getByTestId('email-input'), 'jihu@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
    fireEvent.press(screen.getByTestId('submit-button'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('진행 중에 버튼이 「명사 + 중」으로 말한다 (#1511)', async () => {
    // 이 낱말은 코어 상수가 아니라 **이 화면의 리터럴**이라, 웹 프리플라이트도
    // 코어 게이트도 보지 못하는 자리다 (#1511 회전 1 H2 — 폰 몫이 증거 없이
    // 남아 있었다. `stopTurn.test.tsx` 는 코어의 「중단 중」을 재지 이 낱말을
    // 재지 않는다).
    //
    // 답을 붙잡아 **진행 중인 화면을 실제로 관찰**한다. 이미 끝난 왕복에 대고
    // 단정하면 아무것도 증명하지 못한다 — stopTurn 이 deferred 를 쓰는 것과
    // 같은 이유다.
    let release!: (value: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>(resolve => {
        release = resolve;
      }),
    );
    renderSignInForm();
    fillForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    const submit = () => screen.getByTestId('submit-button');
    await waitFor(() => expect(submit()).toHaveTextContent('로그인 중'));
    // 「-하는 중」이 아니고(#1501 정본), 말줄임도 없다 — 이 버튼은 낱말 옆에서
    // `ActivityIndicator` 를 함께 돌린다(`PrimaryButton` 의 지역 관례).
    expect(submit()).not.toHaveTextContent('로그인하는 중');
    expect(submit()).not.toHaveTextContent('로그인 중…');

    release(jsonResponse(200, LOGIN_BODY));
    await keychainSettled();
  });
});

describe('joining with an invite code', () => {
  function fillJoinForm() {
    // P1a → 한 칸 입력 → M-a (#2819 · #6728): opening with a bare code exposes
    // both address and code fields on the join form.
    openJoinForm();
    fireEvent.changeText(
      screen.getByTestId('server-url-input'),
      'https://api.example.com',
    );
    fireEvent.changeText(screen.getByTestId('invite-code-input'), 'INVITE-1');
    fireEvent.changeText(screen.getByTestId('email-input'), 'new.person@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
  }

  it('진행 중에 버튼이 「참여 중」이라고 말한다 (#1511)', async () => {
    // 참여 갈래는 로그인 갈래와 **다른 낱말**을 쓴다. 한쪽만 재면 갈래가
    // 조용히 갈라진다 — 실제로 이 화면이 두 낱말을 한 삼항으로 들고 있다.
    let release!: (value: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>(resolve => {
        release = resolve;
      }),
    );
    render(<ConnectScreen />);
    fillJoinForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    const submit = () => screen.getByTestId('submit-button');
    await waitFor(() => expect(submit()).toHaveTextContent('참여 중'));
    expect(submit()).not.toHaveTextContent('참여하는 중');
    expect(submit()).not.toHaveTextContent('참여 중…');

    release(jsonResponse(200, LOGIN_BODY));
    await keychainSettled();
  });

  it.each([false, true])('참여할 때 미리 본 회사마다 답해요 (켜기 %s)', async allowed => {
    const companies = ['OpenAI', 'Anthropic', 'xAI'].map((label, i) => ({
      label, key: 'company:' + label.toLowerCase(), noticeVersion: i + 1,
    }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {aiConsentTargets: companies}))
      .mockResolvedValueOnce(jsonResponse(200, {...LOGIN_BODY, createdMember: true}));
    render(<ConnectScreen />);
    fillJoinForm();
    const toggle = await screen.findByRole('switch', {name: '팀의 AI가 내 글도 읽기'});
    expect(screen.getByRole('switch', {checked: false})).toBe(toggle);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/join/preview');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({code: 'INVITE-1'});
    expect(screen.queryByText(/OpenAI/)).toBeNull();
    expect(screen.getByText('답에 필요한 글을 AI 회사로 보내요')).toBeTruthy();
    fireEvent.press(screen.getByRole('button', {name: 'AI 회사', expanded: false}));
    expect(screen.getByText('OpenAI, Anthropic, xAI')).toBeTruthy();
    if (allowed) fireEvent(toggle, 'valueChange', true);
    // 시안의 차례: 이름 칸 → AI 줄 → 참여 단추.
    const order = [...JSON.stringify(screen.toJSON()).matchAll(/"testID":"(display-name-input|consent-join|submit-button)"/g)].map(match => match[1]);
    expect(order).toEqual(['display-name-input', 'consent-join', 'submit-button']);
    fireEvent.press(screen.getByTestId('submit-button'));
    await waitFor(() => expect(fetchMock.mock.calls[1][0]).toBe('https://api.example.com/v1/join'));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).aiConsents).toEqual({
      locale: 'ko-KR', choices: companies.map(({key, noticeVersion}) => ({key, noticeVersion, allowed})),
    });
    await keychainSettled();
  });

  it('redeems the code through the core’s public join route', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, LOGIN_BODY));
    render(<ConnectScreen />);
    fillJoinForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() =>
      expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/join'),
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.code).toBe('INVITE-1');
    // Identity is derived by the core, so someone joining from the phone and
    // from the mac chooser gets the same handle.
    expect(body.handle).toBe('new-person');
    expect(body.displayName).toBe('New Person');
  });

  it('will not submit without a code', () => {
    render(<ConnectScreen />);
    openJoinForm();
    fireEvent.changeText(screen.getByTestId('invite-code-input'), '');
    fireEvent.changeText(
      screen.getByTestId('server-url-input'),
      'https://api.example.com',
    );
    fireEvent.changeText(screen.getByTestId('email-input'), 'a@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
    fireEvent.press(screen.getByTestId('submit-button'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('follows the core’s instruction to sign in when the invite was already used', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(409, {error: {message: 'invite already redeemed'}}),
    );
    render(<ConnectScreen />);
    fillJoinForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() => expect(screen.getByTestId('failure')).toBeTruthy());
    expect(screen.getByTestId('failure')).toHaveTextContent(
      '이미 이 초대로 가입한 계정이에요. 로그인하세요.',
    );
    // `suggestSignIn` is an instruction, so the form follows it rather than
    // leaving the person to find the toggle themselves.
    expect(screen.queryByTestId('invite-code-input')).toBeNull();
  });

  it('shows the paused guest invite notice in English without Hangul', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {error: {code: 'guest_invites_paused', message: 'Guest invites paused'}}),
    );
    render(
      <MobileLocaleProvider
        createController={() => createMobileLocaleController({
          port: {
            readPreference: () => 'en-US',
            writePreference: () => undefined,
            readDevice: () => ({languages: ['ko-KR']}),
          },
        })}>
        <ConnectScreen />
      </MobileLocaleProvider>,
    );

    await screen.findByTestId('welcome-address');
    fillJoinForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    const banner = await screen.findByTestId('failure');
    expect(banner).toHaveTextContent(
      'This invite can’t be used right now.\nGuest invites are paused until per-channel invites are ready. Contact a workspace admin.',
    );
    expect(banner).not.toHaveTextContent(/\p{Script=Hangul}/u);
  });

  it('distinguishes an expired invite from a revoked one', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(410, {error: {message: 'invite expired'}}),
    );
    render(<ConnectScreen />);
    fillJoinForm();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() => expect(screen.getByTestId('failure')).toBeTruthy());
    expect(screen.getByTestId('failure')).toHaveTextContent(
      '이 초대는 지금 쓸 수 없어요.\n만료된 초대예요. 워크스페이스 관리자에게 새 초대 링크를 요청하세요.',
    );
  });
});

describe('an invite deep link', () => {
  // A link skips M0 and lands on M-a (#2819, ADR-0193 D7). The address and the
  // code the link carried are shown as one chip, as on desktop D1′; they are
  // still what the join request sends.
  it('fills the server and the code, skips the welcome, and shows them as a chip', async () => {
    jest
      .spyOn(Linking, 'getInitialURL')
      .mockResolvedValue(
        'oort://join?server=https%3A%2F%2Fapi.example.com&code=INVITE-9',
      );
    fetchMock.mockResolvedValueOnce(jsonResponse(200, LOGIN_BODY));
    render(<ConnectScreen />);

    await waitFor(() => expect(screen.getByTestId('invite-link-chip')).toBeTruthy());
    expect(screen.getByTestId('invite-link-chip')).toHaveTextContent('api.example.com');
    expect(screen.queryByTestId('connect-welcome')).toBeNull();
    expect(screen.queryByTestId('invite-code-input')).toBeNull();
    expect(screen.queryByTestId('server-url-input')).toBeNull();

    fireEvent.changeText(screen.getByTestId('email-input'), 'new.person@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
    fireEvent.changeText(screen.getByTestId('display-name-input'), '지민');
    fireEvent.press(screen.getByTestId('submit-button'));
    await waitFor(() =>
      expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/join'),
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.code).toBe('INVITE-9');
    expect(body.displayName).toBe('지민');
    await keychainSettled();
  });

  it('overrides a server address this device merely REMEMBERED', async () => {
    // The seeded value comes from MMKV, not from the person. Keeping it is how
    // an invite to workspace B gets redeemed against workspace A and comes back
    // as "유효하지 않은 초대 코드입니다" — copy that blames the code for a
    // server mismatch nobody can see.
    mmkvStore.set('momo.mobile.server.v1', 'https://old.example.com');
    __resetServerBaseCache();
    jest
      .spyOn(Linking, 'getInitialURL')
      .mockResolvedValue(
        'oort://join?server=https%3A%2F%2Fnew.example.com&code=INVITE-9',
      );
    render(<ConnectScreen />);

    await waitFor(() =>
      expect(screen.getByTestId('invite-link-chip')).toHaveTextContent(
        'new.example.com',
      ),
    );
  });

  // 서버와 코드가 함께 든 링크는 치던 주소도 바꾼다(ADR-0243 D9). 그쪽은 inviteLinks.test.tsx가 본다.
  it('a code without a server does not overwrite an address the person is in the middle of typing', async () => {
    let resolveLink: (url: string) => void = () => {};
    jest.spyOn(Linking, 'getInitialURL').mockReturnValue(
      new Promise<string>(resolve => {
        resolveLink = resolve;
      }) as Promise<string | null>,
    );
    renderSignInForm();

    fireEvent.changeText(
      screen.getByTestId('server-url-input'),
      'https://mine.example.com',
    );
    resolveLink('oort://join?code=INVITE-9');

    await waitFor(() => expect(screen.getByTestId('invite-code-input')).toBeTruthy());
    // Not a chip: the address is the person's, so it stays a field they can see.
    expect(screen.queryByTestId('invite-link-chip')).toBeNull();
    expect(screen.getByTestId('invite-code-input').props.value).toBe('INVITE-9');
    expect(screen.getByTestId('server-url-input').props.value).toBe(
      'https://mine.example.com',
    );
  });

  it('is ignored when it is not a join link', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('oort://settings?x=1');
    render(<ConnectScreen />);
    await waitFor(() => expect(screen.getByTestId('welcome-address')).toBeTruthy());
    // Still the welcome: a stray link must not switch the screen's job.
    expect(screen.queryByTestId('invite-code-input')).toBeNull();
  });
});

describe('a session that ended', () => {
  it('says why the person is back here', () => {
    render(<ConnectScreen sessionExpired />);
    // 사전(`connection.session.expired`)의 해요체 문장이다(#5222) - 웹·데스크탑과 한 벌.
    expect(screen.getByTestId('session-expired')).toHaveTextContent(
      '로그인이 만료됐어요. 다시 로그인해 주세요.',
    );
  });

  it('says nothing when this is simply a first launch', () => {
    render(<ConnectScreen />);
    expect(screen.queryByTestId('session-expired')).toBeNull();
  });
});

describe('other workspace login field (ADR-0227 D9 #6493)', () => {
  function fillSignInCredentials() {
    fireEvent.changeText(
      screen.getByTestId('server-url-input'),
      'https://api.example.com',
    );
    fireEvent.changeText(screen.getByTestId('email-input'), 'jihu@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
  }

  it('starts collapsed with a >=44pt tap target and expands with unclipped AX-safe label without optional marker and single-sentence default hint (#6515)', () => {
    renderSignInForm();
    const toggle = screen.getByTestId('workspace-toggle');
    expect(toggle.props.accessibilityState).toEqual({expanded: false});
    expect(toggle).toHaveTextContent('다른 워크스페이스로 로그인');
    expect(screen.queryByTestId('workspace-input')).toBeNull();

    const toggleStyle = StyleSheet.flatten(
      typeof toggle.props.style === 'function'
        ? toggle.props.style({pressed: false})
        : toggle.props.style,
    );
    expect(toggleStyle.minHeight).toBeGreaterThanOrEqual(44);
    expect(toggleStyle.minWidth).toBeGreaterThanOrEqual(44);

    fireEvent.press(toggle);
    expect(screen.getByTestId('workspace-toggle').props.accessibilityState).toEqual({
      expanded: true,
    });
    const input = screen.getByTestId('workspace-input');
    expect(input).toBeTruthy();
    expect(input.props.placeholder).toBe('예: my-team 또는 워크스페이스 ID');

    const label = screen.getByTestId('workspace-label');
    const hint = screen.getByTestId('workspace-hint');
    expect(label).toHaveTextContent('워크스페이스');
    expect(label).not.toHaveTextContent('(선택)');
    expect(hint).toHaveTextContent('비워 두면 이 서버의 기본 워크스페이스로 들어가요.');
    expect(hint).not.toHaveTextContent('만들 때 정한 영문 이름이에요.');
    for (const textNode of [label, hint]) {
      expect(textNode.props.numberOfLines).toBeUndefined();
      expect(textNode.props.ellipsizeMode).toBeUndefined();
      expect(textNode.props.maxFontSizeMultiplier).toBeUndefined();
      expect(textNode.props.lineBreakStrategyIOS).toBe('hangul-word');
    }
  });

  it('uses an ASCII keyboard with autoCapitalize and autoCorrect disabled on the workspace input (#6515)', () => {
    renderSignInForm();
    fireEvent.press(screen.getByTestId('workspace-toggle'));
    const input = screen.getByTestId('workspace-input');
    expect(input.props.keyboardType).toBe('ascii-capable');
    expect(input.props.autoCapitalize).toBe('none');
    expect(input.props.autoCorrect).toBe(false);
  });

  it('clears the workspace value when collapsed so collapsed sign-in omits the workspace key and re-expanding is blank (#6515)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, LOGIN_BODY));
    renderSignInForm();
    fillSignInCredentials();
    fireEvent.press(screen.getByTestId('workspace-toggle'));
    fireEvent.changeText(screen.getByTestId('workspace-input'), 'my-team');
    fireEvent.press(screen.getByTestId('workspace-toggle'));
    expect(screen.queryByTestId('workspace-input')).toBeNull();

    fireEvent.press(screen.getByTestId('submit-button'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toEqual({email: 'jihu@example.com', password: 'pw'});
    expect('workspace' in body).toBe(false);

    fireEvent.press(screen.getByTestId('workspace-toggle'));
    expect(screen.getByTestId('workspace-input').props.value).toBe('');
    await keychainSettled();
  });

  it('keeps blank workspace requests identical and sends typed workspace names verbatim', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, LOGIN_BODY));
    renderSignInForm();
    fillSignInCredentials();
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const blankBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(blankBody).toEqual({email: 'jihu@example.com', password: 'pw'});
    expect('workspace' in blankBody).toBe(false);
    await keychainSettled();
  });

  it('sends mixed-case and whitespace-padded workspace input verbatim without client-side transform', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, LOGIN_BODY));
    renderSignInForm();
    fillSignInCredentials();
    fireEvent.press(screen.getByTestId('workspace-toggle'));
    fireEvent.changeText(screen.getByTestId('workspace-input'), '  My-Team  ');
    fireEvent.press(screen.getByTestId('submit-button'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toEqual({
      email: 'jihu@example.com',
      password: 'pw',
      workspace: '  My-Team  ',
    });
    await keychainSettled();
  });

  it('shows the exact same 401 sentence for nonexistent name, non-member workspace, and wrong password', async () => {
    const cases: Array<[string, string]> = [
      ['no-such-team', 'pw-1'],
      ['other-team', 'pw-1'],
      ['existing-team', 'wrong-pw'],
    ];
    const seen: string[] = [];
    renderSignInForm();
    fireEvent.changeText(
      screen.getByTestId('server-url-input'),
      'https://api.example.com',
    );
    fireEvent.changeText(screen.getByTestId('email-input'), 'jihu@example.com');
    fireEvent.press(screen.getByTestId('workspace-toggle'));

    for (const [ws, pw] of cases) {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(401, {error: {message: 'invalid credentials'}}),
      );
      fireEvent.changeText(screen.getByTestId('password-input'), pw);
      fireEvent.changeText(screen.getByTestId('workspace-input'), ws);
      fireEvent.press(screen.getByTestId('submit-button'));
      await waitFor(() => expect(screen.getByTestId('failure')).toBeTruthy());
      const failureText = screen
        .getByTestId('failure')
        .findAll(
          (node: {children?: unknown[]}) =>
            typeof node.children?.[0] === 'string',
        )
        .map((node: {children: unknown[]}) => node.children.join(''))
        .join(' ');
      seen.push(failureText);
      // #6555 회귀: 401은 어느 칸이 틀렸는지 가리키지 않는다.
      expect(screen.getByTestId('email-input').props.accessibilityHint).toBeUndefined();
      expect(screen.getByTestId('password-input').props.accessibilityHint).toBeUndefined();
      expect(screen.getByTestId('workspace-input').props.accessibilityHint).toBe(
        '비워 두면 이 서버의 기본 워크스페이스로 들어가요.',
      );
    }

    expect(seen).toEqual([
      '이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.',
      '이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.',
      '이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.',
    ]);
  });

  it('never blocks name-shaped workspace input, maps 400 to name-or-ID copy, and maps 429 to rate-limit copy', async () => {
    renderSignInForm();
    fillSignInCredentials();
    fireEvent.press(screen.getByTestId('workspace-toggle'));
    fireEvent.changeText(screen.getByTestId('workspace-input'), 'my-team-01');

    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        error: {
          message: 'workspace must be a workspace id (uuid) or a workspace name',
        },
      }),
    );
    fireEvent.press(screen.getByTestId('submit-button'));
    await waitFor(() => expect(screen.getByTestId('failure')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('failure')).toHaveTextContent(
      '워크스페이스 이름 또는 ID 형식이 아니에요.',
    );
    expect(screen.getByTestId('failure')).not.toHaveTextContent(/비워 두면/);
    expect(screen.getByTestId('failure')).not.toHaveTextContent(/워크스페이스 ID 형식/);
    // #6555: 워크스페이스 400 뒤 칸의 낭독 설명에 오류 문장이 이어지고, 입력을 고치면 기본 도움말로 돌아간다.
    expect(screen.getByTestId('workspace-input').props.accessibilityHint).toBe(
      '워크스페이스 이름 또는 ID 형식이 아니에요. 비워 두면 이 서버의 기본 워크스페이스로 들어가요.',
    );
    fireEvent.changeText(screen.getByTestId('workspace-input'), 'my-team-02');
    expect(screen.getByTestId('workspace-input').props.accessibilityHint).toBe(
      '비워 두면 이 서버의 기본 워크스페이스로 들어가요.',
    );

    fetchMock.mockResolvedValueOnce(
      jsonResponse(429, {error: {message: 'too many login attempts'}}),
    );
    fireEvent.press(screen.getByTestId('submit-button'));
    await waitFor(() =>
      expect(screen.getByTestId('failure')).toHaveTextContent(
        '시도가 너무 많아요. 잠시 뒤에 다시 해 보세요.',
      ),
    );
    expect(screen.queryByTestId('failure-retry')).toBeNull();
  });

  it('fires zero requests and renders no workspace preview while typing, and hides the field in join mode', () => {
    renderSignInForm();
    fireEvent.press(screen.getByTestId('workspace-toggle'));
    const input = screen.getByTestId('workspace-input');
    for (const partial of ['m', 'my', 'my-', 'my-team']) {
      fireEvent.changeText(input, partial);
      expect(input.props.value).toBe(partial);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    // Only Cometto's own guide face image exists on the screen — no workspace avatar preview.
    const images = screen.UNSAFE_queryAllByType(Image);
    for (const img of images) {
      expect(img.props.testID).not.toMatch(/workspace/i);
    }

    // Join screen does not include the sign-in workspace field.
    render(<ConnectScreen />);
    openJoinForm();
    expect(screen.queryByTestId('workspace-toggle')).toBeNull();
    expect(screen.queryByTestId('workspace-input')).toBeNull();
  });

  it('expands the collapsed workspace field and links the 400 error copy to its accessibilityHint (#6555)', async () => {
    renderSignInForm();
    fillSignInCredentials();
    expect(screen.queryByTestId('workspace-input')).toBeNull();

    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        error: {
          message: 'workspace must be a workspace id (uuid) or a workspace name',
        },
      }),
    );
    fireEvent.press(screen.getByTestId('submit-button'));
    await waitFor(() => expect(screen.getByTestId('workspace-input')).toBeTruthy());
    expect(screen.getByTestId('workspace-toggle').props.accessibilityState).toEqual({
      expanded: true,
    });
    expect(screen.getByTestId('workspace-input').props.accessibilityHint).toBe(
      '워크스페이스 이름 또는 ID 형식이 아니에요. 비워 두면 이 서버의 기본 워크스페이스로 들어가요.',
    );
  });
});

it('서버 주소를 바꾸고 칸을 떠나면 암호와 초대 코드를 함께 비운다', () => {
  render(<ConnectScreen />);
  openJoinForm();
  const server = screen.getByTestId('server-url-input');
  const password = screen.getByTestId('password-input');
  const code = screen.getByTestId('invite-code-input');
  fireEvent.changeText(server, 'team.example.com');
  fireEvent.changeText(code, crypto.randomUUID());
  fireEvent.changeText(password, crypto.randomUUID());
  fireEvent.changeText(server, 'https://team.example.com');
  fireEvent(server, 'blur');
  expect(password.props.value).not.toBe('');
  expect(code.props.value).not.toBe('');
  fireEvent.changeText(server, 'https://team.example.com:444');
  fireEvent(server, 'blur');
  expect(password.props.value).toBe('');
  expect(code.props.value).toBe('');
});

it('서버 없는 초대 링크도 주소와 나누고 처음 정한 서버에서만 코드를 쓴다', () => {
  const code = crypto.randomUUID().replace(/-/g, '');
  render(<ConnectScreen />);
  fireEvent.press(screen.getByTestId('welcome-address'));
  fireEvent.changeText(screen.getByTestId('entry-input'), `oort://join?code=${code}`);
  const server = screen.getByTestId('server-url-input');
  expect(server.props.value).toBe('');
  fireEvent.changeText(server, 'team.example.com');
  fireEvent(server, 'blur');
  expect(screen.getByTestId('invite-code-input').props.value === code).toBe(true);
  fireEvent.changeText(server, 'other.example.com');
  fireEvent(server, 'blur');
  expect(screen.getByTestId('invite-code-input').props.value).toBe('');
});
