import {assistantOpen, runAsleep} from '@momo/core/features/agents/asleep';
import {cancelCallWording, type CancelOutcome} from '@momo/core/features/agents/runCancel';
import {agentLabel, unknownAgentName} from '@momo/core/features/agents/turnCopy';
import {agentInviteJosa} from '@momo/core/features/hostedAgents/agentInvite';
import {memberFor, memberNameParts, type Directory} from '@momo/core/features/workspace/directory';
import type {AgentRunProgress} from '@momo/core/lib/api';
import React, {useState} from 'react';
import {Image, Linking, StyleSheet, View} from 'react-native';
import {OutlineButton, Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {ICONS} from './RequestStatusChip';
import {StopTurnControl} from './StopTurnControl';

/**
 * 부른 글 아래의 「지금은 자고 있어요」 (#8092). 웹 `AsleepLines`와 같은 판정(코어 `runAsleep`)이고, 1:1 · 채널 · 여럿이 이 줄 하나를 쓴다. 서버가 자고
 * 있다고 말한 부름에만 서며 초는 세지 않는다. 비서가 받으면 아무 말 없이 사라진다.
 */
export function AsleepAssistants({runs, directory, viewerId, alone, end = false}: {
  runs: readonly AgentRunProgress[];
  directory: Directory;
  viewerId?: string;
  /** 부른 비서가 하나뿐인 1:1이다: 누가 자는지 이름을 되풀이하지 않는다. */
  alone: boolean;
  /** 내 글 아래의 줄이다: 말풍선과 같은 오른쪽 끝에 선다. */
  end?: boolean;
}): React.JSX.Element {
  return (
    <>
      {runs
        // 거둔 뒤의 결과 문장이 부름과 함께 사라지지 않게 끝난 부름도 세운 채 둔다(말할 것이 없으면 아무것도 그리지 않는다).
        .filter(run => run.phase === 'queued' || run.phase === 'cancelled')
        .map(run => (
          <AsleepAssistant key={run.id} run={run} directory={directory} viewerId={viewerId} alone={alone} end={end} />
        ))}
    </>
  );
}

function AsleepAssistant({run, directory, viewerId, alone, end}: {
  run: AgentRunProgress;
  directory: Directory;
  viewerId?: string;
  alone: boolean;
  end: boolean;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const [outcome, setOutcome] = useState<CancelOutcome | null>(null);
  const asleep = runAsleep(run) && (outcome === null || outcome.kind === 'error');
  if (!asleep && outcome === null) {
    return null;
  }
  const name = agentLabel(memberNameParts(directory, run.agentMemberId, unknownAgentName(t)));
  const open = assistantOpen(memberFor(directory, run.agentMemberId), viewerId);
  return (
    <View style={[styles.box, end && styles.end]} testID={`assistant-asleep-${run.id}`}>
      {asleep ? (
        <>
          <View style={styles.line}>
            <Image accessible={false} source={ICONS.Clock} style={styles.icon} />
            <Sentence style={styles.text} accessibilityLiveRegion="polite">
              {alone ? t('timeline.agentRail.asleep') : t('timeline.agentRail.asleepNamed', {name, josa: agentInviteJosa(name)})}
            </Sentence>
          </View>
          <View style={[styles.actions, end && styles.actionsEnd]}>
            {open !== null ? (
              <OutlineButton
                size="small"
                label={t('timeline.agentRail.openAssistant', {name: t(open.nameKey)})}
                onPress={() => void Linking.openURL(open.href).catch(() => {})}
                testID={`assistant-asleep-open-${run.id}`}
              />
            ) : null}
            <StopTurnControl
              runId={run.id}
              agentName={name}
              wording={cancelCallWording(t)}
              onOutcome={setOutcome}
              testIDPrefix={`assistant-asleep-cancel-${run.id}`}
            />
          </View>
        </>
      ) : null}
      {outcome !== null ? (
        <Sentence
          style={[styles.text, outcome.kind === 'error' && styles.danger]}
          accessibilityLiveRegion="polite"
          testID={`assistant-asleep-outcome-${outcome.kind}`}>
          {outcome.sentence}
        </Sentence>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    box: {alignSelf: 'flex-start', alignItems: 'flex-start', marginTop: space.xs, gap: space.xs},
    end: {alignSelf: 'flex-end', alignItems: 'flex-end'},
    line: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    icon: {width: line.meta, height: line.meta, resizeMode: 'contain', tintColor: color.textMuted},
    text: {flexShrink: 1, fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    danger: {color: color.danger},
    actions: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm},
    actionsEnd: {justifyContent: 'flex-end'},
  });
