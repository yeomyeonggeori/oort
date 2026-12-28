import {dmAgentLeadOf, dmAgentsInOrder, dmAgentTagText, watchDmAgentLeads} from '@momo/core/features/agents/dmAgents';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useMemo, useState, useSyncExternalStore} from 'react';
import {StyleSheet, Text, useWindowDimensions, View, type StyleProp, type ViewStyle} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {estimateTextWidth, textEm} from '../../design/textEstimate';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, font, line, radius, type Palette} from '../../design/tokens';
import {Avatar} from '../conversation/Avatar';

/** 이 대화에 함께 있는 에이전트들, 마지막으로 말한 것이 앞이다. 홈의 줄과 대화 머리가 같은 앞자리를 읽는다. */
export function useDmAgentsInOrder(channelId: string, agents: readonly RosterMember[]): RosterMember[] {
  const read = () => dmAgentLeadOf(channelId);
  const lead = useSyncExternalStore(watchDmAgentLeads, read, read);
  return useMemo(() => dmAgentsInOrder(agents, lead), [agents, lead]);
}

export interface DmAgentTagSize {
  /** 이름이 다 서는 폭. */
  natural: number;
  /** 이름이 다 비켜도 남는 폭: 얼굴과 「+1」. */
  least: number;
}

/** 이름표의 폭(어림). 이름표는 사람 이름보다 먼저 줄고 `least` 에서 멈춘다. */
export function dmAgentTagSize(agents: readonly RosterMember[], fontScale: number): DmAgentTagSize {
  const {name, more} = dmAgentTagText(agents);
  const scale = Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);
  const {tagStart, tagFace, tagGap, tagEnd} = DM_AGENTS;
  const rest = more === null ? 0 : tagGap + estimateTextWidth(more, font.meta, scale);
  const least = Math.ceil(tagStart + tagFace + tagGap + rest + tagEnd);
  return {least, natural: Math.ceil(least + estimateTextWidth(name, font.meta, scale))};
}

/** 자리가 모자랄 때 이름표가 이름보다 먼저 주는 세기. 이름은 이름표가 다 준 뒤에야 준다. */
const YIELD = 1_000;
/** 이름표의 이름이 이 폭(em)보다 좁아지면 그리지 않는다: 글자 하나와 말줄임도 못 서는 틈에는 잘린 조각만 남는다. */
const NAME_LEAST_EM = 1.6;

/**
 * 이름 뒤의 이름표 (#8126, 확정 시안 phone-1228 2 B): 얼굴과 이름, 둘 이상이면 「코메토 +1」. 보이는 표시일 뿐이라 누르는 곳이 아니고 읽히지도 않는다 — 곁의
 * 낭독 이름(`labelSpoken`)이 모두의 이름을 말한다.
 */
export function DmAgentTag({channelId, agents, directory, faceOnly = false, style}: {
  channelId: string;
  agents: readonly RosterMember[];
  directory: Directory;
  /** 이름이 설 자리가 없다. 얼굴과 「+1」만 선다. */
  faceOnly?: boolean;
  style?: StyleProp<ViewStyle>;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const ordered = useDmAgentsInOrder(channelId, agents);
  const [squeezed, setSqueezed] = useState(false);
  const first = ordered[0];
  if (first === undefined) return null;
  const {name, more} = dmAgentTagText(ordered);
  const scale = Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);
  const high = DM_AGENTS.tag * scale;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.tag, {height: high, borderRadius: high / 2, minWidth: dmAgentTagSize(ordered, fontScale).least}, style]}
      testID="dm-agent-tag">
      <Avatar directory={directory} memberId={first.id} size={DM_AGENTS.tagFace} squareRadius={radius.pill} ground="tag" />
      {faceOnly ? null : (
        <Text
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          numberOfLines={1}
          onLayout={event => setSqueezed(event.nativeEvent.layout.width < Math.min(NAME_LEAST_EM, textEm(name)) * font.meta * scale)}
          style={[styles.word, styles.name, squeezed && styles.gone]}
          testID="dm-agent-tag-name">
          {name}
        </Text>
      )}
      {more === null ? null : (
        <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.word} testID="dm-agent-tag-more">{more}</Text>
      )}
    </View>
  );
}

/** 에이전트를 id로만 든 자리(홈 · 찾기의 줄)의 이름표. 이름과 얼굴은 명부의 지금 것이다. 없으면 서지 않는다. */
export function RowAgentTag({channelId, agentIds = NOBODY, directory, style}: {
  channelId: string;
  agentIds?: readonly string[] | undefined;
  directory: Directory;
  style?: StyleProp<ViewStyle>;
}): React.JSX.Element | null {
  const agents = useMemo(() => agentIds.flatMap(id => memberFor(directory, id) ?? []), [agentIds, directory]);
  return <DmAgentTag channelId={channelId} agents={agents} directory={directory} style={[IN_ROW, style]} />;
}
const NOBODY: readonly string[] = [];
/** 줄의 첫 줄보다 이름표가 2 높다. 위아래로 넘쳐 서서 줄의 높이도 글의 자리도 그대로다. */
const IN_ROW = {marginVertical: DM_AGENTS.tagPull} as const;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    tag: {
      flexShrink: YIELD,
      flexDirection: 'row',
      alignItems: 'center',
      gap: DM_AGENTS.tagGap,
      paddingLeft: DM_AGENTS.tagStart,
      paddingRight: DM_AGENTS.tagEnd,
      backgroundColor: color.agentSurface,
    },
    word: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '600', color: color.agent, fontVariant: ['tabular-nums']},
    name: {flexShrink: 1, minWidth: 0},
    gone: {opacity: 0},
  });
