import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {AccessibilityInfo, Appearance, useColorScheme} from 'react-native';
import {
  DEFAULT_APPEARANCE,
  changeAppearance,
  hasChosenAppearance,
  readMobileAppearance,
  serializeAppearance,
  type AppearanceV2,
  type BubbleChoice,
  type SignalChoice,
} from '@momo/core/design/appearance';
import {
  resolveWorkspaceDefaultForMobile,
  workspaceDefaultAppearanceEqual,
  type WorkspaceDefaultAppearance,
} from '@momo/core/design/workspaceDefaultAppearance';
import {
  DEFAULT_BUTTON_SHAPE,
  normalizeButtonShape,
  type ButtonShape,
} from '@momo/core/design/buttonShape';
import {sanitizePhoneBubbleChoice} from '@momo/core/design/bubble';
import {normalizeHex, parseHex} from '@momo/core/design/color';
import {resolveAppearance, signalKey, type SignalState} from './appearanceState';
import {useBackgroundA11yFlags} from './background/accessibility';
import {
  effectiveBackground,
  NO_BACKGROUND,
  type BackgroundChoice,
  type BackgroundFallback,
} from '@momo/core/design/mobileBackground';
import {getBackground, setBackground, subscribeBackground} from './background/store';
import {DEFAULT_THEME_ID, THEME_IDS} from './ds2Tokens';
import {lightPalette, darkPalette, type Palette} from './tokens';
import {NON_SECRET_KEYS, nonSecretStore} from '../storage/kv';

import {themeLabel, schemeForThemePick, pickNotice} from '@momo/core/design/themeGallery';
import {effectiveScheme, modesOf, themeMoveForScheme, moveNotice, type ThemeRef} from '@momo/core/design/themeResolve';
import {phoneThemeRef, phoneThemeMode} from './themeCatalog';

type MobileAppearance = AppearanceV2<ThemeRef>;

