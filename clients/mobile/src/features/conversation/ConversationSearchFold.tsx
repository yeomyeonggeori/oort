import {memberFor, memberNameParts, missingMemberLabelKey, type Directory} from '@momo/core/features/workspace/directory';
import {bubbleLayout} from '@momo/core/features/timeline/bubbleLayout';
import {dayDividerLabel, DIVIDER_SPACE} from '@momo/core/features/timeline/divider';
import {rowPresentation} from '@momo/core/features/timeline/rowModel';
import {signalGroupingKey} from '@momo/core/features/timeline/signal';
import {uuidEq, type Channel, type Message, type MessageSearchHit} from '@momo/core/lib/api';
import React, {memo, useCallback, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Pressable, ScrollView, StyleSheet, View, type NativeScrollEvent, type NativeSyntheticEvent} from 'react-native';
import {QuietButton} from '../../design/atoms';
import {ComettoMini} from '../../design/brand/ComettoMini';
import {useBubbleChoice, usePalette, useStyles} from '../../design/theme';
import {space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {bubbleFor} from './bubble';
import {BubbleFlowCell, BubbleFlowField, useBubbleFlowField} from './bubbleFlow';
import {CONV} from './convDesign';
import {foldItems, foldMessage, type FoldItem} from './conversationSearchModel';
import type {PhoneShape} from './groupEnds';
import {timeLabel} from './MessageActionSheet';
import {DayDivider, MessageRow} from './MessageRow';
import {MediaCapContext} from './rowContexts';
import {spreadContentHeight, spreadSnapshot, useSpreadStage, type SpreadSnapshot} from './searchSpread';
import {UNDER_DOCK} from './Timeline';

// =============================================================================
// 접힌 대화 (#8126, 확정 시안 대화 안 찾기 4판 A)
//
// 따로 만든 결과 목록이 아니다. 대화의 말풍선이 그대로 서고(`MessageRow`) 찾지 않은 글만 빠진다. 위가 오래된 글이고 맨 아래에서 시작한다. 말풍선을 누르면
// 그 자리에서 앞뒤가 펼쳐진다 — 펼치는 일은 화면(`ConversationScreen`)과 `searchSpread` 가 한다.
//
// 줄에는 반응 · 답글 줄 · 인용이 없고 시각은 줄마다 선다: 사이가 접혀 앞 줄의 시각으로 미루어 알 수 없다.
//
// 가상화하지 않는다. 결과는 대개 한두 쪽이고, 자리를 맞추려면 모든 줄의 진짜 높이가 필요하다. 대신 아래쪽 `FIRST_ROWS` 줄만 먼저 세우고 위로 밀면 늘린다.
// =============================================================================

const FIRST_ROWS = 40;
/** 위 끝이 이만큼 안이면 더 옛 결과를 세우거나 불러온다. */
const REACH_PX = 320;
/** 줄 사이. 말을 주고받은 자리는 조금 넓다. */
const ROW_GAP = 9;
const TURN_GAP = 12;
/** 날짜 알약의 위아래. 알약이 스스로 지는 여백(`DIVIDER_SPACE.day`)을 덜고 준다. */
const DAY_GAP = {above: 18 - DIVIDER_SPACE.day.blockStart, below: ROW_GAP - DIVIDER_SPACE.day.blockEnd} as const;
/** 접힌 대화의 사진 폭(한 장 · 여러 장). */
const PHOTO_CAP = {one: 150, many: 190} as const;
/** 짧은 결과에서 화면을 채우려고 저절로 더 읽는 쪽 수의 상한. */
const FILL_PAGES = 3;

export interface ConversationSearchFoldProps {
  hits: readonly MessageSearchHit[];
  /** 결과를 낸 말. 사람 · 날짜만으로 찾았으면 빈 문자열이다. */
  query: string;
  /** 지금 불러온 대화 — 결과의 온전한 본문과 사진이 여기 있다. */
  messages: readonly Message[];
  directory: Directory;
  myMemberId: string;
  channelKind?: Channel['kind'];
  dmGroup?: boolean;
  nowMs: number;
  topInset: number;
  tailGap: number;
  /** 지금 보던 결과. */
  currentId: string | null;
  shown: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  moreFailed: boolean;
  onLoadMore: () => void;
  onRetryMore: () => void;
  onPick: (messageId: string) => void;
  /** 결과가 바뀐 커밋마다 — 앞 자리에서 새 자리로 미끄러지게 한다. */
  onReflow: (before: SpreadSnapshot) => void;
}

const FoldRow = memo(function FoldRowView({
  message,
  query,
  current,
  directory,
  myMemberId,
  channelKind,
  dmGroup,
  nowMs,
  onPick,
}: {
  message: Message;
  query: string;
  current: boolean;
  directory: Directory;
  myMemberId: string;
  channelKind: Channel['kind'] | undefined;
  dmGroup: boolean;
  nowMs: number;
  onPick: (messageId: string) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const palette = usePalette();
  const choice = useBubbleChoice();
  const {authorMemberId, createdAtMs, id} = message;
  const shape = useMemo<PhoneShape | undefined>(() => {
    if (choice?.layout === 'row') return undefined;
    const conversation = channelKind !== 'dm' ? 'channel' : dmGroup ? 'groupDm' : 'dm';
    const {card, artifact} = rowPresentation(message, memberFor(directory, authorMemberId)?.kind);
    const signalGroupKey = signalGroupingKey(message);
    const drawn = card || artifact ? 'fullCard' : undefined;
    const [core] = bubbleLayout({
      rows: [{kind: 'message', startsGroup: true, authorMemberId, createdAtMs, signalGroupKey, content: drawn}],
      viewerMemberId: myMemberId,
      conversation,
      screen: 'phone',
      radius: bubbleFor(palette, choice).radius,
    });
    return core ? {...core, conversation, mine: signalGroupKey === null && uuidEq(authorMemberId, myMemberId)} : undefined;
  }, [choice, channelKind, dmGroup, directory, message, authorMemberId, createdAtMs, myMemberId, palette]);
  const author = memberNameParts(directory, authorMemberId, formatMessage(missingMemberLabelKey(directory))).name;
  const label = formatMessage('mobile.convSearch.resultLabel', {
    author,
    when: `${dayDividerLabel(formatMessage, createdAtMs, nowMs)} ${timeLabel(createdAtMs)}`,
    snippet: message.body ?? '',
  });
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{selected: current}}
      onPress={() => onPick(id)}
      style={({pressed}) => (pressed ? PRESSED : null)}
      testID={`conversation-search-hit-${id}`}>
      <View pointerEvents="none">
        <MessageRow
          message={message}
          startsGroup
          shape={shape}
          directory={directory}
          chips={NO_CHIPS}
          rollup={null}
          channelKind={channelKind}
          nowMs={nowMs}
          viewerMemberId={myMemberId}
          searchMatch={query === '' ? undefined : query}
          searchCurrent={current ? true : undefined}
        />
      </View>
    </Pressable>
  );
});

