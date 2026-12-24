import type {ChannelActionKey} from '@momo/core/features/channels/actionModel';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Animated, Image, PanResponder, ScrollView, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../../design/atoms';
import {CONV_ICONS, HOME_ICONS} from '../../../design/icons';
import {LiftedPressable} from '../../../design/LiftedPress';
import {EASE_OUT} from '../../../design/motion';
import {SwipeRow, type OpenSwipeRef, type SwipeAction} from '../../../design/SwipeRow';
import {usePalette, useStyles} from '../../../design/theme';
import {font, line, PRESSED_OPACITY, radius, space, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {haptics} from '../../../lib/haptics';
import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import {RespondingDots} from '../../agents/RespondingDots';
import {Avatar} from '../../conversation/Avatar';
import {holdDim} from '../../conversation/holdDim';
import {useLongPress, type PressDragSink} from '../../conversation/useLongPress';
import {FaceStatusDot} from '../../presence/StatusDot';
import {channelRowAccessibilityActions, channelRowActionItems, channelRowActionKeyOf, NOTHING_COPIED, type ChannelRowTarget} from '../../sidebar/channelRowActions';
import {useRowStatusDot} from '../../sidebar/useRowStatusDot';
import {isUnread, type HomeRow} from './homeRows';

// 첫 화면 목록의 조각 (#8126, 확정 시안 phone-ui-b2): 얼굴 · 안 읽은 수 · 한 줄 · 고정한 한 줄 · 이름을 훑는 줄.

/** 시안 수치(pt). */
const HOME_LIST = {
  face: 44, slimFace: 32, pinFace: 54, pinWidth: 74, row: 68, slimRow: 52,
  badge: 22, mark: 20, slimMark: 16, letter: 22, bigLetter: 58,
} as const;

// ---- 얼굴 -------------------------------------------------------------------------

/** 줄의 얼굴. 채널은 마지막에 말한 사람 얼굴 위에 # 이 앉고, 말한 사람이 없거나 작은 자리면 # 만 선다. */
export function HomeFace({row, directory, size, ground, plain = false}: {
  row: HomeRow;
  directory: Directory;
  size: number;
  /** 얼굴이 서는 바탕 — 점과 표의 틈 색. */
  ground: string;
  /** 채널을 얼굴 없이 # 로만(고정한 한 줄 · 이름 차례 · 미리 보기 머리). */
  plain?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const status = useRowStatusDot(row.row, directory);
  const glyph = row.row.isPrivate ? HOME_ICONS.lock : HOME_ICONS.hash;
  const corner = size >= HOME_LIST.face ? radius.row : radius.badge;
  const box = {width: size, height: size};
  if (row.faceId === null || (row.kind === 'channel' && plain)) {
    return (
      <View style={[styles.tile, box, {borderRadius: row.kind === 'person' ? size / 2 : corner}]} testID="home-face-tile">
        <Image source={row.kind === 'channel' ? glyph : row.kind === 'agent' ? HOME_ICONS.bot : HOME_ICONS.user} style={{width: size * 0.46, height: size * 0.46, tintColor: palette.icon}} />
      </View>
    );
  }
  const mark = size >= HOME_LIST.face ? HOME_LIST.mark : HOME_LIST.slimMark;
  return (
    <View style={box}>
      <Avatar directory={directory} memberId={row.faceId} size={size} squareRadius={corner} />
      {row.kind === 'channel' ? (
        <View style={[styles.mark, {width: mark, height: mark, borderColor: ground}]} testID={row.row.isPrivate ? 'home-row-lock' : 'home-row-hash'}>
          <Image source={glyph} style={styles.markGlyph} />
        </View>
      ) : status !== null ? (
        <View style={styles.dotRoom}>
          <FaceStatusDot face={HOME_LIST.slimFace} tone={status.tone} kind={row.row.isAgent ? 'agent' : 'human'} ground={ground} testID="home-row-status-dot" />
        </View>
      ) : null}
    </View>
  );
}

/** 안 읽은 수. 나를 부른 글이 있으면 잉크 `@N`, 알림을 끈 대화는 흐리다. */
function UnreadBadge({row}: {row: HomeRow}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const {emphasis, mentionCount, muted} = row.row;
  if (emphasis.chip === null) return null;
  const called = mentionCount > 0 && !muted;
  return (
    <View style={[styles.badge, called && styles.badgeInk, muted && styles.badgeQuiet]} testID={called ? 'home-badge-mention' : muted ? 'home-badge-muted' : 'home-badge-unread'}>
      <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.badgeText, called && styles.badgeInkText, muted && styles.badgeQuietText]}>{emphasis.chip.glyphs}</Text>
    </View>
  );
}

