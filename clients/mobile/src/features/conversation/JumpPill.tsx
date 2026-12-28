import type {DividerSegment} from '@momo/core/features/timeline/divider';
import React, {useEffect, useRef} from 'react';
import {Animated, Pressable, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {EASE_OUT, TYPING_BAND_ENTER_MS} from '../../design/motion';
import {
  ds2Radius,
  font,
  line,
  radius,
  slopTo,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {GlassSurface} from '../../design/glass';
import {useStyles} from '../../design/theme';
import {useKeyboardShown} from '../../lib/useKeyboardShown';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {railSlotHeight} from '../agents/railClock';
import {CONV} from './convDesign';
import {typingBandHeight} from './TypingBar';

// =============================================================================
// 타임라인 점프 필 — 위는 안 읽음 문장, 아래는 44pt 유리 원 (#4789).
// 목적지·낭독 문구는 jumpPills.ts가 계속 정한다.
// =============================================================================

/** 위쪽 안 읽음 필은 기존 높이와 44pt 터치 여유를 유지한다. */
export const PILL_HEIGHT = 28;
const PILL_HIT_SLOP = {
  top: slopTo(PILL_HEIGHT),
  bottom: slopTo(PILL_HEIGHT),
  left: 0,
  right: 0,
};

export function JumpPill({
  direction,
  segments,
  accessibilityLabel,
  onPress,
  testID,
  newCount = 0,
}: {
  direction: 'up' | 'down';
  segments: readonly DividerSegment[];
  /** 보이는 문장과 같은 낱말. 위 필만 「위쪽의」를 붙인다(`jumpPills.ts`). */
  accessibilityLabel: string;
  onPress: () => void;
  testID: string;
  /** 아래 최신 단추의 새 글 수. 낭독은 기존 전체 문장을 유지한다. */
  newCount?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  if (direction === 'down') {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPress={onPress}
        style={({pressed}) => [styles.latest, pressed && styles.pressed]}
        testID={testID}>
        <GlassSurface radius={ds2Radius.pill} style={StyleSheet.absoluteFill} testID={`${testID}-glass`} />
        {/* 원은 글자 크기를 따라 자라지 않는다. 화살표도 원 안에 드는 데까지만 자란다. */}
        <Text style={styles.latestArrow} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} accessibilityElementsHidden importantForAccessibility="no">↓</Text>
        {newCount > 0 ? (
          <View style={styles.badge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID={`${testID}-badge`}>
            <Text style={styles.badgeText} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>{newCount > 99 ? '99+' : newCount}</Text>
          </View>
        ) : null}
      </Pressable>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      hitSlop={PILL_HIT_SLOP}
      style={({pressed}) => [styles.pill, pressed && styles.pressed]}
      testID={testID}>
      {/* 방향은 화살표가 진다. 낭독에는 이미 문장이 있으므로 글리프는 숨긴다. */}
      <Text
        style={styles.arrow}
        accessibilityElementsHidden
        importantForAccessibility="no">
        ↑
      </Text>
      {/* 라벨은 한 조각. 쪼개서 flex 자식으로 두면 gap 이 낱말 사이에 끼어
          「새 메시지  1  개」가 된다(웹 같은 자리의 주석). 숫자만 자릿폭을 고정한다. */}
      <Text style={styles.label}>
        {segments.map((segment, index) =>
          segment.kind === 'figure' ? (
            <Text key={index} style={styles.figure}>
              {segment.text}
            </Text>
          ) : (
            segment.text
          ),
        )}
      </Text>
    </Pressable>
  );
}

/**
 * 타임라인 위에 띄우는 자리. 필만 누름을 받고, 그 옆의 빈 폭은 아래 행으로
 * 통과시킨다 — 안 그러면 이 띠가 덮은 폭만큼 메시지가 눌리지 않는 줄이 된다.
 *
 * ## 키보드가 올라와 있으면 위 자리는 비운다 (design-review 2594 R1 M-4)
 *
 * 대화 화면은 키보드가 올라오면 판 전체를 키보드 높이만큼 들어 올리고, 그 위를
 * `overflow: 'hidden'` 으로 자른다(`ConversationLayout`). 목록의 위쪽 띠는 그때
 * 화면 밖이다 — iPhone 17 에서 302pt. 목록 맨 위 8pt 에 붙은 필은 그 띠 안에 서서
 * 보이지도 눌리지도 않는데(Fabric 의 hitTest 는 잘린 곳을 거절한다), 스크린리더에는
 * 여전히 거기 있는 단추다. 보이지 않는데 닿는 컨트롤이다.
 *
 * 그래서 그동안 위 자리는 **그리지 않는다** — 그리지 않은 단추는 접근성 트리에도
 * 없다. 키보드를 내리면 다시 선다. 필을 보이는 띠로 옮기는 길도 있었지만, 판은
 * 네이티브가 키보드의 곡선으로 들어 올리고 JS 는 그 높이를 한 박자 늦게 안다 —
 * 옮긴 필은 판과 따로 움직인다. 아래 자리(`JumpLatestDock`)는 목록과 함께 컴포저 위에
 * 서므로 잘리지 않고, 그래서 구독하지도 않는다.
 *
 * 구독은 이 자리 **안에서** 한다. 목록이나 대화 화면에서 하면 키보드가 움직이는
 * 바로 그 순간 그쪽을 다시 그린다(`useKeyboardShown`).
 */
export function JumpPillDock({children}: {children: React.ReactNode}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  if (useKeyboardShown(true)) return null;
  return (
    <View pointerEvents="box-none" style={[styles.dock, styles.dockTop]}>
      {children}
    </View>
  );
}

/** 쉬고 있을 때 「아래로」 단추의 아래 끝에서 입력 알약의 위 끝까지(#8126, 웹 `talk-pill-bottom` 과 같은 12). */
export const JUMP_LATEST_GAP = space.md;

/**
 * 「아래로」 단추의 아래 끝이 목록 칸 바닥에서 떨어지는 거리(#8126). 단추와 입력 알약 사이에 서는 것은 둘뿐이고, 서 있는 만큼만 비킨다.
 *
 *   쉴 때                 목록 바닥과 알약 사이의 빈칸(컴포저 위 여백, 에이전트 대화면 빈 레일 칸까지) 안으로 내려가 알약에서 12다.
 *   에이전트가 일하는 줄  빈 레일 칸이 아니게 되므로 그 칸만큼 올라간다.
 *   누가 쓰는 중          목록 바닥에 뜬 「작성 중」 띠만큼 올라간다. 이름이 길어 띠가 가운데까지 와도 겹치지 않는다.
 *
 * 글자가 커지면 레일 칸과 띠가 자라는 만큼 함께 움직여, 쉴 때는 어느 크기에서도 12다.
 */
export function jumpLatestBottom(fontScale: number, {typing, emptyRail}: {typing: boolean; emptyRail: boolean}): number {
  const rest = JUMP_LATEST_GAP - CONV.composerTopAir;
  if (typing) return rest + typingBandHeight(fontScale);
  return emptyRail ? rest - railSlotHeight(fontScale) : rest;
}

/**
 * 「아래로」 단추의 자리. 비켜 서고 돌아오는 것은 「작성 중」 띠가 서는 시간 그대로 미끄러지고, 처음 설 때와 동작 줄이기에서는 제자리에 바로 선다.
 *
 * 자리는 변환 하나가 든다. 레이아웃을 옮기고 변환으로 앞 자리에 되돌려 놓으면 둘이 다른 그림에 닿아, 올라가기 전에 한 번 아래로 튄다(시뮬레이터에서
 * 한 그림에 24pt).
 */
export function JumpLatestDock({typing, emptyRail, children}: {
  typing: boolean;
  /** 목록 바로 아래가 빈 레일 칸이다. */
  emptyRail: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const up = jumpLatestBottom(fontScale, {typing, emptyRail});
  const translateY = useRef(new Animated.Value(-up)).current;
  const reduceMotion = useReduceMotionRef();
  const stood = useRef(up);
  useEffect(() => {
    if (stood.current === up) return undefined;
    stood.current = up;
    if (reduceMotion.current) {
      translateY.setValue(-up);
      return undefined;
    }
    const run = Animated.timing(translateY, {toValue: -up, duration: TYPING_BAND_ENTER_MS, easing: EASE_OUT, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [up, translateY, reduceMotion]);
  return (
    <Animated.View pointerEvents="box-none" style={[styles.dock, styles.dockBottom, {transform: [{translateY}]}]} testID="jump-latest-dock">
      {children}
    </Animated.View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    dock: {position: 'absolute', left: 0, right: 0, alignItems: 'center'},
    dockTop: {top: space.sm},
    dockBottom: {bottom: 0},
    pill: {
      minHeight: PILL_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingHorizontal: space.md,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: color.textFaint,
      backgroundColor: color.surface,
      // 떠 있는 것은 목록 위의 한 층이다. 그림자가 없으면 필이 행의 일부로 읽힌다.
      shadowColor: color.shadow,
      shadowOffset: {width: 0, height: 4},
      shadowOpacity: 0.18,
      shadowRadius: 10,
    },
    latest: {
      width: TOUCH_TARGET,
      height: TOUCH_TARGET,
      borderRadius: ds2Radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      boxShadow: color.elevationRest,
    },
    latestArrow: {fontSize: font.title, lineHeight: line.title, color: color.text},
    badge: {
      position: 'absolute',
      top: -space.xs,
      right: -space.sm,
      minWidth: line.heading,
      paddingHorizontal: space.xs,
      paddingVertical: space.xs,
      borderRadius: ds2Radius.pill,
      alignItems: 'center',
      backgroundColor: color.primary,
    },
    badgeText: {fontSize: font.caption, lineHeight: line.caption, fontWeight: '600', color: color.onPrimary, fontVariant: ['tabular-nums']},
    pressed: {backgroundColor: color.surfacePressed},
    arrow: {fontSize: font.label, lineHeight: line.meta, color: color.text},
    label: {fontSize: font.meta, lineHeight: line.meta, color: color.text},
    figure: {fontVariant: ['tabular-nums']},
  });
