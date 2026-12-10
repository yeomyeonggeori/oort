// 폰 M0 환영 분리 (#2819 OB2-13, ADR-0193 D7·D11, ADR-0185 증보 §6).
//
// 한 장 폼이 시안의 화면들로 나뉘었는지, 그리고 나뉜 뒤에도 같은 길인지 잰다.
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {Linking, ScrollView, StyleSheet, Text} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {BUTTON_MAX_SCALE} from '../src/design/atoms';
import {TOUCH_TARGET} from '../src/design/tokens';
import {KomettoFace} from '../src/features/onboarding/KomettoGuide';
import {
  lastConnectRoute,
  resetConnectRoute,
  SAS_DETAIL_KEY,
  SAS_LINE_KEY,
  WELCOME_DETAIL_KEY,
  WELCOME_LINE_KEY,
  WELCOME_TAGLINE_KEY,
} from '../src/features/onboarding/phoneFlow';
import ConnectScreen from '../src/screens/ConnectScreen';
import {__resetSessionStore, keychainSettled} from '../src/storage/secureSession';
import {__resetServerBaseCache} from '../src/storage/serverBase';

import {formatIsolatedKoreanMessage} from '../src/i18n/useFormatMessage';

const SAS_DETAIL = formatIsolatedKoreanMessage(SAS_DETAIL_KEY);
const SAS_LINE = formatIsolatedKoreanMessage(SAS_LINE_KEY);
const WELCOME_DETAIL = formatIsolatedKoreanMessage(WELCOME_DETAIL_KEY);
const WELCOME_LINE = formatIsolatedKoreanMessage(WELCOME_LINE_KEY);
const WELCOME_TAGLINE = formatIsolatedKoreanMessage(WELCOME_TAGLINE_KEY);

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

const TOKEN = 'A'.repeat(43);
const DEVICE_LINK_URL = `oort://link?server=${encodeURIComponent(
  'https://api.example.com',
)}&token=${TOKEN}`;

const cameraMock = jest.requireMock('expo-camera') as {
  __state: {permission: {granted: boolean; canAskAgain: boolean; status: string}};
  __reset: () => void;
};

const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let fetchMock: jest.Mock;

