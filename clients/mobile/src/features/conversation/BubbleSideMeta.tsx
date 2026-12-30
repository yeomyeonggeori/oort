import React, {createContext, useContext, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {font, line, space, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {CONV} from './convDesign';
import {HELD_HIDDEN, useHeldMessage} from './rowContexts';
import {ROW_FACE} from './rowFace';
import {MATCH_RING} from './searchMatchRing';
import {SEND_MARK} from './sendMark';
import {Growing, GrowTime} from './TypingBar';

// =============================================================================
// 말풍선 바깥 아래의 한 칸 — 시각 · 느린 전송 표시 · 에이전트를 부른 글의 상태 칩 (#6187, 시안 6 B1 · B2 · B3, 2026-11-30 확정).
// 남의 글(#6188)은 같은 부품을 `side="end"` 로 쓴다 — 시각만 들고, 상태 칩은 이름 줄에 남는다.
//
// 폰 대화의 시각은 이름 줄이 아니라 **말풍선 옆**에 선다. 내 글은 말풍선 왼쪽 아래, 남의 글은 말풍선 오른쪽 아래다(남의 글 쪽은 다음 이슈가
// 이 부품을 쓴다). 그래서 이 부품은 **어느 쪽에도 설 수 있다**: `side` 는 이 칸이 말풍선의 어느 쪽에 서는지이고, 칸 안의 것들은 늘
// 말풍선 쪽 가장자리에 붙는다 — 칩이 서고 지거나 시계가 사라져도 시각 글자와 말풍선은 움직이지 않는다.
//
// 칸은 말풍선의 폭을 정하지 않는다. 말풍선의 폭 상한은 pt 값(`CONV.mineMaxRatio` × 화면 폭)이고 이 칸은 남는 자리에만 선다 — 칸의 내용이
// 바뀌어도 말풍선이 다시 흐르지 않는다. 시각은 낭독에서 숨긴다: 행의 낭독 문장이 이미 글쓴이와 시각을 말한다.
// =============================================================================

type SideMetaSide = 'start' | 'end';

/**
 * 남의 글 덩어리(말풍선 · 사진 · 링크 카드 · 파일 · 큰 이모티콘)의 폭 상한(#6188, 시안 6 덧물음 ㄷ): 본문 칸 − (틈 + 시각 칸). 시각이 서지 않는
 * 줄도 같은 상한이라, 같은 분에 새 글이 붙어 시각이 옮겨 가도 앞 줄이 다시 흐르지 않는다. 여럿은 폭 320 · 393에서 210 · 283.
 * 본문 칸 = 화면 − 행 그릇 좌우(`ROW_FACE` 바깥 + 안쪽) − 아바타 칸. 시각 칸은 시각 글자와 같은 배율 상한까지 넓어진다.
 */
export function otherChunkMaxWidth(windowWidth: number, fontScale: number, avatarColumn = CONV.avatar + CONV.avatarGap): number {
  const column = windowWidth - 2 * (ROW_FACE.outer + ROW_FACE.inner) - avatarColumn;
  const scale = Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);
  return Math.min(windowWidth * CONV.mineMaxRatio, column - space.xs - Math.ceil(CONV.otherTimeColumn * scale));
}

/**
 * 칸이 실제로 얻은 폭(pt). 칸은 말풍선 옆의 남는 자리를 다 차지하므로(`flexGrow`) 이 값이 곧 칩이 쓸 수 있는 폭이다 — 칩은 이것을 보고
 * 짧은 낱말로 설지, 아이콘만 남길지 고른다(`RequestStatusChip` 의 `inSlot`). 첫 배치 전에는 `undefined` 다.
 */
export const SideMetaRoom = createContext<number | undefined>(undefined);

export function BubbleSideMeta({
  side,
  time,
  mark,
  chip,
  spoken,
  holdTime = false,
  lift = 0,
  nudge = false,
}: {
  /** 이 칸이 말풍선의 어느 쪽에 서는가 — `'start'` 는 말풍선 왼쪽(내 글), `'end'` 는 오른쪽(남의 글). */
  side: SideMetaSide;
  lift?: number | undefined;
  /** 말풍선이 고리를 둘렀다(대화 안 찾기에서 지금 보는 결과) — 시각이 고리에 닿지 않게 바깥으로 비켜선다. */
  nudge?: boolean | undefined;
  /** 묶음에서 시각을 지는 줄에만 준다(같은 사람 · 같은 분의 마지막 줄). */
  time?: string;
  /**
   * 느린 전송의 시계(#4455)와 다시 보내는 중의 점(#6838, `SendPendingMark` — 폭 29). 시각 **앞**(말풍선에서 먼 쪽)에 서서, 질 때 시각이 움직이지
   * 않는다. 시각 · 시계 · 점이 한 줄에 안 들어가면 시계 · 점이 시각 윗줄로 올라간다(`timeLine` 의 줄바꿈).
   */
  mark?: React.ReactNode;
  /** 에이전트를 부른 내 글의 상태 칩(#4620). 시각 **위**에 선다. */
  chip?: React.ReactNode;
  /**
   * 행이 낭독 원소 하나로 합쳐지지 **않는** 줄(칩 · 예외 줄이 따로 읽혀야 하는 행, 메아리)에서 시각 글자가 대신 말할 문장(글쓴이 · 시각).
   * 합쳐진 행은 행의 낭독 문장이 이미 말하므로 주지 않는다 — 그때 시각은 낭독에서 숨는다. 내 글 줄에는 이름 줄이 없어서, 합치지 않는
   * 줄에서 글쓴이를 말할 자리가 이 글자뿐이다.
   */
  spoken?: string;
  /**
   * 시각이 없어도 시각 줄의 높이를 지킨다(#6187 코드 High 5). 칸이 말풍선 **아래** 한 줄로 서는 행(코드 블록 · 큰 이모티콘 · 파일 · 묘비로 끝나는
   * 글)은 칸의 높이가 곧 줄 높이라, 다음 글이 붙어 시각이 그쪽으로 옮겨 가도 이 줄은 낮아지지 않아야 한다 — 보이지 않는 같은 글자가 자리를 지킨다.
   */
  holdTime?: boolean;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const held = useHeldMessage();
  const growing = useContext(Growing);
  const [room, setRoom] = useState<number | undefined>(undefined);
  if (time === undefined && !mark && !chip && !holdTime) return null;
  const start = side === 'start';
  // 시각 글자는 칩과 같은 배율 상한(`BAR_CONTROL_MAX_SCALE`)까지만 커진다(owner 2026-12-03 결정 1): 가장 큰 글자에서도 말풍선 옆 남는 폭
  // 안에 「13:31」 전체가 선다. 줄어들지 않는다(`flexShrink: 0`) — 모자라면 아래 `timeLine` 이 시계와 시각을 두 줄로 나눈다.
  const timeText =
    time === undefined ? (
      holdTime ? (
        <Text
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          numberOfLines={1}
          style={[styles.time, styles.hold]}
          testID="row-time-hold">
          00:00
        </Text>
      ) : null
    ) : spoken !== undefined ? (
      <Text
        accessibilityLabel={spoken}
        maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
        numberOfLines={1}
        style={styles.time}
        testID="row-time">
        {time}
      </Text>
    ) : (
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
        numberOfLines={1}
        style={styles.time}
        testID="row-time">
        {time}
      </Text>
    );
  // 쓰는 중이던 자리에서 자라는 글만 시각이 늦게 선다. 한 줄의 생애 동안 바뀌지 않는다.
  const Slot = growing ? GrowTime : View;
  return (
    <Slot
      onLayout={event => {
        const width = event.nativeEvent.layout.width;
        if (width !== room) setRoom(width);
      }}
      style={[styles.slot, start ? styles.slotStart : styles.slotEnd, nudge ? {transform: [{translateX: start ? -MATCH_RING.nudge : MATCH_RING.nudge}, {translateY: lift ? -lift : 0}]} : lift ? {transform: [{translateY: -lift}]} : null, held && HELD_HIDDEN]}
      testID="row-side-meta">
      {chip ? <SideMetaRoom.Provider value={room}>{chip}</SideMetaRoom.Provider> : null}
      {timeText !== null || mark ? (
        <View style={[styles.timeLine, !start && styles.timeLineEnd]}>
          {start ? mark : timeText}
          {start ? timeText : mark}
        </View>
      ) : null}
    </Slot>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 시안 `.mt{display:flex;flex-direction:column;gap:3px;flex:none;padding-bottom:2px}` — 간격은 공용 격자(`space`)로 옮겼다: 칩과 시각
    // 사이 4(시안 3), 아래 여백 0(시안 2). 칩 16 + 4 + 시각 16 = 36 이 한 줄 말풍선(39) 안이라 칩이 서고 져도 줄 높이가 그대로다.
    // 줄어들 수는 있다(`minWidth: 0`) — 칸이 모자라면 칸이 줄지 말풍선이 줄지 않는다. 남는 자리는 다 차지한다(`flexGrow`) — 그래야 칸의 폭이
    // 칩이 쓸 수 있는 폭이다(`SideMetaRoom`). 내용은 여전히 말풍선 쪽 끝에 붙는다.
    slot: {
      flexGrow: 1,
      flexShrink: 1,
      minWidth: 0,
      gap: space.xs,
    },
    // 내 글: 말풍선 왼쪽에 서고 내용은 말풍선 쪽(오른쪽) 끝에 붙는다(`.mt` 의 `align-items:flex-end`).
    slotStart: {alignItems: 'flex-end'},
    // 남의 글: 말풍선 오른쪽에 서고 내용은 왼쪽 끝에 붙는다(`.mt.l`).
    slotEnd: {alignItems: 'flex-start'},
    // `.mt .tm{display:inline-flex;align-items:center;gap:3px}` — 공용 격자 4. 시각 ↔ 시계는 6(#6838, 보내기 시안 3판 P-2 — owner 2026-12-11),
    // 시계 · 점이 시각 윗줄로 올라간 줄 사이는 그대로 4.
    // 폭 320 · 가장 큰 글자에서 시계와 시각이 한 줄에 안 들어가면 시각이 시계 아래 줄로 내려간다(둘 다 온전히 — owner 결정 1의 320 규칙).
    timeLine: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
      alignItems: 'center',
      columnGap: SEND_MARK.clockTimeGap,
      rowGap: space.xs,
    },
    timeLineEnd: {justifyContent: 'flex-start'},
    // 이름 줄 시각과 같은 글자(`authorTime`: 12 · 500 · `textMuted`) — 줄 상자는 한 줄 `line.meta` 다.
    time: {
      fontSize: font.meta,
      lineHeight: line.meta,
      fontWeight: '500',
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
      flexShrink: 0,
    },
    // 시각을 내려놓은 줄의 자리 지킴이 — 보이지 않고 읽히지 않는다.
    hold: {opacity: 0},
  });
