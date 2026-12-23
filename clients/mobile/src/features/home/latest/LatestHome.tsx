import type {ChannelActionKey} from '@momo/core/features/channels/actionModel';
import {effectiveUnreadStartSeq} from '@momo/core/features/readState/model';
import {rowEmphasis} from '@momo/core/features/sidebar/rowEmphasis';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo, Animated, FlatList, Image, StyleSheet, Text, useWindowDimensions, View,
  type NativeScrollEvent, type NativeSyntheticEvent, type RefreshControlProps,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {BAR_CONTROL_MAX_SCALE, OutlineButton, Sentence} from '../../../design/atoms';
import {FilterPill} from '../../../design/FilterPill';
import {CONV_ICONS, HOME_ICONS} from '../../../design/icons';
import {LiftedPressable} from '../../../design/LiftedPress';
import {EASE_OUT, TAB_FADE_MS} from '../../../design/motion';
import {PULL_FILL, withPullScroll} from '../../../design/refresh';
import type {OpenSwipeRef} from '../../../design/SwipeRow';
import {useStyles} from '../../../design/theme';
import {font, line, PRESSED_OPACITY, radius, SAFE_GUTTER, space, TOUCH_TARGET, type Palette} from '../../../design/tokens';
import {useLocaleService} from '../../../i18n/useLocaleService';
import {haptics} from '../../../lib/haptics';
import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import {useHomeDock} from '../../../shell/HomeDock';
import {SHELL} from '../../../shell/ShellChrome';
import type {MenuOrigin} from '../../conversation/MoreMenu';
import {PRESS_MENU} from '../../conversation/pressMenuLayout';
import type {PressDragSink} from '../../conversation/useLongPress';
import {useMarkRead} from '../../inbox/useInbox';
import type {ChannelRowTarget} from '../../sidebar/channelRowActions';
import type {SidebarRow} from '../../sidebar/rows';
import type {ChannelRowActions} from '../../sidebar/useChannelRowActions';
import {LatestRow, LetterRail, PinnedRow, type HomeAct, type RowSpot} from './homeParts';
import {
  byName, calls, filtering, filterRows, holdOrder, INDEX_FROM, indexOfRows, isUnread, newestOf, NO_FILTER, tallyUnread,
  type HomeFilter, type HomeKind, type HomeRow,
} from './homeRows';
import {PEEK, PeekCard} from './PeekCard';
import type {Pins} from './usePins';
import {WaitingCard, type WaitingWork} from './WaitingCard';

// =============================================================================
// 폰 첫 화면 2판의 목록 (#8126, 확정 시안 phone-ui-b2 · ADR-0239). 마지막 글을 주는 서버에서만 선다 — 옛 서버는 `SidebarScreen` 의 예전 목록 그대로다.
//
//   고정한 한 줄 → 나를 기다리는 일 → 최근 대화. 거르기는 탭바 바로 위(엄지 자리)에 있고, 제목이 지금 보는 것을 말한다(제목은 화면의 머리가 그린다).
//
// 자리를 지킨다:
//   - 내려가 읽는 동안 새 글이 와도 줄의 차례가 바뀌지 않는다. 「새 글 N」 알약이 서고, 누르면 맨 위로 가며 새 차례가 된다.
//   - 「안 읽음」에서 읽은 줄은 옅게 남는다. 대화에서 돌아오면 다녀온 줄이 잠깐 비친다.
//   - 홈을 다시 누르면 맨 위로, 맨 위에서 또 누르면 거르기가 풀린다.
// =============================================================================

/** 이만큼 내려가면 차례를 붙든다. */
const AWAY = 60;
const TOAST_MS = 5_000;
/** 확인이 서기 전 메뉴의 어림: 읽음 · 고정 · 알림 · 더 보기. */
const MENU_ROWS = 4;

interface Toast {
  id: number;
  text: string;
  undo?: () => void;
}

/** 거른 목록 끝의 문. 예전 섹션 머리의 ⋯ 이 열던 곳들이다. */
export interface HomeTail {
  key: string;
  label: string;
  icon: keyof typeof HOME_ICONS;
  onPress: () => void;
}

