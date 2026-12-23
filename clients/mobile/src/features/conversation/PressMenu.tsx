import React, {createContext, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject} from 'react';
import {
  AccessibilityInfo,
  Animated,
  findNodeHandle,
  Image,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {BAR_CONTROL_MAX_SCALE, STRIP_GLYPH_MAX_SCALE} from '../../design/atoms';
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
import {LiftedPressable} from '../../design/LiftedPress';
import {usePalette, useStyles} from '../../design/theme';
import {DISABLED_OPACITY, ds2Radius, font, line, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {haptics} from '../../lib/haptics';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {ConversationFooterContext, keyboardPaneLift} from './ConversationLayout';
import {FrozenBubbleFlow} from './bubbleFlow';
import {HeldMessageContext} from './rowContexts';
import {alignTo, emojiCell, placePressMenu, PRESS_MENU, type PressAnchor} from './pressMenuLayout';
import {growFrom, PressBackdrop, PressModal, usePressControl, type PressMenuControl} from './pressLayer';
import {ROW_FACE} from './rowFace';
import type {PressDragSink} from './useLongPress';

// =============================================================================
// 꾹 누르기 메뉴의 그릇 (#8126, 확정 시안 phone-ui-a #press — owner 2026-12-23). 무엇을 할 수 있는지는 `MessageActionSheet` 가 정하고,
// 여기는 자리 · 움직임 · 닫는 길만 안다. 자리는 `pressMenuLayout.ts` 가 셈한다.
//
// - **누른 글은 제자리에 남는다.** 목록의 줄을 덮개에 한 번 더 그리고(`held`), 덮개가 서면 목록의 줄은 비켜 선다(`onLifted`).
// - **떼지 않고 밀어 고르기**: 손가락의 뒷일은 목록의 줄이 받아 `dragRef` 로 넘긴다. 어느 칸 위인지는 그린 자리로 셈한다 — 움직이는 중의
//   측정값은 시작 크기를 말한다.
// - 흐린 바탕과 닫는 약속은 `pressLayer.tsx` 가 진다(얼굴 카드와 같은 것).
// =============================================================================

export type {PressMenuControl};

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
  /** 떠 있는 것이 누른 것의 사본이 아니라 새로 선 카드(홈의 미리 보기)다: 작은 데서 나타나고, 누르면 이 일을 한다. */
  heldPress?: {label: string; run: (menu: PressMenuControl) => void};
  /**
   * 누른 것이 목록의 글이 아니다(머리의 ⋮ · 홈의 줄 · 동그란 단추). 자리를 잰 그대로 쓴다: 글 줄의 안팎 여백을 빼지 않고, 대화 판처럼 자판만큼
   * 올라가 있지도 않다.
   */
  exact?: boolean;
  /** 요청이 이미 나가 되돌릴 수 없는 동안 — 바탕 · escape 로 닫히지 않는다. */
  locked?: boolean;
  /** 주인이 닫으려 한다. 닫는 움직임이 끝나면 `onClose` 를 부른다. */
  closing?: boolean;
  backdropTestID?: string;
  onClose: () => void;
  testID?: string;
}

export function PressMenu({testID, ...stage}: PressMenuProps): React.JSX.Element {
  return (
    <PressModal testID={testID} locked={stage.locked} onClose={stage.onClose}>
      {lower => <Stage {...stage} lower={lower} />}
    </PressModal>
  );
}

function Stage({
  anchor, end, start, held, strip, view, width: menuWidth = PRESS_MENU.width, estimate, children, accessibilityLabel, dismissLabel, dragRef, onLifted, heldPress, exact = false, locked = false, closing = false, backdropTestID = 'sheet-backdrop', onClose, lower,
}: Omit<PressMenuProps, 'testID'> & {lower: (run: () => void) => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const {width, height} = useWindowDimensions();
  const reduceMotion = useReduceMotionRef();

  const footer = useContext(ConversationFooterContext);
  // 자판이 올린 만큼은 네이티브 변환이라 잰 자리에 들어 있지 않다(`lib/keyboardPane.tsx`). 열린 순간의 값이다.
  const [lift] = useState(() => (!exact && Keyboard.isVisible() ? keyboardPaneLift(Keyboard.metrics()?.height ?? 0, insets.bottom, footer) : 0));
  const measured = anchor ?? {x: 0, width, y: height / 2 + lift, height: 0};
  // 글의 줄은 누름 여백까지 그린다(`held` 의 바깥 여백). 잰 자리 그대로 서야 하는 것(`exact`)은 그만큼 미리 들인다.
  const row = exact ? {...measured, x: measured.x + ROW_FACE.outer, width: measured.width - 2 * ROW_FACE.outer} : measured;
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
  const from = measured.x + start;
  const to = measured.x + measured.width - (exact ? 0 : ROW_FACE.inner);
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
  const {control, leaving} = usePressControl({
    play: done => {
      // 목록의 줄이 먼저 돌아온다. 떠 있던 글은 그 위에서 걷힌다.
      onLifted?.(false);
      if (reduceMotion.current) return done();
      const timing = {toValue: 0, duration: PRESS_MENU_CLOSE_MS, easing: EASE_OUT};
      Animated.parallel([
        Animated.timing(open, {...timing, useNativeDriver: true}),
        Animated.timing(shift, {...timing, useNativeDriver: true}),
        Animated.timing(blur, {...timing, useNativeDriver: false}),
      ]).start(done);
    },
    onClose,
    lower,
  });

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
  }, [place.shift, shift, reduceMotion, leaving]);

  const drawn = useRef(boxHeight);
  useEffect(() => {
    if (drawn.current === boxHeight) return;
    drawn.current = boxHeight;
    if (reduceMotion.current) box.setValue(boxHeight);
    else Animated.timing(box, {toValue: boxHeight, duration: PRESS_MENU_OPEN_MS, easing: EASE_OUT, useNativeDriver: false}).start();
  }, [boxHeight, box, reduceMotion]);

  useEffect(() => {
    if (closing) control.close();
  }, [closing, control]);
  const dismiss = locked ? noop : control.close;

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
  }, [dragRef, control, leaving]);

  // ---- 장 바꾸기 ----------------------------------------------------------------
  const menuRef = useRef<View>(null);
  const scrollRef = useRef<ScrollView>(null);
  const seen = useRef(view);
  useEffect(() => {
    const changed = seen.current !== view;
    seen.current = view;
    scrolled.current = 0;
    // 큰 글자에서 아래로 내린 채 장을 바꾸면 새 장의 머리(확인의 물음)가 위로 밀려 안 보인다.
    if (changed) scrollRef.current?.scrollTo({y: 0, animated: false});
    if (changed && !reduceMotion.current) {
      swap.setValue(0);
      Animated.timing(swap, {toValue: 1, duration: PRESS_MENU_SWAP_MS, easing: EASE_OUT, useNativeDriver: true}).start();
    }
    // 화면을 듣는 사람은 메뉴의 첫 줄(누가 언제 쓴 무슨 글인지, 또는 「뒤로」)에서 시작한다.
    const node = menuRef.current === null ? null : findNodeHandle(menuRef.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }, [view, swap, reduceMotion]);

  const context = useMemo(() => ({hot, items, menu: control}), [hot, items, control]);
  const cut = place.frame.height < row.height;

  return (
      <View style={styles.root} accessibilityViewIsModal onAccessibilityEscape={dismiss} accessibilityLabel={accessibilityLabel}>
        <PressBackdrop amount={blur} label={dismissLabel} locked={locked} onPress={dismiss} testID={backdropTestID} />
        <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, {transform: [{translateY: shift}]}]}>
          {anchor === null ? null : (
            <LiftedPressable
              disabled={heldPress === undefined}
              pointerEvents={heldPress === undefined ? 'none' : 'auto'}
              accessible={heldPress !== undefined}
              accessibilityRole={heldPress === undefined ? undefined : 'button'}
              accessibilityLabel={heldPress?.label}
              accessibilityElementsHidden={heldPress === undefined}
              importantForAccessibility={heldPress === undefined ? 'no-hide-descendants' : 'yes'}
              onPress={() => heldPress?.run(control)}
              style={[styles.held, {top: place.frame.top, height: place.frame.height, left: row.x - ROW_FACE.outer, width: row.width + 2 * ROW_FACE.outer}, cut && styles.cut]}
              testID="held-message">
              <Animated.View
                style={{
                  marginTop: place.inset,
                  opacity: heldPress === undefined ? 1 : open.interpolate({inputRange: [0, 0.5, 1], outputRange: [0, 1, 1]}),
                  transform: [{scale: open.interpolate({inputRange: [0, 1], outputRange: [heldPress === undefined ? HELD_FROM : CARD_FROM, 1]})}],
                }}>
                <HeldMessageContext.Provider value>
                  <FrozenBubbleFlow top={row.y}>{held}</FrozenBubbleFlow>
                </HeldMessageContext.Provider>
              </Animated.View>
            </LiftedPressable>
          )}
          <Animated.View
            pointerEvents="box-none"
            style={[
              styles.menuSpot,
              {left: menuLeft, width: menuWidth},
              place.side === 'below' ? {top: place.menuEdge} : {bottom: height - place.menuEdge},
              growFrom(open, 0.3, menuWidth, boxHeight, end ? 0.9 : 0.1, place.side === 'below' ? 0 : 1),
            ]}>
            <Animated.View style={[styles.menu, {height: box}]} testID="press-menu">
              <View style={styles.clip}>
                <ScrollView
                  ref={scrollRef}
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
              style={[styles.strip, {left: stripLeft, top: place.stripTop, width: stripWidth}, growFrom(open, 0.4, stripWidth, PRESS_MENU.stripHeight, end ? 0.92 : 0.08, 1)]}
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

