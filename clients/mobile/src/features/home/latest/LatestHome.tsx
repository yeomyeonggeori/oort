import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Animated, StyleSheet, useWindowDimensions, View} from 'react-native';

import {STACK_PILL_SCALE} from '../../../design/atoms';
import {useStyles} from '../../../design/theme';
import {HOME_PANE, space, type Palette} from '../../../design/tokens';
import type {ConversationAnchor} from '../../../nav/state';
import {SHELL} from '../../../shell/ShellChrome';
import type {SidebarRow} from '../../sidebar/rows';
import {HOME_PANES, type HomeColumn, type HomePaneKey} from './homeColumns';
import {HomePane, type HomePaneShared, type HomeStart, type HomeTail} from './HomePane';
import type {RowHands} from './homeParts';
import type {HomeRow} from './homeRows';
import type {HomePanes} from './useHomePanes';
import {useBackFlash} from './useListMemory';
import {useWaitingCard, type WaitingWork} from './WaitingCard';

// =============================================================================
// 폰 홈: 멤버 · 채널 두 칸 (#8126, 확정 시안 phone-home-3 · ADR-0239). 마지막 글을 주는 서버에서만 선다 — 옛 서버는 `SidebarScreen` 의 예전 목록 그대로다.
//
//   답할 것 카드 한 장(큰 글자는 목록 안, 평소에는 목록 위) → 옆으로 넘기는 두 칸. 두 칸의 제목은 화면의 머리가 그린다(`HomeHead`).
//
//   - 줄에서 하는 일은 모두 꾹 누른 메뉴에 있다(`useHomeHands`). 옆으로 밀기는 칸 넘기기의 몫이다.
//   - 대화에서 돌아오면 다녀온 줄이 잠깐 비친다.
//   - 홈을 다시 누르면 맨 위로, 맨 위에서 또 누르면 「멤버」 칸으로 간다.
//   - 두 칸의 맨 아래는 바탕색으로 옅어진다: 하단 줄 밑으로 지나가는 글이 가라앉는다. 손길은 지나간다.
// =============================================================================

export interface LatestHomeProps extends Omit<HomePaneShared, 'offsets' | 'onTopAgain'> {
  columns: Readonly<Record<HomePaneKey, HomeColumn>>;
  panes: HomePanes;
  projectPage?: (waiting: React.ReactNode) => React.ReactNode;
  work: WaitingWork;
  hands: Omit<RowHands, 'open'>;
  onOpenRow: (row: SidebarRow) => void;
  onOpenConversation: (channelId: string, title: string, at?: ConversationAnchor) => void;
  onOpenInbox: () => void;
  tails: Readonly<Record<HomePaneKey, readonly HomeTail[]>>;
  starts: Readonly<Record<HomePaneKey, HomeStart | null>>;
  /** 멤버 칸의 끝(내 에이전트 자리). */
  bottom: React.ReactNode;
}

export function LatestHome({
  columns, panes, projectPage, work, hands: rowHands, onOpenRow, onOpenConversation, onOpenInbox, tails, starts, bottom, ...shared
}: LatestHomeProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {visible, locked} = shared;
  /** 이 자리의 높이. 답할 것 카드는 여기서 하단 줄이 덮는 만큼을 뺀 데까지만 큰다. */
  const [room, setRoom] = useState<number | null>(null);

  const stack = useWindowDimensions().fontScale >= STACK_PILL_SCALE;
  const card = useWaitingCard({
    work, directory: shared.directory, stack, most: room === null ? undefined : room - UNDER_BAR,
    onOpenConversation, onOpenInbox,
  });
  const waiting = stack ? card : null;

  // ---- 다녀온 줄 -----------------------------------------------------------------
  const {back, leave} = useBackFlash(visible);
  const open = useRef<RowHands['open']>(null as never);
  open.current = (row: HomeRow) => {
    leave(row.id);
    const at = row.untaken?.messageId;
    if (at === undefined) onOpenRow(row.row);
    else onOpenConversation(row.row.targetId, row.row.title, {messageId: at, origin: 'answer'});
  };
  const hands = useMemo<RowHands>(() => ({...rowHands, open: row => open.current(row)}), [rowHands]);

  // 넘기는 그릇이 다시 설 때(불러오기 · 실패 뒤) 보던 칸에서 이어 선다.
  const [from] = useState(() => ({x: panes.pages.indexOf(panes.pane) * panes.width, y: 0}));
  const {go, settle} = panes;
  const toPeople = useCallback(() => go('people'), [go]);
  // 넘기기 시작한 손가락 밑에서 메뉴가 서면 두 칸 사이에 걸린 채 굳는다. 풀릴 때 보던 칸에 맞춘다.
  const wasLocked = useRef(locked);
  useEffect(() => {
    if (wasLocked.current && !locked) settle();
    wasLocked.current = locked;
  }, [locked, settle]);
  return (
    <View style={styles.fill} onLayout={event => setRoom(event.nativeEvent.layout.height)} testID="home-latest">
      {!stack && card}
      <Animated.ScrollView
        ref={panes.pagerRef}
        horizontal
        pagingEnabled
        contentOffset={from}
        scrollEnabled={!locked}
        scrollEventThrottle={16}
        scrollsToTop={false}
        showsHorizontalScrollIndicator={false}
        style={styles.fill}
        {...panes.pager}
        testID="home-list">
        {HOME_PANES.map(pane => (
          <HomePane
            key={pane}
            {...shared}
            waiting={waiting}
            pane={pane}
            column={columns[pane]}
            width={panes.width}
            current={panes.pane === pane}
            offsets={panes.offsets}
            back={back}
            hands={hands}
            tails={tails[pane]}
            start={starts[pane]}
            onTopAgain={toPeople}
            bottom={pane === 'people' ? bottom : null}
          />
        ))}
        {projectPage?.(waiting)}
      </Animated.ScrollView>
      <View pointerEvents="none" style={styles.fade} testID="home-fade" />
    </View>
  );
}

/** 하단 줄과 그 위의 숨. 카드의 위 여백도 여기서 뺀다. */
const UNDER_BAR = SHELL.bottom + SHELL.barHeight + space.sm * 2;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    fill: {flex: 1},
    fade: {
      position: 'absolute', left: 0, right: 0, bottom: 0, height: HOME_PANE.fade,
      // `transparent` 는 검정 투명이라 가운데에 회색 띠가 선다. 같은 색의 투명에서 시작해 72% 로 끝난다. 배경 사진 위에서는 사진을 가라앉히는 그 색이다.
      experimental_backgroundImage: color.backdrop === 'image'
        ? `linear-gradient(180deg, ${color.bg}00 0%, ${color.backdropScrim} 100%)`
        : `linear-gradient(180deg, ${color.canvasBottom}00 0%, ${color.canvasBottom}B8 100%)`,
    },
  });