export interface LatestHomeProps {
  rows: readonly HomeRow[];
  directory: Directory;
  workspaceId: string;
  selfMemberId: string;
  filter: HomeFilter;
  onFilter: (next: HomeFilter) => void;
  pins: Pins;
  work: WaitingWork;
  actionTargetFor: (row: SidebarRow) => ChannelRowTarget | null;
  rowActions: ChannelRowActions;
  onOpenMenu: (row: HomeRow, target: ChannelRowTarget, origin: MenuOrigin | null) => void;
  /** 메뉴의 「고정」이 부를 손을 화면에 건넨다. */
  pinRef: React.MutableRefObject<((channelId: string) => void) | null>;
  dragRef: React.MutableRefObject<PressDragSink | null>;
  busyId: string | null;
  onOpenRow: (row: SidebarRow) => void;
  onOpenConversation: (channelId: string, title: string, at?: {messageId: string; seq?: number}) => void;
  tails: Readonly<Record<HomeKind, readonly HomeTail[]>>;
  /** 거르지 않은 목록의 위(새 버전 배너)와 아래(내 에이전트 자리). */
  top: React.ReactNode;
  bottom: React.ReactNode;
  visible: boolean;
  /** 홈 탭을 다시 누른 횟수. */
  homeTap: number;
  clearance: number;
  refreshControl: React.ReactElement<RefreshControlProps>;
  scrollProps: Parameters<typeof withPullScroll>[1];
}

const NOTHING: ReadonlySet<string> = new Set();
/** 읽음을 보낸 줄은 답을 기다리지 않고 읽은 모습이 된다. 실패하면 돌아온다. */
function asRead(row: HomeRow): HomeRow {
  const {muted} = row.row;
  return {...row, row: {...row.row, unreadCount: 0, mentionCount: 0, emphasis: rowEmphasis({unreadCount: 0, mentionCount: 0, muted, tracksRead: true, mayDim: true, selected: false})}};
}