function noop(): void {}

/** 누르던 글이 눌린 크기에서 제 크기로 돌아온다. */
const HELD_FROM = 0.965;
/** 새로 서는 카드는 더 작은 데서 자란다. */
const CARD_FROM = 0.86;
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

export function PressMenuItem({icon, title, detail, value, detailWarn = false, danger = false, quiet = false, disabled = false, busy = false, onPress, testID}: {
  icon: ConvIconName;
  title: string;
  detail?: string | undefined;
  /** 오른쪽의 옅은 값(고정한 메시지의 개수). */
  value?: string | undefined;
  detailWarn?: boolean;
  danger?: boolean;
  /** 「뒤로」처럼 물러선 줄. */
  quiet?: boolean;
  disabled?: boolean;
  /** 왕복 중. 흐리게 하지 않고 낭독과 낱말로만 말한다. */
  busy?: boolean;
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
      accessibilityLabel={value === undefined ? title : `${title}, ${value}`}
      accessibilityHint={detail}
      accessibilityState={disabled || busy ? {disabled: disabled === true, busy: busy === true} : undefined}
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
        <Text lineBreakStrategyIOS="hangul-word" style={[styles.itemTitle, danger && styles.danger, quiet && styles.quiet]}>{title}</Text>
        {detail ? <Text style={[styles.itemDetail, detailWarn && styles.warn]}>{detail}</Text> : null}
      </View>
      {value === undefined ? null : <Text style={styles.itemValue}>{value}</Text>}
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
    itemValue: {fontSize: font.body, lineHeight: line.heading, color: color.textMuted, fontVariant: ['tabular-nums']},
    itemDetail: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    danger: {color: color.danger},
    quiet: {color: color.textMuted},
    warn: {color: color.warn},
  });
