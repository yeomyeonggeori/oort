import type {ChannelActionKey} from '@momo/core/features/channels/actionModel';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React, {createContext, memo, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {Animated, Image, PanResponder, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../../design/atoms';
import {CONV_ICONS, HOME_ICONS} from '../../../design/icons';
import {LiftedPressable} from '../../../design/LiftedPress';
import {EASE_OUT} from '../../../design/motion';
import {usePalette, useStyles} from '../../../design/theme';
import {DM_AGENTS, COMETTO_WORK, font, HOME_PANE, homeLook, line, radius, space, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {haptics} from '../../../lib/haptics';
import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import {ComettoSpot, wearsCometto, type ComettoTurn} from '../../agents/ComettoSpot';
import {RowAgentTag} from '../../agents/DmAgentTag';
import {RespondingDots} from '../../agents/RespondingDots';
import {agentTurnsInChannel, useAgentWorkingSignals} from '../../agents/workingSignal';
import {Avatar} from '../../conversation/Avatar';
import {holdDim} from '../../conversation/holdDim';
import type {MenuOrigin} from '../../conversation/MoreMenu';
import {useLongPress, type PressDragSink} from '../../conversation/useLongPress';
import {FaceStatusDot} from '../../presence/StatusDot';
import {channelRowAccessibilityActions, channelRowActionItems, channelRowActionKeyOf, NOTHING_COPIED, type ChannelRowTarget} from '../../sidebar/channelRowActions';
import {useRowStatusDot} from '../../sidebar/useRowStatusDot';
import {homeRowHeight} from './homeColumns';
import {isUnread, type HomeRow} from './homeRows';
import type {PinMover} from './usePinOrder';

// =============================================================================
// 홈 목록의 조각 (#8126, 확정 시안 phone-home-3): 얼굴 · 안 읽은 수 · 한 줄 · 이름을 훑는 줄.
//
//   사람 줄   이름 13 → 대표 얼굴과 수 → 고정 · 알림 끔 → 상태 한마디 → 시각  /  말풍선 한 줄 → 안 읽은 수
//   채널 줄   이름 17 → 고정 · 알림 끔 → 시각              /  「이름: 글」 한 줄 → 안 읽은 수
//
// - **어느 줄이나 높이가 같다**(`homeRowHeight`). 승인을 기다려도, 에이전트가 일해도, 글이 길어도 늘지 않는다 — 글은 한 줄로 자른다.
// - 승인 단추도, 승인을 뜻하는 색도 줄에는 없다. 그 일은 위의 카드와 인박스가 한다.
// - 자리가 모자라면 상태 한마디가 통째로 사라지고, 사람의 이름은 마지막에 「…」로 준다. 표시와
//   시각은 줄지 않는다.
// =============================================================================

/** 이름을 훑는 줄의 칸과 뜨는 글자(pt). */
const HOME_LIST = {letter: 22, bigLetter: 58} as const;
/** 큰 얼굴에서도 점은 이 얼굴의 크기다 — 얼굴에 맞춰 키우면 이름보다 먼저 읽힌다. */
const DOT_FACE = 32;

// ---- 얼굴 -------------------------------------------------------------------------

/** 채널은 # 타일(비공개는 자물쇠), 사람은 동그라미, 에이전트는 둥근 네모다. */
function RowFace({row, directory, ground}: {row: HomeRow; directory: Directory; ground?: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const status = useRowStatusDot(row.row, directory);
  if (row.kind === 'channel') {
    return (
      <View style={styles.tile} testID={row.row.isPrivate ? 'home-row-lock' : 'home-row-hash'}>
        <Image source={row.row.isPrivate ? HOME_ICONS.lock : HOME_ICONS.hash} style={styles.tileIcon} />
      </View>
    );
  }
  if (row.faceId === null) {
    return (
      <View style={[styles.tile, row.kind === 'person' && styles.tileRound]} testID="home-face-tile">
        <Image source={row.kind === 'agent' ? HOME_ICONS.bot : HOME_ICONS.user} style={styles.tileIcon} />
      </View>
    );
  }
  const face = <Avatar directory={directory} memberId={row.faceId} size={HOME_PANE.face} squareRadius={radius.row} ground={ground === undefined ? 'lift' : 'muted'} />;
  const cometto = row.kind === 'agent' && wearsCometto(memberFor(directory, row.faceId));
  return (
    <View style={styles.face}>
      {cometto ? <ComettoRowFace channelId={row.id} memberId={row.faceId} working={row.working && row.worker?.id === row.faceId} still={ground !== undefined} face={face} /> : face}
      {status === null ? null : (
        <View style={styles.dotRoom}>
          <FaceStatusDot face={DOT_FACE} tone={status.tone} kind={row.row.isAgent ? 'agent' : 'human'} ground={ground ?? palette.bg} testID="home-row-status-dot" />
        </View>
      )}
    </View>
  );
}

/** 이 목록이 보이는가. 덮였거나 옆 칸을 보는 동안에는 줄의 코메토가 서 있던 장에서 멈춘다. */
export const HomeLive = createContext(false);

/**
 * 1:1 줄에서 일하는 코메토(#8097, 확정 시안 「일하는 코메토」의 홈). 얼굴(44) 자리에 62로 넘쳐 서고 줄의 높이는 그대로다. 언제 일하는지는 줄이 말하는 것
 * (`row.working`)과 같고, 무엇을 하는지는 여기서 스스로 듣는다: 단계가 바뀔 때마다 줄을 다시 짓지 않는다.
 */
function ComettoRowFace({channelId, memberId, working, still, face}: {channelId: string; memberId: string; working: boolean; still: boolean; face: React.ReactElement}): React.JSX.Element | null {
  const live = useContext(HomeLive);
  const signal = agentTurnsInChannel(useAgentWorkingSignals(), channelId, Date.now()).find(each => uuidEq(each.memberId, memberId));
  // 신호가 먼저 걷혀도 줄이 「작업 중」인 동안은 하던 턴 그대로다.
  const last = useRef<ComettoTurn>(WORKING);
  if (signal !== undefined) last.current = signal;
  else if (!working) last.current = WORKING;
  return <ComettoSpot turn={working ? last.current : null} face={face} place="home" size={COMETTO_WORK.home} room={HOME_PANE.face} live={live && !still} />;
}
const WORKING: ComettoTurn = {state: 'working'};

/** 안 읽은 수의 알약. 나를 부른 글은 잉크 `@N`, 알림을 끈 대화는 흐리다. */
export function HomeCount({text, tone = 'new', testID}: {text: string; tone?: 'new' | 'called' | 'quiet'; testID: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={[styles.badge, tone === 'called' && styles.badgeInk, tone === 'quiet' && styles.badgeQuiet]} testID={testID}>
      <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.badgeText, tone === 'called' && styles.badgeInkText, tone === 'quiet' && styles.badgeQuietText]}>{text}</Text>
    </View>
  );
}

function RowCount({row}: {row: HomeRow}): React.JSX.Element | null {
  const {emphasis, mentionCount, muted} = row.row;
  if (emphasis.chip === null) return null;
  const tone = muted ? 'quiet' : mentionCount > 0 ? 'called' : 'new';
  return <HomeCount text={emphasis.chip.glyphs} tone={tone} testID={tone === 'called' ? 'home-badge-mention' : tone === 'quiet' ? 'home-badge-muted' : 'home-badge-unread'} />;
}

// ---- 한 줄 ------------------------------------------------------------------------

interface RowBodyProps {
  row: HomeRow;
  directory: Directory;
  pinned: boolean;
  /** 글자 배율. 줄의 높이와 상태 한마디의 자리가 같이 자란다. */
  scale: number;
}

/** 떠오른 줄: 꾹 누르면 메뉴 곁에, 끌면(`moving`) 한 단 밝은 면으로 손을 따라. 목록의 줄과 같은 자리에 같은 것이 선다. */
export function HeldRow({moving = false, ...row}: RowBodyProps & {moving?: boolean}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const ground = moving ? homeLook(palette).lift : palette.surface;
  return <View style={[styles.held, {height: homeRowHeight(row.scale), backgroundColor: ground}]} testID="home-row-held"><RowBody {...row} ground={ground} /></View>;
}

/** 얼굴과 두 줄. `ground` 는 떠오른 줄의 바탕이다. 목록의 줄에는 없다. */
function RowBody({row, directory, pinned, scale, ground}: RowBodyProps & {ground?: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {muted, handle, title} = row.row;
  const strong = isUnread(row) && !muted;
  const room = row.kind === 'channel';
  return (
    <>
      <RowFace row={row} directory={directory} ground={ground} />
      <View style={styles.grow}>
        <View style={styles.head}>
          {/* 말풍선이 없는 줄(채널 · 아직 글이 없는 대화)은 이름이 먼저 읽힌다. */}
          <Text numberOfLines={1} style={[styles.name, room || row.words === null ? styles.nameBig : styles.nameOver, strong && styles.nameUnread]} testID="home-row-name">{title}</Text>
          <RowAgentTag style={styles.agentCount} agentIds={row.row.agentIds} directory={directory} />
          {pinned ? <Image source={CONV_ICONS.pin} style={styles.mark} testID="home-row-pinned" /> : null}
          {muted ? <Image source={CONV_ICONS.bellOff} style={styles.mark} testID="home-row-muted" /> : null}
          {handle ? <Text numberOfLines={1} style={styles.handle}>{handle}</Text> : null}
          {row.note === null ? null : (
            // 남은 자리에만 선다. 한마디가 설 폭이 안 되면 보이지 않는 둘째 줄로 밀려 「…」 만 남지 않는다.
            <View style={[styles.noteRoom, {height: line.label * scale}]}>
              <View style={styles.noteHinge} />
              <Text numberOfLines={1} style={[styles.note, {flexBasis: HOME_PANE.noteLeast * scale}]} testID="home-row-note">{row.note}</Text>
            </View>
          )}
          {row.time === '' ? null : <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.time} testID="home-row-time">{row.time}</Text>}
        </View>
        {row.words === null ? null : room ? (
          <View style={styles.roomLine}>
            {row.worker === null ? (
              <Text numberOfLines={1} style={[styles.roomWords, strong && styles.roomWordsNew]} testID="home-row-words">{row.words}</Text>
            ) : (
              <View style={styles.roomWork}>
                <Avatar directory={directory} memberId={row.worker.id} size={HOME_PANE.tinyFace} squareRadius={HOME_PANE.tinyCorner} />
                <Text numberOfLines={1} style={styles.worker} testID="home-row-words">{row.worker.name}</Text>
                <RespondingDots />
              </View>
            )}
            <RowCount row={row} />
          </View>
        ) : (
          <View style={styles.said}>
            <View style={[styles.bubble, strong && styles.bubbleNew, ground !== undefined && styles.bubbleHeld, row.unspoken && styles.bubbleUnspoken, row.working && styles.bubbleWorking]} testID="home-row-bubble">
              <Text numberOfLines={1} style={[styles.bubbleWords, strong && styles.bubbleWordsNew, row.unspoken && styles.lead, row.working && styles.bubbleWordsWorking]} testID="home-row-words">
                {row.lead === null ? null : <Text style={styles.lead}>{row.lead}</Text>}
                {row.said}
              </Text>
              {row.working ? <RespondingDots /> : null}
            </View>
            <View style={styles.saidCount}><RowCount row={row} /></View>
          </View>
        )}
      </View>
      {row.words === null ? <RowCount row={row} /> : null}
    </>
  );
}

/** 줄이 부르는 일. 목록이 한 벌만 만들어 모든 줄에 건넨다 — 새 글 하나에 그 줄만 다시 그리게. */
export interface RowHands {
  open: (row: HomeRow) => void;
  /** 꾹 누른 줄의 메뉴. 자리를 못 재거나 화면 낭독이 열면 `origin` 이 없다. */
  menu: (row: HomeRow, origin: MenuOrigin | null) => void;
  pin: (row: HomeRow) => void;
  run: (row: HomeRow, key: ChannelActionKey) => void;
}

export interface LatestRowProps {
  row: HomeRow;
  directory: Directory;
  scale: number;
  /** 방금 다녀온 대화. 값이 바뀔 때마다 한 번 비친다. */
  flash: number;
  pinned: boolean;
  canPin: boolean;
  busy: boolean;
  target: ChannelRowTarget | null;
  /** 이 줄이 고정한 줄 가운데 몇 번째인가. 옮길 데가 없으면(혼자 고정됐거나 고정하지 않은 줄) 없다. */
  order?: {at: number; of: number; mover: PinMover} | null;
  dragRef: React.MutableRefObject<PressDragSink | null>;
  hands: RowHands;
}

const FLASH_MS = 1_100;
const PIN_ACTION = 'home:pin';
const UP_ACTION = 'home:move-up';
const DOWN_ACTION = 'home:move-down';
/** 화면 낭독에서는 같은 메뉴를 연다. 「요청 취소」가 그 맨 위에 있다. */
const CANCEL_ACTION = 'home:cancel-request';

function Row({row, directory, scale, flash, pinned, canPin, busy, target, order = null, dragRef, hands}: LatestRowProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const host = useRef<View>(null);
  const waiting = row.untaken?.runId !== undefined;
  // 얼굴의 점이 말하는 것은 화면 읽기에서도 이름에 붙는다. 점이 서지 않는 줄은 말할 것도 없다.
  const status = useRowStatusDot(row.row, directory);
  const items = useMemo(() => (target === null ? [] : channelRowActionItems(target, NOTHING_COPIED, formatMessage)), [target, formatMessage]);
  const at = order?.at ?? 0;
  const last = order === null ? 0 : order.of - 1;
  const actions = useMemo(() => {
    const known = channelRowAccessibilityActions(items);
    if (target === null) return known;
    return [
      ...(waiting ? [{name: CANCEL_ACTION, label: formatMessage('mobile.home.cancelRequest')}] : []),
      ...known,
      ...(canPin ? [{name: PIN_ACTION, label: formatMessage(pinned ? 'mobile.home.unpin' : 'mobile.home.pin')}] : []),
      ...(at > 0 ? [{name: UP_ACTION, label: formatMessage('mobile.home.moveUp')}] : []),
      ...(at < last ? [{name: DOWN_ACTION, label: formatMessage('mobile.home.moveDown')}] : []),
    ];
  }, [items, target, waiting, canPin, pinned, at, last, formatMessage]);
  // 메뉴를 연 손가락의 뒷일: 옮길 수 있는 줄이면 끌기, 아니면 메뉴 위로 밀어 고르기다. 누르기는 첫 그림의 받는 곳을 쥐므로 받는 곳은 하나고 안에서 가른다.
  const sink = useRef<() => PressDragSink | null>(() => null);
  sink.current = () => order?.mover ?? dragRef.current;
  const finger = useRef<PressDragSink>({
    move: (x, y) => sink.current()?.move(x, y),
    end: (x, y) => sink.current()?.end(x, y),
    cancel: () => sink.current()?.cancel(),
  });
  const longPress = useLongPress({
    enabled: target !== null,
    onHold: holdDim,
    dragRef: finger,
    onFire: from => {
      // 재기는 바로 답한다 — 답하지 않으면 메뉴만 선다.
      let origin: MenuOrigin | null = null;
      host.current?.measureInWindow?.((x, y, width, height) => {
        if (height <= 0) return;
        origin = {
          anchor: {x: x + space.sm, y, width: width - 2 * space.sm, height},
          held: <HeldRow row={row} directory={directory} pinned={pinned} scale={scale} />,
        };
        order?.mover.grab(row.id, y, from.y);
      });
      hands.menu(row, origin);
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
  return (
    <LiftedPressable
      ref={host}
      accessibilityRole="button"
      accessibilityLabel={[row.accessibilityLabel, status?.label, pinned ? formatMessage('timeline.pins.rowMark') : null].filter(Boolean).join(', ')}
      accessibilityState={{busy}}
      accessibilityActions={actions.length > 0 ? actions : undefined}
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === PIN_ACTION) return hands.pin(row);
        if (event.nativeEvent.actionName === CANCEL_ACTION) return hands.menu(row, null);
        if (event.nativeEvent.actionName === UP_ACTION) return order?.mover.step(row.id, -1);
        if (event.nativeEvent.actionName === DOWN_ACTION) return order?.mover.step(row.id, 1);
        const key = channelRowActionKeyOf(event.nativeEvent.actionName);
        if (key !== null) hands.run(row, key);
      }}
      onPress={() => hands.open(row)}
      {...longPress.pressTiming}
      onLongPress={longPress.onLongPress}
      {...longPress.handlers}
      style={({pressed}) => [styles.row, {height: homeRowHeight(scale)}, pressed && styles.rowPressed]}
      testID={`home-row-${row.id}`}>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.glow, {opacity: glow}]} />
      <RowBody row={row} directory={directory} pinned={pinned} scale={scale} />
    </LiftedPressable>
  );
}

