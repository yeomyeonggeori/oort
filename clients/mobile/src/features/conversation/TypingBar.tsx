import {PHONE_TYPING_KEYS, typingLineParts, type TypingLineParts} from '@momo/core/features/chat/typing';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useRef, useState} from 'react';
import {Animated, StyleSheet, Text, useWindowDimensions, View, type ViewProps} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {useStyles, useTheme} from '../../design/theme';
import {font, line, radius, SAFE_GUTTER, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {GlassSurface} from '../../design/glass';
import {TYPING_GROW, TYPING_OPEN, TYPING_TEXT_MS, TYPING_TIME} from '../../design/motion';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {RespondingDots} from '../agents/RespondingDots';
import {Avatar} from './Avatar';
import {bubbleFor, conversationFloor} from './bubble';
import {bubbleColumn, bubbleStack, CONV} from './convDesign';
import type {PhoneShape} from './groupEnds';
import {JUMP_LATEST_GAP} from './JumpPill';
import type {TypingItem} from './TypingLiveBar';

export function conversationTailHeight(_fontScale?: number): number {
  return CONV.conversationTail;
}

/** 본문 한 줄과 같은 줄 상자와 안 여백. 점은 커지지 않는다. */
export function typingSlotHeight(scale: number): number {
  return line.body * scale + 2 * CONV.bubblePadY;
}

export const ReadingAbove = React.createContext(false);
export const Growing = React.createContext(false);

/** FlatList의 열쇠와 이 부품을 그대로 둔다. 지나간 글을 다시 마운트할 때는 자라지 않는다. */
export function TypingSlot({item, directory, children}: {
  item?: TypingItem & {shape?: PhoneShape};
  directory: Directory;
  children?: React.ReactNode;
}) {
  const [startedHere] = useState(!!item);
  const reading = React.useContext(ReadingAbove);
  const format = useFormatMessage();
  return (
    <View testID="typing-slot">
      {item ? (
        <TypingBar parts={item.dotsOnly ? null : typingLineParts(format, item.names, PHONE_TYPING_KEYS)}
          directory={directory} item={item} hidden={reading} />
      ) : (
        <Arrival grow={startedHere && !reading}>{children}</Arrival>
      )}
    </View>
  );
}

// 이 칸에 글이 처음 들어선 순간만 본다. 올려 읽다가 내려와도 글을 다시 키우지 않는다.
function Arrival({grow, children}: {grow: boolean; children: React.ReactNode}) {
  const [animate] = useState(grow);
  return <Growing.Provider value={animate}>{children}</Growing.Provider>;
}

/**
 * 올려 읽는 동안에는 유리 알약 하나가 왼쪽 아래에 떠서 누가 쓰는지만 말한다. 말풍선을 사람 수만큼 띄우면 읽던 글의 얼굴과 겹친다.
 * 가운데 「아래로」 단추와 같은 줄, 같은 높이다. 유리의 조상에는 알파를 걸지 않으므로(`glass.tsx`) 크기로만 선다.
 */
export function TypingMini({tail, directory}: {tail: TypingItem[]; directory: Directory}) {
  const format = useFormatMessage();
  const styles = useStyles(buildStyles);
  const reduce = useReduceMotion();
  const open = useRef(new Animated.Value(reduce ? 1 : 0)).current;
  useEffect(() => {
    if (reduce) { open.setValue(1); return; }
    const run = Animated.spring(open, {...TYPING_OPEN, toValue: 1, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [open, reduce]);
  const names = tail.flatMap(item => item.names);
  const parts = typingLineParts(format, names, PHONE_TYPING_KEYS);
  if (!parts) return null;
  const faces = names.length < 3 ? tail.filter(item => item.memberId) : [];
  return (
    <View pointerEvents="none" style={styles.mini} testID="typing-mini">
      <Animated.View accessible accessibilityRole="text" accessibilityLabel={parts.label} style={[
        styles.miniPill, faces.length > 0 && styles.miniFaced,
        !reduce && {transformOrigin: 'left bottom', transform: [{scale: open.interpolate({inputRange: [0, 1], outputRange: [0.8, 1]})}]},
      ]}>
        <GlassSurface radius={radius.pill} style={StyleSheet.absoluteFill} testID="typing-mini-glass" />
        {faces.length > 0 && (
          <View style={styles.miniFaces}>
            {faces.map((item, index) => (
              <View key={item.key} style={index > 0 && styles.miniNext}>
                <Avatar directory={directory} memberId={item.memberId} size={CONV.bubbleAvatar} ground="muted" />
              </View>
            ))}
          </View>
        )}
        {names.length < 3 ? <RespondingDots human /> : (
          <Text numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.count, styles.miniCount]}>
            {parts.lead.map(piece => piece.text).join('')}{parts.tail}
          </Text>
        )}
      </Animated.View>
    </View>
  );
}

export function TypingBar({parts, item, directory, hidden}: {
  parts: TypingLineParts | null;
  item?: TypingItem & {shape?: PhoneShape};
  directory?: Directory;
  hidden?: boolean;
}) {
  const styles = useStyles(buildStyles);
  const {palette, bubble, signal} = useTheme();
  const tokens = bubbleFor(palette, bubble, signal);
  const {fontScale} = useWindowDimensions();
  const reduce = useReduceMotion();
  const open = useRef(new Animated.Value(reduce ? 1 : 0)).current;
  const dotsOnly = item?.dotsOnly === true;
  const silent = hidden || dotsOnly;
  const visible = (!!parts || dotsOnly) && !hidden;
  const closing = item?.closing === true;
  useEffect(() => {
    if (!visible || reduce) {
      open.setValue(reduce ? 1 : 0);
      return;
    }
    const animation = closing
      ? Animated.timing(open, {toValue: 0, duration: TYPING_TEXT_MS, useNativeDriver: true})
      : Animated.spring(open, {...TYPING_OPEN, toValue: 1, useNativeDriver: true});
    animation.start();
    return () => animation.stop();
  }, [open, visible, reduce, closing]);
  if (!parts && !dotsOnly) return null;
  const shape = item?.shape;
  const joined = shape?.shapePosition === 'last' || shape?.shapePosition === 'middle';
  const many = parts && (item?.names.length ?? 0) >= 3;
  const face = !dotsOnly && !!item?.memberId && !!directory && shape?.conversation !== 'dm';
  const name = !dotsOnly && item && !many && (shape?.showName ?? true);
  const corners = shape?.corners;
  return (
    <View accessible={!silent} accessibilityRole="text" accessibilityLabel={silent ? undefined : parts?.label}
      accessibilityElementsHidden={silent} importantForAccessibility={silent ? 'no-hide-descendants' : undefined}
      pointerEvents="none" testID={hidden ? 'typing-reserved' : 'composer-typing'}
      style={[styles.row, joined && styles.joined, hidden && styles.hidden]}>
      <Animated.View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.line, !reduce && {opacity: open}]}>
        {face && <View style={styles.face}>
          <Avatar directory={directory} memberId={item.memberId} size={CONV.bubbleAvatar} ground="muted" />
        </View>}
        <View style={styles.column}>
          {name && <Text numberOfLines={1} style={styles.name}>{item.names[0]}</Text>}
          <Animated.View testID="typing-bubble" style={[
            styles.bubble, {backgroundColor: tokens.other.bg, borderRadius: tokens.radius},
            many ? styles.summary : {height: typingSlotHeight(fontScale), width: CONV.typingWidth},
            corners && {borderTopLeftRadius: corners.topLeft},
            !reduce && {transformOrigin: 'left bottom', transform: [{scale: open.interpolate({
              inputRange: [0, 1], outputRange: [0.62, 1],
            })}]},
          ]}>
            {many ? (
              <View style={styles.countLine}>
                <Text numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                  style={[styles.count, {color: tokens.other.fg, flexShrink: 1}]}>
                  {parts.lead.map(piece => piece.text).join('')}
                </Text>
                <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                  style={[styles.count, {color: tokens.other.fg, flexShrink: 1}]}>
                  {parts.tail}
                </Text>
              </View>
            ) : <RespondingDots human paused={hidden} />}
          </Animated.View>
        </View>
      </Animated.View>
    </View>
  );
}

