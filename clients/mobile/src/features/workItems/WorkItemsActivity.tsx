import {
  ACTIVITY_BUCKET_KEY,
  elapsedMinutes,
  groupByActivity,
  type ActivityBucket,
  type ActivityCalendar,
} from '@momo/core/features/workItems/activityView';
import type {WorkJobRow} from '@momo/core/features/workbench/workJobs';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React, {useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';

import {TapRow} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {ActivityRow} from './model';
import {GroupHeader, WorkItemRow} from './WorkItemParts';

// =============================================================================
// 눈 단추를 켠 활동 보기(#7268, 시안 W13b · ADR-0222 증보 H8). 같은 업무 집합을 하는 중 → 끝남 → 어제 · 이번 주 · 그 전
// (접힘) 순서로 읽고, 맨 아래 접힌 「업무 없는 작업」에 지금 「작업」 화면의 줄(업무에 붙지 않은 에이전트 작업)을 둔다.
// 경과 시간 · 지금 하는 일은 에이전트 작업(run)이 있는 줄에만 선다 — 코어 `elapsedMinutes`가 사람 업무에 null을 준다.
// =============================================================================

const OPEN_AT_START: Record<ActivityBucket | 'withoutWorkItem', boolean> = {
  doing: true,
  finished: true,
  yesterday: false,
  thisWeek: false,
  earlier: false,
  withoutWorkItem: false,
};

export function WorkItemsActivity({
  rows,
  runs,
  calendar,
  nowMs,
  team,
  assigneeOf,
  still,
  onOpenRun,
}: {
  rows: readonly ActivityRow[];
  /** 업무 없는 작업 — 지금 「작업」 화면이 읽는 줄 그대로. */
  runs: readonly WorkJobRow[];
  calendar: ActivityCalendar;
  nowMs: number;
  team: boolean;
  assigneeOf: (memberId: string | null) => string | null;
  still: boolean;
  onOpenRun: (row: WorkJobRow) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [open, setOpen] = useState(OPEN_AT_START);
  const toggle = (key: keyof typeof OPEN_AT_START) => setOpen(prev => ({...prev, [key]: !prev[key]}));
  const groups = groupByActivity(rows, calendar).filter(group => group.rows.length > 0);
  return (
    <View style={styles.wrap} testID="work-items-activity">
      {groups.map(group => (
        <View key={group.bucket} style={styles.group}>
          <GroupHeader
            label={formatMessage(ACTIVITY_BUCKET_KEY[group.bucket] as PlainMessageKey)}
            count={group.rows.length}
            expanded={open[group.bucket]}
            onToggle={() => toggle(group.bucket)}
            testID={`work-activity-head-${group.bucket}`}
          />
          {open[group.bucket] ? (
            <View style={styles.card}>
              {group.rows.map((row, index) => {
                const minutes = elapsedMinutes(row, nowMs);
                return (
                  <View key={row.item.id} style={index > 0 && styles.divider}>
                    <WorkItemRow
                      item={row.item}
                      team={team}
                      assignee={assigneeOf(row.item.assigneeMemberId)}
                      meta={minutes === null ? null : formatMessage('workItems.activity.elapsedMinutes', {count: minutes})}
                      nowLine={row.runStartedAtMs === null ? null : row.nowLine}
                      still={still}
                    />
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ))}
      {runs.length > 0 ? (
        <View style={styles.group}>
          <GroupHeader
            label={formatMessage('workItems.activity.withoutWorkItem')}
            count={runs.length}
            expanded={open.withoutWorkItem}
            onToggle={() => toggle('withoutWorkItem')}
            testID="work-activity-head-withoutWorkItem"
          />
          {open.withoutWorkItem ? (
            <View style={styles.card}>
              {runs.map((run, index) => (
                <View key={run.id} style={index > 0 && styles.divider}>
                  <TapRow
                    accessibilityLabel={[run.title, run.agentName, run.statusLabel, run.channel].filter(Boolean).join(', ')}
                    onPress={() => onOpenRun(run)}
                    testID={`work-activity-run-${run.id}`}>
                    <View style={styles.run}>
                      <Text style={styles.runTitle} numberOfLines={2}>{run.title}</Text>
                      <Text style={styles.runMeta} numberOfLines={1}>
                        {[run.agentName, run.statusLabel, run.durationText].filter(Boolean).join(' · ')}
                      </Text>
                    </View>
                  </TapRow>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    wrap: {gap: space.sm},
    group: {gap: space.xs},
    card: {borderRadius: radius.card, backgroundColor: color.surface, boxShadow: color.elevationRest, overflow: 'hidden'},
    divider: {borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border},
    run: {flex: 1, gap: space.xs},
    runTitle: {fontSize: font.body, lineHeight: line.body, color: color.text, fontWeight: '600'},
    runMeta: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
  });