export function LatestHome({
  rows: given, directory, workspaceId, selfMemberId, filter, onFilter, pins, work, actionTargetFor, rowActions, onOpenMenu, pinRef, dragRef, busyId, onOpenRow, onOpenConversation,
  tails, top, bottom, visible, homeTap, clearance, refreshControl, scrollProps: pull,
}: LatestHomeProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const locale = useLocaleService();
  const {formatMessage} = locale;
  const reduceMotion = useReduceMotionRef();
  const insets = useSafeAreaInsets();
  const screen = useWindowDimensions();
  const markRead = useMarkRead();
  const list = useRef<FlatList<HomeRow>>(null);
  const openRef: OpenSwipeRef = useRef<(() => void) | null>(null);

  // ---- 읽음을 보낸 줄 ------------------------------------------------------------
  const [reading, setReading] = useState<ReadonlyMap<string, number>>(new Map());
  const rows = useMemo(() => given.map(row => (reading.has(row.id) && isUnread(row) ? asRead(row) : row)), [given, reading]);
  // 서버의 새 답이 읽은 것으로 말하거나 그 사이 새 글이 왔으면 손을 뗀다.
  useEffect(() => {
    if (reading.size === 0) return;
    const next = new Map([...reading].filter(([id, seq]) => {
      const row = given.find(known => known.id === id);
      return row !== undefined && isUnread(row) && (row.line?.seq ?? 0) <= seq;
    }));
    if (next.size !== reading.size) setReading(next);
  }, [given, reading]);

  // ---- 차례를 붙든다 --------------------------------------------------------------
  const offset = useRef(0);
  const [held, setHeld] = useState<{ids: readonly string[]; newest: number} | null>(null);
  const latest = useRef(rows);
  latest.current = rows;
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    offset.current = event.nativeEvent.contentOffset.y;
    const away = offset.current > AWAY;
    setHeld(known => (away ? known ?? {ids: latest.current.map(row => row.id), newest: newestOf(latest.current)} : null));
  }, []);
  const toTop = useCallback(() => {
    list.current?.scrollToOffset({offset: 0, animated: !reduceMotion.current});
  }, [reduceMotion]);
  const steady = useMemo(() => holdOrder(rows, held, selfMemberId), [rows, held, selfMemberId]);

  // ---- 거르기 --------------------------------------------------------------------
  const pinIds = useMemo(() => new Set(pins.ids.map(id => id.toLowerCase())), [pins.ids]);
  const kept = useRef(new Set<string>());
  if (filter.unread) for (const row of rows) if (calls(row)) kept.current.add(row.id);
  const change = useCallback((next: HomeFilter) => {
    kept.current = new Set();
    setHeld(null);
    openRef.current?.();
    list.current?.scrollToOffset({offset: 0, animated: false});
    onFilter(next);
  }, [onFilter]);
  const channels = rows.filter(row => row.kind === 'channel');
  const slim = filter.kind === 'channel' && !filter.unread && channels.length > INDEX_FROM;
  const filtered = filterRows(steady.rows, filter, pinIds, filter.unread ? kept.current : NOTHING);
  const shown = slim ? byName(filtered, locale) : filtered;
  const letters = useMemo(() => (slim ? indexOfRows(shown) : []), [slim, shown]);
  const pinned = filtering(filter) ? [] : pins.ids.flatMap(id => rows.find(row => row.id === id.toLowerCase() && row.row.kind !== 'agent') ?? []);
  const tally = tallyUnread(rows);

  // 다른 것을 거르면 목록이 새로 들어온다.
  const fade = useRef(new Animated.Value(1)).current;
  const view = `${filter.unread}-${filter.kind}`;
  const lastView = useRef(view);
  useEffect(() => {
    if (lastView.current === view) return;
    lastView.current = view;
    if (reduceMotion.current) return;
    fade.setValue(0);
    Animated.timing(fade, {toValue: 1, duration: TAB_FADE_MS, easing: EASE_OUT, useNativeDriver: true}).start();
  }, [view, fade, reduceMotion]);

  // ---- 홈을 다시 누르면 ------------------------------------------------------------
  const lastTap = useRef(homeTap);
  useEffect(() => {
    if (lastTap.current === homeTap) return;
    lastTap.current = homeTap;
    if (offset.current > space.xs) toTop();
    else if (filtering(filter)) change(NO_FILTER);
  }, [homeTap, toTop, filter, change]);

  // ---- 다녀온 줄 -----------------------------------------------------------------
  const went = useRef<string | null>(null);
  const [back, setBack] = useState<{id: string; turn: number} | null>(null);
  const wasVisible = useRef(visible);
  useEffect(() => {
    const returned = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!returned || went.current === null) return;
    const id = went.current;
    went.current = null;
    setBack(known => ({id, turn: (known?.turn ?? 0) + 1}));
  }, [visible]);
  const openRow = (row: HomeRow) => {
    openRef.current?.();
    went.current = row.id;
    const at = row.untaken?.messageId;
    if (at === undefined) onOpenRow(row.row);
    else onOpenConversation(row.row.targetId, row.row.title, {messageId: at});
  };

  // ---- 되돌리기 줄 ----------------------------------------------------------------
  const [toast, setToast] = useState<Toast | null>(null);
  const toastTurn = useRef(0);
  const say = useCallback((text: string, undo?: () => void) => {
    toastTurn.current += 1;
    setToast({id: toastTurn.current, text, undo});
    AccessibilityInfo.announceForAccessibility(text);
  }, []);
  useEffect(() => {
    if (toast === null) return undefined;
    const timer = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!visible) setToast(null);
  }, [visible]);
  const failed = useCallback(() => {
    haptics.error();
    say(formatMessage('mobile.home.failed'));
  }, [formatMessage, say]);

  // ---- 읽음 · 알림 · 고정 ------------------------------------------------------------
  const {run} = rowActions;
  const setPin = useCallback((channelId: string, pin: boolean, undoing = false) => {
    void pins.set(channelId, pin).then(outcome => {
      if (outcome === 'failed') return failed();
      if (outcome === 'full') return say(formatMessage('mobile.home.pinsFull'));
      if (undoing) return setToast(null);
      say(formatMessage(pin ? 'mobile.home.didPin' : 'mobile.home.didUnpin'), () => setPin(channelId, !pin, true));
    });
  }, [pins, failed, say, formatMessage]);
  pinRef.current = channelId => setPin(channelId, !pinIds.has(channelId.toLowerCase()));

  const letGo = useCallback((id: string) => setReading(known => {
    if (!known.has(id)) return known;
    const next = new Map(known);
    next.delete(id);
    return next;
  }), []);
  const act = useCallback((row: HomeRow, what: HomeAct) => {
    const target = actionTargetFor(row.row);
    if (target === null) return;
    if (what === 'pin') return setPin(target.channel.id, !pinIds.has(row.id));
    if (what === 'mute') {
      const text = formatMessage(target.muted ? 'mobile.home.didUnmute' : 'mobile.home.didMute');
      return run(target, 'mute', ok => (ok ? say(text, () => run({...target, muted: !target.muted}, 'mute', again => (again ? setToast(null) : failed()))) : failed()));
    }
    const {readState} = target;
    if (readState === null) return;
    if (!isUnread(row)) {
      return run(target, 'mark-unread', ok => (ok
        ? say(formatMessage('mobile.home.didUnread'), () => {
            void markRead(target.channel.id, readState.latestSeq, 'mark_read_menu').then(() => setToast(null), failed);
          })
        : failed()));
    }
    setReading(known => new Map(known).set(row.id, Math.max(readState.latestSeq, row.line?.seq ?? 0)));
    run(target, 'mark-read', ok => {
      if (!ok) {
        letGo(row.id);
        return failed();
      }
      // 읽은 자리는 뒤로 가지 않는다. 처음 안 읽은 글부터 「안 읽음」을 다시 건다.
      say(formatMessage('mobile.home.didRead'), () => {
        letGo(row.id);
        void markRead(target.channel.id, readState.lastReadSeq, 'mark_unread', {markUnreadBeforeSeq: effectiveUnreadStartSeq(readState)}).then(() => setToast(null), failed);
      });
    });
  }, [actionTargetFor, pinIds, setPin, run, say, failed, formatMessage, markRead, letGo]);

  // ---- 꾹 눌러 미리 보기 ------------------------------------------------------------
  const peek = (row: HomeRow, spot: RowSpot | null) => {
    const target = actionTargetFor(row.row);
    if (target === null) return;
    openRef.current?.();
    const scale = Math.max(1, screen.fontScale);
    const menu = MENU_ROWS * Math.max(PRESS_MENU.rowHeight, line.heading * scale + 2 * space.sm) + 2 * PRESS_MENU.end;
    const from = insets.top + space.sm;
    const room = screen.height - from - Math.max(insets.bottom, space.sm) - PRESS_MENU.gap * 2 - menu;
    const height = Math.max(PEEK.least, Math.min(PEEK.height * Math.min(scale, BAR_CONTROL_MAX_SCALE), room));
    const y = Math.max(from, Math.min((spot?.y ?? screen.height / 3) - (spot?.height ?? 0), from + room - height));
    onOpenMenu(row, target, {
      anchor: {x: SAFE_GUTTER, y, width: screen.width - 2 * SAFE_GUTTER, height},
      held: <PeekCard row={row} workspaceId={workspaceId} selfMemberId={selfMemberId} directory={directory} height={height} />,
      heldPress: {label: row.accessibilityLabel, run: () => openRow(row)},
    });
  };

  // ---- 탭바 위 -------------------------------------------------------------------
  const pill = (key: 'unread' | HomeKind, label: string, count: number, selected: boolean, next: HomeFilter, faded = false) => (
    <FilterPill
      key={key}
      label={label}
      count={count}
      selected={selected}
      faded={faded}
      accessibilityLabel={count > 0 ? formatMessage('mobile.home.filterCount', {label, count}) : label}
      onPress={() => change(next)}
      testID={`home-filter-${key}`}
    />
  );
  const kind = (key: HomeKind, label: string) =>
    pill(key, label, tally[key], filter.kind === key, {...filter, kind: filter.kind === key ? null : key}, filter.unread && tally[key] === 0);
  const unreadHere = filter.kind === null ? tally.all : tally[filter.kind];
  const dock = useHomeDock(
    <View pointerEvents="box-none" style={styles.dock}>
      {toast === null ? null : <ToastBar key={toast.id} toast={toast} label={formatMessage('mobile.home.undo')} />}
      <PillRow label={formatMessage('mobile.home.filterGroup')}>
        {pill('unread', formatMessage('mobile.home.unread'), unreadHere, filter.unread, {...filter, unread: !filter.unread}, unreadHere === 0)}
        {kind('channel', formatMessage('mobile.home.channels'))}
        {kind('person', formatMessage('mobile.home.people'))}
        {kind('agent', formatMessage('mobile.home.agents'))}
      </PillRow>
    </View>,
  );

  // ---- 목록 ----------------------------------------------------------------------
  const slimHeight = useRef(0);
  const [swiping, setSwiping] = useState(false);
  const menuOpen = rowActions.active !== null;
  const scrollProps = useMemo(() => withPullScroll(onScroll, pull), [onScroll, pull]);
  const ends: HomeTail[] = filter.kind !== null && !filter.unread
    ? [...tails[filter.kind]]
    : !filtering(filter) && channels.length > INDEX_FROM
      ? [{key: 'all-channels', label: formatMessage('mobile.home.allChannels', {count: channels.length}), icon: 'hash', onPress: () => change({unread: false, kind: 'channel'})}]
      : !filtering(filter) && channels.length === 0
        ? [...tails.channel]
        : [];
  return (
    <View style={styles.fill}>
      <Animated.View style={[styles.fill, {opacity: fade}]}>
        <FlatList
          ref={list}
          data={shown}
          keyExtractor={row => row.id}
          extraData={[slim, pinIds, back, busyId, swiping, menuOpen]}
          renderItem={({item, index}) => (
            <LatestRow
              row={item}
              directory={directory}
              slim={slim}
              settled={filter.unread && !isUnread(item)}
              flash={back !== null && back.id === item.id ? back.turn : 0}
              pinned={pinIds.has(item.id)}
              canPin={pins.ready && item.row.kind !== 'agent'}
              busy={busyId !== null && busyId === item.row.targetId}
              target={actionTargetFor(item.row)}
              openRef={openRef}
              dragRef={dragRef}
              onSwiping={setSwiping}
              onPress={() => openRow(item)}
              onPeek={spot => peek(item, spot)}
              onAct={what => act(item, what)}
              onRunAction={(key: ChannelActionKey) => {
                const target = actionTargetFor(item.row);
                if (target !== null) rowActions.run(target, key);
              }}
              onHeight={slim && index === 0 ? height => { slimHeight.current = height; } : undefined}
            />
          )}
          ListHeaderComponent={filtering(filter) ? null : (
            <>
              {top}
              {pinned.length > 0 ? <PinnedRow rows={pinned} directory={directory} onPress={openRow} onPeek={peek} canPeek={row => actionTargetFor(row.row) !== null} /> : null}
              <WaitingCard work={work} directory={directory} onOpenConversation={onOpenConversation} />
            </>
          )}
          ListEmptyComponent={filtering(filter) ? (
            <View style={styles.empty} testID="home-filter-empty">
              <Sentence style={styles.emptyWord}>{formatMessage(filter.unread ? 'mobile.home.emptyUnread' : 'mobile.home.emptyKind')}</Sentence>
              <OutlineButton size="small" label={formatMessage('mobile.home.showAll')} onPress={() => change(NO_FILTER)} testID="home-filter-clear" />
            </View>
          ) : null}
          ListFooterComponent={
            <>
              {ends.map(end => (
                <LiftedPressable key={end.key} accessibilityRole="button" onPress={end.onPress} style={({pressed}) => [styles.end, pressed && styles.endPressed]} testID={`home-end-${end.key}`}>
                  <Image source={HOME_ICONS[end.icon]} style={styles.endIcon} />
                  <Text style={styles.endWord}>{end.label}</Text>
                </LiftedPressable>
              ))}
              {filtering(filter) ? null : bottom}
            </>
          }
          scrollEnabled={!swiping && !menuOpen}
          onScrollBeginDrag={() => openRef.current?.()}
          contentContainerStyle={[styles.content, {paddingBottom: clearance + SHELL.dockHeight}]}
          refreshControl={refreshControl}
          {...scrollProps}
          testID="home-list"
        />
      </Animated.View>
      {steady.fresh > 0 && !slim ? (
        <View pointerEvents="box-none" style={styles.freshSpot}>
          <LiftedPressable
            accessibilityRole="button"
            onPress={() => {
              haptics.light();
              toTop();
            }}
            style={({pressed}) => [styles.fresh, pressed && styles.freshPressed]}
            testID="home-new-posts">
            <Image source={CONV_ICONS.chevronUp} style={styles.freshIcon} />
            <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.freshWord}>{formatMessage('mobile.home.newPosts', {count: steady.fresh})}</Text>
          </LiftedPressable>
        </View>
      ) : null}
      {slim && letters.length > 1 ? (
        <View pointerEvents="box-none" style={[styles.letters, {bottom: clearance + SHELL.dockHeight}]}>
          <LetterRail
            letters={letters.map(entry => entry.letter)}
            room={screen.height - insets.top - clearance - SHELL.dockHeight - LETTERS_TOP}
            onPick={at => list.current?.scrollToOffset({offset: slimHeight.current * (letters[at]?.at ?? 0), animated: false})}
          />
        </View>
      ) : null}
      {dock}
    </View>
  );
}

