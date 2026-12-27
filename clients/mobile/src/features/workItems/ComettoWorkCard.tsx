import type {WorkItem} from '@momo/core/features/workItems/model';
import {uuidEq} from '@momo/core/lib/api';
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';

import {LiftedPressable} from '../../design/LiftedPress';
import {useStyles} from '../../design/theme';
import {COMETTO_WORK, FEED_ROW, font, line, radius, space, type Palette} from '../../design/tokens';
import {ComettoSpot, type ComettoTurn} from '../agents/ComettoSpot';
import {useProjectDetail} from '../workItemDetail/useWorkItemDetail';

// =============================================================================
// 코메토가 쥔 업무의 카드 (#8097, 확정 시안 「일하는 코메토」의 업무). 「하고 있음」의 맨 앞 하나만 이렇게 선다: 큰 코메토(96)가 일하고, 곁에 제목 · 어디의
// 일인지 · 지금의 말 · 단계 막대가 선다. 누르면 다른 줄과 같이 그 업무로 간다.
//
// 막대는 서버가 준 단계에서만 센다. 단계가 없는 업무이거나 아직 읽지 못했으면 막대가 서지 않는다.
// =============================================================================

/** 업무는 맡긴 일이다. */
const HANDED: ComettoTurn = {state: 'working', server: {phase: 'running', leaseState: 'none', queuedAtMs: 0}};

export function ComettoWorkCard({item, workspaceId, source, says, live, accessibilityLabel, onPress}: {
  item: WorkItem;
  workspaceId: string;
  source: string | undefined;
  says: string;
  /** 이 화면이 보이는가. */
  live: boolean;
  accessibilityLabel: string;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const stages = useProjectDetail(workspaceId, item.projectId).data?.stages ?? [];
  const at = stages.findIndex(stage => uuidEq(stage.id, item.flow?.stageId ?? ''));
  return (
    <LiftedPressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={({pressed}) => [styles.card, pressed && styles.pressed]}
      testID={`work-item-row-${item.number}`}>
      <ComettoSpot turn={HANDED} place="card" size={COMETTO_WORK.work} room={COMETTO_WORK.work} live={live} />
      <View style={styles.words}>
        <Text lineBreakStrategyIOS="hangul-word" numberOfLines={2} style={styles.title}>{item.title}</Text>
        {source === undefined ? null : <Text numberOfLines={1} style={styles.source}>{source}</Text>}
        <Text lineBreakStrategyIOS="hangul-word" numberOfLines={2} style={styles.says}>{says}</Text>
        {at < 0 ? null : (
          <View style={styles.bar} testID="cometto-work-stages">
            {stages.map((stage, order) => <View key={stage.id} style={[styles.step, order <= at && styles.stepOn]} />)}
          </View>
        )}
      </View>
    </LiftedPressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {flexDirection: 'row', alignItems: 'center', gap: COMETTO_WORK.cardGap, padding: FEED_ROW.cardPad, paddingRight: space.lg},
    pressed: {backgroundColor: color.surfacePressed},
    words: {flex: 1, minWidth: 0},
    title: {fontSize: font.heading, lineHeight: line.body, fontWeight: '700', color: color.text},
    source: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    says: {marginTop: COMETTO_WORK.gap, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.agent},
    bar: {flexDirection: 'row', gap: COMETTO_WORK.bar, marginTop: space.sm},
    step: {flex: 1, height: COMETTO_WORK.bar, borderRadius: radius.pill, backgroundColor: color.surfacePressed},
    stepOn: {backgroundColor: color.agent},
  });