// =============================================================================
// 스킴을 고르는 곳 (U2 · `docs/planning/2026-08-05-uxui-elevation-points.md` §1).
//
// 이 파일이 생기기 전 폰의 색은 **모듈이 평가될 때 한 번** 정해졌다. 화면마다
// 파일 맨 아래에 스타일시트 상수가 하나 있었고(`StyleSheet.create` 를 즉시 부르는
// `const styles`), 그 상수는 import 되는 순간 굳는다. 팔레트를 두 벌 두는 것만으로는
// 아무 일도 일어나지 않는다 — 굳은 스타일시트는 두 번째 팔레트를 영영 보지 못한다.
//
// 그래서 이 배치가 먼저 한 일은 색을 고르는 것이 아니라 **고를 수 있게 만드는 것**
// 이다. 30 개 파일의 스타일시트가 전부 팔레트를 받는 함수가 되고(`buildStyles`),
// 컴포넌트는 그 함수를 `useStyles` 에 건넨다.
//
// ## 왜 훅이어야 하나 — 프록시로는 안 되는 이유
//
// 「`styles` 를 프록시로 만들어 읽을 때마다 지금 스킴을 보게 하면 파일을 안 고쳐도
// 되지 않나」가 첫 후보였다. 안 된다. 프록시는 **읽기**를 바꿀 뿐 리액트에게
// 「이 컴포넌트가 스킴에 의존한다」고 말하지 못한다. 이 앱의 타임라인 행은
// `React.memo` 로 감싸여 있고(`__tests__/messageRowMemo.test.tsx` 가 그것을 지킨다),
// props 가 그대로면 부모가 다시 그려도 다시 그려지지 않는다. 스킴을 바꾸면 화면
// 절반은 새 색, 나머지 절반은 옛 색이 된다.
//
// 훅은 **컨텍스트 구독**이라 memo 를 통과한다. 색을 읽는 컴포넌트가 색의 변화를
// 구독한다 — 숨길 것이 없는 대신, 색을 읽는 자리마다 한 줄이 든다. 그 한 줄이
// 이 배치가 30 개 파일을 만진 이유다.
//
// ## 구독은 앱 전체에 **하나**다
//
// 두 번째 함정은 성능이 아니라 성능처럼 생긴 정확성이다. 색을 읽는 자리마다
// `useColorScheme()` 을 부르면 그 자리마다 `Appearance` 구독이 하나씩 생긴다.
// 타임라인 행 200 개에 행마다 컴포넌트 서넛이면 600 개이고, 가상화 목록은 스크롤
// 하는 동안 그것을 계속 붙였다 뗐다 한다 — RN 의 `EventEmitter` 는 제거가 O(n) 이라
// 그 비용이 스크롤 프레임 안에 앉는다.
//
// 그래서 시스템을 **구독하는 것은 프로바이더 하나뿐**이고, 나머지는 컨텍스트만
// 읽는다. 컨텍스트 읽기는 구독이 아니라 트리 조회이고, 값이 바뀌면 리액트가 알아서
// 소비자를 다시 그린다(그리고 그것이 memo 를 통과하는 이유이기도 하다).
//
// ## `useStyles` 가 매 렌더 `StyleSheet.create` 를 부르지 않는다
//
// 캐시는 컴포넌트가 아니라 **팩토리에** 붙는다: `buildStyles` 는 모듈 상수라 앱
// 수명 동안 하나이고, 팔레트는 (테마 × 모드 × 신호) 조합당 하나다
// (`appearanceState.ts` 가 같은 조합에 같은 객체를 돌려준다). 그래서 한 화면에 행이
// 200 개 서 있어도 스타일시트는 (팩토리 × 팔레트) 당 한 번만 만들어진다 — `useMemo` 로 했다면 행마다
// 한 벌씩 200 벌이 생겼을 자리다. 순수 계산이고 결과가 불변이라 렌더 중에 읽어도
// 찢어지지 않는다.
//
// ## 스킴 말고 테마와 신호도 같은 길로 간다 (#2719)
//
// 팔레트가 둘에서 (3 테마 × 2 모드 × 신호 5종)으로 늘어도 소비자는 바뀌지 않는다.
// `useStyles` 의 캐시 키가 스킴 문자열에서 **팔레트 객체**로 바뀌었을 뿐이고, 컨텍스트
// 값이 바뀌면 memo 를 통과해 모든 소비자가 다시 그려지는 성질은 그대로다. 저장은 core
// 의 외양 레코드(`momo.mobile.appearance.v1`)이고 옛 스킴 키는 읽기만 한다.
//
// ## 기본은 라이트다 (#4526 · ADR-0189 증보 5 · owner 2026-10-25)
//
// 처음에는 기본이 시스템이었다. 그래서 iOS 가 다크 모드인 기기에서는 앱이 처음부터 다크로
// 떴다. 폰의 기본은 이제 **라이트**이고 고르는 순서는 라이트·시스템·다크다. 바뀌는 사람은
// **한 번도 고른 적 없는 폰**뿐이다 — 저장된 선택은 그대로다(`readStoredAppearance`). 프로바이더
// 밖(`DETACHED`)의 기본도 라이트다. 웹·데스크탑은 이번 범위가 아니라 기본이 시스템인 채다
// (core `DEFAULT_APPEARANCE` 를 고치지 않고 폰의 기본만 여기서 따로 둔다).
//
// **OS 가 먼저 그리는 면도 같은 말을 해야 한다** (owner·planner 2026-10-26). 앱이 칠하는 면은 위의 스킴이
// 정하지만, OS 가 칠하는 면은 알려 주지 않으면 기기 외양을 따른다.
//   - 런치 화면·그 뒤 JS 첫 프레임까지의 루트 뷰: `LaunchBackground` 는 **라이트 한 색**이다(다크 변형 없음).
//     기기가 다크여도 라이트로 뜬다. 다크를 고른 폰은 JS 첫 프레임에서 다크로 바뀌는 한 걸음을 진다(수용).
//     `projectShape.test.ts` 의 #2668 묶음이 지킨다.
//   - 키보드: `useKeyboardAppearance()` 가 풀린 스킴을 돌려주고 모든 `<TextInput>` 이 든다.
// =============================================================================

/** 실제로 화면에 서는 두 스킴. `null`(모름)은 여기까지 오지 않는다. */
export type ColorScheme = 'light' | 'dark';

/**
 * 사람이 고르는 세 값. 값 이름(system/light/dark)은 웹 설정의 「테마」와 같다. **기본값과
 * 고르는 순서는 폰이 다르다**: 폰은 라이트·시스템·다크 순이고 기본이 라이트다(ADR-0189
 * 증보 5). 웹·데스크탑은 기본이 시스템이고 이번에 바뀌지 않았다.
 */
export type ThemeChoice = 'system' | 'light' | 'dark';

/** 폰의 기본. 한 번도 고른 적 없는 폰과 프로바이더 밖이 이 값이다. */
export const DEFAULT_THEME_CHOICE: ThemeChoice = 'light';

/** 고르는 곳의 순서. 기본(라이트)이 첫 줄이다. */
export const THEME_CHOICES: readonly ThemeChoice[] = ['light', 'system', 'dark'];

/** 고른 값을 실제 스킴으로 푼다. `system` 만 기기가 지금 말하는 것을 따른다. */
function resolveChoice(choice: ThemeChoice, system: ColorScheme): ColorScheme {
  return choice === 'system' ? system : choice;
}

const THEME_LABELS_KO: Readonly<Record<ThemeChoice, string>> = {
  system: '시스템',
  light: '라이트',
  dark: '다크',
};

export function themeChoiceLabel(choice: ThemeChoice): string {
  return THEME_LABELS_KO[choice];
}

