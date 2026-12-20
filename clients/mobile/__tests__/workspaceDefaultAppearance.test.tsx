import React from 'react';
import {act, render} from '@testing-library/react-native';
import {Text, View} from 'react-native';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {
  BrandAppearance,
  ThemeProvider,
  resetMobileWorkspaceDefaultAppearanceForTest,
  setMobileWorkspaceDefaultAppearance,
  useTheme,
} from '../src/design/theme';
import {ThemeControl} from '../src/design/ThemeControl';
import {__resetBackgroundStoreForTests} from '../src/design/background/store';
import {NON_SECRET_KEYS, nonSecretStore} from '../src/storage/kv';

const WS_A = '00000000-0000-0000-0000-000000000001';
const WS_B = '00000000-0000-0000-0000-000000000002';

function Probe() {
  const {themeId, signal, background, followingWorkspaceDefault} = useTheme();
  return (
    <View>
      <Text testID="probe-theme">{themeId}</Text>
      <Text testID="probe-signal">{signal && 'preset' in signal ? signal.preset : 'none'}</Text>
      <Text testID="probe-bg">
        {background.kind === 'solid' || background.kind === 'preset'
          ? `${background.kind}:${background.id}`
          : background.kind}
      </Text>
      <Text testID="probe-following">{followingWorkspaceDefault ? 'yes' : 'no'}</Text>
    </View>
  );
}

beforeEach(() => {
  const store = nonSecretStore();
  store.remove(NON_SECRET_KEYS.appearance);
  store.remove(NON_SECRET_KEYS.background);
  store.remove(NON_SECRET_KEYS.themeChoice);
  __resetBackgroundStoreForTests();
  resetMobileWorkspaceDefaultAppearanceForTest();
});

afterEach(() => {
  resetMobileWorkspaceDefaultAppearanceForTest();
});

describe('폰 워크스페이스 기본 모양(#7478)', () => {
  it('세 경우(둘 다 없음 · 공간 값만 있음 · 내 값 있음)를 가르고 따르는 동안 MMKV 쓰기는 0회다', async () => {
    const store = nonSecretStore();
    const setSpy = jest.spyOn(store, 'set');

    const screen = render(
      <ThemeProvider>
        <MobileLocaleProvider>
          <Probe />
          <ThemeControl />
        </MobileLocaleProvider>
      </ThemeProvider>,
    );

    // 1) 둘 다 없음 → 앱 기본, 안내 줄 없음, 편집 단추 0개
    expect((await screen.findByTestId('probe-theme')).props.children).toBe('dawnsky');
    expect(screen.getByTestId('probe-following').props.children).toBe('no');
    expect(screen.queryByTestId('workspace-default-following-notice')).toBeNull();
    expect(screen.queryByTestId('workspace-default-appearance-save')).toBeNull();

    // 2) 공간 값만 있음 → 공간 기본 적용, 안내 줄 표시 + 낭독/큰 글자 속성, MMKV 쓰기 0회
    act(() => {
      setMobileWorkspaceDefaultAppearance(WS_A, {
        theme: 'graphite',
        accent: 'seongun',
        wallpaper: 'slate',
      });
    });
    expect(screen.getByTestId('probe-theme').props.children).toBe('graphite');
    expect(screen.getByTestId('probe-signal').props.children).toBe('seongun');
    expect(screen.getByTestId('probe-bg').props.children).toBe('solid:slate');
    expect(screen.getByTestId('probe-following').props.children).toBe('yes');

    const notice = screen.getByTestId('workspace-default-following-notice');
    expect(notice.props.accessibilityRole).toBe('text');
    expect(notice.props.accessibilityLabel).toBe('워크스페이스 기본 모양을 쓰고 있어요');
    const noticeText = screen.getByText('워크스페이스 기본 모양을 쓰고 있어요');
    expect(noticeText.props.maxFontSizeMultiplier).toBeUndefined();
    expect(noticeText.props.numberOfLines).toBeUndefined();
    expect(noticeText.props.lineBreakStrategyIOS).toBe('hangul-word');

    // 따르는 동안 개인 설정 쓰기 0회
    const appearanceWrites = setSpy.mock.calls.filter(
      ([k]) => k === NON_SECRET_KEYS.appearance || k === NON_SECRET_KEYS.background,
    );
    expect(appearanceWrites).toHaveLength(0);

    // 3) 공간 전환(기본 없는 WS_B) → 이전 기본이 남지 않음
    act(() => {
      setMobileWorkspaceDefaultAppearance(WS_B, undefined);
    });
    expect(screen.getByTestId('probe-theme').props.children).toBe('dawnsky');
    expect(screen.getByTestId('probe-following').props.children).toBe('no');
    expect(screen.queryByTestId('workspace-default-following-notice')).toBeNull();

    setSpy.mockRestore();
  });

  it('직접 고른 기기는 관리자가 공간 기본을 바꾸거나 지워도 변경이 0건이다', async () => {
    let pickTheme: ((id: 'noeul') => void) | null = null;
    function Picker() {
      const {setTheme} = useTheme();
      pickTheme = () => setTheme('noeul');
      return null;
    }

    const screen = render(
      <ThemeProvider>
        <MobileLocaleProvider>
          <Picker />
          <Probe />
        </MobileLocaleProvider>
      </ThemeProvider>,
    );

    await screen.findByTestId('probe-theme');
    act(() => {
      pickTheme?.('noeul');
    });
    expect(screen.getByTestId('probe-theme').props.children).toBe('noeul');

    act(() => {
      setMobileWorkspaceDefaultAppearance(WS_A, {theme: 'graphite', accent: 'hongyeom'});
    });
    expect(screen.getByTestId('probe-theme').props.children).toBe('noeul');
    expect(screen.getByTestId('probe-signal').props.children).toBe('none');
    expect(screen.getByTestId('probe-following').props.children).toBe('no');
  });

  it('로그인 전 BrandAppearance 화면은 공간 기본과 무관하고, 모르는 테마 id는 해당 칸만 앱 기본으로 돌아간다', async () => {
    act(() => {
      setMobileWorkspaceDefaultAppearance(WS_A, {
        theme: 'catalog:unknown-xyz',
        accent: 'gamram',
      });
    });

    const screen = render(
      <ThemeProvider>
        <MobileLocaleProvider>
          <Probe />
          <ThemeControl />
          <BrandAppearance>
            <View testID="brand-wrap">
              <BrandProbe />
            </View>
          </BrandAppearance>
        </MobileLocaleProvider>
      </ThemeProvider>,
    );

    // 모르는 테마 id → 테마만 dawnsky, accent는 gamram
    expect((await screen.findByTestId('probe-theme')).props.children).toBe('dawnsky');
    expect(screen.getByTestId('probe-signal').props.children).toBe('gamram');
    expect(screen.getByTestId('workspace-default-following-notice')).toBeTruthy();

    // BrandAppearance 안은 앱 기본 고정
    expect(screen.getByTestId('brand-theme').props.children).toBe('dawnsky');
    expect(screen.getByTestId('brand-signal').props.children).toBe('none');
    expect(screen.getByTestId('brand-following').props.children).toBe('no');
  });
});

function BrandProbe() {
  const {themeId, signal, followingWorkspaceDefault} = useTheme();
  return (
    <View>
      <Text testID="brand-theme">{themeId}</Text>
      <Text testID="brand-signal">{signal && 'preset' in signal ? signal.preset : 'none'}</Text>
      <Text testID="brand-following">{followingWorkspaceDefault ? 'yes' : 'no'}</Text>
    </View>
  );
}
