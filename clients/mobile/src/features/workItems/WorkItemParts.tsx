import {dotLabelKeys, type WorkItem, type WorkItemDots} from '@momo/core/features/workItems/model';
import {rowAgents} from '@momo/core/features/workItems/cards';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React, {useEffect, useRef} from 'react';
import {Animated, Easing, Image, Pressable, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {CONV_ICONS, HOME_ICONS} from '../../design/icons';
import {usePalette, useStyles} from '../../design/theme';
import {font, line, PRESSED_OPACITY, radius, SAFE_GUTTER, slopTo, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotion} from '../../lib/useReduceMotion';

// =============================================================================
// 업무 목록의 줄 · 점 셋 · 묶음 머리(#7268, 시안 업무 화면 W13 · W13b). 폰 토큰만 읽는다.
//
// 줄은 두 줄 카드(제목 / 번호)이고 오른쪽 끝에 함께하는 에이전트의 겹친 원과 점 셋이 선다. 점은 서버가 정한 두 사실
// (진행 중 · 승인 요청, ADR-0222 증보 H6)만 그린다: 승인 요청은 앰버로 멈춰 서고, 진행 중은 흐린 잉크의 파도다.
// 동작 줄이기(모를 때 포함)와 연결 없음(`still`)에서는 파도가 멈춘다. 상세 칸 전이라 줄은 누르는 단추가 아니다.
// =============================================================================

const DOT = 5;
const DOTS = [0, 1, 2] as const;
const PERIOD_MS = 1200;
const STEP_MS = 200;
const LOW = 0.3;
const STILL = 0.75;

export function WorkDots({dots, still}: {dots: WorkItemDots; still: boolean}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotion();
  const values = useRef(DOTS.map(() => new Animated.Value(STILL))).current;
  const ask = dots.approvalRequested;
  const moving = dots.inProgress && !ask && !still && !reduceMotion;
  useEffect(() => {
    if (!moving) {
      values.forEach(v => v.setValue(STILL));
      return;
    }
    const rise = (PERIOD_MS - STEP_MS * (DOTS.length - 1)) / 2;
    const loops = values.map((value, index) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(index * STEP_MS),
          Animated.timing(value, {toValue: 1, duration: rise, easing: Easing.inOut(Easing.ease), useNativeDriver: true}),
          Animated.timing(value, {toValue: LOW, duration: rise, easing: Easing.inOut(Easing.ease), useNativeDriver: true}),
          Animated.delay((DOTS.length - 1 - index) * STEP_MS),
        ]),
      ),
    );
    loops.forEach(loop => loop.start());
    return () => loops.forEach(loop => loop.stop());
  }, [moving, values]);
  const labels = dotLabelKeys(dots).map(key => formatMessage(key as PlainMessageKey));
  // 점이 없는 줄도 같은 폭의 자리를 비워 둔다 — 함께하는 에이전트의 원이 줄마다 같은 자리에 선다(시안 `.d3`).
  if (labels.length === 0) return <View style={styles.dots} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID="work-dots-none" />;
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={labels.join(', ')}
      style={styles.dots}
      testID={`work-dots-${ask ? 'ask' : 'run'}-${moving ? 'moving' : 'still'}`}>
      {values.map((opacity, index) => (
        <Animated.View key={DOTS[index]} style={[styles.dot, ask ? styles.dotAsk : {opacity}]} />
      ))}
    </View>
  );
}