// ---- 한 줄 ------------------------------------------------------------------------

export type HomeAct = 'read' | 'mute' | 'pin';
/** 미리 보기를 세울 자리(창 좌표). */
export interface RowSpot {
  y: number;
  height: number;
}

export interface LatestRowProps {
  row: HomeRow;
  directory: Directory;
  /** 이름 차례의 낮은 줄. */
  slim: boolean;
  /** 「안 읽음」을 보는 사이 읽은 줄. */
  settled: boolean;
  /** 방금 다녀온 대화. 값이 바뀔 때마다 한 번 비친다. */
  flash: number;
  pinned: boolean;
  canPin: boolean;
  busy: boolean;
  target: ChannelRowTarget | null;
  openRef: OpenSwipeRef;
  dragRef: React.MutableRefObject<PressDragSink | null>;
  onSwiping: (on: boolean) => void;
  onPress: () => void;
  onPeek: (spot: RowSpot | null) => void;
  onAct: (act: HomeAct) => void;
  onRunAction: (key: ChannelActionKey) => void;
  onHeight?: (height: number) => void;
}

const FLASH_MS = 1_100;
const PIN_ACTION = 'home:pin';
/** 화면 낭독에서는 같은 메뉴를 연다. 「요청 취소」가 그 맨 위에 있다. */
const CANCEL_ACTION = 'home:cancel-request';

