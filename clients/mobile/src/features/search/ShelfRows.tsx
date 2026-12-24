import {uuidEq} from '@momo/core/lib/api';
import React, {useMemo, useRef, useState} from 'react';
import {FlatList, Keyboard, StyleSheet, useWindowDimensions, View} from 'react-native';

import {space} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {useKeyboardHeight} from '../../lib/useKeyboardHeight';
import {homeRowHeight} from '../home/latest/homeColumns';
import {LatestRow, LetterRail, type RowHands} from '../home/latest/homeParts';
import {byName, calls, filterRows, holdOrder, INDEX_FROM, indexOfRows, type HomeRow} from '../home/latest/homeRows';
import type {HomeShelf} from '../home/latest/homeShelf';
import {useBackFlash, useHeldOrder} from '../home/latest/useListMemory';
import {matchName, type SearchKind} from './localSearch';
import {SearchEmptyState} from './SearchRows';

// =============================================================================
// 찾기의 칩이 고른 대화들 (#8126, 확정 시안 phone-home-3): 안 읽음 · 채널 · 사람 · 에이전트. 홈과 같은 줄이고 꾹 누른 메뉴도 같다 — 재료와 손은 홈이
// 내준다(`HomeShelf`). 글자를 치면 「안 읽음」만 여기 남아 이름으로 추린다. 나머지는 이름 찾기 결과(`SearchScreen`)의 몫이다.
//
// 채널이 열다섯을 넘으면 최근 차례 대신 이름 차례로 서고, 오른쪽에 훑는 글자 줄이 붙는다.
// =============================================================================

export type ShelfKind = Exclude<SearchKind, 'messages'>;
const ROWS = {unread: 'unread', channels: 'channel', people: 'person', agents: 'agent'} as const;

/** 이름이 맞는 줄. 글자 규칙의 순위가 먼저, 같은 순위에서는 최근 차례 그대로다. */
function named(rows: readonly HomeRow[], query: string): HomeRow[] {
  return rows
    .flatMap((row, at) => {
      const match = matchName(query, row.row.title, row.kind === 'channel');
      return match === null ? [] : [{row, at, rank: match.rank}];
    })
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map(entry => entry.row);
}

/** 칩마다 새로 세운다(`key`): 읽어서 남겨 둔 줄과 굴린 자리는 칩을 바꾸면 걷힌다. */
export function ShelfRows({shelf, kind, query, visible, openingId, clearance, onOpen}: {
  shelf: HomeShelf;
  kind: ShelfKind;
  query: string;
  visible: boolean;
  /** 1:1 을 여는 중인 에이전트. */
  openingId: string | null;
  clearance: number;
  onOpen?: (row: HomeRow) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const scale = Math.max(1, useWindowDimensions().fontScale);
  const keyboard = useKeyboardHeight();
  const list = useRef<FlatList<HomeRow>>(null);
  const height = homeRowHeight(scale);

  const kept = useRef(new Set<string>()).current;
  if (kind === 'unread') for (const row of shelf.rows) if (calls(row)) kept.add(row.id);
  const all = useMemo(() => filterRows(shelf.rows, ROWS[kind], kept), [shelf.rows, kind, kept]);
  const {held, hold} = useHeldOrder(all);
  const indexed = kind === 'channels' && all.length > INDEX_FROM;
  const rows = useMemo(
    () => (query !== '' ? named(all, query) : indexed ? byName(all, locale) : holdOrder(all, held, '').rows),
    [all, query, indexed, locale, held],
  );
  const letters = useMemo(() => (indexed ? indexOfRows(rows) : []), [indexed, rows]);
  const [room, setRoom] = useState(0);

  const {back, leave} = useBackFlash(visible);
  const {hands: shared} = shelf;
  const hands = useMemo<RowHands>(
    () => ({
      ...shared,
      open: row => {
        leave(row.id);
        onOpen?.(row);
      },
      // 열 때 뜬 자판은 메뉴가 서기 전에 내린다. 선 뒤에 내리면(`PressMenu`) 메뉴를 걷을 때 iOS 가 자판을 되돌려, 방금 한 일을 되돌리는 줄을 덮는다.
      menu: (row, origin) => {
        Keyboard.dismiss();
        shared.menu(row, origin);
      },
    }),
    [shared, leave, onOpen],
  );

  if (rows.length === 0) {
    const nothing = query !== '' ? formatMessage('search.state.noResults', {query}) : formatMessage(kind === 'unread' ? 'mobile.home.emptyUnread' : 'mobile.home.emptyKind');
    return <SearchEmptyState headline={nothing} clearance={clearance} testID="search-empty" />;
  }
  return (
    <View style={layout.fill}>
      <FlatList
        ref={list}
        data={rows}
        keyExtractor={row => row.id}
        extraData={[shelf, openingId, scale, hands, back]}
        renderItem={({item}) => (
          <LatestRow
            row={item}
            directory={shelf.directory}
            scale={scale}
            flash={back !== null && back.id === item.id ? back.turn : 0}
            pinned={shelf.pinned.has(item.id)}
            canPin={shelf.canPin}
            busy={openingId !== null && uuidEq(openingId, item.row.targetId)}
            target={shelf.actionTargetFor(item.row)}
            dragRef={shelf.dragRef}
            hands={hands}
          />
        )}
        getItemLayout={(_rows, index) => ({length: height, offset: space.sm + height * index, index})}
        scrollEnabled={!shelf.menuOpen}
        onScroll={event => hold(event.nativeEvent.contentOffset.y)}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={[layout.rows, {paddingBottom: clearance}, letters.length > 1 && layout.besideRail]}
        testID="search-rows"
      />
      {letters.length > 1 ? (
        <View
          pointerEvents="box-none"
          onLayout={event => setRoom(event.nativeEvent.layout.height)}
          style={[layout.rail, {bottom: Math.max(clearance, keyboard)}]}
          testID="search-letters">
          {room > 0 ? (
            <LetterRail
              letters={letters.map(entry => entry.letter)}
              room={room}
              onPick={at => list.current?.scrollToOffset({offset: height * (letters[at]?.at ?? 0), animated: false})}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const layout = StyleSheet.create({
  fill: {flex: 1},
  // 칩과 첫 줄 사이. 줄의 자리(`getItemLayout`)도 여기서 센다.
  rows: {paddingTop: space.sm},
  // 훑는 글자 줄이 때와 수를 덮지 않게 줄을 안으로 들인다.
  besideRail: {paddingRight: space.lg},
  rail: {position: 'absolute', top: 0, right: 0, justifyContent: 'center'},
});
