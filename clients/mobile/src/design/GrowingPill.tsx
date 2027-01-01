import React, {useEffect, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  Animated,
  findNodeHandle,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
  type LayoutChangeEvent,
} from 'react-native';

import {useReduceMotion} from '../lib/useReduceMotion';
import {BAR_CONTROL_MAX_SCALE} from './atoms';
import {GlassSurface} from './glass';
import {SHELL_ICONS} from './icons';
import {MENU_CLOSE_SPRING, MENU_OPEN_SPRING} from './motion';
import {useStyles} from './theme';
import {BUTTON, ds2Radius, font, line, PRESSED_OPACITY, SAFE_GUTTER, SHEET, space, TOUCH_TARGET, type Palette} from './tokens';

// =============================================================================
// 자라는 알약 (#8097, 확정 시안 talk-top 3-A). 유리 알약 하나에 누르는 자리가 둘이다: 왼쪽 글은 제 일을 하고, 오른쪽 낱말은 알약을 카드로 키운다.
//
// 그려지는 유리는 38이고 누르는 상자는 44다. 유리만 위아래로 `INSET` 만큼 안쪽에 그린다 — 자르는 상자 밖으로 `hitSlop` 을 내면 손이 닿지 않는다.
// 접혀 있을 때의 폭은 글이 정한다. 그 폭을 재 두었다가 펴는 동안에만 폭과 높이를 숫자로 준다. 유리의 조상에는 불투명도를 걸지 않는다(`glass.tsx`).
// 떠 있는 상자라 자라도 밑의 글은 움직이지 않는다.
// =============================================================================

const INSET = (TOUCH_TARGET - BUTTON.smallHeight) / 2;
const ARROW = 15;
const CROSS = 18;
/** 카드 내용은 창 높이의 이만큼까지 서고 넘치면 안에서 스크롤한다 — 가장 큰 글자에서도 닫기가 화면에 남는다. */
const BODY_SHARE = 0.45;

