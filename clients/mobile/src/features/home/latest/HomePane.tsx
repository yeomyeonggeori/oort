import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  Animated, FlatList, Image, StyleSheet, Text, useWindowDimensions, View,
  type ImageSourcePropType, type NativeScrollEvent, type NativeSyntheticEvent,
} from 'react-native';

import {LAUNCH_VIEW} from '../../../boot/launchSky';
import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../../design/atoms';
import {CONV_ICONS, HOME_ICONS} from '../../../design/icons';
import {LiftedPressable} from '../../../design/LiftedPress';
import {PULL_FILL, usePullRefresh, withPullScroll} from '../../../design/refresh';
import {GroupCard, ListRow, RowIcon} from '../../../design/sheetParts';
import {useStyles} from '../../../design/theme';
import {font, HOME_PANE, line, PRESSED_OPACITY, radius, space, TOUCH_TARGET, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {haptics} from '../../../lib/haptics';
import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import type {PressDragSink} from '../../conversation/useLongPress';
import type {ChannelRowTarget} from '../../sidebar/channelRowActions';
import type {SidebarRow} from '../../sidebar/rows';
import {homeRowHeight, type HomeColumn, type HomePaneKey} from './homeColumns';
import {HeldRow, HomeLive, LatestRow, type RowHands} from './homeParts';
import {holdOrder, type HomeRow} from './homeRows';
import {useHeldOrder} from './useListMemory';
import {usePinOrder} from './usePinOrder';

// =============================================================================
// 홈의 한 칸 (#8126, 확정 시안 phone-home-3): 안내 카드 → 고정한 줄 → 나머지 → 아직 1:1 이 없는 에이전트 → 끝의 문.
//
// 칸마다 제 것을 든다: 굴린 자리 · 읽는 동안 붙든 차례 · 「새 글 N」 · 당겨서 새로고침. 내려가 읽는 동안 새 글이 와도 줄의 차례가 바뀌지 않고,
// 「새 글 N」을 누르면 맨 위로 가며 새 차례가 된다. 고정한 줄의 자리는 사람이 정한 것이라 늘 그대로고, 꾹 누른 채 끌어 옮긴다(`usePinOrder`).
// =============================================================================

/** 칸 끝의 문. 채널 칸의 「채널 둘러보기」다. */
export interface HomeTail {
  key: string;
  label: string;
  icon: keyof typeof HOME_ICONS;
  onPress: () => void;
}

/** 빈 칸에서 할 수 있는 한 가지. */
export interface HomeStart {
  label: string;
  icon: ImageSourcePropType;
  onPress: () => void;
}

export interface HomePaneShared {
  /** 홈이 서 있다(다른 탭이나 대화가 덮지 않았다). */
  visible: boolean;
  selfMemberId: string;
  directory: Directory;
  /** 고정할 수 있는가(고정 목록을 읽었다). */
  canPin: boolean;
  busyId: string | null;
  actionTargetFor: (row: SidebarRow) => ChannelRowTarget | null;
  dragRef: React.MutableRefObject<PressDragSink | null>;
  /** 메뉴가 서 있거나 줄을 끄는 동안이다. 목록도 칸도 구르지 않는다. */
  locked: boolean;
  onCarry: (carrying: boolean) => void;
  onMovePin: (pane: readonly string[], id: string, to: number) => void;
  offsets: React.MutableRefObject<Record<HomePaneKey, number>>;
  /** 칸이 굴렀다. 새 자리는 `offsets` 에 이미 있다. */
  onScrolled: () => void;
  /** 홈 탭을 다시 누른 횟수. */
  homeTap: number;
  /** 맨 위에서 홈을 또 눌렀다. */
  onTopAgain: () => void;
  onRefresh: () => Promise<unknown>;
  /** 화면의 다른 자리가 같은 실패를 이미 말하고 있다. */
  noticeRedundant: boolean;
  clearance: number;
  /** 두 칸의 첫머리(`useHomeTop` 의 카드 하나). */
  top: React.ReactNode;
}

export interface HomePaneProps extends HomePaneShared {
  pane: HomePaneKey;
  waiting?: React.ReactNode;
  column: HomeColumn;
  width: number;
  /** 지금 보는 칸이다. */
  current: boolean;
  /** 방금 다녀온 대화. */
  back: {id: string; turn: number} | null;
  hands: RowHands;
  tails: readonly HomeTail[];
  start: HomeStart | null;
  /** 칸의 맨 끝(내 에이전트 자리). */
  bottom?: React.ReactNode;
}

export function HomePane({
  pane, column, waiting, width, current, back, hands, tails, start, bottom,
  visible, selfMemberId, directory, canPin, busyId, actionTargetFor, dragRef, locked, onCarry, onMovePin, offsets, onScrolled, homeTap, onTopAgain, onRefresh, noticeRedundant, clearance, top,
}: HomePaneProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotionRef();
  const screen = useWindowDimensions();
  const scale = Math.max(1, screen.fontScale);
  const list = useRef<FlatList<HomeRow>>(null);
  const {refreshControl, scrollProps: pull, notice} = usePullRefresh(onRefresh, `home-refresh-${pane}`, {active: visible && current});

  // ---- 자리와 차례를 붙든다 ----------------------------------------------------------
  const all = useMemo(() => [...column.pins, ...column.rest], [column]);
  const {held, hold} = useHeldOrder(all);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const {y} = event.nativeEvent.contentOffset;
    offsets.current[pane] = y;
    hold(y);
    onScrolled();
  }, [offsets, pane, hold, onScrolled]);
  const scrollProps = useMemo(() => withPullScroll(onScroll, pull), [onScroll, pull]);
  const rows = useMemo(() => [...column.pins, ...holdOrder(column.rest, held, selfMemberId).rows, ...column.newcomers], [column, held, selfMemberId]);
  const {fresh} = holdOrder(all, held, selfMemberId);
  const pinIds = useMemo(() => column.pins.map(row => row.id), [column.pins]);
  /** 목록이 다시 설 때(불러오기 · 실패 뒤) 굴린 자리에서 이어 선다. */
  const [from] = useState(() => ({x: 0, y: offsets.current[pane]}));

  const toTop = useCallback(() => {
    list.current?.scrollToOffset({offset: 0, animated: !reduceMotion.current});
  }, [reduceMotion]);
  const lastTap = useRef(homeTap);
  useEffect(() => {
    if (lastTap.current === homeTap) return;
    lastTap.current = homeTap;
    if (!current) return;
    const y = offsets.current[pane];
    if (y > space.xs || y < 0) toTop();
    else onTopAgain();
  }, [homeTap, current, offsets, pane, toTop, onTopAgain]);
  // 끌어내리던 손가락 밑에서 메뉴가 서면 목록은 내려온 채 굳는다. 잠그는 순간에 옮기면 메뉴 밑의 줄이 움직이므로, 풀릴 때 맨 위에 맞춘다.
  const wasLocked = useRef(locked);
  useEffect(() => {
    if (wasLocked.current && !locked && offsets.current[pane] < 0) {
      list.current?.scrollToOffset({offset: 0, animated: false});
    }
    wasLocked.current = locked;
  }, [locked, offsets, pane]);

  // ---- 고정한 줄의 차례 -------------------------------------------------------------
  const paneRef = useRef<View>(null);
  const tall = useRef({content: 0, view: 0});
  const {mover, carried} = usePinOrder({
    ids: pinIds, rowHeight: homeRowHeight(scale), clearance, active: visible && current, paneRef, onCarry, onMove: onMovePin,
    scroll: {
      at: () => offsets.current[pane],
      most: () => Math.max(0, tall.current.content - tall.current.view),
      to: y => list.current?.scrollToOffset({offset: y, animated: false}),
    },
  });
  const movable = canPin && pinIds.length > 1;
  const up = carried === null ? undefined : column.pins.find(row => row.id === carried.id);

  const empty = rows.length === 0;
  return (
    <View ref={paneRef} style={[styles.fill, {width}]} accessibilityElementsHidden={!current} importantForAccessibility={current ? 'auto' : 'no-hide-descendants'} testID={`home-pane-${pane}`}>
      {noticeRedundant ? null : notice}
      <HomeLive.Provider value={visible && current}>
      <FlatList
        ref={list}
        data={rows}
        keyExtractor={row => row.id}
        extraData={[pinIds, carried, back, busyId, canPin, scale, directory, actionTargetFor]}
        renderItem={({item, index}) => {
          const pinned = index < pinIds.length;
          const row = (
            <LatestRow
              row={item}
              directory={directory}
              scale={scale}
              flash={back !== null && back.id === item.id ? back.turn : 0}
              pinned={pinned}
              canPin={canPin}
              busy={busyId !== null && busyId === item.row.targetId}
              target={actionTargetFor(item.row)}
              order={pinned && movable ? {at: index, of: pinIds.length, mover} : null}
              dragRef={dragRef}
              hands={hands}
            />
          );
          if (!pinned) return row;
          // 감싸개는 끌지 않을 때도 서 있다. 끌기가 설 때 생기면 줄이 다시 서면서 손가락을 놓친다.
          const shift = carried?.shifts[index];
          const opacity = item.id === carried?.id ? 0 : 1;
          return (
            <Animated.View style={shift === undefined ? AT_REST : {opacity, transform: [{translateY: shift}]}} testID={`home-pin-${item.id}`}>
              {row}
            </Animated.View>
          );
        }}
        initialNumToRender={Math.max(FIRST_ROWS, Math.ceil((from.y + screen.height) / homeRowHeight(scale)))}
        contentOffset={from}
        ListHeaderComponent={
          <>
            {waiting}
            <View style={styles.guide}>{top}</View>
            {empty ? (
              start === null ? (
                <Sentence style={styles.emptyWord}>{formatMessage('mobile.home.emptyKind')}</Sentence>
              ) : (
                <GroupCard style={styles.start}>
                  <ListRow leading={<RowIcon source={start.icon} />} title={start.label} onPress={start.onPress} testID={`home-start-${pane}`} />
                </GroupCard>
              )
            ) : null}
          </>
        }
        ListFooterComponent={
          <>
            {tails.map(tail => (
              <LiftedPressable key={tail.key} accessibilityRole="button" onPress={tail.onPress} style={({pressed}) => [styles.end, pressed && styles.endPressed]} testID={`home-end-${tail.key}`}>
                <View style={styles.endIconRoom}>
                  <Image source={HOME_ICONS[tail.icon]} style={styles.endIcon} />
                </View>
                <Text style={styles.endWord}>{tail.label}</Text>
              </LiftedPressable>
            ))}
            <View style={styles.guide}>{bottom}</View>
          </>
        }
        scrollEnabled={!locked}
        onContentSizeChange={(_width, height) => { tall.current.content = height; }}
        onLayout={event => { tall.current.view = event.nativeEvent.layout.height; }}
        scrollsToTop={visible && current}
        contentContainerStyle={[styles.content, {paddingBottom: clearance}]}
        refreshControl={refreshControl}
        {...scrollProps}
        nativeID={LAUNCH_VIEW.rows}
        testID={`home-list-${pane}`}
      />
      </HomeLive.Provider>
      {fresh > 0 ? (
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
            <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.freshWord}>{formatMessage('mobile.home.newPosts', {count: fresh})}</Text>
          </LiftedPressable>
        </View>
      ) : null}
      {carried === null || up === undefined ? null : (
        <Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.carried, {top: carried.top, transform: [{translateY: carried.lift}]}]}
          testID="home-row-carried">
          <HeldRow row={up} directory={directory} pinned scale={scale} moving />
        </Animated.View>
      )}
    </View>
  );
}

