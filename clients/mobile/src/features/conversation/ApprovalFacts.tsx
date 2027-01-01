import {
  formatCount,
  type AgentApprovalAction,
  type AgentApprovalCard,
} from '@momo/core/features/timeline/agentCardModel';
import {rationaleTag} from '@momo/core/features/timeline/agentInitiative';
import {approvalRoleCopy} from '@momo/core/features/approvals/actionRole';
import {
  isWorkspaceWideAction,
  WORKSPACE_WIDE_LABEL,
  WORKSPACE_WIDE_NOTE,
  WORKSPACE_WIDE_VALUE,
} from '@momo/core/features/approvals/actionRows';

import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {font, line, space, type Palette} from '../../design/tokens';
import {Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import type {useFormatMessage} from '../../i18n/useFormatMessage';

/**
 * 사람이 판단할 사실 한 줄 (라벨 · 값).
 *
 * 원본 데이터 접힘의 `detailRow` 보다 한 단 앞으로 나온다: 그쪽은 「무엇이 더
 * 실렸나」이고 이쪽은 **결정의 근거**다. 웹이 두 카드에서 같은 `LabeledRow`
 * (값 = 본문 잉크)를 쓰는 것과 같은 격이다.
 */
export function FactRow({
  label,
  value,
  note,
  testID,
}: {
  label: string;
  value: string;
  /** 값 아래 작은 한 줄(도우미 카드의 「AI가 쓴 글」 등). 없으면 지금과 같다. */
  note?: string;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.factRow} testID={testID}>
      <Text style={styles.factLabel}>{label}</Text>
      {/* 값은 서버·에이전트가 쓴 한국어 문장일 수 있다(사유·결정 권한). 접히면
          어절에서 접는다 — `Sentence` 머리말의 규칙. */}
      {note === undefined ? (
        <Sentence style={styles.factValue}>{value}</Sentence>
      ) : (
        <View style={styles.factValueStack}>
          {/* 세로 상자 안에서는 `flex: 1` 이 높이 0 으로 접힌다(가로 줄의 폭 규칙). 그래서
              값은 자기 높이로 선다(#3836 시뮬레이터 캡처에서 값이 사라졌던 결함). */}
          <Sentence style={[styles.factValue, styles.factValueInStack]} testID={`${testID}-value`}>
            {value}
          </Sentence>
          <Sentence style={styles.factNote} testID={`${testID}-note`}>
            {note}
          </Sentence>
        </View>
      )}
    </View>
  );
}

/**
 * 행동 승인의 판단 근거 (ADR-0186 부록 A) — 행 · 사유 · 결정 권한.
 *
 * 승인 카드는 두 얼굴을 갖되 컴포넌트는 하나다(ADR-0186 §6). 이 블록이 **있으면**
 * 행동 승인이고, 없으면 지금까지의 도구 호출 승인이 한 글자도 다르지 않게 선다.
 *
 * 결정 권한 줄은 **결정하기 전에** 누가 결정할 수 있는지 말한다. 이 줄이 없으면
 * 권한 없는 사람은 누르고 나서야 403 을 만나고, 그 실패는 화면이 미리 알 수 있었던
 * 것이다(웹 `approval-action-role` 과 같은 이유).
 */
export function approvalActionRows(
  action: AgentApprovalAction,
  origin: Pick<AgentApprovalCard, 'proposedVia' | 'agentInitiated'>,
  agentName: string,
  formatMessage: ReturnType<typeof useFormatMessage>,
  showRole: boolean,
) {
  // 카드가 접근성 요소 하나일 때도 화면과 같은 순서로 같은 사실을 읽는다.
  const rows: Array<{label: string; value: string; note?: string; testID: string; spoken?: string}> =
    action.rows.map(({label, value, before, after}) => ({
      label,
      value,
      testID: 'approval-action-row',
      ...(before !== undefined && after !== undefined
        ? {spoken: formatMessage('timeline.requestBundle.chipBeforeAfter', {label, before, after})}
        : {}),
    }));
  if (isWorkspaceWideAction(action.id)) {
    rows.push({
      label: WORKSPACE_WIDE_LABEL,
      value: WORKSPACE_WIDE_VALUE,
      note: WORKSPACE_WIDE_NOTE,
      testID: 'approval-workspace-wide',
    });
  }
  if (action.omittedRows > 0) {
    rows.push({
      label: formatMessage('chat.card.other'),
      value: formatMessage('chat.card.omitted', {count: formatCount(action.omittedRows)}),
      testID: 'approval-action-omitted',
    });
  }
  if (action.rationale !== null) {
    const tag = rationaleTag(formatMessage, origin, agentName);
    rows.push({
      label: tag.label,
      value: action.rationale,
      ...(tag.note !== null ? {note: tag.note} : {}),
      testID: 'approval-action-rationale',
    });
  }
  if (showRole && action.requiredRole !== null) {
    rows.push({
      label: formatMessage('chat.card.decisionRole'),
      value: approvalRoleCopy(action.requiredRole, formatMessage),
      testID: 'approval-action-role',
    });
  }
  return rows;
}

export function ApprovalActionRows({rows}: {rows: ReturnType<typeof approvalActionRows>}) {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.factRows} testID="approval-action-rows">
      {rows.map(({label, value, note, testID}, index) => (
        <FactRow key={index} label={label} value={value} note={note} testID={testID} />
      ))}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    factRows: {gap: space.xs, paddingTop: space.xs},
    factRow: {flexDirection: 'row', gap: space.sm},
    factLabel: {
      fontSize: font.meta,
      lineHeight: line.label,
      color: color.textMuted,
      minWidth: 72,
      // 이름표가 에이전트의 이름을 부르기도 한다(#8097). 이름이 길면 이름표가 접히고, 값의 자리는 절반보다 좁아지지 않는다.
      maxWidth: '50%',
    },
    factValue: {
      flex: 1,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.text,
    },
    factValueStack: {flex: 1, gap: space.xs},
    factValueInStack: {flex: 0},
    factNote: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
  });
