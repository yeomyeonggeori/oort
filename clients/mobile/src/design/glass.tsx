import React, {createContext, useContext, useEffect, useState} from 'react';
import {
  AccessibilityInfo,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import {useStyles, useTheme} from './theme';
import type {Palette} from './tokens';

// =============================================================================
// 유리 재료 — 떠 있는 탭바가 서는 면 (ADR-0189 D1·D7, DS2-2 #2714).
//
// 시안 A의 탭바는 `background: var(--glass); backdrop-filter: blur(22px)
// saturate(1.4)`다. 폰에서는 `expo-blur`(MIT, ADR-0189 D6가 들인 유일한 새 의존)
// 의 `BlurView`가 뒤를 흐리고, 그 위에 core `glass` 틴트를 한 겹 얹는다. 세 갈래다:
//
//   1. 투명도 줄이기가 켜져 있다 → 불투명 `surface`. 흐림도 틴트도 없다. 설정을
//      켠 사람에게 반투명은 **읽기 어려운 것**이지 장식이 아니다(D7).
//   2. 블러 네이티브 모듈이 없다(저사양·구성 실패) → `surface` 94%(`glassFallback`).
//      94%에서도 글자 대비가 유지되는 것은 core가 쟀다(themes-2.0 §유리).
//   3. 그 밖 → `BlurView` + `glass` 틴트.
//
// #3580 — iOS 26 의 **리퀴드 글래스**가 맨 위 갈래로 선다(`expo-glass-effect`, MIT):
//
//   0. iOS 26+ 이고 이 빌드가 Xcode 26 SDK 로 나왔다(`isLiquidGlassAvailable`) 그리고 런타임에
//      `UIGlassEffect` 가 실제로 있다(`isGlassEffectAPIAvailable` — 일부 iOS 26 베타는 초기화에서
//      죽는다, expo#40911) → 네이티브 `GlassView`. 투명도 줄이기가 켜져 있으면 이 갈래도
//      타지 않는다(1번이 먼저다).
//
// `GlassView` 를 쓰는 곳의 **조상에 불투명도 애니메이션을 걸지 않는다**: UIKit 은 알파가
// 낮은 뷰에서 효과를 조용히 건너뛰고 다시 설치하지 않는다(`GlassView.swift`).
//
// 「저사양」을 기기 등급으로 추측하지 않는다. 모델 이름표로 느린 기기를 고르는
// 규칙은 틀리는 날이 반드시 오고, 틀리면 빠른 기기가 불투명을 입거나 느린 기기가
// 흐림을 돌린다. 판단할 수 있는 사실은 **블러를 그릴 모듈이 이 빌드에 있는가**
// 하나이고, 그 사실로만 가른다.
// =============================================================================

/** 이 빌드에 블러를 그릴 네이티브 모듈이 있는가. 한 번 묻고 기억한다. */
let blurAnswer: boolean | null = null;

export function blurSupported(): boolean {
  if (blurAnswer !== null) return blurAnswer;
  try {
    // `expo-modules-core`가 모듈을 못 찾으면 `null`을 돌려준다(던지지 않는다).
    // jest처럼 네이티브가 없는 곳에서는 여기서 `false`가 나와 대체 경로를 탄다.
    const core = require('expo-modules-core') as {
      requireOptionalNativeModule?: (name: string) => unknown;
    };
    blurAnswer = core.requireOptionalNativeModule?.('ExpoBlur') != null;
  } catch {
    blurAnswer = false;
  }
  return blurAnswer;
}

/** 시험 전용: 기억한 답을 지운다. */
export function resetBlurSupportForTests(value: boolean | null = null): void {
  blurAnswer = value;
}

/** 이 빌드·이 OS 에서 리퀴드 글래스를 그릴 수 있는가. 한 번 묻고 기억한다. */
let liquidAnswer: boolean | null = null;

export function liquidGlassSupported(): boolean {
  if (liquidAnswer !== null) return liquidAnswer;
  try {
    // `blurSupported` 와 같은 이유로 `requireOptionalNativeModule` 로 묻는다: 패키지의
    // `isLiquidGlassAvailable()` 는 `requireNativeModule` 이라 모듈이 없으면 던진다.
    // 상수 둘은 네이티브가 `Constant(...)` 로 내므로 모듈 객체에서 바로 읽힌다.
    const core = require('expo-modules-core') as {
      requireOptionalNativeModule?: (name: string) => unknown;
    };
    const mod = core.requireOptionalNativeModule?.('ExpoGlassEffect') as
      | {isLiquidGlassAvailable?: boolean; isGlassEffectAPIAvailable?: boolean}
      | null
      | undefined;
    liquidAnswer =
      mod != null &&
      mod.isLiquidGlassAvailable === true &&
      mod.isGlassEffectAPIAvailable === true;
  } catch {
    liquidAnswer = false;
  }
  return liquidAnswer;
}

/** 시험 전용: 기억한 답을 지우거나 못 박는다. */
export function resetLiquidGlassSupportForTests(value: boolean | null = null): void {
  liquidAnswer = value;
}

/**
 * iOS 「투명도 줄이기」. 켜고 끄면 바로 다시 그려야 하므로 ref 가 아니라 상태다
 * (`useReduceMotionRef`와 다른 이유: 저것은 누르는 순간에만 읽지만 이것은 화면의
 * 재료다). 첫 답이 오기 전에는 `false`다 — 한 틱 동안 유리였다가 불투명이 되는
 * 편이, 모르는 동안 모두에게 불투명을 입히는 것보다 덜 틀린다.
 */
export function useReduceTransparency(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceTransparencyEnabled().then(
      value => {
        if (alive) setReduce(value);
      },
      () => {
        /* 모름은 false 로 남는다 */
      },
    );
    const subscription = AccessibilityInfo.addEventListener(
      'reduceTransparencyChanged',
      value => setReduce(value),
    );
    return () => {
      alive = false;
      subscription.remove();
    };
  }, []);
  return reduce;
}

