// =============================================================================
// 폰 온보딩 화면의 뼈대와 버튼 (#2819 M0·M2·M-a·M-b, #2820 M3).
//
// 값은 시안 `claudedocs/onboarding-2.0/mockups.html`의 폰 CSS다(줄마다 원문).
// 고정 높이는 `minHeight`로 옮긴다: 큰 글씨에서 글자가 상자를 밀고 나가야 한다.
//
// 단추는 따로 두지 않는다(#6075): 온보딩의 주 행동 · 보조 · 막대의 「뒤로」·「취소」는 셸 공용 단추
// (`PrimaryButton` · `OutlineButton` · `QuietButton`, `design/atoms.tsx`)이고, 규격은 부품 장부의 「폰 단추」 절이다.
// 시안의 54pt · 반경 14 단추는 공용 규격(44 · 알약)으로 옮겼다. 신호색 오렌지는 진행 점과 포커스뿐이다(D11).
// =============================================================================

import React, {useEffect, useRef} from 'react';
import {
  Animated,
  Easing,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import type {OnboardingDots as OnboardingDotsModel} from '@momo/core/features/onboarding/guide';

import {BUTTON_MAX_SCALE, Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, PRESSED_OPACITY, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {OnboardingCanvas, OnboardingDots} from './ComettoGuide';

/** 시안 폰 CSS 값. 줄마다 원문. */
export const PHONE_OB = {
  /** `.p-body{padding:0 22px 34px}` */
  gutter: 22,
  bottom: 34,
  /** `.p-top{height:44px}` */
  topBar: 44,
  /** `.p-top` 오른쪽 `<span style="width:28px">` */
  topSpacer: 28,
  /** `.p-main{gap:18px}`, M2·M3 `style="gap:22px"` */
  mainGap: 18,
  mainGapWide: 22,
  /** `.p-bottom{gap:10px}` */
  bottomGap: 10,
  /**
   * 붙든 행동 위에서 스크롤 내용이 녹아 사라지는 높이(이 화면이 더한 값, 4px 격자 위).
   * 내용 끝과 행동 사이의 바닥 여백도 이 값이라, 끝까지 스크롤하면 마지막 줄은 흐려지지 않는다.
   */
  pinFade: 24,
  /** `.ic{width:18px;height:18px;stroke-width:1.8}` */
  icon: 18,
  iconStroke: 1.8,
  /** `.spin{width:14px;height:14px;border:2px solid}` */
  spin: 14,
  spinStroke: 2,
  /** `.link` 줄 `gap:18px;font-size:14px` · `text-underline-offset:3px` */
  linkGap: 18,
  /** `.field{gap:6px}` · `.field label{font-size:13px;font-weight:600}` */
  fieldGap: 6,
  /** `.input{height:44px;border-radius:10px;padding:0 14px;font-size:15px}` */
  input: 44,
  inputRadius: 10,
  inputPadH: 14,
  /** `.col{gap:16px}` (D1′ 폼) */
  formGap: 16,
} as const;

// ---- 화면 뼈대 ---------------------------------------------------------------

/**
 * 새벽하늘 바닥 위 폰 온보딩 한 장(`.p-body`). 위 막대 · 가운데(질문) · 아래(행동).
 * 가운데가 넘치면(큰 글씨·작은 폰) 전체가 스크롤한다. 가로로는 넘치지 않는다.
 *
 * 기본은 행동(`bottom`)이 내용 **뒤**에 서서 함께 스크롤한다. M0·M2는 내용이 짧아 이
 * 모양 그대로 둔다. 내용이 한 화면을 넘는 장(M3, #3925)만 `pinBottom`으로 행동을 스크롤
 * 밖 바닥에 붙든다: 내용만 스크롤하고, 가장 짧은 폰(375x667)이나 큰 글씨에서도 주 행동이
 * 첫 화면에 온전히 보인다. 바닥에는 행동만 서서(내용에 속한 안내 줄은 스크롤한다) 큰 글씨에서도
 * 바닥이 화면을 먹지 않는다. 내용은 행동 위에서 녹아 사라진다(`pinFade`).
 *
 * **입력칸이 있는 장은 이 옵션을 켜지 않는다.** 붙든 바닥은 키보드를 피하지 않아서 키보드가
 * 행동을 가린다.
 */
export function OnboardingPhoneScreen({
  top,
  children,
  bottom,
  mainStyle,
  decoration,
  pinBottom = false,
  onPinnedHeight,
  testID,
}: {
  top?: React.ReactNode;
  children: React.ReactNode;
  bottom?: React.ReactNode;
  mainStyle?: StyleProp<ViewStyle>;
  /** 바닥 전체를 덮는 그림(첫 화면의 장면). 바탕은 앱을 켤 때의 한 색이고, 녹일 바탕색이 없으므로 붙든 행동 위의 페이드는 서지 않는다. */
  decoration?: React.ReactNode;
  /** 행동을 스크롤 밖 바닥에 붙든다. 꺼 두면(M0·M2) 행동이 내용 뒤에서 함께 스크롤한다. */
  pinBottom?: boolean;
  /** 붙든 행동의 높이(바닥 여백까지). 첫 화면의 장면이 그 위에 선다. */
  onPinnedHeight?: (height: number) => void;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const hasBottom = Boolean(bottom);
  const pinned = pinBottom && hasBottom;
  const floor = Math.max(insets.bottom, PHONE_OB.bottom);
  const scroller = (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={[
        styles.body,
        {
          paddingTop: insets.top,
          // 붙은 행동은 바닥 여백을 스스로 갖는다(`pinned`). 내용 끝에는 페이드만큼만, 페이드가 없으면 한 칸만 둔다.
          paddingBottom: !pinned ? floor : decoration ? space.lg : PHONE_OB.pinFade,
        },
      ]}
      keyboardShouldPersistTaps="handled"
      alwaysBounceVertical={false}
      testID={testID}
    >
      {top}
      <View style={[styles.main, mainStyle]}>{children}</View>
      {hasBottom && !pinned ? (
        <View style={styles.bottom}>{bottom}</View>
      ) : null}
    </ScrollView>
  );
  return (
    <OnboardingCanvas plain={Boolean(decoration)}>
      {decoration}
      {pinned ? (
        <View style={styles.flex}>
          {scroller}
          {/* 내용이 붙은 행동 밑으로 잘리는 선을 지운다. 24는 기본~큰 글씨의 한 줄을 덮는다(가장 큰
              글씨의 한 줄은 더 높아 반쯤 걸릴 수 있다). 누름은 가로채지 않는다. */}
          {decoration ? null : (
            <View
              pointerEvents="none"
              style={styles.pinFade}
              testID={testID ? `${testID}-fade` : undefined}
            />
          )}
        </View>
      ) : (
        scroller
      )}
      {pinned ? (
        <View
          onLayout={onPinnedHeight && (({nativeEvent: {layout}}) => onPinnedHeight(layout.height))}
          style={[styles.pinned, {paddingBottom: floor}]}
          testID={testID ? `${testID}-pinned` : undefined}
        >
          {bottom}
        </View>
      ) : null}
    </OnboardingCanvas>
  );
}

/**
 * `.p-top`: 왼쪽 행동 · 가운데 진행 점 · 오른쪽 빈칸. 오른쪽에 `right`(첫 화면의 언어 칩, #4670)를 주면 양쪽이 같은 폭을
 * 나눠 가져 칩의 폭이 진행 점을 밀지 않는다. 주지 않으면 예전 그대로다.
 */
export function OnboardingTopBar({
  left,
  dots,
  right,
}: {
  left?: React.ReactNode;
  dots: OnboardingDotsModel | null;
  right?: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const even = right ? styles.topSideEven : null;
  return (
    <View style={styles.topBar}>
      <View style={[styles.topSide, even]}>{left}</View>
      <OnboardingDots dots={dots} />
      <View style={[styles.topSide, styles.topSideRight, even]}>{right}</View>
    </View>
  );
}

// ---- 링크 --------------------------------------------------------------------

/** `.link`(P1a·한 칸 아래 작은 링크). 색은 시안 인라인 `color:var(--ink2)`. */
export function OnboardingLink({
  label,
  icon,
  onScene = false,
  onPress,
  accessibilityHint,
  testID,
}: {
  label: string;
  icon?: React.ReactNode;
  /** 첫 화면의 하늘 위에 선다. 흐린 글자색은 노을 위에서 4.5:1 이 되지 않아 본문 잉크를 쓴다. */
  onScene?: boolean;
  onPress: () => void;
  accessibilityHint?: string;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      onPress={onPress}
      style={({pressed}) => [styles.link, pressed && styles.pressedText]}
      testID={testID}
    >
      {icon ?? null}
      <Sentence maxFontSizeMultiplier={BUTTON_MAX_SCALE} style={[styles.linkLabel, onScene && styles.linkOnScene]}>
        {label}
      </Sentence>
    </Pressable>
  );
}

/** M0 아래 링크 줄. 좁으면 두 줄로 접힌다(가로 넘침 0). */
export function OnboardingLinkRow({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <View style={styles.linkRow}>{children}</View>;
}

// ---- 글리프 ------------------------------------------------------------------

/**
 * 시안 QR 버튼 아이콘(모서리 넷 + 가운데 가로줄). 폰에 SVG가 없어서 선으로 긋는다.
 * 장식이라 VoiceOver에서 숨긴다(버튼 라벨이 말한다).
 */
export function QrGlyph({color}: {color: string}): React.JSX.Element {
  const s = PHONE_OB.icon;
  const w = PHONE_OB.iconStroke;
  // 24 격자의 모서리 길이 4, 여백 4를 18로 줄인다.
  const inset = (4 / 24) * s;
  const arm = (4 / 24) * s;
  const corner = (extra: ViewStyle): ViewStyle => ({
    position: 'absolute',
    width: arm,
    height: arm,
    borderColor: color,
    ...extra,
  });
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{width: s, height: s}}
      testID="qr-glyph"
    >
      <View
        style={corner({
          top: inset,
          left: inset,
          borderTopWidth: w,
          borderLeftWidth: w,
          borderTopLeftRadius: w,
        })}
      />
      <View
        style={corner({
          top: inset,
          right: inset,
          borderTopWidth: w,
          borderRightWidth: w,
          borderTopRightRadius: w,
        })}
      />
      <View
        style={corner({
          bottom: inset,
          left: inset,
          borderBottomWidth: w,
          borderLeftWidth: w,
          borderBottomLeftRadius: w,
        })}
      />
      <View
        style={corner({
          bottom: inset,
          right: inset,
          borderBottomWidth: w,
          borderRightWidth: w,
          borderBottomRightRadius: w,
        })}
      />
      <View
        style={[
          glyphStyles.bar,
          {
            left: (8 / 24) * s,
            right: (8 / 24) * s,
            top: s / 2 - w / 2,
            height: w,
            borderRadius: w / 2,
            backgroundColor: color,
          },
        ]}
      />
    </View>
  );
}

const glyphStyles = StyleSheet.create({
  bar: {position: 'absolute'},
  spin: {
    width: PHONE_OB.spin,
    height: PHONE_OB.spin,
    borderRadius: PHONE_OB.spin / 2,
    borderWidth: PHONE_OB.spinStroke,
    borderRightColor: 'transparent',
  },
});

/** `.spin`: 대기 표시. 「동작 줄이기」면 돌지 않는다(정지한 고리도 문장과 함께 뜻이 선다). */
export function OnboardingSpinner({color}: {color: string}): React.JSX.Element {
  const reduceMotion = useReduceMotion();
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduceMotion) return;
    const loop = Animated.loop(
      Animated.timing(turn, {
        toValue: 1,
        duration: 1000,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [reduceMotion, turn]);
  const rotate = turn.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '360deg'],
  });
  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="onboarding-spinner"
      style={[
        glyphStyles.spin,
        {
          borderColor: color,
          transform: reduceMotion ? undefined : [{rotate}],
        },
      ]}
    />
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    flex: {flex: 1},
    body: {
      flexGrow: 1,
      paddingHorizontal: PHONE_OB.gutter,
    },
    main: {
      flexGrow: 1,
      justifyContent: 'center',
      gap: PHONE_OB.mainGap,
    },
    // 큰 글씨에서 flexGrow 여백이 0으로 줄어도 질문과 행동이 한 덩어리로 붙지 않게.
    bottom: {gap: PHONE_OB.bottomGap, paddingTop: PHONE_OB.mainGapWide},
    // `bottom`과 같은 세로 리듬(행동 사이 10)이되 스크롤 밖에 선다.
    pinned: {gap: PHONE_OB.bottomGap, paddingHorizontal: PHONE_OB.gutter},
    // 셸의 `ScrollFade`와 같은 처방(ShellChrome.tsx): 같은 색의 알파 0에서 시작해(`transparent`는
    // 검정 투명이라 회색 띠가 선다) 바닥 그라데이션의 아래 정지점(`canvasBottom`)으로 녹고, 62%부터
    // 불투명이라 행동 바로 위에 글자가 유령처럼 비치지 않는다.
    // 이 자리의 바닥색은 그 정지점과 가까워서(375x667 캡처에서 라이트·다크 모두 4단계 이내)
    // 이음새가 서지 않는다.
    pinFade: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      height: PHONE_OB.pinFade,
      experimental_backgroundImage: `linear-gradient(180deg, ${color.canvasBottom}00 0%, ${color.canvasBottom} 62%)`,
    },
    topBar: {
      minHeight: PHONE_OB.topBar,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    topSide: {minWidth: PHONE_OB.topSpacer, alignItems: 'flex-start'},
    topSideRight: {alignItems: 'flex-end'},
    topSideEven: {flex: 1},
    pressedText: {opacity: PRESSED_OPACITY},
    linkRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      columnGap: PHONE_OB.linkGap,
    },
    link: {
      minHeight: TOUCH_TARGET,
      maxWidth: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.xs,
    },
    linkLabel: {
      color: color.textMuted,
      fontSize: font.label,
      fontWeight: '600',
      textDecorationLine: 'underline',
      textAlign: 'center',
      flexShrink: 1,
    },
    linkOnScene: {color: color.text},
  });