/** 도착한 글의 실제 폭과 높이까지 면만 늘린다. 본문은 처음부터 끝 폭으로 조판해 줄 수가 바뀌지 않는다. */
export function GrowBubble({children, fill, radius, topLeft}: {
  children: React.ReactNode; fill: string; radius: number; topLeft?: number;
}) {
  const styles = useStyles(buildStyles);
  const reduce = useReduceMotion();
  const {fontScale} = useWindowDimensions();
  const [size, setSize] = useState<{width: number; height: number}>();
  const progress = useRef(new Animated.Value(0)).current;
  const ink = useRef(new Animated.Value(0)).current;
  const [done, setDone] = useState(reduce);
  useEffect(() => {
    if (reduce) { setDone(true); return; }
    if (!size || done) return;
    const run = Animated.parallel([
      Animated.spring(progress, {...TYPING_GROW, toValue: 1, useNativeDriver: false}),
      Animated.timing(ink, {toValue: 1, duration: TYPING_TEXT_MS, useNativeDriver: true}),
    ]);
    run.start(({finished}) => { if (finished) setDone(true); });
    return () => run.stop();
  }, [reduce, progress, ink, size, done]);
  const growing = !done && !reduce;
  const from = (start: number, end: number) => progress.interpolate({inputRange: [0, 1], outputRange: [start, end]});
  const clip = growing && size ? {
    position: 'absolute' as const, left: 0, top: 0, overflow: 'hidden' as const, backgroundColor: fill,
    borderRadius: radius, borderTopLeftRadius: topLeft ?? radius,
    width: from(CONV.typingWidth, size.width), height: from(typingSlotHeight(fontScale), size.height),
  } : undefined;
  // 글은 끝 폭으로 앉아 있고 자라는 면이 그 글을 잘라 보인다. 완성된 말풍선이 따로 비치면 윤곽이 둘로 보인다.
  // 위를 붙들고 아래로 자란다: 앞 말풍선과의 사이가 벌어지지 않고, 끝을 따라가는 일은 목록이 한다.
  // 나무의 꼴은 자라는 동안과 끝난 뒤가 같다: 글을 다시 마운트하지 않는다.
  return (
    <View style={clip && size} onLayout={growing && !size ? e => {
      const {width, height} = e.nativeEvent.layout;
      setSize({width, height});
    } : undefined}>
      <Animated.View style={clip} testID={growing ? 'typing-grow' : undefined}>
        <Animated.View style={[
          clip && size && {position: 'absolute', left: 0, top: 0, width: size.width},
          growing && {opacity: ink.interpolate({inputRange: [0, 1 / 3, 1], outputRange: [0, 0, 1]})},
        ]}>{children}</Animated.View>
        {growing && (
          <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
            style={[styles.dots, {height: typingSlotHeight(fontScale), opacity: ink.interpolate({inputRange: [0, 0.5, 1], outputRange: [1, 0, 0]})}]}>
            <RespondingDots human />
          </Animated.View>
        )}
      </Animated.View>
    </View>
  );
}