/** 줄은 새 글마다 통째로 다시 지어진다(`homeRows`). 보이는 것이 그대로인 줄은 다시 그리지 않는다. */
export const LatestRow = memo(Row, (before, after) =>
  before.directory === after.directory && before.scale === after.scale && before.flash === after.flash && before.pinned === after.pinned &&
  before.canPin === after.canPin && before.busy === after.busy && before.dragRef === after.dragRef && before.hands === after.hands &&
  sameFields(before.order ?? null, after.order ?? null) && sameFields(before.target, after.target) && sameRow(before.row, after.row));

function sameRow(a: HomeRow, b: HomeRow): boolean {
  return a === b || (
    sameFields(flatRow(a.row), flatRow(b.row)) &&
    sameFields(a.worker, b.worker) && sameFields(a.untaken, b.untaken) &&
    sameFields({...a, row: null, worker: null, untaken: null, line: a.line?.seq}, {...b, row: null, worker: null, untaken: null, line: b.line?.seq}));
}

/** 값으로 견줄 수 있게: 새로 지은 배열과 객체는 내용이 같아도 다른 것으로 보인다. */
const flatRow = (row: HomeRow['row']) => ({...row, emphasis: row.emphasis.chip?.glyphs, agentIds: row.agentIds?.join()});

function sameFields(a: object | null, b: object | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const [one, other] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return Object.keys({...one, ...other}).every(key => Object.is(one[key], other[key]));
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

const buildStyles = (color: Palette) => {
  const {lift, resting} = homeLook(color);
  return StyleSheet.create({
    face: {width: HOME_PANE.face, height: HOME_PANE.face},
    dotRoom: {position: 'absolute', right: 0, bottom: 0, width: DOT_FACE, height: DOT_FACE},
    tile: {
      width: HOME_PANE.face, height: HOME_PANE.face, borderRadius: radius.row, alignItems: 'center', justifyContent: 'center',
      backgroundColor: lift, borderWidth: StyleSheet.hairlineWidth, borderColor: color.border,
    },
    tileRound: {borderRadius: radius.pill},
    tileIcon: {width: HOME_PANE.icon, height: HOME_PANE.icon, tintColor: color.textMuted},
    badge: {minWidth: HOME_PANE.count, minHeight: HOME_PANE.count, borderRadius: radius.pill, paddingHorizontal: HOME_PANE.countPadX, alignItems: 'center', justifyContent: 'center', backgroundColor: color.accent},
    badgeInk: {backgroundColor: color.primary},
    badgeQuiet: {backgroundColor: color.surfaceMuted},
    badgeText: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '700', color: color.onAccent, fontVariant: ['tabular-nums']},
    badgeInkText: {color: color.onPrimary},
    badgeQuietText: {color: color.textMuted},
    row: {flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: HOME_PANE.padX},
    rowPressed: {backgroundColor: color.surfacePressed},
    held: {
      flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.md,
      borderRadius: radius.card, boxShadow: color.elevationFloat,
    },
    glow: {backgroundColor: color.surfacePressed},
    grow: {flex: 1, minWidth: 0},
    agentCount: {marginLeft: DM_AGENTS.tagBefore - HOME_PANE.headGap},
    head: {flexDirection: 'row', alignItems: 'center', gap: HOME_PANE.headGap},
    name: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    nameBig: {fontSize: font.heading, lineHeight: line.body},
    // 말풍선 위의 이름은 말풍선의 둥근 모서리만큼 들어와 선다.
    nameOver: {paddingLeft: space.xs},
    nameUnread: {fontWeight: '700'},
    mark: {flexShrink: 0, width: HOME_PANE.mark, height: HOME_PANE.mark, marginRight: HOME_PANE.markPull, tintColor: color.icon},
    handle: {flexShrink: 1, fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    noteRoom: {flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, overflow: 'hidden', flexDirection: 'row', flexWrap: 'wrap'},
    noteHinge: {width: 0, height: '100%'},
    note: {flexGrow: 1, flexShrink: 1, fontSize: font.meta, lineHeight: line.label, color: color.textMuted},
    time: {flexShrink: 0, marginLeft: 'auto', paddingLeft: space.xs, fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, fontVariant: ['tabular-nums']},
    said: {flexDirection: 'row', alignItems: 'flex-end', gap: space.sm, marginTop: HOME_PANE.bubbleTop},
    saidCount: {flexShrink: 0, marginBottom: HOME_PANE.bubbleCountLift},
    bubble: {
      flexShrink: 1, minHeight: HOME_PANE.bubble, flexDirection: 'row', alignItems: 'center', gap: space.sm,
      paddingHorizontal: HOME_PANE.bubblePadX, paddingVertical: HOME_PANE.bubblePadY,
      borderRadius: HOME_PANE.bubbleRadius, borderBottomLeftRadius: HOME_PANE.bubbleTail, backgroundColor: resting,
    },
    bubbleNew: {backgroundColor: lift, boxShadow: color.elevationRest},
    bubbleHeld: {backgroundColor: color.surfacePressed, boxShadow: undefined},
    // 아직 오간 말이 없는 칸: 면 없이 옅은 테두리만 있다.
    bubbleUnspoken: {backgroundColor: 'transparent', boxShadow: `inset 0 0 0 1px ${color.text}1F`},
    bubbleWorking: {backgroundColor: color.agentSurface},
    bubbleWords: {flexShrink: 1, fontSize: font.body, lineHeight: line.heading, color: color.text},
    bubbleWordsNew: {fontWeight: '600'},
    bubbleWordsWorking: {color: color.agent},
    lead: {color: color.textMuted},
    roomLine: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    roomWords: {flex: 1, minWidth: 0, fontSize: HOME_PANE.small, lineHeight: line.heading, color: color.textMuted},
    roomWordsNew: {color: color.text},
    roomWork: {flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: space.sm},
    worker: {flexShrink: 1, fontSize: HOME_PANE.small, lineHeight: line.heading, color: color.agent},
    railSpot: {position: 'absolute', right: 0},
    rail: {width: space.xl + space.md},
    letter: {alignItems: 'center', justifyContent: 'center'},
    letterText: {fontSize: font.label, fontWeight: '700', color: color.text},
    letterOn: {color: color.accentText, transform: [{translateX: -space.md}, {scale: 1.5}]},
    bigLetter: {position: 'absolute', right: HOME_LIST.bigLetter, width: HOME_LIST.bigLetter, height: HOME_LIST.bigLetter, borderRadius: radius.card, backgroundColor: color.primary, alignItems: 'center', justifyContent: 'center'},
    bigLetterText: {fontSize: font.title, fontWeight: '700', color: color.onPrimary},
  });
};
