// 폰 시작 화면 P1a · P1b (#2819 OB2-13 · #6728, ADR-0193 D7·D11, ADR-0180).
//
// P1a가 서는 것만으로 카메라 켜짐/권한 요청이 0번인지, 「QR로 로그인」을 누른 바로 그때
// 권한을 묻고 P1b 카메라가 서는지, 뒤로 가면 P1a로 돌아오고 카메라가 꺼지는지,
// 상태 넷이 한 번에 하나씩 서는지, M2 확인 번호 장이 그대로인지 잰다.
import {
  DEVICE_LINK_QR_INSTRUCTION_KEY,
  DEVICE_LINK_QR_KEY,
} from '@momo/core/features/auth/deviceLinkModel';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Linking} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {BUTTON_MAX_SCALE} from '../src/design/atoms';
import {KomettoFace} from '../src/features/onboarding/KomettoGuide';
import {
  CAMERA_DENIED_DETAIL_KEY,
  CAMERA_DENIED_LINE_KEY,
  lastConnectRoute,
  LINK_FAILED_LINE_KEY,
  OFFLINE_LINE_KEY,
  resetConnectRoute,
  SAS_DETAIL_KEY,
  SAS_LINE_KEY,
  SCANNER_CLOSE_LABEL_KEY,
  WELCOME_ADDRESS_ENTRY_LABEL_KEY,
  WELCOME_LINE_KEY,
  WELCOME_QR_LABEL_KEY,
  WELCOME_TAGLINE_KEY,
} from '../src/features/onboarding/phoneFlow';
import ConnectScreen from '../src/screens/ConnectScreen';
import {__resetSessionStore, keychainSettled} from '../src/storage/secureSession';
import {__resetServerBaseCache} from '../src/storage/serverBase';

import {formatIsolatedKoreanMessage} from '../src/i18n/useFormatMessage';

const SAS_DETAIL = formatIsolatedKoreanMessage(SAS_DETAIL_KEY);
const SAS_LINE = formatIsolatedKoreanMessage(SAS_LINE_KEY);
const WELCOME_LINE = formatIsolatedKoreanMessage(WELCOME_LINE_KEY);
const WELCOME_TAGLINE = formatIsolatedKoreanMessage(WELCOME_TAGLINE_KEY);
const WELCOME_QR_LABEL = formatIsolatedKoreanMessage(WELCOME_QR_LABEL_KEY);
const WELCOME_ADDRESS_ENTRY_LABEL = formatIsolatedKoreanMessage(WELCOME_ADDRESS_ENTRY_LABEL_KEY);
const SCANNER_TITLE = formatIsolatedKoreanMessage(DEVICE_LINK_QR_KEY);
const SCANNER_INSTRUCTION = formatIsolatedKoreanMessage(DEVICE_LINK_QR_INSTRUCTION_KEY);
const SCANNER_CLOSE_LABEL = formatIsolatedKoreanMessage(SCANNER_CLOSE_LABEL_KEY);
const CAMERA_DENIED_LINE = formatIsolatedKoreanMessage(CAMERA_DENIED_LINE_KEY);
const CAMERA_DENIED_DETAIL = formatIsolatedKoreanMessage(CAMERA_DENIED_DETAIL_KEY);
const LINK_FAILED_LINE = formatIsolatedKoreanMessage(LINK_FAILED_LINE_KEY);
const OFFLINE_LINE = formatIsolatedKoreanMessage(OFFLINE_LINE_KEY);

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

const INVITE_CODE = 'Ab3-_xYz0123456789abcdefghij01';
const TOKEN = 'A'.repeat(43);
const DEVICE_LINK_URL = `oort://link?server=${encodeURIComponent(
  'https://api.example.com',
)}&token=${TOKEN}`;

const cameraMock = jest.requireMock('expo-camera') as {
  __state: {
    permission: {granted: boolean; canAskAgain: boolean; status: string};
    permissionAnswer: {granted: boolean; canAskAgain: boolean; status: string} | null;
    requestCalls: number;
    getCalls: number;
    cameraMounts: number;
    cameraUnmounts: number;
    cameraActive: number;
  };
  __reset: () => void;
};