/** 시각 칸은 말풍선이 다 자란 뒤에 선다. 자리와 맞춤은 처음부터 끝 모습 그대로라 줄이 움직이지 않는다. */
export function GrowTime({style, ...rest}: ViewProps) {
  const reduce = useReduceMotion();
  const ink = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduce) { ink.setValue(1); return; }
    const run = Animated.timing(ink, {toValue: 1, delay: TYPING_TIME.delay, duration: TYPING_TIME.duration, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [ink, reduce]);
  return <Animated.View {...rest} style={[style, {opacity: ink}]} />;
}

const buildStyles = (color: Palette) => StyleSheet.create({
  row: {paddingHorizontal: SAFE_GUTTER, paddingTop: space.lg - CONV.rowPadY, paddingBottom: CONV.rowPadY},
  joined: {paddingTop: bubbleStack.gap / 2},
  line: {flexDirection: 'row', alignItems: 'flex-end'},
  face: {width: bubbleColumn, alignItems: 'flex-start'},
  column: {alignItems: 'flex-start', flexShrink: 1, gap: bubbleStack.gap},
  name: {paddingLeft: space.md, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.textMuted},
  bubble: {justifyContent: 'center'},
  summary: {maxWidth: '100%', minHeight: line.body + 2 * CONV.bubblePadY, paddingHorizontal: space.md, paddingVertical: space.sm},
  countLine: {flexDirection: 'row', alignItems: 'center'},
  count: {fontSize: font.meta, lineHeight: line.meta},
  mini: {position: 'absolute', left: SAFE_GUTTER, right: '50%', bottom: JUMP_LATEST_GAP - CONV.composerTopAir, paddingRight: space.xl, alignItems: 'flex-start'},
  miniPill: {
    height: TOUCH_TARGET, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: space.sm,
    paddingHorizontal: space.lg, borderRadius: radius.pill, boxShadow: color.elevationRest,
    // 유리 밑에 바닥을 깐다: 읽던 글이 얼굴과 점 뒤로 비치면 누가 쓰는지 읽히지 않는다.
    backgroundColor: conversationFloor(color),
  },
  miniFaced: {paddingLeft: space.sm},
  miniFaces: {flexDirection: 'row'},
  miniNext: {marginLeft: -space.sm, borderRadius: radius.pill, boxShadow: `0 0 0 2px ${conversationFloor(color)}`},
  miniCount: {color: color.text, flexShrink: 1},
  hidden: {opacity: 0},
  // 쓰는 중이던 폭 안에 그대로 둔다: 면이 자라도 점은 자리를 옮기지 않는다.
  dots: {position: 'absolute', left: 0, top: 0, width: CONV.typingWidth, justifyContent: 'center'},
});