/** 함께하는 에이전트: 겹친 원 최대 셋 + 넘친 수. 사람은 줄에 그리지 않는다(코어 `rowAgents`). */
export function AgentStack({item}: {item: WorkItem}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const {shown, more} = rowAgents(item.participants);
  if (shown.length === 0) return null;
  return (
    <View style={styles.agents} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID={`work-item-agents-${item.number}`}>
      {shown.map((id, index) => (
        <View key={id} style={[styles.agent, index > 0 && styles.agentOverlap]}>
          <Image source={HOME_ICONS.bot} style={[styles.agentGlyph, {tintColor: palette.agent}]} />
        </View>
      ))}
      {more > 0 ? (
        <Text style={styles.agentMore} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
          {formatMessage('workItems.row.moreAgents', {count: more})}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * 두 줄 카드의 한 줄. `assignee`는 「팀 작업」에서만 번호 옆에 서는 담당 이름이다(H9) — 담당이 없으면 그 자리에
 * 「담당 없음 · 에이전트가 물어봄」이 선다. `meta`는 활동 보기가 번호 옆에 붙이는 경과 시간, `nowLine`은 「지금 하는 일」.
 */
export function WorkItemRow({
  item,
  team,
  assignee,
  meta,
  nowLine,
  still,
}: {
  item: WorkItem;
  team: boolean;
  assignee: string | null;
  meta?: string | null;
  nowLine?: string | null;
  still: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const unassigned = team && item.assigneeMemberId === null;
  const agentCount = rowAgents(item.participants, Number.MAX_SAFE_INTEGER).shown.length;
  const spoken = [
    item.title,
    String(item.number),
    team ? (unassigned ? formatMessage('workItems.row.unassignedAsking') : assignee) : null,
    meta ?? null,
    nowLine ?? null,
    nowLine ? formatMessage('workItems.origin.agentReport') : null,
    agentCount > 0 ? formatMessage('workItems.field.participants') : null,
    agentCount > 0 ? String(agentCount) : null,
    ...dotLabelKeys(item.dots).map(key => formatMessage(key as PlainMessageKey)),
  ].filter((part): part is string => part !== null && part !== '');
  return (
    <View accessible accessibilityLabel={spoken.join(', ')} style={styles.row} testID={`work-item-row-${item.number}`}>
      <View style={styles.body}>
        <Text style={styles.title} numberOfLines={2}>
          {item.title}
        </Text>
        <View style={styles.second}>
          <Text style={styles.meta}>{item.number}</Text>
          {team && !unassigned && assignee ? <Text style={styles.meta} numberOfLines={1}>{`· ${assignee}`}</Text> : null}
          {meta ? <Text style={styles.meta}>{`· ${meta}`}</Text> : null}
          {unassigned ? (
            <Text style={styles.warnChip} numberOfLines={1} testID={`work-item-unassigned-${item.number}`}>
              {formatMessage('workItems.row.unassignedAsking')}
            </Text>
          ) : null}
        </View>
        {nowLine ? (
          <View style={styles.nowLine} testID={`work-item-now-${item.number}`}>
            <Text style={styles.nowText} numberOfLines={1}>{nowLine}</Text>
            <Text style={styles.agentTag}>{formatMessage('workItems.origin.agentReport')}</Text>
          </View>
        ) : null}
      </View>
      <AgentStack item={item} />
      <WorkDots dots={item.dots} still={still} />
    </View>
  );
}

/** 묶음 머리: 이름 · 수, 화살표는 오른쪽 끝(펼침 = 위, 접힘 = 아래). 머리 전체가 접고 펴는 단추다. */
export function GroupHeader({
  label,
  count,
  expanded,
  onToggle,
  testID,
}: {
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label} ${count}`}
      accessibilityState={{expanded}}
      onPress={onToggle}
      style={({pressed}) => [styles.groupHead, pressed && styles.pressed]}
      testID={testID}>
      <Text style={styles.groupLabel} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>{label}</Text>
      <Text style={styles.groupCount} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>{count}</Text>
      <Image
        source={expanded ? CONV_ICONS.chevronUp : HOME_ICONS.down}
        style={[styles.chevron, {tintColor: palette.icon}]}
        testID={`${testID}-${expanded ? 'up' : 'down'}`}
      />
    </Pressable>
  );
}

export type WorkItemsTabKey = 'mine' | 'team';
const TABS: readonly WorkItemsTabKey[] = ['mine', 'team'];
const TAB_KEY = {mine: 'workItems.tab.mine', team: 'workItems.tab.team'} as const satisfies Record<WorkItemsTabKey, PlainMessageKey>;
const CHIP = 32;

/** 두 탭 칩(내 작업 · 팀 작업). 칩은 32 높이이고 누르는 자리는 위아래 슬롭으로 44다. */
export function WorkItemsTabs({tab, onTab}: {tab: WorkItemsTabKey; onTab: (tab: WorkItemsTabKey) => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  return (
    <View style={styles.tabs} accessibilityRole="tablist">
      {TABS.map(which => (
        <Pressable
          key={which}
          accessibilityRole="tab"
          accessibilityState={{selected: tab === which}}
          onPress={() => onTab(which)}
          hitSlop={slopTo(CHIP)}
          style={({pressed}) => [styles.tab, tab === which && styles.tabOn, pressed && styles.pressed]}
          testID={`work-items-tab-${which}`}>
          <Text style={[styles.tabLabel, tab === which && styles.tabLabelOn]} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
            {formatMessage(TAB_KEY[which])}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    tabs: {flexDirection: 'row', gap: space.sm, paddingHorizontal: SAFE_GUTTER, paddingVertical: space.sm},
    tab: {
      minHeight: CHIP,
      paddingHorizontal: space.md,
      justifyContent: 'center',
      borderRadius: radius.pill,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
    },
    tabOn: {backgroundColor: color.primary},
    tabLabel: {fontSize: font.label, lineHeight: line.label, color: color.textMuted, fontWeight: '600'},
    tabLabelOn: {color: color.onPrimary},
    dots: {flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: space.xs, minWidth: 30, height: 20},
    dot: {width: DOT, height: DOT, borderRadius: radius.pill, backgroundColor: color.textMuted},
    dotAsk: {backgroundColor: color.warn},
    agents: {flexDirection: 'row', alignItems: 'center'},
    agent: {
      width: 20,
      height: 20,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.agentSurface,
      borderWidth: 2,
      borderColor: color.surface,
    },
    agentOverlap: {marginLeft: -space.xs},
    agentGlyph: {width: 12, height: 12},
    agentMore: {marginLeft: space.xs, fontSize: font.caption, color: color.textMuted, fontWeight: '600'},
    row: {flexDirection: 'row', alignItems: 'flex-start', gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.md, minHeight: TOUCH_TARGET + space.md},
    body: {flex: 1, minWidth: 0, gap: space.xs},
    title: {fontSize: font.body, lineHeight: line.body, color: color.text, fontWeight: '600'},
    second: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.xs},
    meta: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    warnChip: {
      overflow: 'hidden',
      paddingHorizontal: space.sm,
      borderRadius: radius.badge,
      fontSize: font.meta,
      lineHeight: line.meta + 4,
      fontWeight: '600',
      color: color.warn,
      backgroundColor: color.warnSurface,
    },
    nowLine: {flexDirection: 'row', alignItems: 'center', gap: space.xs, marginTop: space.xs, maxWidth: '100%'},
    nowText: {flexShrink: 1, fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    agentTag: {
      overflow: 'hidden',
      paddingHorizontal: space.xs,
      borderRadius: radius.badge,
      fontSize: font.caption,
      lineHeight: line.meta,
      fontWeight: '600',
      color: color.agent,
      backgroundColor: color.agentSurface,
    },
    groupHead: {flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: TOUCH_TARGET, paddingHorizontal: space.xs},
    groupLabel: {fontSize: font.label, lineHeight: line.label, color: color.text, fontWeight: '700'},
    groupCount: {fontSize: font.label, lineHeight: line.label, color: color.textMuted, fontWeight: '600'},
    chevron: {width: 16, height: 16, marginLeft: 'auto'},
    pressed: {opacity: PRESSED_OPACITY},
  });