/** 알약 넷. 자리가 모자라면(좁은 화면 · 긴 언어 · 큰 글자) 옆으로 민다. */
function PillRow({label, children}: {label: string; children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Animated.ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel={label} style={styles.pillScroll} contentContainerStyle={styles.pills} testID="home-filters">
      {children}
    </Animated.ScrollView>
  );
}

function ToastBar({toast, label}: {toast: Toast; label: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const reduceMotion = useReduceMotionRef();
  const show = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduceMotion.current) show.setValue(1);
    else Animated.timing(show, {toValue: 1, duration: TAB_FADE_MS, easing: EASE_OUT, useNativeDriver: true}).start();
  }, [show, reduceMotion]);
  return (
    <Animated.View style={[styles.toast, {opacity: show, transform: [{translateY: show.interpolate({inputRange: [0, 1], outputRange: [space.md, 0]})}]}]} testID="home-toast">
      <Sentence style={styles.toastWord}>{toast.text}</Sentence>
      {toast.undo === undefined ? null : (
        <LiftedPressable
          accessibilityRole="button"
          onPress={() => {
            haptics.light();
            toast.undo?.();
          }}
          style={({pressed}) => [styles.undo, pressed && styles.freshPressed]}
          testID="home-toast-undo">
          <Text style={styles.undoWord}>{label}</Text>
        </LiftedPressable>
      )}
    </Animated.View>
  );
}

