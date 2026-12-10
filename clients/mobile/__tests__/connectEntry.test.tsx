// 폰 주소 · 초대 링크 한 칸 판별 (#6728 Acceptance 5 · 6 · 9).
//
// 1) 웹·코어와 같은 공용 표본 표(`@momo/core/testkit/entryInputSamples`)를 RN URL 폴리필 위에서 통과한다.
// 2) 실제 `ConnectScreen` 한 칸 화면이 주소 → 로그인 폼, 초대 링크 → 참여 폼(칩),
//    그 밖(빈 칸 · 잘못된 문자열 · claim 링크 · 기기 연결 링크) → 칸 아래 한 줄 오류(네트워크 0건 · 토큰 비노출)로
//    정확히 갈라 주고, 이 화면에서도 「QR로 로그인」으로 갈 수 있음을 잰다.
import {classifyEntry, pickEntryToken} from '@momo/core/features/auth/entryInput';
import {failureMessageText} from '@momo/core/features/auth/failureMessage';
import type {LocalePreferencePort} from '@momo/core/i18n';
import {
  ENTRY_BROKEN_HOST_SAMPLES,
  ENTRY_CLASSIFY_SAMPLES,
  ENTRY_GLUED_INVITE_SAMPLES,
  ENTRY_INTERNAL_HOST_SAMPLES,
  ENTRY_SAMPLE_CODE,
  ENTRY_SAMPLE_TOKEN,
} from '@momo/core/testkit/entryInputSamples';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Linking} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {formatIsolatedKoreanMessage} from '../src/i18n/useFormatMessage';
import ConnectScreen from '../src/screens/ConnectScreen';
import {__resetSessionStore} from '../src/storage/secureSession';
import {__resetServerBaseCache} from '../src/storage/serverBase';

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

let fetchMock: jest.Mock;

beforeEach(() => {
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  cameraMock.__reset();
  netInfoMock.__emit({isConnected: true, isInternetReachable: true});
  fetchMock = jest.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function openEntryScreen(): void {
  render(<ConnectScreen />);
  fireEvent.press(screen.getByTestId('welcome-address'));
}

function collectVisibleStrings(root: {children?: unknown[]}): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const item = node as {props?: Record<string, unknown>; children?: unknown[]};
    if (typeof item.props?.accessibilityLabel === 'string') {
      out.push(item.props.accessibilityLabel);
    }
    if (typeof item.props?.accessibilityHint === 'string') {
      out.push(item.props.accessibilityHint);
    }
    if (typeof item.props?.placeholder === 'string') {
      out.push(item.props.placeholder);
    }
    if (Array.isArray(item.children)) {
      for (const child of item.children) walk(child);
    }
  };
  walk(root);
  return out;
}

describe('폰 한 칸 판별 표 — 웹과 같은 표본 표 (#6728)', () => {
  for (const [label, input, kind, extra] of ENTRY_CLASSIFY_SAMPLES) {
    it(label, () => {
      const decision = classifyEntry(input);
      expect(decision.kind).toBe(kind);
      if (extra) expect(decision).toMatchObject(extra);
      if (decision.kind === 'invalid') {
        const sentence = failureMessageText(formatIsolatedKoreanMessage, decision.message);
        expect(sentence).toMatch(/니다\./);
        expect(sentence).not.toMatch(/—|–/);
      }
    });
  }

  it.each(ENTRY_GLUED_INVITE_SAMPLES)('이어 붙은 링크 · %s', (_label, input) => {
    expect(classifyEntry(input)).toEqual({
      kind: 'invite',
      serverUrl: 'https://next.example.com',
      inviteCode: ENTRY_SAMPLE_CODE,
    });
  });

  it('망가진 호스트 이름은 거절하고 사내 주소는 서버로 읽는다', () => {
    for (const input of ENTRY_BROKEN_HOST_SAMPLES) {
      expect(classifyEntry(input).kind).toBe('invalid');
    }
    for (const [input, base] of ENTRY_INTERNAL_HOST_SAMPLES) {
      expect(classifyEntry(input)).toEqual({kind: 'server', base});
    }
  });

  it('초대 카드 문단에서 서버 주소보다 초대 링크를 앞세운다', () => {
    expect(
      pickEntryToken(`서버 주소: https://team.example.com\n링크: oort://join?code=${ENTRY_SAMPLE_CODE}`),
    ).toBe(`oort://join?code=${ENTRY_SAMPLE_CODE}`);
  });
});

