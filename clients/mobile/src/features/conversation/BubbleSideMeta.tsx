import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {font, line, space, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';

// =============================================================================
// 말풍선 바깥 아래의 한 칸 — 시각 · 느린 전송 표시 · 에이전트를 부른 글의 상태 칩 (#6187, 시안 6 B1 · B2 · B3, 2026-11-30 확정).
//
// 폰 대화의 시각은 이름 줄이 아니라 **말풍선 옆**에 선다. 내 글은 말풍선 왼쪽 아래, 남의 글은 말풍선 오른쪽 아래다(남의 글 쪽은 다음 이슈가
// 이 부품을 쓴다). 그래서 이 부품은 **어느 쪽에도 설 수 있다**: `side` 는 이 칸이 말풍선의 어느 쪽에 서는지이고, 칸 안의 것들은 늘
// 말풍선 쪽 가장자리에 붙는다 — 칩이 서고 지거나 시계가 사라져도 시각 글자와 말풍선은 움직이지 않는다.
//
// 칸은 말풍선의 폭을 정하지 않는다. 말풍선의 폭 상한은 pt 값(`CONV.mineMaxRatio` × 화면 폭)이고 이 칸은 남는 자리에만 선다 — 칸의 내용이
// 바뀌어도 말풍선이 다시 흐르지 않는다. 시각은 낭독에서 숨긴다: 행의 낭독 문장이 이미 글쓴이와 시각을 말한다.
// =============================================================================

export type SideMetaSide = 'start' | 'end';

export function BubbleSideMeta({
  side,
  time,
  mark,
  chip,
  spoken,
}: {
  /** 이 칸이 말풍선의 어느 쪽에 서는가 — `'start'` 는 말풍선 왼쪽(내 글), `'end'` 는 오른쪽(남의 글). */
  side: SideMetaSide;
  /** 묶음에서 시각을 지는 줄에만 준다(같은 사람 · 같은 분의 마지막 줄). */
  time?: string;
  /** 느린 전송의 시계(#4455). 시각 **앞**(말풍선에서 먼 쪽)에 서서, 질 때 시각이 움직이지 않는다. */
  mark?: React.ReactNode;
  /** 에이전트를 부른 내 글의 상태 칩(#4620). 시각 **위**에 선다. */
  chip?: React.ReactNode;
  /**
   * 행이 낭독 원소 하나로 합쳐지지 **않는** 줄(칩 · 예외 줄이 따로 읽혀야 하는 행, 메아리)에서 시각 글자가 대신 말할 문장(글쓴이 · 시각).
   * 합쳐진 행은 행의 낭독 문장이 이미 말하므로 주지 않는다 — 그때 시각은 낭독에서 숨는다. 내 글 줄에는 이름 줄이 없어서, 합치지 않는
   * 줄에서 글쓴이를 말할 자리가 이 글자뿐이다.
   */
  spoken?: string;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  if (time === undefined && !mark && !chip) return null;
  const start = side === 'start';
  const timeText =
    time === undefined ? null : spoken !== undefined ? (
      <Text accessibilityLabel={spoken} numberOfLines={1} style={styles.time} testID="row-time">
        {time}
      </Text>
    ) : (
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        numberOfLines={1}
        style={styles.time}
        testID="row-time">
        {time}
      </Text>
    );
  return (
    <View style={[styles.slot, start ? styles.slotStart : styles.slotEnd]} testID="row-side-meta">
      {chip}
      {timeText !== null || mark ? (
        <View style={styles.timeLine}>
          {start ? mark : timeText}
          {start ? timeText : mark}
        </View>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 시안 `.mt{display:flex;flex-direction:column;gap:3px;flex:none;padding-bottom:2px}` — 간격은 공용 격자(`space`)로 옮겼다: 칩과 시각
    // 사이 4(시안 3), 아래 여백 0(시안 2). 칩 16 + 4 + 시각 16 = 36 이 한 줄 말풍선(39) 안이라 칩이 서고 져도 줄 높이가 그대로다.
    // 줄어들 수는 있다(`minWidth: 0`) — 칸이 모자라면 칸이 줄지 말풍선이 줄지 않는다.
    slot: {
      flexShrink: 1,
      minWidth: 0,
      gap: space.xs,
    },
    // 내 글: 말풍선 왼쪽에 서고 내용은 말풍선 쪽(오른쪽) 끝에 붙는다(`.mt` 의 `align-items:flex-end`).
    slotStart: {alignItems: 'flex-end'},
    // 남의 글: 말풍선 오른쪽에 서고 내용은 왼쪽 끝에 붙는다(`.mt.l`).
    slotEnd: {alignItems: 'flex-start'},
    // `.mt .tm{display:inline-flex;align-items:center;gap:3px}` — 공용 격자 4.
    timeLine: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    // 이름 줄 시각과 같은 글자(`authorTime`: 12 · 500 · `textMuted`) — 줄 상자는 한 줄 `line.meta` 다.
    time: {
      fontSize: font.meta,
      lineHeight: line.meta,
      fontWeight: '500',
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
  });