/**
 * 비켜 서지 않은 고정한 줄. 모양이 비켜 설 때와 달라야 한다: 움직이는 동안의 값은 React 를 거치지 않고 화면에만 적혀서, 같은 모양의 0 으로 돌아가면 React 는
 * 「그대로」로 읽고 건너뛴다 — 줄이 비켜 선 채 남는다.
 */
const AT_REST = {opacity: 1, transform: [{translateY: 0}, {translateX: 0}]};

/** 처음에 그리는 줄의 가장 적은 수. */
const FIRST_ROWS = 12;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    fill: {flex: 1},
    content: {paddingTop: HOME_PANE.listTop, ...PULL_FILL},
    // 안내 카드는 제 양옆 여백이 없다(예전 목록이 주던 것). 위의 「답할 것」 카드와 같은 선에 선다.
    guide: {paddingHorizontal: space.md},
    // 첫 칸도 위아래의 안내 카드와 같은 선이다(#8126).
    start: {marginTop: HOME_PANE.startTop, paddingHorizontal: space.md},
    emptyWord: {paddingTop: space.xl, paddingHorizontal: space.xl, fontSize: font.body, lineHeight: line.body, color: color.textMuted, textAlign: 'center'},
    end: {minHeight: HOME_PANE.tailHeight, flexDirection: 'row', alignItems: 'center', gap: HOME_PANE.faceGap, paddingHorizontal: HOME_PANE.padX},
    endIconRoom: {width: HOME_PANE.face, alignItems: 'center', justifyContent: 'center'},
    endPressed: {backgroundColor: color.surfacePressed},
    endIcon: {width: HOME_PANE.tailIcon, height: HOME_PANE.tailIcon, tintColor: color.icon},
    endWord: {fontSize: font.body, lineHeight: line.body, fontWeight: '500', color: color.textMuted},
    carried: {position: 'absolute', left: space.sm, right: space.sm},
    freshSpot: {position: 'absolute', left: 0, right: 0, top: space.sm, alignItems: 'center'},
    fresh: {minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingHorizontal: space.lg, borderRadius: radius.pill, backgroundColor: color.primary, boxShadow: color.elevationFloat},
    freshPressed: {opacity: PRESSED_OPACITY},
    freshIcon: {width: 18, height: 18, tintColor: color.onPrimary},
    freshWord: {fontSize: font.label, fontWeight: '600', color: color.onPrimary, fontVariant: ['tabular-nums']},
  });
