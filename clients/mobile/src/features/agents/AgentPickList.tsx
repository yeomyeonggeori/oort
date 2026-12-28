import type {DmAgentPick} from '@momo/core/features/agents/dmAgents';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React from 'react';
import {ActivityIndicator, Pressable, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {usePalette, useStyles} from '../../design/theme';
import {DM_AGENTS, font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {Avatar} from '../conversation/Avatar';

/**
 * 에이전트를 고르는 목록 (#8126, 확정 시안 phone-1228 2 B). 어디에서 열든 같은 줄이다: 이미 있는 것은 「여기 있어요」, 허락을 기다리는 것은 「승인 기다리는 중」,
 * 나머지는 줄 전체가 단추 하나이고 누르면 끝이다. 무엇을 하는 단추인지(부르기 · 추가)와 그 앞의 관문은 여는 쪽의 것이다. 웹의 같은 부품은
 * `features/agents/AgentPickList.tsx` 다.
 */
export function AgentPickList({picks, directory, actionLabel, actionSpoken, pendingId, onPick}: {
  picks: readonly DmAgentPick[];
  directory: Directory;
  actionLabel: string;
  /** 단추의 낭독 이름(「닷츠 부르기」). */
  actionSpoken: (name: string) => string;
  /** 지금 보내고 있는 것. 그동안 다른 줄도 누르지 못한다. */
  pendingId: string | null;
  onPick: (agent: RosterMember) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  return (
    <View testID="agent-pick-list">
      {picks.map(({member, state, handle}) => {
        const spoken = handle === null ? member.displayName : `${member.displayName} ${handle}`;
        const who = (
          <>
            <Avatar directory={directory} memberId={member.id} size={DM_AGENTS.face} squareRadius={radius.pill} />
            <View style={styles.words}>
              <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.name}>{member.displayName}</Text>
              {handle === null ? null : <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.handle}>{handle}</Text>}
            </View>
          </>
        );
        if (state !== 'open') {
          const why = formatMessage(state === 'here' ? 'chat.dmAgents.here' : 'hostedAgents.entry.waiting');
          return (
            <View key={member.id} accessible accessibilityLabel={`${spoken}, ${why}`} style={[styles.row, styles.settled]} testID={`agent-pick-${member.handle}-${state}`}>
              {who}
              <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.why}>{why}</Text>
            </View>
          );
        }
        const pending = pendingId === member.id;
        return (
          <Pressable
            key={member.id}
            accessibilityRole="button"
            accessibilityLabel={actionSpoken(spoken)}
            accessibilityState={{busy: pending, disabled: pendingId !== null}}
            onPress={() => {
              if (pendingId === null) onPick(member);
            }}
            style={({pressed}) => [styles.row, pressed && styles.pressed]}
            testID={`agent-pick-${member.handle}`}>
            {who}
            <View style={styles.call}>
              {pending ? (
                <ActivityIndicator color={palette.onPrimary} size="small" />
              ) : (
                <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.callWord}>{actionLabel}</Text>
              )}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      minHeight: DM_AGENTS.agentRow,
      flexDirection: 'row',
      alignItems: 'center',
      gap: DM_AGENTS.faceGap,
      paddingLeft: DM_AGENTS.rowStart,
      paddingRight: space.sm,
      paddingVertical: space.xs,
      borderRadius: DM_AGENTS.rowRadius,
    },
    pressed: {backgroundColor: color.surfacePressed},
    settled: {opacity: DM_AGENTS.settled},
    words: {flex: 1, minWidth: 0},
    name: {fontSize: font.body, lineHeight: line.heading, fontWeight: '600', color: color.text},
    handle: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    why: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    call: {
      minWidth: DM_AGENTS.callWidth,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: DM_AGENTS.callPadX,
      paddingVertical: DM_AGENTS.callPadY,
      borderRadius: DM_AGENTS.callRadius,
      backgroundColor: color.primary,
    },
    callWord: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.onPrimary},
  });