type GlassMaterial = 'opaque' | 'fallback' | 'blur' | 'liquid';

/** 어느 재료로 그릴지 (파일 머리 주석). 투명도 줄이기가 언제나 먼저다. */
export function glassMaterial(
  reduceTransparency: boolean,
  supported: boolean,
  liquid = false,
): GlassMaterial {
  if (reduceTransparency) return 'opaque';
  if (liquid) return 'liquid';
  return supported ? 'blur' : 'fallback';
}

/**
 * 조상에 불투명도 애니메이션이 걸려 있는가의 반대. `TabPane` 이 탭 칸에 페이드를 걸므로
 * 그 안의 유리는 리퀴드가 될 수 없다 — UIKit 은 알파가 낮은 동안 효과를 건너뛰고 다시
 * 설치하지 않아(`GlassView.swift`) 한 번 페이드된 칸의 카드가 세션 내내 평평해진다
 * (design-review #3580 High). 그 안에서는 지금까지의 `blur` 갈래로 내린다.
 */
export const LiquidGlassAllowed = createContext(true);

/** 지금 이 환경에서 유리 면이 입을 재료. 탭바가 재료에 따라 테두리를 가르므로 훅으로 연다. */
export function useGlassMaterial(): GlassMaterial {
  const reduce = useReduceTransparency();
  const liquidAllowed = useContext(LiquidGlassAllowed);
  return glassMaterial(reduce, blurSupported(), liquidAllowed && liquidGlassSupported());
}

/** BlurView 세기(1~100). CSS `blur(22px)`와 1:1 대응이 없다 — PR 「시안과의 차이」. */
export const GLASS_BLUR_INTENSITY = 60;
/** 또렷한 유리의 흐림. 뒤의 글이 읽히지는 않고 색과 자리는 흐르는 만큼이다. */
const CLEAR_BLUR_INTENSITY = 34;

/** 바닥색이 투명해지는 폭. */
const TUCK_FADE = 12;
const tuckInk = (color: Palette, width: number): string =>
  `linear-gradient(to right, ${color.canvasBottom} 0px, ${color.canvasBottom} ${width}px, ${color.canvasBottom}00 ${width + TUCK_FADE}px)`;

/**
 * 유리의 **톤 덮어쓰기** (#4297). 기본 유리는 앱 테마(라이트·다크)를 따라 틴트와, 흐림·리퀴드가 따르는 색 스킴을 고른다.
 * 테마와 무관한 어두운 무대(사진 뷰어의 검정 바닥)는 라이트 테마에서도 어두운 유리를 입어야 한다 — 밝은 틴트는 검정 위에서
 * 우윳빛이 되고 흰 글리프가 묻힌다. 이 값이 세 갈래(불투명·대체·블러)의 색과 스킴을 한꺼번에 정한다. 주지 않으면 기존
 * 모양 그대로다(탭바가 쓰는 길은 한 줄도 달라지지 않는다).
 */
export interface GlassTone {
  /** 블러·리퀴드가 따르는 스킴. */
  scheme: 'light' | 'dark';
  /** 블러 갈래에서 흐림 위에 얹는 틴트. */
  tint: string;
  /** 블러 모듈이 없을 때의 면. */
  fallback: string;
  /** 투명도 줄이기가 켜졌을 때의 면(불투명). */
  opaque: string;
}

/**
 * 유리 면. 자식은 유리 **위**에 선다. 모양(반경·크기)은 `style`이 정한다.
 *
 * 재료는 `testID` 뒤에 `-opaque`·`-fallback`·`-blur`를 붙인 자식으로 드러나서,
 * 시험이 어느 갈래를 탔는지 렌더 트리에서 읽는다.
 */