beforeEach(() => {
  cameraMock.__reset();
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  resetConnectRoute();
  fetchMock = jest.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const HIDDEN = {includeHiddenElements: true} as const;

function expression(): string {
  return screen.UNSAFE_getByType(KomettoFace).props.expression as string;
}

describe('M0 환영', () => {
  it('leads with QR: hero Kometto waiting, the wordmark, one question, one big button', () => {
    render(<ConnectScreen />);
    expect(screen.getByTestId('connect-welcome')).toBeTruthy();
    expect(screen.getAllByTestId('kometto-face', HIDDEN)).toHaveLength(1);
    expect(screen.UNSAFE_getByType(KomettoFace).props.size).toBe('hero');
    expect(expression()).toBe('idle');
    expect(screen.getByText('oort')).toBeTruthy();
    expect(screen.getByText(WELCOME_TAGLINE)).toBeTruthy();
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent(WELCOME_LINE);
    expect(screen.getByTestId('kometto-guide-detail')).toHaveTextContent(WELCOME_DETAIL);
    expect(screen.getByTestId('qr-connect-button')).toHaveTextContent('QR 찍기');
    expect(screen.getByTestId('welcome-invite')).toHaveTextContent('초대 링크로 참여');
    expect(screen.getByTestId('welcome-address')).toHaveTextContent('주소로 로그인');
    // Not the form: no field is on the first screen.
    expect(screen.queryByTestId('server-url-input')).toBeNull();
    expect(screen.queryByTestId('email-input')).toBeNull();
    // The first screen has no progress dots (ADR-0193 D10).
    expect(screen.queryByTestId('onboarding-dots')).toBeNull();
  });

  it('opens the sign-in form (M-b) and comes back with what was typed', () => {
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    expect(screen.getByTestId('server-url-input')).toBeTruthy();
    expect(screen.queryByTestId('invite-code-input')).toBeNull();
    expect(screen.queryByTestId('display-name-input')).toBeNull();
    expect(screen.getByTestId('onboarding-dots').props.accessibilityLabel).toBe(
      '2단계 중 1단계',
    );
    fireEvent.changeText(screen.getByTestId('email-input'), 'a@example.com');

    fireEvent.press(screen.getByTestId('connect-back'));
    expect(screen.getByTestId('connect-welcome')).toBeTruthy();
    fireEvent.press(screen.getByTestId('welcome-address'));
    expect(screen.getByTestId('email-input').props.value).toBe('a@example.com');
  });

  it('opens the invite form (M-a) with the name field and the D1′ sentences', () => {
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-invite'));
    expect(screen.getByTestId('invite-code-input')).toBeTruthy();
    expect(screen.getByTestId('display-name-input')).toBeTruthy();
    expect(screen.getByTestId('submit-button')).toHaveTextContent('팀에 들어가기');
    expect(expression()).toBe('happy');
    // 「이미 계정이 있나요? 로그인」 goes to M-b in place.
    fireEvent.press(screen.getByTestId('mode-toggle'));
    expect(screen.queryByTestId('invite-code-input')).toBeNull();
    expect(screen.getByTestId('submit-button')).toHaveTextContent('로그인');
  });

  it('a session that expired opens straight on the sign-in form, with the notice', () => {
    render(<ConnectScreen sessionExpired />);
    expect(screen.queryByTestId('connect-welcome')).toBeNull();
    expect(screen.getByTestId('server-url-input')).toBeTruthy();
    expect(screen.getByTestId('session-expired')).toBeTruthy();
  });

  it('tells M3 which route signed in', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, LOGIN_BODY));
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.changeText(screen.getByTestId('server-url-input'), 'https://api.example.com');
    fireEvent.changeText(screen.getByTestId('email-input'), 'a@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
    fireEvent.press(screen.getByTestId('submit-button'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastConnectRoute()).toBe('signIn');
    await keychainSettled();
  });

  it('pins the welcome actions outside the scroll so large text (AX5) never pushes them off screen (#6516)', () => {
    render(<ConnectScreen />);
    const scroll = screen.UNSAFE_getByType(ScrollView);
    const pinned = screen.getByTestId('connect-welcome-pinned');
    const fade = screen.getByTestId('connect-welcome-fade');

    // 위쪽 안내는 스크롤 안에 남아 큰 글자에서 스크롤로 끝까지 읽힌다.
    expect(within(scroll).getByTestId('kometto-guide')).toBeTruthy();
    expect(within(scroll).getByTestId('kometto-guide-line')).toBeTruthy();
    expect(within(scroll).getByTestId('kometto-guide-detail')).toBeTruthy();

    // 주 단추와 아래 링크는 스크롤 밖 고정 바닥에 서서 첫 화면에 바로 닿는다.
    for (const id of ['qr-connect-button', 'welcome-invite', 'welcome-address']) {
      expect(within(scroll).queryByTestId(id)).toBeNull();
      expect(within(pinned).getByTestId(id)).toBeTruthy();
    }
    expect(fade.props.pointerEvents).toBe('none');

    // 고정 바닥의 「주소로 로그인」으로 로그인 걸음(M-b)까지 바로 들어간다.
    fireEvent.press(within(pinned).getByTestId('welcome-address'));
    expect(screen.getByTestId('connect-form')).toBeTruthy();
    expect(screen.getByTestId('server-url-input')).toBeTruthy();
    expect(screen.getByTestId('email-input')).toBeTruthy();
    expect(screen.getByTestId('password-input')).toBeTruthy();
    expect(screen.getByTestId('submit-button')).toBeTruthy();
  });

  it('keeps camera-denied fallback actions pinned outside the scroll too (#6516)', async () => {
    cameraMock.__state.permission = {
      granted: false,
      canAskAgain: false,
      status: 'denied',
    };
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('qr-connect-button'));
    await waitFor(() => expect(screen.getByTestId('qr-permission-denied')).toBeTruthy());

    const scroll = screen.UNSAFE_getByType(ScrollView);
    const pinned = screen.getByTestId('connect-welcome-pinned');
    expect(within(scroll).getByTestId('qr-permission-denied')).toBeTruthy();
    for (const id of ['qr-permission-fallback', 'qr-permission-settings', 'welcome-invite']) {
      expect(within(scroll).queryByTestId(id)).toBeNull();
      expect(within(pinned).getByTestId(id)).toBeTruthy();
    }
  });

  it('gives every welcome action >= 44pt touch target, BUTTON_MAX_SCALE, hangul-word wrapping, and no text truncation (#6516)', () => {
    render(<ConnectScreen />);
    const qrButton = screen.getByTestId('qr-connect-button');
    const qrStyle = StyleSheet.flatten(
      typeof qrButton.props.style === 'function' ? qrButton.props.style({pressed: false}) : qrButton.props.style,
    );
    expect(qrStyle.minHeight).toBeGreaterThanOrEqual(TOUCH_TARGET);
    const qrText = within(qrButton).UNSAFE_getByType(Text);
    expect(qrText.props.maxFontSizeMultiplier).toBe(BUTTON_MAX_SCALE);
    expect(qrText.props.lineBreakStrategyIOS).toBe('hangul-word');
    expect(qrText.props.numberOfLines).toBeUndefined();
    expect(qrText.props.ellipsizeMode).toBeUndefined();

    for (const id of ['welcome-invite', 'welcome-address']) {
      const link = screen.getByTestId(id);
      const linkStyle = StyleSheet.flatten(
        typeof link.props.style === 'function' ? link.props.style({pressed: false}) : link.props.style,
      );
      expect(linkStyle.minHeight).toBeGreaterThanOrEqual(TOUCH_TARGET);
      expect(linkStyle.minWidth).toBeGreaterThanOrEqual(TOUCH_TARGET);
      expect(linkStyle.maxWidth).toBe('100%');
      const label = within(link).UNSAFE_getByType(Text);
      expect(label.props.maxFontSizeMultiplier).toBe(BUTTON_MAX_SCALE);
      expect(label.props.lineBreakStrategyIOS).toBe('hangul-word');
      expect(label.props.numberOfLines).toBeUndefined();
      expect(label.props.ellipsizeMode).toBeUndefined();
    }
  });
});

