import type {DmAgentPick} from '@momo/core/features/agents/dmAgents';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React from 'react';
import {ActivityIndicator, Pressable, StyleSheet, Text, View} from 'react-native';

import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../design/atoms';
import {usePalette, useStyles} from '../../design/theme';
import {DM_AGENTS, font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {Avatar} from '../conversation/Avatar';

/** 한 줄에만 다른 것. 채널에서는 고르기 전에 무엇을 읽게 되는지가 이름 아래에 서고, 내 에이전트의 단추는 「추가 요청」이다. */
export interface AgentPickSay {
  /** 이름 아래 한 줄. 자르지 않는다. */
  note?: string | null;
  /** 이 줄의 단추. 없으면 목록의 것이고, `null` 이면 누를 것이 없는 줄이다. */
  action?: {label: string; spoken: string} | null;
  /** 아직 읽는 중이다. 빈 줄이 자리를 지키고 누르지 못한다. */
  reading?: boolean;
}

/**
 * 에이전트를 고르는 목록 (#8126, 확정 시안 phone-1228 2 B · 5 B). 어디에서 열든 같은 줄이다: 이미 있는 것은 「여기 있어요」, 허락을 기다리는 것은 「승인 기다리는
 * 중」, 나머지는 줄 전체가 단추 하나이고 누르면 끝이다. 무엇을 하는 단추인지(부르기 · 추가)와 그 앞의 관문은 여는 쪽의 것이다. 웹의 같은 부품은
 * `features/agents/AgentPickList.tsx` 다.
 */
export function AgentPickList({picks, directory, actionLabel, actionSpoken, pendingId, onPick, say}: {
  picks: readonly DmAgentPick[];
  directory: Directory;
  actionLabel: string;
  /** 단추의 낭독 이름(「닷츠 부르기」). */
  actionSpoken: (name: string) => string;
  /** 지금 보내고 있는 것. 그동안 다른 줄도 누르지 못한다. */
  pendingId: string | null;
  onPick: (agent: RosterMember) => void;
  say?: (agent: RosterMember) => AgentPickSay;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  return (
    <View testID="agent-pick-list">
      {picks.map(({member, state, handle}) => {
        const spoken = handle === null ? member.displayName : `${member.displayName} ${handle}`;
        const {note = null, action, reading = false} = say?.(member) ?? {};
        /** 얼굴 · 이름 · 오른쪽 끝에 서는 것. 한 줄이 더 있으면 이름과 오른쪽 끝의 아래에 함께 걸친다. */
        const row = (end: React.ReactNode) => (
          <>
            <Avatar directory={directory} memberId={member.id} size={DM_AGENTS.face} squareRadius={radius.pill} />
            <View style={styles.beside}>
              <View style={styles.top}>
                <View style={styles.words}>
                  <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.name}>{member.displayName}</Text>
                  {handle === null ? null : <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} numberOfLines={1} style={styles.handle}>{handle}</Text>}
                </View>
                {end}
              </View>
              {note !== null || reading ? (
                <Sentence maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.note} testID={`agent-pick-${member.handle}-note`}>
                  {reading ? '\u00a0' : note}
                </Sentence>
              ) : null}
            </View>
          </>
        );
        if (state !== 'open' || action === null) {
          const why = state === 'open' ? null : formatMessage(state === 'here' ? 'chat.dmAgents.here' : 'hostedAgents.entry.waiting');
          return (
            <View key={member.id} accessible accessibilityLabel={[spoken, why, note].filter(Boolean).join(', ')} style={[styles.row, styles.settled]} testID={`agent-pick-${member.handle}-${state === 'open' ? 'off' : state}`}>
              {row(why === null ? null : <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.why}>{why}</Text>)}
            </View>
          );
        }
        const pending = pendingId === member.id;
        return (
          <Pressable
            key={member.id}
            accessibilityRole="button"
            accessibilityLabel={[action?.spoken ?? actionSpoken(spoken), reading ? null : note].filter(Boolean).join(', ')}
            accessibilityState={{busy: pending || reading, disabled: pendingId !== null || reading}}
            onPress={() => {
              if (pendingId === null && !reading) onPick(member);
            }}
            style={({pressed}) => [styles.row, pressed && styles.pressed]}
            testID={`agent-pick-${member.handle}`}>
            {row(
              <View style={styles.call}>
                {pending ? (
                  <ActivityIndicator color={palette.onPrimary} size="small" />
                ) : (
                  <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={styles.callWord}>{action?.label ?? actionLabel}</Text>
                )}
              </View>,
            )}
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
    beside: {flex: 1, minWidth: 0},
    top: {flexDirection: 'row', alignItems: 'center', gap: DM_AGENTS.faceGap},
    words: {flex: 1, minWidth: 0},
    note: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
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