export function LatestRow({row, directory, slim, settled, flash, pinned, canPin, busy, target, openRef, dragRef, onSwiping, onPress, onPeek, onAct, onRunAction, onHeight}: LatestRowProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const host = useRef<View>(null);
  const unread = isUnread(row);
  const {muted, handle, title} = row.row;
  const waiting = row.untaken?.runId !== undefined;
  const items = useMemo(() => (target === null ? [] : channelRowActionItems(target, NOTHING_COPIED, formatMessage)), [target, formatMessage]);
  const actions = useMemo(() => {
    const known = channelRowAccessibilityActions(items);
    if (target === null) return known;
    return [
      ...(waiting ? [{name: CANCEL_ACTION, label: formatMessage('mobile.home.cancelRequest')}] : []),
      ...known,
      ...(canPin ? [{name: PIN_ACTION, label: formatMessage(pinned ? 'mobile.home.unpin' : 'mobile.home.pin')}] : []),
    ];
  }, [items, target, waiting, canPin, pinned, formatMessage]);
  const longPress = useLongPress({
    enabled: target !== null,
    onHold: holdDim,
    dragRef,
    onFire: () => {
      let spot: RowSpot | null = null;
      host.current?.measureInWindow?.((_x, y, _width, height) => {
        if (height > 0) spot = {y, height};
      });
      onPeek(spot);
    },
  });
  const glow = useRef(new Animated.Value(0)).current;
  const reduceMotion = useReduceMotionRef();
  useEffect(() => {
    if (flash === 0) return undefined;
    glow.setValue(1);
    // 동작 줄이기에서는 옅어지는 움직임 없이 같은 시간만 비친다.
    const run = reduceMotion.current
      ? Animated.sequence([Animated.delay(FLASH_MS), Animated.timing(glow, {toValue: 0, duration: 0, useNativeDriver: true})])
      : Animated.timing(glow, {toValue: 0, duration: FLASH_MS, delay: FLASH_MS / 4, easing: EASE_OUT, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [flash, glow, reduceMotion]);

  const state = target?.readState ?? null;
  const read: SwipeAction | null =
    state === null || state.latestSeq === 0
      ? null
      : {key: 'read', label: formatMessage(unread ? 'mobile.home.read' : 'mobile.home.unread'), icon: unread ? CONV_ICONS.mailOpen : CONV_ICONS.mail, tone: 'agent', onPress: () => onAct('read')};
  const left: SwipeAction[] = target === null ? [] : [
    {key: 'mute', label: formatMessage(muted ? 'mobile.moreMenu.unmute' : 'mobile.moreMenu.mute'), icon: muted ? CONV_ICONS.bell : CONV_ICONS.bellOff, tone: 'quiet', onPress: () => onAct('mute')},
    ...(canPin ? [{key: 'pin', label: formatMessage(pinned ? 'mobile.home.unpin' : 'mobile.home.pin'), icon: pinned ? CONV_ICONS.unpin : CONV_ICONS.pin, tone: 'ink' as const, onPress: () => onAct('pin')}] : []),
  ];
  const strong = unread && !muted;
  const name = (
    <>
      <Text numberOfLines={1} style={[styles.name, strong && styles.nameUnread]}>{title}</Text>
      {handle ? <Text numberOfLines={1} style={styles.handle}>{handle}</Text> : null}
      {muted ? <Image source={CONV_ICONS.bellOff} style={styles.muted} testID="home-row-muted" /> : null}
    </>
  );
  return (
    <SwipeRow right={read} left={left} openRef={openRef} onSwiping={onSwiping}>
      {moved => (
        <LiftedPressable
          ref={host}
          onLayout={onHeight === undefined ? undefined : event => onHeight(event.nativeEvent.layout.height)}
          accessibilityRole="button"
          accessibilityLabel={row.accessibilityLabel}
          accessibilityState={{busy}}
          accessibilityActions={actions.length > 0 ? actions : undefined}
          onAccessibilityAction={event => {
            if (event.nativeEvent.actionName === PIN_ACTION) return onAct('pin');
            if (event.nativeEvent.actionName === CANCEL_ACTION) return onPeek(null);
            const key = channelRowActionKeyOf(event.nativeEvent.actionName);
            if (key !== null) onRunAction(key);
          }}
          onPress={() => {
            if (openRef.current !== null) return openRef.current();
            onPress();
          }}
          {...longPress.pressTiming}
          onLongPress={longPress.onLongPress}
          {...longPress.handlers}
          style={({pressed}) => [styles.row, slim && styles.rowSlim, moved && styles.rowMoved, pressed && styles.rowPressed]}
          testID={`home-row-${row.id}`}>
          <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.glow, {opacity: glow}]} />
          <HomeFace row={row} directory={directory} size={slim ? HOME_LIST.slimFace : HOME_LIST.face} ground={moved ? palette.surface : palette.bg} plain={slim} />
          {slim || row.words === null ? (
            <>
              {/* 이름 차례이거나 아직 보일 글이 없는 줄: 이름과 수가 한 줄이다. */}
              <View style={[styles.head, styles.grow, settled && styles.settled]}>
                {name}
                {slim || row.time === '' ? null : <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.time}>{row.time}</Text>}
              </View>
              <UnreadBadge row={row} />
            </>
          ) : (
            <View style={[styles.grow, settled && styles.settled]}>
              <View style={styles.head}>
                {name}
                <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.time}>{row.time}</Text>
              </View>
              <View style={styles.second}>
                  <Text numberOfLines={strong ? 2 : 1} lineBreakStrategyIOS="hangul-word" style={[styles.words, strong && styles.wordsUnread, row.working && styles.wordsWorking, row.untaken !== null && styles.wordsUntaken]} testID="home-row-words">
                    {row.words}
                  </Text>
                  {row.working ? <RespondingDots /> : null}
                  {row.working ? <View style={styles.grow} /> : null}
                  <UnreadBadge row={row} />
                </View>
            </View>
          )}
        </LiftedPressable>
      )}
    </SwipeRow>
  );
}

// ---- 고정한 대화 --------------------------------------------------------------------

export function PinnedRow({rows, directory, onPress, onPeek, canPeek}: {
  rows: readonly HomeRow[];
  directory: Directory;
  onPress: (row: HomeRow) => void;
  onPeek: (row: HomeRow, spot: RowSpot | null) => void;
  canPeek: (row: HomeRow) => boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel={formatMessage('mobile.home.pins')} contentContainerStyle={styles.pins} testID="home-pins">
      {rows.map(row => (
        <PinTile key={row.id} row={row} directory={directory} onPress={() => onPress(row)} onPeek={canPeek(row) ? spot => onPeek(row, spot) : undefined} />
      ))}
    </ScrollView>
  );
}