/** 테마(새벽하늘·흑연·노을띠) 이름. 고르는 값 `ThemeChoice` 와 다른 축이다. */
export function themeIdLabel(id: ThemeRef): string {
  return themeLabel(id);
}

export {THEME_IDS};

/** 설정 「테마」 줄의 값 — 「새벽하늘 · 라이트」. */
export function themeSummary(id: ThemeRef, choice: ThemeChoice): string {
  return `${themeIdLabel(id)} · ${themeChoiceLabel(choice)}`;
}

/** 기본 테마·기본 신호의 팔레트. 프로바이더 밖과 하네스의 기본. */
export function paletteFor(scheme: ColorScheme): Palette {
  return scheme === 'light' ? lightPalette : darkPalette;
}

/**
 * 폰의 기본 외양. core 의 기본(`DEFAULT_APPEARANCE` — 웹·데스크탑의 것이고 스킴이 시스템이다)에서
 * **스킴만** 폰의 기본으로 바꾼 것이다. 테마·신호·밀도는 core 기본 그대로다.
 */
export const MOBILE_DEFAULT_APPEARANCE: MobileAppearance = {
  ...DEFAULT_APPEARANCE,
  scheme: DEFAULT_THEME_CHOICE,
  marks: null,
};

/** 첫 페인트 전에 저장을 읽는다. 전체 초기화한 폰과 처음 쓰는 폰은 라이트로 시작한다. */
function readStoredAppearance(): MobileAppearance {
  try {
    const store = nonSecretStore();
    const current = store.getString(NON_SECRET_KEYS.appearance);
    const legacyScheme = store.getString(NON_SECRET_KEYS.themeChoice);
    const stored = readMobileAppearance({current, legacyScheme});
    if (!hasChosenAppearance(stored)) return MOBILE_DEFAULT_APPEARANCE;
    return {...stored, scheme: schemeForThemePick(stored.scheme, stored.theme).scheme};
  } catch {
    // 네이티브 모듈이 없는 환경(단위 테스트, 하네스의 일부)에서 색이 아예 안
    // 나오는 것보다 기본을 따르는 편이 낫다. 읽을 저장소가 없다는 것도 「안 고름」이다.
    return MOBILE_DEFAULT_APPEARANCE;
  }
}

function writeStoredAppearance(next: MobileAppearance): void {
  try {
    nonSecretStore().set(NON_SECRET_KEYS.appearance, serializeAppearance(next));
  } catch {
    // 고른 것이 이번 실행에는 적용되고 다음 실행에는 잊힌다. 색 하나 때문에
    // 앱이 죽는 것보다 낫다.
  }
}

/** 이 기기에 저장된 단추 모양. 없거나 셋 밖의 값이면 알약이다(ADR-0186 증보 v10 C10-16). */
function readStoredButtonShape(): ButtonShape {
  try {
    return normalizeButtonShape(nonSecretStore().getString(NON_SECRET_KEYS.buttonShape));
  } catch {
    return DEFAULT_BUTTON_SHAPE;
  }
}

function writeStoredButtonShape(next: ButtonShape): void {
  try {
    nonSecretStore().set(NON_SECRET_KEYS.buttonShape, next);
  } catch {
    // 저장소가 막혀도 이번 실행에는 적용된다.
  }
}

function clearStoredButtonShape(): void {
  try {
    nonSecretStore().remove(NON_SECRET_KEYS.buttonShape);
  } catch {
    // 저장소가 막혀도 이번 실행에는 알약으로 돌아간다.
  }
}

/** 커스텀 hex 를 저장 모양(`#RRGGBB` 대문자)으로. 형식이 틀리면 `null`. */
export function normalizeCustomHex(raw: string): string | null {
  const trimmed = raw.trim();
  const withHash = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  if (!parseHex(withHash)) return null;
  return normalizeHex(withHash).toUpperCase();
}