describe('M2 확인 번호', () => {
  async function renderSas() {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(DEVICE_LINK_URL);
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/v1/auth/device-link/redeem')) {
        return jsonResponse(200, {...LOGIN_BODY, pendingSas: true, sas: '4827'});
      }
      if (String(url).includes('/v1/workspaces/')) {
        return jsonResponse(401, {error: {message: 'token has not been activated'}});
      }
      return jsonResponse(500, {error: {message: 'unexpected'}});
    });
    render(<ConnectScreen />);
    await waitFor(() => expect(screen.getByTestId('device-link-sas')).toBeTruthy());
  }

  it('Kometto thinks and asks the question; four digit tiles; the server chip', async () => {
    await renderSas();
    expect(expression()).toBe('thinking');
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent(SAS_LINE);
    expect(screen.getByTestId('kometto-guide-detail')).toHaveTextContent(SAS_DETAIL);
    const digits = screen.getByTestId('device-link-sas-digits');
    expect(digits).toHaveTextContent('4827');
    expect(digits.props.accessibilityLabel).toBe('확인 번호 4, 8, 2, 7');
    expect(screen.getByTestId('device-link-sas-server')).toHaveTextContent(
      'api.example.com',
    );
    expect(screen.getByTestId('device-link-sas-wait')).toHaveTextContent(
      '데스크탑에서 확인을 누르면 진행됩니다.',
    );
    expect(screen.getByTestId('onboarding-dots').props.accessibilityLabel).toBe(
      '3단계 중 2단계',
    );
    expect(lastConnectRoute()).toBe('qr');
  });
});