const NO_CHIPS: never[] = [];
const PRESSED = {transform: [{scale: 0.975}]};

/** 위 여백. 행이 스스로 지는 여백(`CONV.groupGap`)을 덜어 낸 값이라 음수가 된다. */
const lead = (gap: number) => ({marginTop: gap - CONV.groupGap});
const LEADS = {row: lead(ROW_GAP), turn: lead(TURN_GAP), afterDay: lead(DAY_GAP.below)};

export function ConversationSearchFold({
  hits,
  query,
  messages,
  directory,
  myMemberId,
  channelKind,
  dmGroup = false,
  nowMs,
  topInset,
  tailGap,
  currentId,
  shown,
  hasMore,
  loadingMore,
  moreFailed,
  onLoadMore,
  onRetryMore,
  onPick,
  onReflow,
}: ConversationSearchFoldProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const stage = useSpreadStage();
  const items = useMemo(() => foldItems(hits, myMemberId), [hits, myMemberId]);
  const loaded = useMemo(() => new Map(messages.map(message => [message.id.toLowerCase(), message])), [messages]);
  const cache = useRef(new Map<string, {hit: MessageSearchHit; source: Message | undefined; query: string; message: Message}>());
  // 같은 결과면 같은 객체다 — 새 글이 하나 올 때마다 접힌 줄이 모두 다시 그려지지 않는다.
  const messageOf = (hit: MessageSearchHit): Message => {
    const key = hit.messageId.toLowerCase();
    const source = loaded.get(key);
    const held = cache.current.get(key);
    if (held !== undefined && held.hit === hit && held.source === source && held.query === query) return held.message;
    const message = foldMessage(hit, query, source);
    cache.current.set(key, {hit, source, query, message});
    return message;
  };

  // 아래에서부터 몇 줄을 세우는가. 지금 보던 결과가 더 위에 있으면 거기까지 세운다.
  const [asked, setAsked] = useState(FIRST_ROWS);
  const newest = items.length === 0 ? null : items[items.length - 1]!.key;
  const reach = useRef({newest, rows: FIRST_ROWS});
  if (reach.current.newest !== newest) reach.current = {newest, rows: FIRST_ROWS};
  const currentAt = currentId === null ? -1 : items.findIndex(item => item.kind === 'hit' && uuidEq(item.key, currentId));
  if (currentAt >= 0) reach.current.rows = Math.max(reach.current.rows, items.length - currentAt + 8);
  const rows = Math.max(asked, reach.current.rows);
  const first = Math.max(0, items.length - rows);
  const drawn = useMemo(() => (first === 0 ? items : items.slice(first)), [items, first]);

  const scroller = useRef<ScrollView | null>(null);
  const content = useRef<View | null>(null);
  const box = useRef<View | null>(null);
  const offset = useRef(0);
  const {field, attach, remeasure, noteOffset} = useBubbleFlowField();
  const viewport = useCallback((): number => {
    let height = 0;
    box.current?.measure?.((_x, _y, _width, measured) => {
      height = measured;
    });
    return height;
  }, []);
  const total = useCallback((): number | null => (stage === null ? null : spreadContentHeight(stage)), [stage]);
  const scrollTo = useCallback(
    (wanted: number) => {
      const height = total();
      if (height === null) return;
      const next = Math.min(Math.max(0, height - viewport() - UNDER_DOCK), Math.max(0, wanted));
      offset.current = next;
      noteOffset(next);
      scroller.current?.scrollTo({y: next, animated: false});
    },
    [total, viewport, noteOffset],
  );

  useLayoutEffect(() => {
    if (stage === null) return undefined;
    stage.list.current = {content: () => content.current, offset: () => offset.current, height: viewport, scrollTo};
    const leave = attach(scroller.current?.getNativeScrollRef?.() ?? null, () => content.current);
    return () => {
      leave?.();
      stage.list.current = null;
    };
  }, [stage, attach, viewport, scrollTo]);

  // 줄이 바뀐 커밋: 위에 옛 결과가 붙었으면 보던 줄을 지키고, 다른 결과면 맨 아래에서 다시 시작한다.
  const stood = useRef<{keys: readonly string[]; height: number; places: SpreadSnapshot}>({keys: [], height: 0, places: new Map()});
  const filled = useRef(0);
  useLayoutEffect(() => {
    if (stage === null) return;
    const height = total();
    if (height === null) return;
    const before = stood.current;
    const keys = drawn.map(item => item.key);
    const grew = before.keys.length > 0 && keys.length >= before.keys.length && keys[keys.length - 1] === before.keys[before.keys.length - 1];
    const places = new Map([...before.places].map(([key, frame]) => [key, {top: frame.top - offset.current, height: frame.height}]));
    if (grew) scrollTo(height - (before.height - offset.current));
    else {
      filled.current = 0;
      scrollTo(Number.MAX_SAFE_INTEGER);
    }
    if (shown && !grew) onReflow(places);
    stood.current = {keys, height, places: spreadSnapshot(stage, offset.current)};
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 줄이 바뀐 커밋에만 돈다
  }, [drawn]);
  useLayoutEffect(remeasure);

  const reachOlder = useCallback(() => {
    if (first > 0) setAsked(rows + FIRST_ROWS);
    else if (hasMore && !loadingMore && !moreFailed) onLoadMore();
  }, [first, rows, hasMore, loadingMore, moreFailed, onLoadMore]);

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const {y} = event.nativeEvent.contentOffset;
      const up = y < offset.current;
      offset.current = y;
      noteOffset(y);
      if (shown && up && y < REACH_PX) reachOlder();
    },
    [shown, noteOffset, reachOlder],
  );

  // 사진처럼 늦게 자리 잡은 것이 있으면 맨 아래를 지킨다. 한 화면이 안 차면 몇 쪽만 더 읽는다.
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const before = stood.current;
      if (before.height > 0 && Math.abs(height - before.height) > 0.5) {
        const fromEnd = before.height - offset.current;
        stood.current = {...before, height};
        scrollTo(height - fromEnd);
      }
      if (shown && height <= viewport() + UNDER_DOCK && filled.current < FILL_PAGES && hasMore && !loadingMore) {
        filled.current += 1;
        reachOlder();
      }
    },
    [scrollTo, shown, viewport, hasMore, loadingMore, reachOlder],
  );

  const room = useMemo(() => ({paddingTop: topInset, paddingBottom: tailGap + UNDER_DOCK}), [topInset, tailGap]);
  const lineStyle = (item: FoldItem, at: number) => {
    if (item.kind === 'day') return at === 0 ? undefined : styles.day;
    const above = drawn[at - 1];
    if (above?.kind === 'day') return LEADS.afterDay;
    return item.turns ? LEADS.turn : LEADS.row;
  };

  return (
    <View ref={box} collapsable={false} style={styles.box} testID="conversation-search-fold">
      <MediaCapContext.Provider value={PHOTO_CAP}>
        <BubbleFlowField field={field}>
          <ScrollView
            ref={scroller}
            style={styles.scroll}
            contentContainerStyle={styles.grow}
            scrollIndicatorInsets={INDICATOR}
            onScroll={onScroll}
            scrollEventThrottle={16}
            onContentSizeChange={onContentSizeChange}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            showsHorizontalScrollIndicator={false}
            testID="conversation-search-fold-scroll">
            <View ref={content} collapsable={false} style={[styles.content, room]}>
              {loadingMore ? (
                <View accessible accessibilityLabel={formatMessage('mobile.convSearch.moreLoading')} style={styles.more} testID="conversation-search-more-loading">
                  <ComettoMini />
                </View>
              ) : moreFailed ? (
                <View style={styles.more}>
                  <QuietButton size="small" label={formatMessage('mobile.convSearch.retryShort')} onPress={onRetryMore} testID="conversation-search-more-retry" />
                </View>
              ) : null}
              {drawn.map((item, at) => (
                <BubbleFlowCell key={item.key} spreadKey={item.key} style={lineStyle(item, at)}>
                  {item.kind === 'day' ? (
                    <DayDivider atMs={item.atMs} nowMs={nowMs} />
                  ) : (
                    <FoldRow
                      message={messageOf(item.hit)}
                      query={query}
                      current={currentId !== null && uuidEq(item.hit.messageId, currentId)}
                      directory={directory}
                      myMemberId={myMemberId}
                      channelKind={channelKind}
                      dmGroup={dmGroup}
                      nowMs={nowMs}
                      onPick={onPick}
                    />
                  )}
                </BubbleFlowCell>
              ))}
            </View>
          </ScrollView>
        </BubbleFlowField>
      </MediaCapContext.Provider>
    </View>
  );
}

const INDICATOR = {bottom: UNDER_DOCK} as const;

const buildStyles = (_color: Palette) =>
  StyleSheet.create({
    box: {flex: 1},
    // 대화와 같이 입력창 밑으로 지나간다(`Timeline` 의 `UNDER_DOCK`).
    scroll: {flex: 1, marginBottom: -UNDER_DOCK},
    grow: {flexGrow: 1},
    // 적은 결과는 아래에 붙는다 — 대화가 그렇듯이.
    content: {flexGrow: 1, justifyContent: 'flex-end'},
    more: {alignSelf: 'center', paddingVertical: space.sm},
    day: {marginTop: DAY_GAP.above},
  });