interface ThemeValue {
  choice: ThemeChoice;
  scheme: ColorScheme;
  /**
   * 시스템이 **지금** 말하는 것. `scheme` 과 다른 값이다.
   *
   * `scheme` 은 이미 풀린 답이라 사람이 다크를 고르면 시스템이 무엇이든 `dark` 다.
   * 그래서 「시스템은 지금 무엇인가」를 `scheme` 으로 답하면 고정된 동안 **거짓
   * 진술**이 된다 — 라이트인 기기에서 다크를 고른 사람이 「시스템은 다크입니다」를
   * 듣는다(U2 리뷰 H-1: 「시스템」 칸의 VoiceOver 힌트가 정확히 그것이었다).
   *
   * 두 값이 갈라지는 자리는 하나뿐이지만(그 힌트), 갈라진다는 사실 자체는 컨텍스트가
   * 져야 한다. 소비자가 `Appearance.getColorScheme()` 을 직접 물으면 그 답은 구독
   * 없이 읽은 값이라 시스템이 바뀌어도 갱신되지 않고, 구독을 달면 「구독은 앱 전체에
   * 하나」(파일 머리 주석)가 깨진다. 이미 구독하고 있는 프로바이더가 답하는 것이
   * 두 규율을 다 지키는 유일한 길이다.
   */
  systemScheme: ColorScheme;
  setChoice: (choice: ThemeChoice) => void;
  /** 지금 화면에 서 있는 팔레트(테마 × 모드 × 신호가 풀린 결과). */
  palette: Palette;
  /** 고른 테마(새벽하늘·흑연·노을띠). 스킴과 다른 축이다. */
  themeId: ThemeRef;
  setTheme: (id: ThemeRef) => void;
  restoreTheme: (theme: ThemeRef, scheme: ThemeChoice) => void;
  /** 사람이 고른 신호(저장된 그대로). 지금 모드에서 풀린 결과는 `signalState`. */
  signal: SignalChoice;
  /** 지금 테마 × 모드에서 신호가 어떻게 풀렸는가 — 보정됐는지, 거절됐는지. */
  signalState: SignalState;
  setSignal: (signal: SignalChoice) => void;
  /** 사람이 고른 배경(저장된 그대로). 실제로 깔리는지는 `backgroundActive`. */
  background: BackgroundChoice;
  setBackground: (choice: BackgroundChoice) => void;
  /** 지금 배경이 실제로 깔려 있는가. 접근성 설정이 켜져 있으면 고른 것이 있어도 `false`. */
  backgroundActive: boolean;
  /** 고른 배경을 시스템 설정이 끄고 있다면 그 이유. */
  backgroundFallback: BackgroundFallback | null;
  /**
   * 말풍선 개인 덮어쓰기(#4383, 저장된 그대로). 없으면 기본(말풍선·테마 색). 그리는 쪽(`bubbleFor`)이
   * 대비를 판정하고, 줄 보기는 `{layout: 'row'}` 다. 설정 화면·에이전트 명령은 #4307.
   */
  bubble: BubbleChoice | undefined;
  /** `undefined` 면 덮어쓰기를 모두 지운다(기본으로 복귀). */
  setBubble: (next: BubbleChoice | undefined) => void;
  /** 직접 고르지 않은 기기가 현재 워크스페이스 기본 모양을 따르는 중인가(ADR-0174 W3, #7478). */
  followingWorkspaceDefault: boolean;
  /** 단추 모양(#7703, 이 기기 별도 키). 기본은 알약(`pill`). */
  buttonShape: ButtonShape;
  setButtonShape: (next: unknown) => void;
  /** 저장된 단추 모양 키를 지우고 알약으로 되돌린다. */
  resetButtonShape: () => void;
}

// ---- 워크스페이스 기본 모양(메모리 전용, 개인 설정 저장소에 절대 쓰지 않는다) ----
let mobileWorkspaceDefault: {
  workspaceId: string;
  value: WorkspaceDefaultAppearance;
} | null = null;
const workspaceDefaultListeners = new Set<() => void>();

function subscribeMobileWorkspaceDefault(listener: () => void): () => void {
  workspaceDefaultListeners.add(listener);
  return () => {
    workspaceDefaultListeners.delete(listener);
  };
}

function getMobileWorkspaceDefault() {
  return mobileWorkspaceDefault;
}

/**
 * 로그인된 워크스페이스의 기본 모양을 프로바이더에 전달한다(ADR-0174 증보 W, #7478).
 * 개인 설정 저장소(MMKV)에는 쓰지 않으며, 로그아웃 · 공간 전환 시 즉시 비운다.
 */
export function setMobileWorkspaceDefaultAppearance(
  workspaceId: string | null,
  value: WorkspaceDefaultAppearance | undefined,
): void {
  const next = workspaceId && value ? {workspaceId, value} : null;
  if (
    mobileWorkspaceDefault?.workspaceId === next?.workspaceId &&
    workspaceDefaultAppearanceEqual(mobileWorkspaceDefault?.value, next?.value)
  ) {
    return;
  }
  mobileWorkspaceDefault = next;
  for (const listener of workspaceDefaultListeners) listener();
}

export function resetMobileWorkspaceDefaultAppearanceForTest(): void {
  if (mobileWorkspaceDefault === null) return;
  mobileWorkspaceDefault = null;
  for (const listener of workspaceDefaultListeners) listener();
}

/** 시스템이 지금 말하는 것. 모름(`null`)이면 이 앱이 처음부터 입고 있던 다크다. */
function systemScheme(): ColorScheme {
  return Appearance.getColorScheme() === 'light' ? 'light' : 'dark';
}