/** 훑는 줄이 머리에 닿지 않게 비우는 높이. */
const LETTERS_TOP = 120;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    fill: {flex: 1},
    content: {paddingTop: space.md, ...PULL_FILL},
    dock: {alignItems: 'center', gap: space.md, paddingBottom: space.xs},
    pillScroll: {alignSelf: 'stretch', overflow: 'visible'},
    pills: {flexGrow: 1, justifyContent: 'center', gap: space.sm, paddingHorizontal: space.md},
    toast: {maxWidth: '92%', flexDirection: 'row', alignItems: 'center', minHeight: TOUCH_TARGET, paddingHorizontal: space.lg, borderRadius: radius.sheet, backgroundColor: color.primary, boxShadow: color.elevationFloat},
    toastWord: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.onPrimary},
    undo: {minHeight: TOUCH_TARGET, justifyContent: 'center', paddingLeft: space.lg},
    undoWord: {fontSize: font.label, lineHeight: line.label, fontWeight: '700', color: color.onPrimary, textDecorationLine: 'underline'},
    empty: {alignItems: 'center', gap: space.md, paddingTop: space.xl * 4, paddingHorizontal: space.xl},
    emptyWord: {fontSize: font.heading, fontWeight: '600', color: color.text, textAlign: 'center'},
    end: {minHeight: TOUCH_TARGET + space.md, flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg + space.xs},
    endPressed: {backgroundColor: color.surfacePressed},
    endIcon: {width: 18, height: 18, tintColor: color.icon},
    endWord: {fontSize: font.body, lineHeight: line.body, fontWeight: '500', color: color.textMuted},
    freshSpot: {position: 'absolute', left: 0, right: 0, top: space.sm, alignItems: 'center'},
    fresh: {minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingHorizontal: space.lg, borderRadius: radius.pill, backgroundColor: color.primary, boxShadow: color.elevationFloat},
    freshPressed: {opacity: PRESSED_OPACITY},
    freshIcon: {width: 18, height: 18, tintColor: color.onPrimary},
    freshWord: {fontSize: font.label, fontWeight: '600', color: color.onPrimary, fontVariant: ['tabular-nums']},
    letters: {position: 'absolute', right: 0, top: 0, justifyContent: 'center'},
  });