export function GlassSurface({
  radius,
  style,
  children,
  testID,
  nativeID,
  tone,
  clear = false,
  tuck,
}: {
  /** 흐림과 틴트를 자르는 반경. 모양의 반경과 같은 값을 준다. */
  radius: number;
  style?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
  testID?: string;
  nativeID?: string;
  /** 테마와 무관한 톤(위 `GlassTone`). 없으면 앱 테마를 따른다. */
  tone?: GlassTone;
  /**
   * 또렷한 유리(#8126, 확정 시안 phone-nav-glass B): 뒤에 흐르는 글과 사진이 비치고 모서리가 밝다. 떠 있는 하단 줄이 쓴다. 틴트는 가장 어두운 사진 위에서도 잉크가
   * 4.5:1 을 지키는 값이라 이 위의 글자와 아이콘은 흐린 잉크가 아니라 `text` 여야 한다.
   */
  clear?: boolean;
  /**
   * 왼쪽 끝에서 이만큼(pt)은 뒤가 비치지 않는다. 목록의 얼굴 열이 유리의 왼쪽 끝에 반쯤 걸리면 얼굴 색이 모서리에서 굽어 얼룩으로 번진다(owner 2026-12-24) — 그 폭에만
   * 바닥색을 유리 **밑에** 깔아 얼굴이 유리 뒤로 들어가게 한다. 글은 그 오른쪽에서 그대로 비친다.
   */
  tuck?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const theme = useTheme();
  const scheme = tone?.scheme ?? theme.scheme;
  const material = useGlassMaterial();

  let layer: React.ReactNode;
  if (material === 'liquid') {
    // 모듈이 있을 때만 불러온다(위 `BlurView` 와 같은 이유). 조상에 알파를 걸지 않는다.
    const {GlassView} = require('expo-glass-effect') as typeof import('expo-glass-effect');
    layer = (
      <GlassView
        glassEffectStyle="regular"
        // 앱 자체 테마 토글을 따른다 — `auto` 는 OS 외형을 따라 앱 테마와 어긋난다.
        colorScheme={scheme === 'light' ? 'light' : 'dark'}
        style={[StyleSheet.absoluteFill, {borderRadius: radius}]}
        testID={testID && `${testID}-liquid`}
      />
    );
  } else if (material === 'blur') {
    // 모듈이 있을 때만 불러온다. 없는 빌드에서 import 가 평가되면 네이티브 뷰
    // 매니저를 찾다가 경고를 남긴다.
    const {BlurView} = require('expo-blur') as typeof import('expo-blur');
    layer = (
      <>
        <BlurView
          intensity={clear ? CLEAR_BLUR_INTENSITY : GLASS_BLUR_INTENSITY}
          tint={scheme === 'light' ? 'light' : 'dark'}
          style={StyleSheet.absoluteFill}
        />
        <View
          style={[StyleSheet.absoluteFill, tone ? {backgroundColor: tone.tint} : clear ? (scheme === 'light' ? styles.clearLight : styles.clearDark) : styles.tint]}
          testID={testID && `${testID}-blur`}
        />
      </>
    );
  } else {
    const flat =
      material === 'opaque'
        ? tone
          ? {backgroundColor: tone.opaque}
          : styles.opaque
        : tone
          ? {backgroundColor: tone.fallback}
          : styles.fallback;
    layer = (
      <View
        style={[StyleSheet.absoluteFill, flat]}
        testID={testID && `${testID}-${material}`}
      />
    );
  }

  return (
    <View nativeID={nativeID} style={[styles.frame, style]} testID={testID}>
      <View style={[styles.clip, {borderRadius: radius}]} pointerEvents="none">
        {tuck !== undefined && (material === 'liquid' || material === 'blur') ? (
          <View style={[styles.tuck, {width: tuck + TUCK_FADE, experimental_backgroundImage: tuckInk(theme.palette, tuck)}]} testID={testID && `${testID}-tuck`} />
        ) : null}
        {layer}
        {clear && material === 'blur' ? <View style={[StyleSheet.absoluteFill, {borderRadius: radius}, scheme === 'light' ? styles.edgeLight : styles.edgeDark]} testID={testID && `${testID}-edge`} /> : null}
      </View>
      {children}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    frame: {overflow: 'visible'},
    // 흐림과 틴트는 모양 안에서 잘린다. 그림자는 바깥 `frame`이 그린다.
    clip: {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, overflow: 'hidden'},
    tuck: {position: 'absolute', left: 0, top: 0, bottom: 0},
    tint: {backgroundColor: color.glass},
    // 시안의 채움(밝게 52% · 어둡게 70%). 불투명도는 대비를 재어 정한 값이라 더 옅게 하지 않는다.
    clearLight: {backgroundColor: `${color.glass.slice(0, 7)}85`},
    clearDark: {backgroundColor: `${color.glass.slice(0, 7)}B3`},
    // 리퀴드 글래스는 제 모서리 빛을 그린다. 흐림 갈래만 위아래 안쪽에 밝은 선을 얹는다.
    edgeLight: {boxShadow: 'inset 0 1.5px 1px rgba(255,255,255,0.95), inset 0 -1px 1px rgba(255,255,255,0.7), inset 0 0 0 1px rgba(255,255,255,0.35)'},
    edgeDark: {boxShadow: 'inset 0 1.5px 1px rgba(255,255,255,0.34), inset 0 -1px 1px rgba(255,255,255,0.18), inset 0 0 0 1px rgba(255,255,255,0.08)'},
    fallback: {backgroundColor: color.glassFallback},
    opaque: {backgroundColor: color.surface},
  });
