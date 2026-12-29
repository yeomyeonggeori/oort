import {representativeAgent} from '@momo/core/features/agents/dmAgents';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React, {createContext, useContext} from 'react';
import {StyleSheet, Text, View, type StyleProp, type ViewStyle} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, font, line, type Palette} from '../../design/tokens';
import {Avatar} from '../conversation/Avatar';

export const MainAgentContext = createContext<string | null>(null);

/** 줄은 이름을 따로 낭독한다. 머리에서는 바깥 단추가 수와 펼침 상태를 말한다. */
export function DmAgentTag({agents, directory, header = false, style}: {
  agents: readonly RosterMember[];
  directory: Directory;
  header?: boolean;
  style?: StyleProp<ViewStyle>;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const face = representativeAgent(agents, useContext(MainAgentContext));
  if (!face) return null;
  const size = header ? DM_AGENTS.headFace : DM_AGENTS.tagFace;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[styles.tag, header && styles.header, style]} testID="dm-agent-tag">
      <Avatar directory={directory} memberId={face.id} size={size} squareRadius={size / 4} />
      <Text allowFontScaling={!header} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1}
        style={[styles.word, header && styles.count]} testID="dm-agent-count">{agents.length}</Text>
    </View>
  );
}

export function RowAgentTag({agentIds, directory, style}: {
  agentIds?: readonly string[] | undefined;
  directory: Directory;
  style?: StyleProp<ViewStyle>;
}): React.JSX.Element | null {
  if (!agentIds?.length) return null;
  const agents = agentIds.flatMap(id => {
    const member = memberFor(directory, id);
    return member?.kind === 'agent' && member.status === 'active' ? [member] : [];
  });
  return <DmAgentTag agents={agents} directory={directory} style={style} />;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    tag: {flexShrink: 0, flexDirection: 'row', alignItems: 'center', gap: DM_AGENTS.tagGap},
    header: {gap: DM_AGENTS.headGap, paddingLeft: DM_AGENTS.headStart, paddingRight: DM_AGENTS.headEnd},
    word: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '600', color: color.textMuted, fontVariant: ['tabular-nums']},
    count: {...DM_AGENTS.headText, lineHeight: line.label},
  });