function PinTile({row, directory, onPress, onPeek}: {row: HomeRow; directory: Directory; onPress: () => void; onPeek?: (spot: RowSpot | null) => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const host = useRef<View>(null);
  const unread = isUnread(row);
  const longPress = useLongPress({
    enabled: onPeek !== undefined,
    onFire: () => {
      let spot: RowSpot | null = null;
      host.current?.measureInWindow?.((_x, y, _width, height) => {
        if (height > 0) spot = {y, height};
      });
      onPeek?.(spot);
    },
  });
  return (
    <LiftedPressable
      ref={host}
      accessibilityRole="button"
      accessibilityLabel={row.accessibilityLabel}
      onPress={onPress}
      {...longPress.pressTiming}
      onLongPress={longPress.onLongPress}
      {...longPress.handlers}
      style={({pressed}) => [styles.pin, pressed && styles.pinPressed]}
      testID={`home-pin-${row.id}`}>
      <View>
        <HomeFace row={row} directory={directory} size={HOME_LIST.pinFace} ground={palette.bg} plain />
        {unread ? <View style={styles.pinBadge}><UnreadBadge row={row} /></View> : null}
        {row.working ? <View style={styles.pinWorking} testID="home-pin-working"><RespondingDots /></View> : null}
      </View>
      <Text numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.pinName, unread && styles.pinNameUnread]}>{row.row.title}</Text>
    </LiftedPressable>
  );
}

// ---- 이름을 훑는 줄 -------------------------------------------------------------------

