import React, {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject} from 'react';
import {
  AccessibilityInfo,
  Animated,
  findNodeHandle,
  Image,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {SafeAreaProvider, useSafeAreaInsets} from 'react-native-safe-area-context';
import {BAR_CONTROL_MAX_SCALE, STRIP_GLYPH_MAX_SCALE} from '../../design/atoms';
import {blurSupported, glassMaterial, useReduceTransparency} from '../../design/glass';
import {CONV_ICONS, CONV_ICON_SIZE, type ConvIconName} from '../../design/icons';
import {
  EASE_OUT,
  PRESS_EMOJI_DELAY_MS,
  PRESS_EMOJI_STAGGER_MS,
  PRESS_MENU_CLOSE_MS,
  PRESS_MENU_OPEN_MS,
  PRESS_MENU_SWAP_MS,
  PRESS_MENU_SWAP_OFFSET,
  REACTION_SPRING,
  REACTION_SPRING_REST,
} from '../../design/motion';
import {HANDOFF_WATCHDOG_MS} from '../../design/PageSheet';
import {usePalette, useStyles, useTheme} from '../../design/theme';
import {DISABLED_OPACITY, ds2Radius, font, line, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {haptics} from '../../lib/haptics';
import {useDismissOnEntry} from '../../lib/useDismissOnEntry';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {keyboardPaneLift} from './ConversationLayout';
import {HeldMessageContext} from './rowContexts';
import {alignTo, emojiCell, placePressMenu, PRESS_MENU, type PressAnchor} from './pressMenuLayout';
import {ROW_FACE} from './rowFace';
import type {PressDragSink} from './useLongPress';

// =============================================================================
// 꾹 누르기 메뉴의 그릇 (#8126, 확정 시안 phone-ui-a #press — owner 2026-12-23). 무엇을 할 수 있는지는 `MessageActionSheet` 가 정하고,
// 여기는 자리 · 움직임 · 닫는 길만 안다. 자리는 `pressMenuLayout.ts` 가 셈한다.
//
// - **누른 글은 제자리에 남는다.** 목록의 줄을 덮개에 한 번 더 그리고(`held`), 덮개가 서면 목록의 줄은 비켜 선다(`onLifted`).
// - **흐린 바탕은 투명도로 나타나지 않는다.** 흐림을 품은 층의 조상에 알파를 걸면 iOS 가 흐림을 빼 버린다(`design/glass.tsx`). 세기만 0 에서
//   올린다. 투명도 줄이기가 켜져 있거나 흐림 모듈이 없으면 테마의 가림막 색 한 겹이다.
// - **떼지 않고 밀어 고르기**: 손가락의 뒷일은 목록의 줄이 받아 `dragRef` 로 넘긴다. 어느 칸 위인지는 그린 자리로 셈한다 — 움직이는 중의
//   측정값은 시작 크기를 말한다.
// - **닫는 길**은 시트(`PageSheet`)와 같은 약속이다: `onClose` 먼저, 행동 나중, 행동은 한 번. 다른 Modal 을 띄우는 행동은 iOS 가 이 Modal 을
//   다 내렸다고 알린 뒤에 부른다(#5417).
// =============================================================================

export interface PressMenuControl {
  close: () => void;
  /** 닫고 나서 한 번 부른다. */
  closeThen: (action: () => void) => void;
  /** 이 Modal 이 다 내려간 뒤에 부른다. `stay` 면 `onClose` 를 부르지 않는다(같은 주인이 다음 화면을 잇는다). */
  handoff: (action: () => void, stay?: boolean) => void;
}

interface Target {
  y: number;
  height: number;
  press: () => void;
}
const ItemsContext = createContext<{hot: string | null; items: Map<string, Target>; menu: PressMenuControl} | null>(null);

export interface PressStripItem {
  key: string;
  label: string;
  selected?: boolean;
  /** 글자(이모지) 또는 아이콘. */
  glyph: string | {icon: ConvIconName};
  onPick: (menu: PressMenuControl) => void;
  testID: string;
}

export interface PressMenuProps {
  /** 목록의 줄이 있던 자리(창 좌표). 재지 못했으면 `null` 이고, 글 없이 메뉴만 선다. */
  anchor: (PressAnchor & {x: number; width: number}) | null;
  /** 글이 오른쪽 끝에 붙는가(내 글). */
  end: boolean;
  /** 줄 안에서 글이 시작하는 자리(남의 글). */
  start: number;
  held: React.ReactNode;
  strip: readonly PressStripItem[];
  /** 메뉴의 지금 장. 바뀌면 같은 자리에서 새 줄이 들어온다. */
  view: string;
  width?: number;
  /** 그리기 전의 어림 높이. 그린 뒤에는 잰 값을 쓴다. */
  estimate: number;
  children: React.ReactNode;
  accessibilityLabel: string;
  dismissLabel: string;
  dragRef?: MutableRefObject<PressDragSink | null>;
  onLifted?: (lifted: boolean) => void;
  onClose: () => void;
  testID?: string;
}

const HAS_DISMISS_SIGNAL = Platform.select({ios: true, default: false});

export function PressMenu({testID, ...stage}: PressMenuProps): React.JSX.Element {
  const {onClose} = stage;
  const [shown, setShown] = useState(true);
  const after = useRef<(() => void) | null>(null);
  const handed = useRef(false);
  const watchdog = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finish = useCallback(() => {
    if (watchdog.current !== null) clearTimeout(watchdog.current);
    watchdog.current = null;
    const run = after.current;
    after.current = null;
    run?.();
  }, []);
  const lower = useCallback((run: () => void) => {
    after.current = run;
    handed.current = true;
    if (!HAS_DISMISS_SIGNAL) return finish();
    watchdog.current = setTimeout(finish, HANDOFF_WATCHDOG_MS);
    setShown(false);
  }, [finish]);
  // 기다리는 도중 주인이 걷으면 신호는 오지 않는다. 뒷일은 그때 한 번 부른다.
  useEffect(() => finish, [finish]);
  return (
    <Modal
      visible={shown}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
      onDismiss={() => {
        if (after.current !== null) finish();
        else if (!handed.current) onClose();
      }}
      testID={testID}>
      <SafeAreaProvider>
        <Stage {...stage} lower={lower} />
      </SafeAreaProvider>
    </Modal>
  );
}

function Stage({
  anchor, end, start, held, strip, view, width: menuWidth = PRESS_MENU.width, estimate, children, accessibilityLabel, dismissLabel, dragRef, onLifted, onClose, lower,
}: Omit<PressMenuProps, 'testID'> & {lower: (run: () => void) => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const {width, height} = useWindowDimensions();
  const reduceMotion = useReduceMotionRef();

  // 자판이 올린 만큼은 네이티브 변환이라 잰 자리에 들어 있지 않다(`lib/keyboardPane.tsx`). 열린 순간의 값이다.
  const [lift] = useState(() => (Keyboard.isVisible() ? keyboardPaneLift(Keyboard.metrics()?.height ?? 0, insets.bottom) : 0));
  const row = anchor ?? {x: 0, width, y: height / 2 + lift, height: 0};
  const cells = strip.length;
  const cell = emojiCell(width, Math.max(1, cells));
  const [natural, setNatural] = useState<Readonly<Record<string, number>>>({});
  const side = useRef<'below' | 'above' | undefined>(undefined);
  const menuHeight = natural[view] ?? estimate;
  const place = placePressMenu({
    anchor: {y: row.y - lift, height: row.height}, screenHeight: height, top: insets.top, bottom: insets.bottom,
    menuHeight, hasStrip: cells > 0, keep: side.current,
  });
  side.current ??= place.side;
  const boxHeight = Math.min(menuHeight, place.menuMax);
  const from = row.x + start;
  const to = row.x + row.width - ROW_FACE.inner;
  const stripWidth = cells * cell + 2 * PRESS_MENU.stripPadX;
  const stripLeft = alignTo(end, from - space.xs, to + space.xs, stripWidth, width);
  const menuLeft = alignTo(end, from, to, menuWidth, width);

  // ---- 움직임 -----------------------------------------------------------------
  const open = useRef(new Animated.Value(0)).current;
  const blur = useRef(new Animated.Value(0)).current;
  const shift = useRef(new Animated.Value(0)).current;
  const pops = useRef(strip.map(() => new Animated.Value(0))).current;
  const swap = useRef(new Animated.Value(1)).current;
  const box = useRef(new Animated.Value(boxHeight)).current;
  const leaving = useRef(false);
  const running = useRef<(() => void) | null>(null);

  useEffect(() => {
    Keyboard.dismiss();
    onLifted?.(true);
    if (reduceMotion.current) {
      open.setValue(1);
      blur.setValue(1);
      pops.forEach(value => value.setValue(1));
      return undefined;
    }
    const timing = {toValue: 1, duration: PRESS_MENU_OPEN_MS, easing: EASE_OUT};
    const near = end ? [...pops].reverse() : pops;
    const all = Animated.parallel([
      Animated.timing(open, {...timing, useNativeDriver: true}),
      Animated.timing(blur, {...timing, useNativeDriver: false}),
      Animated.sequence([
        Animated.delay(PRESS_EMOJI_DELAY_MS),
        Animated.stagger(PRESS_EMOJI_STAGGER_MS, near.map(value =>
          Animated.spring(value, {toValue: 1, ...REACTION_SPRING, ...REACTION_SPRING_REST, useNativeDriver: true}))),
      ]),
    ]);
    all.start();
    return () => all.stop();
    // 서는 순간 한 번이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const firstShift = useRef(true);
  useEffect(() => {
    if (leaving.current) return;
    if (firstShift.current && place.shift === 0) {
      firstShift.current = false;
      return;
    }
    firstShift.current = false;
    if (reduceMotion.current) shift.setValue(place.shift);
    else Animated.timing(shift, {toValue: place.shift, duration: PRESS_MENU_OPEN_MS, easing: EASE_OUT, useNativeDriver: true}).start();
  }, [place.shift, shift, reduceMotion]);

  const drawn = useRef(boxHeight);
  useEffect(() => {
    if (drawn.current === boxHeight) return;
    drawn.current = boxHeight;
    if (reduceMotion.current) box.setValue(boxHeight);
    else Animated.timing(box, {toValue: boxHeight, duration: PRESS_MENU_OPEN_MS, easing: EASE_OUT, useNativeDriver: false}).start();
  }, [boxHeight, box, reduceMotion]);

  // ---- 닫는 길 ----------------------------------------------------------------
  const leave = useCallback((run: () => void) => {
    if (leaving.current) return;
    leaving.current = true;
    // 목록의 줄이 먼저 돌아온다. 떠 있던 글은 그 위에서 걷힌다.
    onLifted?.(false);
    const done = () => {
      const last = running.current;
      running.current = null;
      last?.();
    };
    running.current = run;
    if (reduceMotion.current) return done();
    const timing = {toValue: 0, duration: PRESS_MENU_CLOSE_MS, easing: EASE_OUT};
    Animated.parallel([
      Animated.timing(open, {...timing, useNativeDriver: true}),
      Animated.timing(shift, {...timing, useNativeDriver: true}),
      Animated.timing(blur, {...timing, useNativeDriver: false}),
    ]).start(done);
  }, [onLifted, open, shift, blur, reduceMotion]);
  // 닫는 도중 주인이 걷어도 행동은 한 번 불린다.
  useEffect(() => () => {
    const last = running.current;
    running.current = null;
    last?.();
  }, []);
  const latest = useRef({onClose, lower});
  latest.current = {onClose, lower};
  const control = useMemo<PressMenuControl>(() => ({
    close: () => leave(() => latest.current.onClose()),
    closeThen: action => leave(() => {
      latest.current.onClose();
      action();
    }),
    handoff: (action, stay = false) => leave(() => latest.current.lower(() => {
      if (!stay) latest.current.onClose();
      action();
    })),
  }), [leave]);
  useDismissOnEntry(onClose);

  // ---- 떼지 않고 밀어 고르기 -------------------------------------------------------
  const items = useRef(new Map<string, Target>()).current;
  const [hot, setHot] = useState<string | null>(null);
  const scrolled = useRef(0);
  const spots = useRef({place, boxHeight, menuLeft, menuWidth, stripLeft, cell, strip, items});
  spots.current = {place, boxHeight, menuLeft, menuWidth, stripLeft, cell, strip, items};
  useEffect(() => {
    if (dragRef === undefined) return undefined;
    let origin: {x: number; y: number} | null = null;
    let live = false;
    let over: string | null = null;
    const at = (x: number, y: number): string | null => {
      const s = spots.current;
      const top = s.place.stripTop + s.place.shift;
      if (s.strip.length > 0 && y >= top - PRESS_MENU.gap && y <= top + PRESS_MENU.stripHeight + PRESS_MENU.gap / 2) {
        const index = Math.floor((x - s.stripLeft - PRESS_MENU.stripPadX) / s.cell);
        return s.strip[index]?.key ?? null;
      }
      if (x < s.menuLeft || x > s.menuLeft + s.menuWidth) return null;
      const menuTop = s.place.menuEdge + s.place.shift - (s.place.side === 'above' ? s.boxHeight : 0);
      const inside = y - menuTop;
      if (inside < 0 || inside > s.boxHeight) return null;
      const point = inside + scrolled.current;
      for (const [key, target] of s.items) if (point >= target.y && point < target.y + target.height) return key;
      return null;
    };
    const show = (key: string | null) => {
      if (key === over) return;
      over = key;
      setHot(key);
      if (key !== null) haptics.event('reactionCandidateChanged');
    };
    const sink: PressDragSink = {
      move: (x, y) => {
        origin ??= {x, y};
        if (!live && Math.hypot(x - origin.x, y - origin.y) < PRESS_MENU.dragStart) return;
        live = true;
        show(leaving.current ? null : at(x, y));
      },
      end: (x, y) => {
        const key = live && !leaving.current ? at(x, y) : null;
        live = false;
        origin = null;
        show(null);
        if (key === null) return;
        const picked = spots.current.strip.find(item => item.key === key);
        if (picked) picked.onPick(control);
        else spots.current.items.get(key)?.press();
      },
      cancel: () => {
        live = false;
        origin = null;
        show(null);
      },
    };
    dragRef.current = sink;
    return () => {
      if (dragRef.current === sink) dragRef.current = null;
    };
  }, [dragRef, control]);

  // ---- 장 바꾸기 ----------------------------------------------------------------
  const menuRef = useRef<View>(null);
  const seen = useRef(view);
  useEffect(() => {
    const changed = seen.current !== view;
    seen.current = view;
    scrolled.current = 0;
    if (changed && !reduceMotion.current) {
      swap.setValue(0);
      Animated.timing(swap, {toValue: 1, duration: PRESS_MENU_SWAP_MS, easing: EASE_OUT, useNativeDriver: true}).start();
    }
    // 화면을 듣는 사람은 메뉴의 첫 줄(누가 언제 쓴 무슨 글인지, 또는 「뒤로」)에서 시작한다.
    const node = menuRef.current === null ? null : findNodeHandle(menuRef.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }, [view, swap, reduceMotion]);

  const grow = (from0: number, boxWidth: number, tall: number, originX: number, originY: number) => ({
    opacity: open.interpolate({inputRange: [0, 0.4, 1], outputRange: [0, 1, 1]}),
    transform: [
      {translateX: open.interpolate({inputRange: [0, 1], outputRange: [(1 - from0) * (originX - 0.5) * boxWidth, 0]})},
      {translateY: open.interpolate({inputRange: [0, 1], outputRange: [(1 - from0) * (originY - 0.5) * tall, 0]})},
      {scale: open.interpolate({inputRange: [0, 1], outputRange: [from0, 1]})},
    ],
  });
  const context = useMemo(() => ({hot, items, menu: control}), [hot, items, control]);
  const cut = place.frame.height < row.height;

  return (
      <View style={styles.root} accessibilityViewIsModal onAccessibilityEscape={control.close} accessibilityLabel={accessibilityLabel}>
        <Backdrop amount={blur} />
        <Pressable accessibilityRole="button" accessibilityLabel={dismissLabel} onPress={control.close} style={StyleSheet.absoluteFill} testID="sheet-backdrop" />
        <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, {transform: [{translateY: shift}]}]}>
          {anchor === null ? null : (
            <View
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[styles.held, {top: place.frame.top, height: place.frame.height, left: row.x - ROW_FACE.outer, width: row.width + 2 * ROW_FACE.outer}, cut && styles.cut]}
              testID="held-message">
              <Animated.View style={{marginTop: place.inset, transform: [{scale: open.interpolate({inputRange: [0, 1], outputRange: [HELD_FROM, 1]})}]}}>
                <HeldMessageContext.Provider value>{held}</HeldMessageContext.Provider>
              </Animated.View>
            </View>
          )}
          <Animated.View
            pointerEvents="box-none"
            style={[
              styles.menuSpot,
              {left: menuLeft, width: menuWidth},
              place.side === 'below' ? {top: place.menuEdge} : {bottom: height - place.menuEdge},
              grow(0.3, menuWidth, boxHeight, end ? 0.9 : 0.1, place.side === 'below' ? 0 : 1),
            ]}>
            <Animated.View style={[styles.menu, {height: box}]} testID="press-menu">
              <View style={styles.clip}>
                <ScrollView
                  bounces={false}
                  scrollEnabled={menuHeight > boxHeight}
                  showsVerticalScrollIndicator={menuHeight > boxHeight}
                  scrollEventThrottle={16}
                  onScroll={event => { scrolled.current = event.nativeEvent.contentOffset.y; }}
                  testID="sheet-scroll">
                  <ItemsContext.Provider value={context}>
                    <Animated.View style={{opacity: swap, transform: [{translateX: swap.interpolate({inputRange: [0, 1], outputRange: [PRESS_MENU_SWAP_OFFSET, 0]})}]}}>
                      {/* 장마다 새로 서서 높이를 스스로 알린다 — 앞 장과 높이가 같아도. */}
                      <View
                        key={view}
                        ref={menuRef}
                        onLayout={event => {
                          const tall = event.nativeEvent.layout.height;
                          setNatural(prev => (prev[view] === tall ? prev : {...prev, [view]: tall}));
                        }}>
                        {children}
                      </View>
                    </Animated.View>
                  </ItemsContext.Provider>
                </ScrollView>
              </View>
            </Animated.View>
          </Animated.View>
          {cells > 0 ? (
            <Animated.View
              style={[styles.strip, {left: stripLeft, top: place.stripTop, width: stripWidth}, grow(0.4, stripWidth, PRESS_MENU.stripHeight, end ? 0.92 : 0.08, 1)]}
              testID="quick-reactions">
              {strip.map((item, index) => (
                <Pressable
                  key={item.key}
                  accessibilityRole="button"
                  accessibilityState={{selected: item.selected === true}}
                  accessibilityLabel={item.label}
                  onPress={() => item.onPick(control)}
                  style={({pressed}) => [styles.cell, {width: cell}, pressed && styles.cellPressed]}
                  testID={item.testID}>
                  <Animated.View style={[styles.pop, {transform: [{scale: pops[index] ?? 1}]}, hot === item.key && styles.hotEmoji]}>
                    {typeof item.glyph === 'string' ? (
                      <Text style={styles.emoji} maxFontSizeMultiplier={STRIP_GLYPH_MAX_SCALE}>{item.glyph}</Text>
                    ) : (
                      <View style={styles.plus}><Glyph icon={item.glyph.icon} /></View>
                    )}
                  </Animated.View>
                  {item.selected ? <View style={styles.mine} testID={`${item.testID}-mine`} /> : null}
                </Pressable>
              ))}
            </Animated.View>
          ) : null}
        </Animated.View>
      </View>
  );
}

/** 누르던 글이 눌린 크기에서 제 크기로 돌아온다. */
const HELD_FROM = 0.965;
/** 바탕의 흐림 세기(1~100). */
const BACKDROP_BLUR = 28;

function Backdrop({amount}: {amount: Animated.Value}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {scheme} = useTheme();
  const material = glassMaterial(useReduceTransparency(), blurSupported());
  const Blur = useMemo(() => {
    if (material !== 'blur') return null;
    const {BlurView} = require('expo-blur') as typeof import('expo-blur');
    return Animated.createAnimatedComponent(BlurView);
  }, [material]);
  if (Blur === null) {
    return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.scrim, {opacity: amount}]} testID="press-backdrop-scrim" />;
  }
  return (
    <Blur
      pointerEvents="none"
      intensity={amount.interpolate({inputRange: [0, 1], outputRange: [0, BACKDROP_BLUR]})}
      tint={scheme === 'light' ? 'light' : 'dark'}
      style={StyleSheet.absoluteFill}
      testID="press-backdrop-blur"
    />
  );
}

function Glyph({icon, danger = false}: {icon: ConvIconName; danger?: boolean}): React.JSX.Element {
  const palette = usePalette();
  return (
    <Image
      accessibilityElementsHidden
      source={CONV_ICONS[icon]}
      style={{width: CONV_ICON_SIZE[icon], height: CONV_ICON_SIZE[icon], tintColor: danger ? palette.danger : palette.text}}
    />
  );
}

export function PressMenuItem({icon, title, detail, detailWarn = false, danger = false, quiet = false, disabled = false, onPress, testID}: {
  icon: ConvIconName;
  title: string;
  detail?: string | undefined;
  detailWarn?: boolean;
  danger?: boolean;
  /** 「뒤로」처럼 물러선 줄. */
  quiet?: boolean;
  disabled?: boolean;
  onPress: (menu: PressMenuControl) => void;
  testID: string;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const context = useContext(ItemsContext);
  const press = useRef(onPress);
  press.current = onPress;
  const items = context?.items;
  useEffect(() => () => void items?.delete(testID), [items, testID]);
  if (context === null) return null;
  const {hot, menu} = context;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={detail}
      accessibilityState={disabled ? {disabled: true} : undefined}
      disabled={disabled}
      onPress={() => onPress(menu)}
      onLayout={event => {
        const {y, height} = event.nativeEvent.layout;
        if (disabled) context.items.delete(testID);
        else context.items.set(testID, {y, height, press: () => press.current(menu)});
      }}
      style={({pressed}) => [styles.item, (pressed || hot === testID) && styles.itemHot, disabled && styles.itemOff]}
      testID={testID}>
      <Glyph icon={icon} danger={danger} />
      <View style={styles.itemText}>
        <Text style={[styles.itemTitle, danger && styles.danger, quiet && styles.quiet]}>{title}</Text>
        {detail ? <Text style={[styles.itemDetail, detailWarn && styles.warn]}>{detail}</Text> : null}
      </View>
    </Pressable>
  );
}

/** 메뉴의 맨 위: 언제 쓴 글인지. 듣는 사람에게는 누가 쓴 무슨 글인지까지 말한다 — 떠 있는 글은 읽히지 않는다. */
export function PressMenuCaption({day, time, edited, spoken}: {day: string; time: string; edited?: string | undefined; spoken: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View accessible accessibilityLabel={spoken} style={styles.caption} testID="sheet-caption">
      <View style={styles.when}>
        <Text style={styles.captionText} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>{day}</Text>
        <Text style={styles.captionText} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID="sheet-time">{time}</Text>
      </View>
      {edited ? <Text style={styles.captionText} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID="sheet-edited-at">{edited}</Text> : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    scrim: {backgroundColor: color.scrim},
    held: {position: 'absolute'},
    cut: {overflow: 'hidden'},
    strip: {
      position: 'absolute',
      height: PRESS_MENU.stripHeight,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: space.xs,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationFloat,
    },
    cell: {height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    cellPressed: {borderRadius: radius.pill, backgroundColor: color.surfacePressed},
    pop: {alignItems: 'center', justifyContent: 'center'},
    emoji: {fontSize: 26, lineHeight: line.display},
    hotEmoji: {transform: [{translateY: -PRESS_MENU.gap}, {scale: 1.3}]},
    plus: {width: 32, height: 32, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: color.surfacePressed},
    mine: {position: 'absolute', bottom: 0, width: 5, height: 5, borderRadius: radius.pill, backgroundColor: color.accent},
    menuSpot: {position: 'absolute'},
    menu: {
      borderRadius: ds2Radius.card,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      boxShadow: color.elevationFloat,
    },
    clip: {flex: 1, overflow: 'hidden', borderRadius: ds2Radius.card},
    caption: {paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.xs},
    when: {flexDirection: 'row', flexWrap: 'wrap', columnGap: space.xs},
    captionText: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, fontVariant: ['tabular-nums']},
    item: {minHeight: PRESS_MENU.rowHeight, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm},
    itemHot: {backgroundColor: color.surfacePressed},
    itemOff: {opacity: DISABLED_OPACITY},
    itemText: {flex: 1},
    itemTitle: {fontSize: font.body, lineHeight: line.heading, color: color.text},
    itemDetail: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    danger: {color: color.danger},
    quiet: {color: color.textMuted},
    warn: {color: color.warn},
  });
