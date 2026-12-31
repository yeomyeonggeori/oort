import {useAssistantStatus} from './useAssistantStatus';
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {font, radius, space, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';

export function AgentLivenessLabel({
  agentId,
  testID,
}: {
  agentId: string | null;
  testID?: string;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const status = useAssistantStatus(agentId);
  if (!status) return null;
  return (
    <View
      accessible
      accessibilityLabel={status.label}
      style={[styles.row, status.kind === 'unseen' && styles.unseen]}
      testID={testID ?? 'agent-liveness'}>
      <View
        style={[
          styles.dot,
          status.kind === 'unseen' && styles.ring,
          status.tone === 'ok' && styles.dotOk,
          status.tone === 'danger' && styles.dotDanger,
        ]}
        testID="agent-liveness-dot"
      />
      <Text
        // 라벨은 낱말이 곧 사실이라 말줄임하면 뜻이 사라진다: 두 줄까지 연다.
        numberOfLines={2}
        style={[styles.text, status.tone === 'danger' && styles.textDanger]}
        testID="agent-liveness-text">
        {status.label}
      </Text>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    dot: {
      width: 8,
      height: 8,
      borderRadius: radius.pill,
      backgroundColor: color.textFaint,
    },
    dotOk: {backgroundColor: color.ok},
    unseen: {borderRadius: radius.pill, backgroundColor: color.surfaceMuted, paddingHorizontal: space.sm, alignSelf: 'flex-start'},
    ring: {backgroundColor: 'transparent', borderWidth: 1, borderColor: color.textMuted},
    dotDanger: {backgroundColor: color.dangerText},
    text: {fontSize: font.meta, color: color.textMuted, flexShrink: 1},
    textDanger: {color: color.dangerText},
  });