/**
 * 프로바이더 **밖**에서 그려질 때의 값.
 *
 * 그런 자리는 앱에 없다(`App.tsx` 가 가장 바깥에 세운다) — 단위 테스트와 측정
 * 하네스뿐이다. 거기도 **폰의 기본**(`DEFAULT_THEME_CHOICE`, 라이트)을 입는다: 아무도
 * 고르지 않은 자리에서 기기의 시스템 스킴이 새어 들어오면 「기본은 라이트」가 화면마다
 * 다른 말이 된다(#4526). 예전에는 기본이 시스템이라 여기도 시스템을 따랐고, 그 시절에
 * 쓰인 다크 낱값 단정은 `__tests__/fixtures/darkWorld.tsx` 가 다크를 못 박아 받는다.
 *
 * 값을 게터로 두는 이유는 **구독하지 않고도 지금 값을 답하기 위해서**다. 이 자리에는 다시
 * 그려 줄 프로바이더가 없으므로 구독해 봐야 알릴 곳이 없고, 그 대신 읽을 때마다 최신을
 * 답한다. 기본이 고정 스킴이면 `systemScheme()` 은 해답에 쓰이지 않는다.
 */
const DETACHED: ThemeValue = {
  choice: DEFAULT_THEME_CHOICE,
  get scheme(): ColorScheme {
    return resolveChoice(DEFAULT_THEME_CHOICE, systemScheme());
  },
  // 시스템이 **지금 말하는 것**은 기본과 상관없는 기기의 사실이다 — 프로바이더 안과 같게
  // 계속 기기에게 묻는다. (`ThemeControl` 의 「지금 이 기기의 시스템은 …」 문장이 읽는 값.)
  get systemScheme(): ColorScheme {
    return systemScheme();
  },
  setChoice: () => {},
  get palette(): Palette {
    return paletteFor(resolveChoice(DEFAULT_THEME_CHOICE, systemScheme()));
  },
  themeId: DEFAULT_THEME_ID,
  setTheme: () => {},
  restoreTheme: () => {},
  signal: null,
  signalState: {kind: 'default'},
  setSignal: () => {},
  background: NO_BACKGROUND,
  setBackground: () => {},
  backgroundActive: false,
  backgroundFallback: null,
  bubble: undefined,
  setBubble: () => {},
  followingWorkspaceDefault: false,
  buttonShape: DEFAULT_BUTTON_SHAPE,
  setButtonShape: () => {},
  resetButtonShape: () => {},
};

const ThemeContext = createContext<ThemeValue>(DETACHED);

/** 지금 팔레트. 구독이 아니라 **컨텍스트 조회**다 (파일 머리 주석). */
function useResolvedPalette(): Palette {
  return useContext(ThemeContext).palette;
}

/** 지금 스킴의 팔레트. 스타일시트 밖에서 색 하나가 필요할 때(예: 아이콘 tint). */
export function usePalette(): Palette {
  return useResolvedPalette();
}

/**
 * 이 아래에서는 줄 보기(`layout: 'row'`)를 골랐어도 말풍선으로 선다 (#8126). 흐린 바탕 위의 층에 맨 글을 세우면 뒤의 글과 섞여 읽히지 않는다.
 * 색과 모서리는 고른 그대로다.
 */
