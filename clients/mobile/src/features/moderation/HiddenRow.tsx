import React, {useEffect, useRef} from 'react';
import {AccessibilityInfo, Animated, findNodeHandle, Image, Pressable, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {hiddenOpenLabel, mistGlyphs} from '@momo/core/features/moderation/hiddenLook';
import type {HiddenMark} from '@momo/core/features/moderation/hidden';
import type {HiddenRun} from '@momo/core/features/moderation/hiddenRuns';
import {MODERATION_ICONS, MODERATION_ICON_SIZE} from '../../design/icons/moderationIcons';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {EASE_OUT} from '../../design/motion';
import {useBubbleChoice, usePalette, useStyles} from '../../design/theme';
import {font, line, PRESSED_OPACITY, radius, slopTo, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {bubbleFor} from '../conversation/bubble';
import type {Reveal} from './hiddenContext';
import {CLEAR_MS, MELT_MS, MOD} from './moderationDesign';

// =============================================================================
// 가린 글의 부품 (ADR-0241 D5, 시안 「신고와 차단」 물음 2의 A). 말풍선은 제자리에 있고 글만 흐리다.
//
// 이 파일은 글의 본문 · 쓴 사람 · 첨부 · 링크를 **받지 않는다**. 펼치기 전에 화면 나무나 화면 읽기로 새는 길이 여기에는 없다.
// =============================================================================

/**
 * 뜻 없는 글자의 무늬. 화면 읽기에는 없다.
 *
 * iOS에는 뷰를 흐리는 길이 없다(RN의 `filter: blur`는 안드로이드의 것이고, 줄마다 `BlurView`를 두면 목록이 무거워진다). 글자의 **그림자**만
 * 보이게 한다: 글자는 칸 위로 한 칸 올려 잘라 내고, 그 아래로 떨어진 흐린 그림자가 칸 안에 앉는다.
 */
export function Mist({messageId, ink, small = false, padX = 0, padY = 0}: {
  messageId: string;
  /** 색이 있는 말풍선 위의 글자색. 없으면 본문 잉크다. */
  ink?: string;
  /** 인용 안의 무늬. */
  small?: boolean;
  /** 흐림이 번질 자리. 칸을 이만큼 키워 그린다. */
  padX?: number;
  padY?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const height = (small ? line.label : line.body) * fontScale + 2 * padY;
  return (
    <View style={[styles.mist, {height}]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID="hidden-mist">
      <Text
        numberOfLines={1}
        ellipsizeMode="clip"
        style={[
          styles.mistText,
          small && styles.mistSmall,
          ink !== undefined && {color: ink, textShadowColor: ink},
          {
            height: 2 * height,
            marginTop: -height,
            paddingTop: padY,
            paddingHorizontal: padX,
            textShadowOffset: {width: 0, height},
            // 흐림은 글자와 함께 자란다. 그대로 두면 큰 글자에서 뜻 없는 무늬가 글처럼 읽힌다.
            textShadowRadius: MOD.mistBlur * fontScale,
          },
        ]}>
        {mistGlyphs(messageId)}
      </Text>
    </View>
  );
}

/** 글이 무늬로 녹거나(`melt`) 무늬에서 걷힌다. 뜬 순간 한 번이고, 「동작 줄이기」면 움직이지 않는다. */
export function Settle({fresh, melt = false, children}: {fresh: boolean; melt?: boolean; children: React.ReactNode}): React.JSX.Element {
  const reduceMotion = useReduceMotionRef();
  const shown = useRef(new Animated.Value(fresh && !reduceMotion.current ? 0 : 1)).current;
  useEffect(() => {
    if (!fresh || reduceMotion.current) return;
    const move = Animated.timing(shown, {toValue: 1, duration: melt ? MELT_MS : CLEAR_MS, easing: EASE_OUT, useNativeDriver: true});
    move.start();
    return () => {
      move.stop();
      shown.setValue(1);
    };
    // 뜬 순간의 값만 읽는다: 그 뒤에 그대로 서 있는 줄을 다시 흐리지 않는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <Animated.View style={{opacity: shown}}>{children}</Animated.View>;
}

/** 펼친 글의 이름 옆 표시가 말하는 이름. */
export const hiddenMarkKey = (mark: HiddenMark) => (mark === 'blocked' ? 'moderation.hidden.markBlocked' : 'moderation.hidden.mark');

/** 얼굴이 서던 자리의 동그라미. 신고한 글은 깃발, 차단한 사람의 글은 빨간 금지 표시다. 아직 모르는 글에는 표시도 없다. */
export function HiddenFace({size, mark}: {size: number; mark: HiddenMark | undefined}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={[styles.face, mark === 'blocked' && styles.faceBlocked, {width: size, height: size, borderRadius: size / 2}]} testID="hidden-face">
      {mark === undefined ? null : (
        <Image
          source={mark === 'blocked' ? MODERATION_ICONS.ban : MODERATION_ICONS.flag}
          style={[styles.faceFlag, mark === 'blocked' && styles.red]}
          accessibilityElementsHidden
          testID={`hidden-face-${mark}`}
        />
      )}
    </View>
  );
}

/** 뒤에 겹친 장이 아래로 나온 만큼. 줄이 이만큼 자리를 잡아야 다음 글에 닿지 않는다. */
export const stackDrop = (count: number): number => (count > 2 ? MOD.farDrop : count > 1 ? MOD.nearDrop : 0);

const BUBBLE_SLOP = slopTo(line.body + space.lg);

/** 가린 글 한 덩이: 무늬를 담은 말풍선, 뒤에 겹친 장, 옆의 수. 바탕 · 여백 · 모서리는 남의 말풍선과 같은 곳에서 온다. */
export function HiddenBubble({messageId, run, tail, reveal}: {
  messageId: string;
  /** 없으면 아직 모르는 글이다: 표시 없이 무늬만 서고 눌리지 않는다. */
  run?: HiddenRun;
  /** 남의 말풍선처럼 왼쪽 아래 모서리를 좁힌다. */
  tail: boolean;
  reveal: Reveal;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const look = bubbleFor(usePalette(), useBubbleChoice());
  const formatMessage = useFormatMessage();
  const count = run?.ids.length ?? 1;
  const label = hiddenOpenLabel(count, run?.mark);
  const button = useRef<View>(null);
  // 「다시 가리기」를 누르면 그 단추가 사라진다. 화면 읽기의 초점을 대신 선 이 줄이 받는다.
  useEffect(() => {
    if (reveal.wasClosed(messageId)) focusOn(button.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <View style={[styles.line, {paddingBottom: stackDrop(count)}]}>
      <Pressable
        ref={button}
        accessibilityRole="button"
        accessibilityLabel={run ? formatMessage(label.key, label.values) : undefined}
        accessibilityElementsHidden={run === undefined}
        importantForAccessibility={run ? undefined : 'no-hide-descendants'}
        disabled={run === undefined}
        hitSlop={BUBBLE_SLOP}
        onPress={() => run && reveal.set(run.ids, true)}
        style={({pressed}) => [styles.bubble, pressed && styles.pressed]}
        testID="hidden-message">
        {count > 2 ? <View style={[styles.sheet, styles.sheetFar]} /> : null}
        {count > 1 ? <View style={[styles.sheet, styles.sheetNear]} /> : null}
        <View style={[styles.plate, {backgroundColor: look.other.bg, borderRadius: look.radius}, tail && styles.plateTail]}>
          <Mist messageId={messageId} ink={look.other.fg} padX={look.padX} padY={look.padY} />
        </View>
      </Pressable>
      {count > 1 ? (
        <View style={styles.count} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.countText} testID="hidden-count">
            {count}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** 화면 읽기의 초점을 이 자리로 옮긴다. */
export function focusOn(view: View | null): void {
  const node = view === null ? null : findNodeHandle(view);
  if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
}

/** 펼친 글의 이름 옆에 작게 남는 표시. */
export function HiddenNameMark({mark}: {mark: HiddenMark}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Image
      source={mark === 'blocked' ? MODERATION_ICONS.banSmall : MODERATION_ICONS.flagSmall}
      style={[styles.nameFlag, mark === 'blocked' && styles.red]}
      accessibilityLabel={useFormatMessage()(hiddenMarkKey(mark))}
      testID="hidden-name-mark"
    />
  );
}

/** 「다시 가리기」. 펼친 글의 끝과 펼친 인용의 옆에 선다. */
export function HideButton({onPress, testID, ink}: {
  onPress: () => void;
  testID: string;
  /** 색이 있는 말풍선 안이면 그 위의 글자색. 바닥도 깔지 않는다. */
  ink?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={useFormatMessage()('moderation.hidden.close')}
      hitSlop={slopTo(MOD.closeCircle)}
      onPress={onPress}
      style={({pressed}) => [styles.close, ink !== undefined && styles.closeBare, pressed && styles.pressed]}
      testID={testID}>
      <Image source={MODERATION_ICONS.hide} style={[styles.closeIcon, ink !== undefined && {tintColor: ink}]} accessibilityElementsHidden />
    </Pressable>
  );
}

export function HideAgain({run, reveal}: {run: HiddenRun; reveal: Reveal}): React.JSX.Element {
  return <HideButton onPress={() => reveal.set(run.ids, false)} testID="hidden-close" />;
}

const alpha = (hex: string, share: number) => hex + Math.round(share * 255).toString(16).padStart(2, '0');

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    mist: {overflow: 'hidden'},
    mistText: {fontSize: font.body, lineHeight: line.body, color: color.text, opacity: MOD.mistInk, textShadowColor: color.text},
    mistSmall: {fontSize: font.label, lineHeight: line.label},
    line: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    bubble: {flexShrink: 1},
    pressed: {opacity: PRESSED_OPACITY},
    plate: {overflow: 'hidden'},
    plateTail: {borderBottomLeftRadius: space.xs},
    sheet: {position: 'absolute', top: MOD.sheetTop, borderRadius: radius.row},
    sheetNear: {
      left: MOD.nearInset,
      right: MOD.nearInset,
      bottom: -MOD.nearDrop,
      backgroundColor: alpha(color.surfacePressed, MOD.nearInk),
    },
    sheetFar: {
      left: MOD.farInset,
      right: MOD.farInset,
      bottom: -MOD.farDrop,
      backgroundColor: alpha(color.surfacePressed, MOD.farInk),
    },
    count: {
      minWidth: MOD.countMin,
      paddingHorizontal: space.sm,
      borderRadius: radius.pill,
      backgroundColor: color.tagFill,
      alignItems: 'center',
    },
    countText: {
      fontSize: font.meta,
      lineHeight: MOD.countLine,
      fontWeight: '600',
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
    face: {alignItems: 'center', justifyContent: 'center', backgroundColor: color.surfaceMuted},
    faceBlocked: {backgroundColor: color.dangerSurface},
    red: {tintColor: color.danger},
    faceFlag: {width: MODERATION_ICON_SIZE.flag, height: MODERATION_ICON_SIZE.flag, tintColor: color.textMuted},
    nameFlag: {width: MODERATION_ICON_SIZE.flagSmall, height: MODERATION_ICON_SIZE.flagSmall, tintColor: color.textMuted, flexShrink: 0},
    close: {
      width: MOD.closeCircle,
      height: MOD.closeCircle,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.tagFill,
    },
    closeBare: {backgroundColor: 'transparent'},
    closeIcon: {width: MODERATION_ICON_SIZE.hide, height: MODERATION_ICON_SIZE.hide, tintColor: color.textMuted},
  });