/** 오른쪽 끝을 엄지로 훑으면 그 글자로 시작하는 줄로 간다. */
export function LetterRail({letters, room, onPick}: {
  letters: readonly string[];
  /** 쓸 수 있는 높이. 글자가 많으면 칸을 줄인다. */
  room: number;
  onPick: (at: number) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [on, setOn] = useState<number | null>(null);
  const [spoken, setSpoken] = useState(0);
  const cell = Math.min(HOME_LIST.letter, Math.max(1, Math.floor(room / Math.max(1, letters.length))));
  const latest = useRef({letters, cell, onPick, on});
  latest.current = {letters, cell, onPick, on};
  const pan = useMemo(() => {
    const go = (y: number) => {
      const now = latest.current;
      const at = Math.max(0, Math.min(now.letters.length - 1, Math.floor(y / now.cell)));
      if (at === now.on) return;
      now.on = at;
      setOn(at);
      setSpoken(at);
      haptics.selection();
      now.onPick(at);
    };
    let top = 0;
    const done = () => setOn(null);
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: event => {
        top = event.nativeEvent.pageY - event.nativeEvent.locationY;
        go(event.nativeEvent.locationY);
      },
      onPanResponderMove: event => go(event.nativeEvent.pageY - top),
      onPanResponderRelease: done,
      onPanResponderTerminate: done,
    });
  }, []);
  const step = (by: number) => {
    const at = Math.max(0, Math.min(letters.length - 1, spoken + by));
    setSpoken(at);
    onPick(at);
  };
  return (
    <View pointerEvents="box-none" style={styles.railSpot}>
      {on === null ? null : (
        <View pointerEvents="none" style={[styles.bigLetter, {top: on * cell + cell / 2 - HOME_LIST.bigLetter / 2}]}>
          <Text allowFontScaling={false} style={styles.bigLetterText}>{letters[on]}</Text>
        </View>
      )}
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={formatMessage('mobile.home.index')}
        accessibilityValue={{text: letters[spoken] ?? ''}}
        accessibilityActions={[{name: 'increment'}, {name: 'decrement'}]}
        onAccessibilityAction={event => step(event.nativeEvent.actionName === 'increment' ? 1 : -1)}
        style={styles.rail}
        {...pan.panHandlers}
        testID="home-letters">
        {letters.map((letter, at) => (
          <View key={letter} pointerEvents="none" style={[styles.letter, {height: cell}]}>
            <Text allowFontScaling={false} style={[styles.letterText, at === on && styles.letterOn]}>{letter}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    tile: {backgroundColor: color.surface, boxShadow: color.elevationRest, alignItems: 'center', justifyContent: 'center'},
    mark: {
      position: 'absolute', right: -space.xs, bottom: -space.xs, boxSizing: 'content-box',
      borderWidth: 2, borderRadius: radius.badge, backgroundColor: color.surface, alignItems: 'center', justifyContent: 'center',
    },
    // 큰 얼굴에서도 점은 작은 얼굴의 크기다 — 얼굴에 맞춰 키우면 이름보다 먼저 읽힌다(확정 시안).
    dotRoom: {position: 'absolute', right: 0, bottom: 0, width: HOME_LIST.slimFace, height: HOME_LIST.slimFace},
    markGlyph: {width: 12, height: 12, tintColor: color.textMuted},
    badge: {minWidth: HOME_LIST.badge, minHeight: HOME_LIST.badge, borderRadius: radius.pill, paddingHorizontal: space.xs, alignItems: 'center', justifyContent: 'center', backgroundColor: color.accent},
    badgeInk: {backgroundColor: color.primary},
    badgeQuiet: {backgroundColor: color.surfaceMuted},
    badgeText: {fontSize: font.meta, fontWeight: '700', color: color.onAccent, fontVariant: ['tabular-nums']},
    badgeInkText: {color: color.onPrimary},
    badgeQuietText: {color: color.textMuted},
    row: {minHeight: HOME_LIST.row, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: space.sm, paddingHorizontal: space.lg + space.xs},
    rowSlim: {minHeight: HOME_LIST.slimRow, paddingVertical: space.xs, paddingRight: space.xl + space.md},
    rowMoved: {backgroundColor: color.surface},
    rowPressed: {backgroundColor: color.surfacePressed},
    glow: {backgroundColor: color.surfacePressed},
    grow: {flex: 1, minWidth: 0},
    settled: {opacity: PRESSED_OPACITY},
    head: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    name: {flexShrink: 1, fontSize: font.body, lineHeight: line.body, fontWeight: '500', color: color.text},
    nameUnread: {fontWeight: '700'},
    handle: {flexShrink: 1, fontSize: font.meta, color: color.textMuted},
    muted: {width: 14, height: 14, tintColor: color.icon},
    time: {marginLeft: 'auto', paddingLeft: space.sm, fontSize: font.meta, color: color.textMuted, fontVariant: ['tabular-nums']},
    second: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    words: {flexShrink: 1, flexGrow: 1, minWidth: 0, fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    wordsUnread: {color: color.text},
    wordsWorking: {flexGrow: 0, color: color.agent},
    wordsUntaken: {color: color.warn},
    pins: {paddingHorizontal: space.sm, paddingBottom: space.sm},
    pin: {width: HOME_LIST.pinWidth, alignItems: 'center', gap: space.sm, paddingVertical: space.xs, borderRadius: radius.row},
    pinPressed: {backgroundColor: color.surfacePressed},
    pinBadge: {position: 'absolute', right: -space.sm, top: -space.xs},
    pinWorking: {position: 'absolute', alignSelf: 'center', bottom: -space.sm, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.pill, backgroundColor: color.surface, boxShadow: color.elevationRest},
    pinName: {width: '100%', textAlign: 'center', fontSize: font.meta, lineHeight: line.meta, fontWeight: '500', color: color.text},
    pinNameUnread: {fontWeight: '700'},
    railSpot: {position: 'absolute', right: 0},
    rail: {width: space.xl + space.md},
    letter: {alignItems: 'center', justifyContent: 'center'},
    letterText: {fontSize: font.label, fontWeight: '700', color: color.text},
    letterOn: {color: color.accentText, transform: [{translateX: -space.md}, {scale: 1.5}]},
    bigLetter: {position: 'absolute', right: HOME_LIST.bigLetter, width: HOME_LIST.bigLetter, height: HOME_LIST.bigLetter, borderRadius: radius.card, backgroundColor: color.primary, alignItems: 'center', justifyContent: 'center'},
    bigLetterText: {fontSize: font.title, fontWeight: '700', color: color.onPrimary},
  });