export function BubblesOnly({children}: {children: React.ReactNode}): React.JSX.Element {
  const theme = useTheme();
  const value = useMemo<ThemeValue>(
    () => (theme.bubble?.layout === 'row' ? {...theme, bubble: {...theme.bubble, layout: undefined}} : theme),
    [theme],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/** 말풍선 개인 덮어쓰기(#4383). 말풍선을 그리는 자리가 읽는다. 프로바이더 밖이면 `undefined`(기본). */
export function useBubbleChoice(): BubbleChoice | undefined {
  return useContext(ThemeContext).bubble;
}

/** 단추 모양(#7703). 공용 단추 넷과 보내기 단추가 읽는다. 프로바이더 밖이면 알약(`pill`). */
export function useButtonShape(): ButtonShape {
  return useContext(ThemeContext).buttonShape;
}

/**
 * OS 가 그리는 키보드의 모양(`TextInput.keyboardAppearance`). **앱이 지금 서 있는 스킴**을 따른다
 * (#4526 · planner 2026-10-26).
 *
 * 키보드는 앱이 아니라 OS 가 그리고, 알려 주지 않으면 **기기 외양**을 따른다. 폰의 기본이 라이트가 된
 * 뒤로(ADR-0189 증보 5) 아무것도 안 고른 다크 기기는 라이트 앱 위로 다크 키보드를 올렸다. 앱이 입히는
 * 면은 앱의 스킴이 정하고, OS 가 입히는 이 면은 이 값이 맞춘다.
 *
 * 값은 고른 것(`choice`)이 아니라 **풀린 스킴**(`scheme`)이다 — 「시스템」을 고른 폰은 기기를 따라
 * 풀리고, 다크를 고른 폰은 기기가 라이트여도 다크다. 이미 떠 있는 키보드가 즉시 바뀌는지는 OS 몫이다
 * (다음에 올라올 때 맞는다).
 *
 * 앱의 입력창(`<TextInput>`)은 **하나도 빠짐없이** 이 값을 든다. 하나라도 빠지면 그 입력창만 기기 외양을
 * 따른다. 그 전수는 `__tests__/theme.test.tsx`(keyboardAppearance 묶음) 가 구문 트리로 훑어 지킨다. 훑는 것은
 * `src/**` 의 `.tsx` 에 있는 JSX 태그(`<…TextInput>`)다 — 별칭 import(`TextInput as Field`)·
 * `createElement(TextInput)`·애니메이션 래퍼처럼 JSX 가 아닌 모양과 `measure/` 하네스는 안 본다(지금 앱에는 없다).
 */
export function useKeyboardAppearance(): ColorScheme {
  return useContext(ThemeContext).scheme;
}

/**
 * 「테마」 컨트롤이 읽고 쓰는 것. 프로바이더 없이 부르면 고를 수 없다는 사실을
 * 그대로 답한다(`DETACHED`) — 던지지 않는 이유는 이 훅을 쓰는 화면이 프로바이더
 * 없이 렌더되는 테스트에서도 자기 나머지 부분을 검사할 수 있어야 하기 때문이다.
 */
export function useTheme(): ThemeValue {
  return useContext(ThemeContext);
}

/**
 * 팩토리 × 팔레트 캐시. 키가 팩토리·팔레트 객체 자신이라 둘 중 하나가 사라지면 함께
 * 회수된다. 팔레트는 조합당 하나(`resolveAppearance`)라 키 공간이 유한하다.
 */
const built = new WeakMap<object, WeakMap<Palette, unknown>>();

/**
 * 지금 팔레트의 스타일시트.
 *
 * 호출부는 언제나 `const styles = useStyles(buildStyles);` 한 줄이고, 그 아래는
 * 팔레트가 한 벌이던 때와 **글자 하나 다르지 않다** — `buildStyles` 의 인자
 * 이름이 `color` 라서, 스타일시트 본문은 옮겨 오기 전 그대로다. 이 배치의 진단이
 * 「전면 개조」로 커지지 않은 이유가 그 이름 하나다.
 */
export function useStyles<T>(build: (color: Palette) => T): T {
  const palette = useResolvedPalette();
  let byPalette = built.get(build as object);
  if (byPalette === undefined) {
    byPalette = new WeakMap();
    built.set(build as object, byPalette);
  }
  let made = byPalette.get(palette);
  if (made === undefined) {
    made = build(palette);
    byPalette.set(palette, made);
  }
  return made as T;
}

/**
 * 앱 하나에 하나. `App.tsx` 의 가장 바깥에 선다 — 부팅 화면도 색을 쓰기 때문이다.
 */
export function ThemeProvider({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  // 초기값을 lazy initializer 로 읽는다: MMKV 읽기는 싸지만 매 렌더 할 일은
  // 아니고, 무엇보다 **첫 렌더에 이미 답이 있어야** 한다.
  const [appearance, setAppearance] = useState<MobileAppearance>(readStoredAppearance);
  const [buttonShape, setButtonShapeState] = useState<ButtonShape>(readStoredButtonShape);
  // 앱 전체에서 시스템을 구독하는 **유일한** 자리다 (파일 머리 주석).
  const system = useColorScheme();
  // 배경은 React 밖의 저장소가 들고(로그아웃이 그곳을 부른다) 프로바이더는 구독만 한다.
  const background = useSyncExternalStore(subscribeBackground, getBackground, getBackground);
  const wsDefault = useSyncExternalStore(
    subscribeMobileWorkspaceDefault,
    getMobileWorkspaceDefault,
    getMobileWorkspaceDefault,
  );
  const {reduceTransparency, increaseContrast} = useBackgroundA11yFlags();

  const resolvedDefault = useMemo(
    () => resolveWorkspaceDefaultForMobile(appearance, background, wsDefault?.value),
    [appearance, background, wsDefault],
  );
  const effectiveAppearance = resolvedDefault.appearance;
  const effectiveBackgroundChoice = resolvedDefault.background;
  const followingWorkspaceDefault = resolvedDefault.following;

  // 최신 값은 ref 에도 둔다: 한 틱에 두 번 고르면(테마, 이어서 신호) 두 번째가 첫째를
  // 덮어쓰지 않아야 하고, 저장은 상태 갱신 함수 안이 아니라 밖에서 한다.
  const latest = useRef(appearance);
  const latestResolved = useRef(resolvedDefault);
  latestResolved.current = resolvedDefault;
  const update = useCallback((patch: Partial<Omit<MobileAppearance, 'v' | 'marks'>>) => {
    const basePatch: Partial<Omit<MobileAppearance, 'v' | 'marks'>> =
      !hasChosenAppearance(latest.current) && latestResolved.current.following
        ? {
            theme: latestResolved.current.appearance.theme,
            signal: latestResolved.current.appearance.signal,
          }
        : {};
    const next = changeAppearance(latest.current, {...basePatch, ...patch}, 'self', Date.now());
    latest.current = next;
    setAppearance(next);
    writeStoredAppearance(next);
  }, []);
  const setChoice = useCallback((next: ThemeChoice) => {
    const currentTheme = latestResolved.current.appearance.theme;
    const move = themeMoveForScheme(currentTheme, next);
    update({scheme: next, ...(move ? {theme: move.to} : {})});
    if (move) AccessibilityInfo.announceForAccessibility?.(moveNotice(move));
  }, [update]);
  const setTheme = useCallback((id: ThemeRef) => {
    const theme = phoneThemeRef(id);
    const picked = schemeForThemePick(latest.current.scheme, theme);
    update({theme, scheme: picked.scheme});
    if (picked.adjusted) AccessibilityInfo.announceForAccessibility?.(pickNotice(picked.adjusted));
  }, [update]);
  const restoreTheme = useCallback((theme: ThemeRef, scheme: ThemeChoice) => update({theme, scheme}), [update]);
  const setSignal = useCallback((next: SignalChoice) => update({signal: next}), [update]);

  const setBubble = useCallback(
    (next: BubbleChoice | undefined) => update({bubble: sanitizePhoneBubbleChoice(next)}),
    [update],
  );

  const setButtonShape = useCallback((next: unknown) => {
    const shape = normalizeButtonShape(next);
    setButtonShapeState(shape);
    writeStoredButtonShape(shape);
  }, []);

  const resetButtonShape = useCallback(() => {
    setButtonShapeState(DEFAULT_BUTTON_SHAPE);
    clearStoredButtonShape();
  }, []);

  const signalId = signalKey(effectiveAppearance.signal);
  // 값이 바뀔 때만 컨텍스트를 다시 만든다 — 저장 정규화가 같은 내용에 같은 문자열을 준다.
  const bubbleKey = JSON.stringify(effectiveAppearance.bubble ?? null);
  const value = useMemo<ThemeValue>(() => {
    // 시스템의 답을 **먼저** 이름 붙인다. 이 값은 고른 것과 무관하게 참이고,
    // `scheme` 은 그것을 고른 것으로 덮은 결과다 — 두 문장이 한 줄에 접혀 있었을 때
    // 「시스템은 지금 무엇인가」에 답할 것이 `scheme` 밖에 없었다.
    const fromSystem: ColorScheme = system === 'light' ? 'light' : 'dark';
    const choice = effectiveAppearance.scheme;
    const scheme = effectiveScheme(choice, modesOf(effectiveAppearance.theme)) ?? fromSystem;
    const shown = effectiveBackground(effectiveBackgroundChoice, reduceTransparency, increaseContrast);
    const resolved = resolveAppearance(effectiveAppearance.theme, scheme, effectiveAppearance.signal, shown.active);
    return {
      choice,
      scheme,
      systemScheme: fromSystem,
      setChoice,
      palette: resolved.palette,
      themeId: effectiveAppearance.theme,
      setTheme,
      restoreTheme,
      signal: effectiveAppearance.signal,
      signalState: resolved.signal,
      setSignal,
      background: effectiveBackgroundChoice,
      setBackground,
      backgroundActive: resolved.palette.backdrop === 'image',
      backgroundFallback: shown.active && resolved.palette.backdrop !== 'image' ? 'theme-contrast' : shown.fallback,
      bubble: effectiveAppearance.bubble,
      setBubble,
      followingWorkspaceDefault,
      buttonShape,
      setButtonShape,
      resetButtonShape,
    };
    // `signalId` 를 의존으로 쓰는 것은 객체 동일성이 아니라 값이 바뀔 때만 다시 풀기
    // 위해서다. `effectiveAppearance.signal` 의 내용은 그 키가 대신한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    effectiveAppearance.scheme,
    effectiveAppearance.theme,
    signalId,
    system,
    effectiveBackgroundChoice,
    reduceTransparency,
    increaseContrast,
    setChoice,
    setTheme,
    restoreTheme,
    setSignal,
    bubbleKey,
    setBubble,
    followingWorkspaceDefault,
    buttonShape,
    setButtonShape,
    resetButtonShape,
  ]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/**
 * 스킴(과 선택적으로 테마·신호) 하나를 고정해서 그 아래를 그린다. **하네스 전용**이다
 * (`measure/`).
 *
 * 라이트 판 캡처가 이것을 쓴다: 시뮬레이터의 시스템 스킴을 바꾸는 것은 캡처
 * 스크립트 밖의 상태를 만지는 일이고, 그러면 한 번 찍고 되돌리는 것을 잊은 다음
 * 런이 다른 색을 찍는다. 프로바이더로 고정하면 두 판이 **같은 실행 안에서** 나온다.
 * 테마·신호 인자가 없으면 기본(새벽하늘·기본 신호)이라 기존 캡처가 그대로다.
 */
export function FixedScheme({
  scheme,
  theme = DEFAULT_THEME_ID,
  signal = null,
  background = NO_BACKGROUND,
  bubble,
  buttonShape = DEFAULT_BUTTON_SHAPE,
  children,
}: {
  scheme: ColorScheme;
  theme?: ThemeRef;
  signal?: SignalChoice;
  /** 하네스가 배경이 깔린 모습을 찍는다. 접근성 설정은 여기서 꺼진 것으로 본다. */
  background?: BackgroundChoice;
  /** 하네스가 줄 보기·말풍선 덮어쓰기를 MMKV 없이 못 박아 찍는다(#4383). */
  bubble?: BubbleChoice;
  /** 하네스·시험이 단추 모양을 MMKV 없이 못 박아 찍는다(#7703). */
  buttonShape?: ButtonShape;
  children: React.ReactNode;
}): React.JSX.Element {
  // 시스템도 인자를 따른다. 하네스가 스킴을 못 박는 이유가 「같은 명령이 기기 상태에
  // 따라 다른 것을 내면 그 사진은 증거가 아니라 일화가 된다」이고, 시스템 스킴을 진짜
  // 기기에서 읽으면 그 일화가 **보조기술 문자열**로 되돌아온다 — 같은 캡처 명령이
  // 시뮬레이터 설정에 따라 다른 힌트를 담게 된다.
  const key = signalKey(signal);
  const bubbleKey = JSON.stringify(bubble ?? null);
  const value = useMemo<ThemeValue>(() => {
    const active = background.kind !== 'none';
    const effective = phoneThemeMode(theme, scheme);
    const resolved = resolveAppearance(theme, effective, signal, active);
    return {
      choice: effective,
      scheme: effective,
      systemScheme: scheme,
      setChoice: () => {},
      palette: resolved.palette,
      themeId: theme,
      setTheme: () => {},
      restoreTheme: () => {},
      signal,
      signalState: resolved.signal,
      setSignal: () => {},
      background,
      setBackground: () => {},
      backgroundActive: resolved.palette.backdrop === 'image',
      backgroundFallback: null,
      bubble,
      setBubble: () => {},
      followingWorkspaceDefault: false,
      buttonShape,
      setButtonShape: () => {},
      resetButtonShape: () => {},
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheme, theme, key, background, bubbleKey, buttonShape]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/**
 * 테마·신호를 **기본으로 되돌린** 채 그 아래를 그린다. 스킴(라이트·다크)은 사람의
 * 선택을 그대로 따른다.
 *
 * 온보딩(S0)과 브랜드 락업은 테마 영향 밖이다(ADR-0174 D4 · #2719 수용기준) — 처음
 * 보는 사람에게 제품의 얼굴은 하나여야 하고, 아직 로그인도 안 한 화면이 저장된
 * 흑연·노을띠를 입고 나오면 그 얼굴이 둘이 된다.
 */
export function BrandAppearance({children}: {children: React.ReactNode}): React.JSX.Element {
  const parent = useContext(ThemeContext);
  const value = useMemo(() => brandValue(parent, parent.scheme), [parent]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/**
 * 켜는 화면(#8097): 네이티브가 이미 칠해 둔 밝은 한 색 위라서, 그 바탕이 걷힐 때까지(`on`) 고른 테마도 스킴도 따르지 않는다. 걷히면 그 밑의 앱과 같다.
 * 켜고 끄는 동안 아래를 새로 세우지 않게 늘 같은 자리에 선다.
 */
export function LaunchAppearance({on, children}: {on: boolean; children: React.ReactNode}): React.JSX.Element {
  const parent = useContext(ThemeContext);
  const value = useMemo(() => (on ? brandValue(parent, 'light') : parent), [parent, on]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

function brandValue(parent: ThemeValue, scheme: ColorScheme): ThemeValue {
  const resolved = resolveAppearance(DEFAULT_THEME_ID, scheme, null);
  return {
    ...parent,
    scheme,
    palette: resolved.palette,
    themeId: DEFAULT_THEME_ID,
    signal: null,
    signalState: resolved.signal,
    // 온보딩은 배경·단추 모양도 영향 밖이다 — 로그인 전 화면은 늘 알약 단추다(ADR-0186 증보 v10 C10-16).
    backgroundActive: false,
    backgroundFallback: null,
    followingWorkspaceDefault: false,
    buttonShape: DEFAULT_BUTTON_SHAPE,
  };
}
