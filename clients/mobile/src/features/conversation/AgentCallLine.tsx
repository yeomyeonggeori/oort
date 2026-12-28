import {DIVIDER_SPACE} from '@momo/core/features/timeline/divider';
import {roleRequiredCopy} from '@momo/core/features/approvals/actionRole';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {
  agentCallAgainFailure,
  agentCallDeadline,
  agentCallView,
  type AgentCall,
  type AgentCallState,
} from '@momo/core/features/timeline/agentCall';
import type {Directory} from '@momo/core/features/workspace/directory';
import {askDmAgentAgain} from '@momo/core/lib/api';
import React, {useCallback, useRef, useState} from 'react';
import {AccessibilityInfo, Image, Pressable, StyleSheet, Text, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE, type ConvIconName} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {font, line, PRESSED_OPACITY, SAFE_GUTTER, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {useFireAt} from '../agents/railClock';
import {useApprovalBlockedLine} from '../connection/useApprovalBlockedLine';
import {ApprovalDecision} from '../inbox/ApprovalDecision';
import type {ApprovalReceipt} from './approvalGate';
import {Avatar} from './Avatar';

// =============================================================================
// 에이전트를 부르는 요청의 줄 (#8126, ADR-0217, 웹 `AgentCallLine`의 짝). 상자를 만들지 않는다: `SystemLine`과 같은 자리에서, 부른 사람에게는
// 기다린다고만 말하고 허락할 사람에게만 물음과 두 단추를 준다. 끝나면 그 자리에서 한 줄로 바뀐다. 무엇을 누구에게 말하는지는 코어
// (`agentCallView`)가 정하고, 결정은 다른 승인 카드와 같은 부품(`ApprovalDecision`)이 한다. 누르는 것은 모두 44pt다.
// =============================================================================

const FACE = 20;
const MARKS: Partial<Record<AgentCallState, ConvIconName>> = {joined: 'check', rejected: 'ban', cancelled: 'ban', expired: 'late'};

export function AgentCallLine({call, directory, viewerId, nowMs, receipts, offline, onSettled}: {
  call: AgentCall;
  directory: Directory;
  viewerId: string;
  nowMs: number;
  /** 이 화면에서 이미 낸 결정. 서버가 카드를 고쳐 주기 전에도 줄이 옛말을 하지 않는다. */
  receipts?: ReadonlyMap<string, ApprovalReceipt>;
  offline?: boolean;
  onSettled?: (approvalId: string, outcome: DecisionOutcome) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const blockedLine = useApprovalBlockedLine();
  const [again, setAgain] = useState<{busy: boolean; done: boolean; failure: string | null}>({busy: false, done: false, failure: null});
  const asking = useRef(false);
  // 화면의 시계는 분 단위라, 기한이 지나는 순간에는 이 줄이 스스로 다시 읽는다.
  const [passedAtMs, setPassedAtMs] = useState(0);
  useFireAt(agentCallDeadline(call) ?? null, useCallback(() => setPassedAtMs(Date.now()), []));
  const view = agentCallView(call, {
    formatMessage,
    directory,
    viewerId,
    nowMs: Math.max(nowMs, passedAtMs),
    decided: approvalId => receipts?.get(approvalId)?.status,
  });
  const mark = MARKS[view.state];

  const askAgain = async (admissionId: string) => {
    if (asking.current || offline) return;
    asking.current = true;
    setAgain({busy: true, done: false, failure: null});
    let failure: string | null = null;
    try {
      await askDmAgentAgain(workspaceId, call.channelId, admissionId);
    } catch (error) {
      failure = agentCallAgainFailure(error, formatMessage);
    }
    asking.current = false;
    setAgain({busy: false, done: failure === null, failure});
    if (failure !== null) AccessibilityInfo.announceForAccessibility(failure);
  };

  return (
    <View style={styles.row} testID="agent-call-line">
      <View style={styles.line}>
        {mark !== undefined ? (
          <Image source={CONV_ICONS[mark]} style={[styles.mark, view.state === 'joined' && styles.markJoined]} accessibilityElementsHidden testID={`agent-call-mark-${view.state}`} />
        ) : view.agent !== null ? (
          <Avatar directory={directory} memberId={view.agent.id} size={FACE} ground="muted" />
        ) : null}
        <Sentence style={styles.text} numberOfLines={LINES[view.state]} testID="agent-call-text">
          {view.text.map(({text, strong}, i) => (strong && view.state !== 'joined' ? <Text key={i} style={styles.name}>{text}</Text> : text))}
        </Sentence>
        {view.again !== undefined && !again.done ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('timeline.agentCall.againLabel', {agent: view.agentName})}
            accessibilityState={{busy: again.busy, disabled: again.busy || offline === true}}
            disabled={again.busy || offline === true}
            onPress={() => void askAgain(view.again!)}
            style={({pressed}) => [styles.again, pressed && styles.pressed]}
            testID="agent-call-again">
            <Sentence style={[styles.againText, offline === true && styles.againOff]}>
              {formatMessage(again.busy ? 'common.state.sending' : 'timeline.agentCall.again')}
            </Sentence>
          </Pressable>
        ) : null}
      </View>
      {view.scope !== undefined ? <Sentence style={styles.note} testID="agent-call-scope">{view.scope}</Sentence> : null}
      {view.approvalId === undefined ? null : offline ? (
        <Sentence style={styles.note} testID="agent-call-offline">{blockedLine ?? formatMessage('chat.request.reconnectDecision')}</Sentence>
      ) : (
        <ApprovalDecision
          approvalId={view.approvalId}
          lead={null}
          shape="line"
          subject={view.question}
          forbiddenCopy={roleRequiredCopy('dm_participant', formatMessage)}
          onSettled={outcome => onSettled?.(view.approvalId!, outcome)}
          testIDPrefix="agent-call"
        />
      )}
      {again.failure !== null ? <Sentence style={[styles.note, styles.failure]} testID="agent-call-again-error">{again.failure}</Sentence> : null}
    </View>
  );
}

/** 줄의 글은 두 줄까지다. 허락할 사람의 물음은 누구를 들이는지라서 자르지 않는다. */
const LINES: Partial<Record<AgentCallState, number>> = {waiting: 2, joined: 2, rejected: 2, expired: 2, cancelled: 2};

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      alignItems: 'center',
      gap: space.xs,
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: DIVIDER_SPACE.marker.blockStart,
      paddingBottom: DIVIDER_SPACE.marker.blockEnd,
    },
    line: {flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.sm, maxWidth: '100%'},
    mark: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.textMuted},
    markJoined: {tintColor: color.ok},
    text: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, color: color.textMuted, textAlign: 'center'},
    name: {fontWeight: '600', color: color.text},
    note: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, textAlign: 'center'},
    failure: {color: color.danger},
    again: {minHeight: TOUCH_TARGET, minWidth: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
    againText: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text, textDecorationLine: 'underline'},
    againOff: {color: color.textMuted},
    pressed: {opacity: PRESSED_OPACITY},
  });