export function GrowingPill({
  open,
  icon,
  label,
  spoken,
  more,
  closeLabel,
  onPress,
  onMore,
  onFold,
  onClose,
  children,
  testID,
}: {
  open: boolean;
  icon: ImageSourcePropType;
  label: string;
  /** 왼쪽 글의 낭독 이름. */
  spoken: string;
  /** 카드를 펴는 낱말. */
  more: string;
  closeLabel: string;
  onPress: () => void;
  onMore: () => void;
  /** 낭독의 「뒤로」 손짓으로 접는다. */
  onFold: () => void;
  /** ✕ — 카드의 내용을 치운다. */
  onClose: () => void;
  children: React.ReactNode;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const still = useReduceMotion(false);
  const {width: windowWidth, height: windowHeight} = useWindowDimensions();
  const full = windowWidth - 2 * SAFE_GUTTER;
  const [rest, setRest] = useState({width: 0, height: TOUCH_TARGET});
  const [content, setContent] = useState(0);
  // 펴져 있거나 접히는 중이다. 다 접히면 폭을 다시 글에 맡긴다.
  const [grown, setGrown] = useState(open);
  if (open && !grown) setGrown(true);
  const body = Math.min(content, Math.round(windowHeight * BODY_SHARE));
  const grow = useRef(new Animated.Value(0)).current;
  const first = useRef<View>(null);
  const door = useRef<View>(null);
  const ready = content > 0;

  useEffect(() => {
    if (!grown || (open && !ready)) return undefined;
    const settle = () => {
      if (!open) setGrown(false);
    };
    if (still) {
      grow.setValue(open ? 1 : 0);
      settle();
      return undefined;
    }
    const motion = Animated.spring(grow, {
      toValue: open ? 1 : 0,
      ...(open ? MENU_OPEN_SPRING : MENU_CLOSE_SPRING),
      // 폭과 높이가 움직인다.
      useNativeDriver: false,
    });
    motion.start(({finished}) => {
      if (finished) settle();
    });
    return () => motion.stop();
  }, [grow, grown, open, ready, still]);

  // 펴면 첫 줄에서, 접으면 연 자리에서 이어 읽는다.
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    const handle = findNodeHandle(open ? first.current : door.current);
    if (handle !== null) AccessibilityInfo.setAccessibilityFocus(handle);
  }, [open]);

  const onLayout = ({nativeEvent}: LayoutChangeEvent) => {
    if (grown) return;
    const {width, height} = nativeEvent.layout;
    setRest(was => (was.width === width && was.height === height ? was : {width, height}));
  };
  const between = (from: number, to: number) => grow.interpolate({inputRange: [0, 1], outputRange: [from, to]});
  const chipInk = grow.interpolate({inputRange: [0, 0.38], outputRange: [1, 0], extrapolate: 'clamp'});
  const bodyInk = grow.interpolate({inputRange: [0.35, 1], outputRange: [0, 1], extrapolate: 'clamp'});
  const hidden = (yes: boolean) => ({
    accessibilityElementsHidden: yes,
    importantForAccessibility: yes ? ('no-hide-descendants' as const) : ('auto' as const),
    pointerEvents: yes ? ('none' as const) : ('box-none' as const),
  });
  return (
    <Animated.View
      onAccessibilityEscape={open ? onFold : undefined}
      onLayout={onLayout}
      style={[styles.root, {maxWidth: full}, grown && {width: between(rest.width, full), height: between(rest.height, rest.height + body)}]}
      testID={testID}>
      <View pointerEvents="none" style={styles.paint}>
        <GlassSurface radius={space.xl} style={StyleSheet.absoluteFill} testID={`${testID}-glass`} />
        {grown ? <Animated.View style={[styles.solid, {opacity: bodyInk}]} /> : null}
      </View>
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={spoken}
          onPress={onPress}
          style={({pressed}) => [styles.main, pressed && styles.pressed]}
          testID={`${testID}-go`}>
          <Image source={icon} style={styles.arrow} />
          <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.label}>{label}</Text>
        </Pressable>
        <Animated.View {...hidden(open)} style={{opacity: chipInk}}>
          <Pressable
            ref={door}
            accessibilityRole="button"
            accessibilityState={{expanded: open}}
            onPress={onMore}
            style={({pressed}) => [styles.more, pressed && styles.pressed]}
            testID={`${testID}-more`}>
            <View style={styles.chip}>
              <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.word}>{more}</Text>
            </View>
          </Pressable>
        </Animated.View>
      </View>
      {grown ? (
        <Animated.View {...hidden(!open)} style={[styles.bodyClip, {top: rest.height - INSET, opacity: bodyInk}]}>
          <ScrollView
            alwaysBounceVertical={false}
            onContentSizeChange={(_width, height) => setContent(height)}
            style={[styles.body, {width: full, height: ready ? body : Math.round(windowHeight * BODY_SHARE)}]}
            testID={`${testID}-body`}>
            <View ref={first} collapsable={false}>{children}</View>
          </ScrollView>
        </Animated.View>
      ) : null}
      {grown ? (
        <Animated.View {...hidden(!open)} style={[styles.closeSlot, {height: rest.height, opacity: bodyInk}]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={closeLabel}
            onPress={onClose}
            style={({pressed}) => [styles.close, pressed && styles.pressed]}
            testID={`${testID}-close`}>
            <Image source={SHELL_ICONS.x} style={styles.cross} />
          </Pressable>
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}

/** 카드의 한 줄. 갈 곳이 있을 때만 단추다. */
export function GrowingPillRow({children, trailing, hint, onPress, testID}: {
  children: React.ReactNode;
  trailing?: React.ReactNode;
  /** 누르면 일어나는 일(낭독). */
  hint: string;
  onPress?: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const inside = (
    <>
      <View style={styles.rowText}>{children}</View>
      {trailing}
    </>
  );
  if (onPress === undefined) return <View accessible style={styles.item} testID={testID}>{inside}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={hint}
      onPress={onPress}
      style={({pressed}) => [styles.item, pressed && styles.itemPressed]}
      testID={testID}>
      {inside}
    </Pressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 유리가 놓일 자리를 지킨다: 누르는 상자가 위로 `INSET` 더 나간다.
    root: {minHeight: TOUCH_TARGET, top: -INSET},
    paint: {position: 'absolute', left: 0, right: 0, top: INSET, bottom: INSET, borderRadius: space.xl, boxShadow: color.elevationRest},
    solid: {...StyleSheet.absoluteFill, borderRadius: space.xl, backgroundColor: color.surface},
    row: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: TOUCH_TARGET},
    main: {flexShrink: 1, minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingLeft: space.md, paddingRight: space.sm},
    arrow: {width: ARROW, height: ARROW, tintColor: color.text},
    label: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text, fontVariant: ['tabular-nums']},
    more: {minHeight: TOUCH_TARGET, justifyContent: 'center', paddingRight: space.xs},
    chip: {paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: ds2Radius.pill, backgroundColor: color.surfacePressed},
    word: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    pressed: {opacity: PRESSED_OPACITY},
    bodyClip: {position: 'absolute', left: 0, right: 0, bottom: INSET, overflow: 'hidden', borderBottomLeftRadius: space.xl, borderBottomRightRadius: space.xl},
    body: {flexGrow: 0},
    closeSlot: {position: 'absolute', right: 0, top: 0, justifyContent: 'center'},
    close: {width: TOUCH_TARGET, height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    cross: {width: CROSS, height: CROSS, tintColor: color.icon},
    item: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.md,
      minHeight: TOUCH_TARGET,
      paddingHorizontal: space.md,
      paddingVertical: space.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: `${color.text}${SHEET.dividerAlpha}`,
    },
    itemPressed: {backgroundColor: color.surfacePressed},
    rowText: {flex: 1, gap: space.xs},
  });