describe('폰 한 칸 입력 화면 (#6728 Acceptance 5 · 6)', () => {
  it('워크스페이스 주소를 넣으면 로그인 폼으로 간다', () => {
    openEntryScreen();
    expect(screen.getByTestId('connect-entry')).toBeTruthy();
    expect(screen.getByTestId('kometto-guide-line')).toHaveTextContent('주소로 들어가기');
    expect(screen.getByTestId('kometto-guide-detail')).toHaveTextContent(
      '워크스페이스 주소나 초대 링크를 넣어요.',
    );

    fireEvent.changeText(screen.getByTestId('entry-input'), '  team.example.com  ');
    fireEvent.press(screen.getByTestId('entry-continue'));

    expect(screen.getByTestId('connect-form')).toBeTruthy();
    expect(screen.getByTestId('server-url-input').props.value).toBe('https://team.example.com');
    expect(screen.queryByTestId('invite-code-input')).toBeNull();
    expect(screen.getByTestId('submit-button')).toHaveTextContent('로그인');
  });

  it('초대 링크나 초대 카드 문단을 붙여 넣으면 참여 폼으로 가고 서버와 코드가 칩으로 채워진다', () => {
    openEntryScreen();
    const paragraph = [
      '팀 워크스페이스에 초대해요.',
      `   "<oort://join?server=https%3A%2F%2Fteam.example.com&code=${ENTRY_SAMPLE_CODE}>"   `,
      '서버 주소: https://team.example.com',
    ].join('\n');

    fireEvent.changeText(screen.getByTestId('entry-input'), paragraph);
    fireEvent.press(screen.getByTestId('entry-continue'));

    expect(screen.getByTestId('connect-form')).toBeTruthy();
    expect(screen.getByTestId('invite-link-chip')).toHaveTextContent('team.example.com');
    expect(screen.queryByTestId('server-url-input')).toBeNull();
    expect(screen.queryByTestId('invite-code-input')).toBeNull();
    expect(screen.getByTestId('display-name-input')).toBeTruthy();
    expect(screen.getByTestId('submit-button')).toHaveTextContent('팀에 들어가기');
  });

  it('https 웹 초대 링크(?code=)도 참여 폼으로 가고 칩으로 채워진다', () => {
    openEntryScreen();
    fireEvent.changeText(
      screen.getByTestId('entry-input'),
      `https://team.example.com/?code=${ENTRY_SAMPLE_CODE}`,
    );
    fireEvent.press(screen.getByTestId('entry-continue'));

    expect(screen.getByTestId('invite-link-chip')).toHaveTextContent('team.example.com');
    expect(screen.getByTestId('submit-button')).toHaveTextContent('팀에 들어가기');
  });

  it('초대 코드만 넣으면 참여 폼으로 가고 코드가 채워지며 서버 입력칸이 열린다', () => {
    openEntryScreen();
    fireEvent.changeText(screen.getByTestId('entry-input'), ENTRY_SAMPLE_CODE);
    fireEvent.press(screen.getByTestId('entry-continue'));

    expect(screen.getByTestId('connect-form')).toBeTruthy();
    expect(screen.queryByTestId('invite-link-chip')).toBeNull();
    expect(screen.getByTestId('server-url-input')).toBeTruthy();
    expect(screen.getByTestId('invite-code-input').props.value).toBe(ENTRY_SAMPLE_CODE);
  });

  it('주소도 초대 링크도 아니면 칸 아래 한 줄로 말하고 네트워크를 부르지 않는다 (음성 대조)', () => {
    openEntryScreen();
    for (const bad of [
      '   ',
      'hello',
      'ftp://team.example.com',
      `oort://link?server=https%3A%2F%2Fteam.example.com&token=${ENTRY_SAMPLE_TOKEN}`,
      `https://team.example.com/claim/${ENTRY_SAMPLE_TOKEN}`,
    ]) {
      fireEvent.changeText(screen.getByTestId('entry-input'), bad);
      fireEvent.press(screen.getByTestId('entry-continue'));
      expect(screen.getByTestId('connect-entry')).toBeTruthy();
      expect(screen.queryByTestId('connect-form')).toBeNull();
      const error = screen.getByTestId('entry-error');
      expect(error).toBeTruthy();
      // 비밀 토큰 원문은 어떤 경우에도 오류 문구에 싣지 않는다.
      expect(error).not.toHaveTextContent(ENTRY_SAMPLE_TOKEN);
      expect(error).not.toHaveTextContent(ENTRY_SAMPLE_TOKEN.slice(0, 20));
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // 글자를 고치면 옛 오류가 지워진다.
    fireEvent.changeText(screen.getByTestId('entry-input'), 'team.example.com');
    expect(screen.queryByTestId('entry-error')).toBeNull();
  });

  it('한 칸 화면에서도 「QR로 로그인」으로 카메라를 열 수 있고 뒤로 가면 P1a로 돌아오며 카메라가 꺼진다', async () => {
    cameraMock.__state.permission = {granted: false, canAskAgain: true, status: 'undetermined'};
    cameraMock.__state.permissionAnswer = {granted: true, canAskAgain: true, status: 'granted'};
    openEntryScreen();

    expect(cameraMock.__state.requestCalls).toBe(0);
    expect(cameraMock.__state.cameraMounts).toBe(0);

    const qrLink = screen.getByTestId('entry-qr-link');
    expect(qrLink).toHaveTextContent('QR로 로그인');
    fireEvent.press(qrLink);

    await waitFor(() => expect(screen.getByTestId('qr-scanner-sheet')).toBeTruthy());
    expect(cameraMock.__state.requestCalls).toBe(1);
    expect(cameraMock.__state.cameraMounts).toBe(1);
    expect(cameraMock.__state.cameraActive).toBe(1);

    fireEvent.press(screen.getByTestId('header-back'));
    expect(screen.queryByTestId('qr-scanner-sheet')).toBeNull();
    expect(screen.getByTestId('connect-welcome')).toBeTruthy();
    expect(cameraMock.__state.cameraActive).toBe(0);
    expect(cameraMock.__state.cameraUnmounts).toBe(1);
  });

  it('한 칸 화면에서 「QR로 로그인」을 눌렀는데 카메라가 거절되면 P1a의 거절 안내가 서고 카메라는 켜지지 않는다', async () => {
    cameraMock.__state.permission = {granted: false, canAskAgain: false, status: 'denied'};
    openEntryScreen();

    fireEvent.press(screen.getByTestId('entry-qr-link'));
    await waitFor(() => expect(screen.getByTestId('qr-permission-denied')).toBeTruthy());
    expect(screen.queryByTestId('qr-scanner-sheet')).toBeNull();
    expect(cameraMock.__state.cameraMounts).toBe(0);
    expect(cameraMock.__state.requestCalls).toBe(1);
  });

  it('한 칸 화면이 오프라인이면 당황 표정과 함께 오프라인 안내 상자를 띄운다', () => {
    openEntryScreen();
    expect(screen.queryByTestId('connect-offline')).toBeNull();

    act(() => {
      netInfoMock.__emit({isConnected: false, isInternetReachable: false});
    });
    expect(screen.getByTestId('connect-offline')).toBeTruthy();
  });
});

describe('영어 화면 한글 0 — P1a · P1b · 한 칸 화면 (#6728 Acceptance 9)', () => {
  function enPort(): LocalePreferencePort {
    return {
      readPreference: () => 'en-US',
      writePreference: () => undefined,
      readDevice: () => ({languages: ['en-US'], timeZone: 'UTC'}),
    };
  }

  it('P1a, P1b(뒤로 가기 낭독 이름 포함), 한 칸 화면과 오류 문구에 한글이 0건이다', async () => {
    const view = render(
      <MobileLocaleProvider
        createController={() => createMobileLocaleController({port: enPort()})}>
        <ConnectScreen />
      </MobileLocaleProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('qr-connect-button')).toHaveTextContent('Sign in with QR'),
    );
    expect(screen.getByTestId('qr-connect-button').props.accessibilityHint).toBe(
      'Turns on the camera.',
    );
    for (const text of collectVisibleStrings(view.toJSON() as {children?: unknown[]})) {
      expect(text).not.toMatch(/\p{Script=Hangul}/u);
    }

    // P1b 카메라 화면
    fireEvent.press(screen.getByTestId('qr-connect-button'));
    await waitFor(() => expect(screen.getByTestId('qr-scanner-sheet')).toBeTruthy());
    expect(screen.getByTestId('header-back').props.accessibilityLabel).toBe('Close scanner');
    expect(screen.getByTestId('header-title')).toHaveTextContent('Scan the Mac app QR code');
    expect(screen.getByTestId('qr-scanner-instruction')).toHaveTextContent(
      'In the Mac app, open Settings › Devices › Link phone to create a QR code, then fit it inside the frame.',
      {exact: true},
    );
    for (const text of collectVisibleStrings(view.toJSON() as {children?: unknown[]})) {
      expect(text).not.toMatch(/\p{Script=Hangul}/u);
    }
    fireEvent.press(screen.getByTestId('header-back'));

    // 한 칸 화면 + 오류(일반 오입력 + 호스트 모양 잘못된 포트 모두 영어 사전 문장)
    fireEvent.press(screen.getByTestId('welcome-address'));
    expect(screen.getByTestId('connect-entry')).toBeTruthy();
    for (const badInput of ['not-a-host', 'team.example.com:99999']) {
      fireEvent.changeText(screen.getByTestId('entry-input'), badInput);
      fireEvent.press(screen.getByTestId('entry-continue'));
      expect(screen.getByTestId('entry-error')).toBeTruthy();
      for (const text of collectVisibleStrings(view.toJSON() as {children?: unknown[]})) {
        expect(text).not.toMatch(/\p{Script=Hangul}/u);
      }
    }
    await act(async () => {});
  });
});
