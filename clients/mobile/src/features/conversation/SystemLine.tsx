import {DIVIDER_SPACE} from '@momo/core/features/timeline/divider';
import type {Directory} from '@momo/core/features/workspace/directory';
import React from 'react';
import {StyleSheet, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, line, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {Avatar} from './Avatar';

// =============================================================================
// 시스템 줄 (#5067, design-review M3) — 방에 알리는 한 줄을 **누가 한 말처럼 그리지 않는다**.
//
// 서버는 사람이 에이전트 실행을 멈추면 `type: system`·`props.kind = agent_run_cancelled` 줄을 남기고(`routes/agent_runs.rs`),
// 작성자는 멈춘 사람이다. 에이전트도 사람도 한 말이 아니라 방에 알리는 줄인데, 일반 행으로 그리면 멈춘 사람의 말풍선이 되어
// 「내가 쓴 글」처럼 붙었다. 이 부품은 **말풍선도 아바타도 이름도 시각도 없는** 가운데의 조용한 글줄이다 — 날짜·안 읽음·복구
// 표지가 서는 같은 자리(`DIVIDER_SPACE.marker` 위아래 여백)에서 `textMuted` 로 말한다.
//
// 문장은 코어(`systemLineText`, #8126)가 지어 `Timeline` 이 넘긴다. 누를 것도 아니다: 답글·반응·메뉴의 대상이 아니다(`replyTarget` 이 이미 시스템
// 행을 뺀다).
//
// 큰 글씨: 배율을 막지 않고 줄은 어절 단위로 넘어간다(`Sentence`) — 한 문장이 두 줄이 되어도 가운데에 선다.
// =============================================================================

const FACE = 18;

export function SystemLine({
  text,
  face,
}: {
  text: string;
  /** 「부르지 않아도 답하기」를 켠 줄에만 앞에 세우는 에이전트 얼굴. */
  face?: {directory: Directory; memberId: string};
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.row} testID="system-line">
      {face !== undefined ? (
        <View style={styles.line} testID="system-line-speaker">
          <Avatar directory={face.directory} memberId={face.memberId} size={FACE} ground="muted" />
          <Sentence style={[styles.text, styles.textShrink]} testID="system-line-text">
            {text}
          </Sentence>
        </View>
      ) : (
        <Sentence style={styles.text} testID="system-line-text">
          {text}
        </Sentence>
      )}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      alignItems: 'center',
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: DIVIDER_SPACE.marker.blockStart,
      paddingBottom: DIVIDER_SPACE.marker.blockEnd,
    },
    line: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.sm,
      maxWidth: '100%',
    },
    // `textFaint` 는 배경 대비 3.56:1 로 본문 AA 미달이다 — 조용하되 읽혀야 하므로 `textMuted`.
    text: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      textAlign: 'center',
    },
    textShrink: {flexShrink: 1},
  });