const netInfoMock = (
  jest.requireMock('@react-native-community/netinfo') as {
    default: {
      __emit: (state: {isConnected: boolean; isInternetReachable: boolean | null}) => void;
    };
  }
).default;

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
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  resetConnectRoute();
  cameraMock.__reset();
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

describe('P1a 시작 · P1b 카메라 (#6728)', () => {
  it('P1a: 코메토 큰 그림 · 제목(설명 문장 없음) · 주 단추 「QR로 로그인」 · 아래 링크 하나, 카메라·권한 호출 0번', () => {
    cameraMock.__state.permission = {granted: false, canAskAgain: true, status: 'undetermined'};
    render(<ConnectScreen />);

    expect(screen.getByTestId('connect-welcome')).toBeTruthy();
    // 주 단추와 링크는 바닥에 붙들려 가장 작은 폰·가장 큰 글자 크기에서도 화면 안에 남는다.
    expect(screen.getByTestId('connect-welcome-pinned')).toBeTruthy();
    // 큰 그림은 지금 코메토 그대로다(Acceptance 12).
    expect(screen.getAllByTestId('kometto-face', HIDDEN)).toHaveLength(1);
    expect(screen.UNSAFE_getByType(KomettoFace).props.size).toBe('hero');
    expect(expression()).toBe('idle');
    expect(screen.getByText('oort')).toBeTruthy();
    expect(screen.getByText(WELCOME_TAGLINE)).toBeTruthy();
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent(WELCOME_LINE);
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent('oort 시작하기', {exact: true});
    // 제목 아래 설명 문장은 없다(owner 확정 12-10).
    expect(screen.queryByTestId('kometto-guide-detail')).toBeNull();

    const qrButton = screen.getByTestId('qr-connect-button');
    expect(qrButton).toHaveTextContent(WELCOME_QR_LABEL);
    expect(qrButton).toHaveTextContent('QR로 로그인');
    expect(qrButton.props.accessibilityHint).toContain('카메라가 켜져요');

    // 아래 작은 링크는 하나뿐이다(「초대 링크로 참여」·「주소로 로그인」을 하나로 모음).
    const addressLink = screen.getByTestId('welcome-address');
    expect(addressLink).toHaveTextContent(WELCOME_ADDRESS_ENTRY_LABEL);
    expect(addressLink).toHaveTextContent('주소 · 초대 링크로 들어가기');
    expect(screen.queryByTestId('welcome-invite')).toBeNull();
    // 큰 글자 크기에서도 링크가 화면을 넘치지 않도록 버튼 크롬 상한과 어절 줄바꿈을 쓴다.
    const linkText = screen.getByText('주소 · 초대 링크로 들어가기');
    expect(linkText.props.maxFontSizeMultiplier).toBe(BUTTON_MAX_SCALE);
    expect(linkText.props.lineBreakStrategyIOS).toBe('hangul-word');

    // 첫 화면에는 입력칸·진행 점이 없다.
    expect(screen.queryByTestId('entry-input')).toBeNull();
    expect(screen.queryByTestId('server-url-input')).toBeNull();
    expect(screen.queryByTestId('email-input')).toBeNull();
    expect(screen.queryByTestId('onboarding-dots')).toBeNull();

    // 화면이 서는 것만으로 카메라 켜짐 0번 · 권한 창 호출 0번(Acceptance 1).
    expect(screen.queryByTestId('qr-scanner-sheet')).toBeNull();
    expect(screen.queryByTestId('qr-camera-view')).toBeNull();
    expect(cameraMock.__state.cameraMounts).toBe(0);
    expect(cameraMock.__state.cameraActive).toBe(0);
    expect(cameraMock.__state.requestCalls).toBe(0);
    expect(cameraMock.__state.getCalls).toBe(0);
  });

  it('P1a 기다림: 제목 아래 설명 문장이 다시 생기면 빨강이다(화면 · 낭독 모두)', () => {
    cameraMock.__state.permission = {granted: false, canAskAgain: true, status: 'undetermined'};
    render(<ConnectScreen />);

    expect(screen.getByTestId('welcome-guide')).toBeTruthy();
    expect(expression()).toBe('idle');
    // 말풍선에는 제목 한 줄만 선다. 설명 줄(kometto-guide-detail)이 돌아오면 여기서 깨진다.
    expect(screen.queryByTestId('kometto-guide-detail')).toBeNull();
    const bubble = screen.getByTestId('kometto-guide-bubble');
    // 낭독도 제목만 읽는다: 설명을 붙이면 「제목 설명」으로 길어진다.
    expect(bubble.props.accessibilityLabel).toBe(WELCOME_LINE);
    expect(bubble).toHaveTextContent(WELCOME_LINE, {exact: true});
  });

  it('P1b: 「QR로 로그인」을 누른 바로 그때 권한을 묻고 카메라가 서며, 뒤로 가면 P1a로 돌아오고 카메라가 꺼진다', async () => {
    cameraMock.__state.permission = {granted: false, canAskAgain: true, status: 'undetermined'};
    cameraMock.__state.permissionAnswer = {granted: true, canAskAgain: true, status: 'granted'};
    render(<ConnectScreen />);

    expect(cameraMock.__state.requestCalls).toBe(0);
    expect(cameraMock.__state.cameraMounts).toBe(0);

    fireEvent.press(screen.getByTestId('qr-connect-button'));
    await waitFor(() => expect(screen.getByTestId('qr-scanner-sheet')).toBeTruthy());

    expect(cameraMock.__state.requestCalls).toBe(1);
    expect(cameraMock.__state.cameraMounts).toBe(1);
    expect(cameraMock.__state.cameraActive).toBe(1);

    expect(screen.getByTestId('header-title')).toHaveTextContent(SCANNER_TITLE);
    expect(screen.getByTestId('header-title')).toHaveTextContent('맥 앱의 QR을 찍어요');
    expect(screen.getByTestId('qr-scanner-instruction')).toHaveTextContent(SCANNER_INSTRUCTION);
    // 안내는 QR을 만드는 길을 말하는 한 문장뿐이다(맥 앱 설정 › 기기 › 폰 연결).
    expect(screen.getByTestId('qr-scanner-instruction')).toHaveTextContent(
      '맥 앱에서 설정 › 기기 › 폰 연결을 열어 QR을 만들고, 네모 안에 비춰요.',
      {exact: true},
    );
    expect(SCANNER_INSTRUCTION.match(/[.!?。]/g)).toHaveLength(1);
    expect(screen.getByTestId('header-back').props.accessibilityLabel).toBe(SCANNER_CLOSE_LABEL);

    fireEvent.press(screen.getByTestId('header-back'));
    expect(screen.queryByTestId('qr-scanner-sheet')).toBeNull();
    expect(screen.getByTestId('connect-welcome')).toBeTruthy();
    expect(cameraMock.__state.cameraActive).toBe(0);
    expect(cameraMock.__state.cameraUnmounts).toBe(1);
  });

  it('상태 넷이 P1a에서 한 번에 하나씩 선다: 기다림 / 오프라인 / QR 연결 실패 / 카메라 거절', async () => {
    cameraMock.__state.permission = {granted: false, canAskAgain: false, status: 'denied'};
    render(<ConnectScreen />);

    // 1) 기다림
    expect(screen.getByTestId('welcome-guide')).toBeTruthy();
    expect(expression()).toBe('idle');
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent(WELCOME_LINE);

    // 2) 오프라인
    act(() => {
      netInfoMock.__emit({isConnected: false, isInternetReachable: false});
    });
    expect(screen.getByTestId('connect-offline')).toBeTruthy();
    expect(expression()).toBe('flustered');
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent(OFFLINE_LINE);
    expect(screen.queryByTestId('qr-permission-denied')).toBeNull();

    // 3) 카메라 거절 (오프라인과 겹쳐도 한 번에 한 상태만)
    fireEvent.press(screen.getByTestId('qr-connect-button'));
    await waitFor(() => expect(screen.getByTestId('qr-permission-denied')).toBeTruthy());
    expect(screen.queryByTestId('connect-offline')).toBeNull();
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent(CAMERA_DENIED_LINE);
    expect(screen.getByTestId('kometto-guide-detail')).toHaveTextContent(CAMERA_DENIED_DETAIL);
    expect(screen.getByTestId('qr-permission-fallback')).toHaveTextContent(
      WELCOME_ADDRESS_ENTRY_LABEL,
    );
    expect(screen.getByTestId('qr-permission-settings')).toBeTruthy();
    expect(cameraMock.__state.cameraMounts).toBe(0);
    expect(cameraMock.__state.requestCalls).toBe(1);

    // 4) QR 연결 실패: 카메라 거절 뒤 깨진 기기 연결 딥링크가 와도 거절 상태가 물러나고 실패만 선다
    let urlListener: ((event: {url: string}) => void) | null = null;
    jest.spyOn(Linking, 'addEventListener').mockImplementation((_type, handler) => {
      urlListener = handler as (event: {url: string}) => void;
      return {remove: jest.fn()} as unknown as ReturnType<typeof Linking.addEventListener>;
    });
    screen.unmount();
    cameraMock.__reset();
    cameraMock.__state.permission = {granted: false, canAskAgain: false, status: 'denied'};
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('qr-connect-button'));
    await waitFor(() => expect(screen.getByTestId('qr-permission-denied')).toBeTruthy());
    act(() => {
      urlListener?.({url: 'oort://link?server=not-a-url&token=bad'});
    });
    await waitFor(() => expect(screen.getByTestId('device-link-failure')).toBeTruthy());
    expect(screen.queryByTestId('qr-permission-denied')).toBeNull();
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent(LINK_FAILED_LINE);

    // 4-b) QR 연결 실패 (401 응답)
    screen.unmount();
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(DEVICE_LINK_URL);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, {error: {message: 'device link token is invalid'}}),
    );
    render(<ConnectScreen />);
    await waitFor(() => expect(screen.getByTestId('device-link-failure')).toBeTruthy());
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent(LINK_FAILED_LINE);
    expect(screen.queryByTestId('qr-permission-denied')).toBeNull();
  });

  it('한 칸에서 주소를 넣고 로그인 폼(M-b)으로 갔다가 돌아와도 친 글자가 남는다', () => {
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.changeText(screen.getByTestId('entry-input'), 'api.example.com');
    fireEvent.press(screen.getByTestId('entry-continue'));

    expect(screen.getByTestId('server-url-input').props.value).toBe('https://api.example.com');
    expect(screen.queryByTestId('invite-code-input')).toBeNull();
    expect(screen.queryByTestId('display-name-input')).toBeNull();
    expect(screen.getByTestId('onboarding-dots').props.accessibilityLabel).toBe(
      '2단계 중 1단계',
    );
    fireEvent.changeText(screen.getByTestId('email-input'), 'a@example.com');

    // 폼 뒤로 → 한 칸 화면 → 뒤로 → P1a
    fireEvent.press(screen.getByTestId('connect-back'));
    expect(screen.getByTestId('connect-entry')).toBeTruthy();
    fireEvent.press(screen.getByTestId('entry-back'));
    expect(screen.getByTestId('connect-welcome')).toBeTruthy();

    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.press(screen.getByTestId('entry-continue'));
    expect(screen.getByTestId('email-input').props.value).toBe('a@example.com');
  });

  it('한 칸에서 초대 코드를 넣고 참여 폼(M-a)으로 가면 이름 칸과 D1′ 문장이 서고 로그인으로 전환된다', () => {
    render(<ConnectScreen />);
    fireEvent.press(screen.getByTestId('welcome-address'));
    fireEvent.changeText(screen.getByTestId('entry-input'), INVITE_CODE);
    fireEvent.press(screen.getByTestId('entry-continue'));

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
    fireEvent.changeText(screen.getByTestId('entry-input'), 'https://api.example.com');
    fireEvent.press(screen.getByTestId('entry-continue'));
    fireEvent.changeText(screen.getByTestId('email-input'), 'a@example.com');
    fireEvent.changeText(screen.getByTestId('password-input'), 'pw');
    fireEvent.press(screen.getByTestId('submit-button'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastConnectRoute()).toBe('signIn');
    await keychainSettled();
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
