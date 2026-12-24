import type {Channel, Message, RosterMember} from '@momo/core/lib/api';
import {LINK_ONCE_LEAD} from '@momo/core/features/approvals/secretOnce';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {startsAuthorGroup, unsettledPending} from '@momo/core/features/timeline/model';
import {presentableRows} from '@momo/core/features/timeline/toolCallSettle';
import {idKey, type Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, StyleSheet, Text, View} from 'react-native';

import {FailureBanner} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, line, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReportViewedConversation} from '../../push/viewedConversation';
import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';
import {agentTurnsInChannel, useAgentWorkingSignals} from '../agents/workingSignal';
import {useConnectionGates} from '../connection/useConnectionGates';
import {linkOnceFrom, type ApprovalReceipt} from '../conversation/approvalGate';
import {Avatar} from '../conversation/Avatar';
import {MessageRow, PendingRow} from '../conversation/MessageRow';
import {usePendingApprovals} from '../conversation/usePendingApprovals';
import {useTimeline} from '../conversation/useTimeline';
import {decisionReceiptCopy} from '../inbox/ApprovalDecision';
import {useInvalidateApprovals, useMarkRead} from '../inbox/useInbox';
import {useAppForeground} from '../readState/useViewingBeat';
import type {AskSession} from './useQuickAsk';

// =============================================================================
// 시킨 일과 답 — 폰 (#8125). 웹 `QuickAskConversation` 과 같은 규칙이다.
//
// 메인 에이전트와의 1:1 대화를 옮기지 않고 시트 안에서 보여 준다. 대화와 같은 것을 읽고(`useTimeline`) 같은 줄을 그리므로
// (`MessageRow`) 확인이 필요한 일의 승인 카드는 대화에 서는 그 카드이고, 누르면 같은 규칙으로 정해진다. 이번에 시킨 뒤의 글만
// 선다: 옛 대화와 옛 카드는 대화에 있다.
// =============================================================================

/** 이만큼 답이 없으면 닫아도 된다고 말한다. */
export const SLOW_ANSWER_MS = 20_000;

const NO_RECEIPTS: ReadonlyMap<string, ApprovalReceipt> = new Map();
const NO_CHIPS: [] = [];
const NO_CHANNELS: readonly Channel[] = [];

function Said({text}: {text: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Text style={styles.said} lineBreakStrategyIOS="hangul-word" testID="quick-ask-said">
      {text}
    </Text>
  );
}

function Waiting({agent, directory}: {agent: RosterMember; directory: Directory}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_ANSWER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <View accessibilityLiveRegion="polite" accessible style={styles.waiting} testID="quick-ask-waiting">
      <Avatar directory={directory} memberId={agent.id} ground="muted" />
      <Text style={styles.waitingText} lineBreakStrategyIOS="hangul-word">
        {formatMessage(slow ? 'quickAsk.turn.slow' : 'quickAsk.turn.waiting')}
      </Text>
    </View>
  );
}

export function QuickAskTurns({
  ask,
  directory,
  nowMs,
  onNewest,
}: {
  ask: AskSession;
  directory: Directory;
  nowMs: number;
  onNewest: (seq: number) => void;
}): React.JSX.Element {
  const {member, workspaceId} = useSession();
  const {rail} = useRealtime();
  const formatMessage = useFormatMessage();
  const {agent, channelId, floorSeq, hadUnread, sendIds} = ask;
  const timeline = useTimeline(rail, workspaceId, channelId, member.id);
  const ready = channelId !== null && timeline.status === 'ready' && timeline.loadedChannelId === channelId;
  const failedLoad = channelId !== null && timeline.status === 'error';

  // 접기 판정은 이웃을 읽으므로 받은 글 전부로 하고, 그다음 이번 것만 남긴다.
  const rows = ready ? presentableRows(timeline.state.messages).filter(message => message.seq > floorSeq) : [];
  // 이 대화에 남아 있던 옛 못 보낸 글을 먼저 뺀다: 같은 말이면 그 글이 방금 보낸 글의 확정을 가져간다.
  const pending = ready
    ? unsettledPending(timeline.state.messages, timeline.pending.filter(row => sendIds.includes(row.clientMsgId)))
    : [];
  const mine = (message: Pick<Message, 'authorMemberId' | 'type'>) =>
    idKey(message.authorMemberId) === idKey(member.id) && message.type === 'text';

  const {gates, waits, provided} = usePendingApprovals(channelId ?? '');
  const connection = useConnectionGates();
  const invalidateApprovals = useInvalidateApprovals();
  const [receipts, setReceipts] = useState(NO_RECEIPTS);
  const onApprovalSettled = useCallback(
    (approvalId: string, outcome: DecisionOutcome) => {
      const note = decisionReceiptCopy(outcome, formatMessage);
      const secretOnce = linkOnceFrom(outcome);
      setReceipts(previous =>
        new Map(previous).set(approvalId, {
          note,
          status: outcome.status,
          ...(outcome.decidedByMemberId === undefined ? {} : {decidedByMemberId: outcome.decidedByMemberId}),
          ...(secretOnce === undefined ? {} : {secretOnce}),
        }),
      );
      AccessibilityInfo.announceForAccessibility(secretOnce === undefined ? note : `${note} ${LINK_ONCE_LEAD}`);
      invalidateApprovals();
    },
    [formatMessage, invalidateApprovals],
  );

  // 「답하는 중」: 마지막 말이 내 것이거나(보내지 못한 글은 아니다), 이 에이전트가 이 대화에서 아직 일하는 중이고 나를 기다리지 않는다.
  const signals = useAgentWorkingSignals();
  const lastPending = pending[pending.length - 1];
  const lastRow = rows[rows.length - 1];
  const lastIsMine =
    lastPending !== undefined ? lastPending.status !== 'failed' : lastRow !== undefined ? mine(lastRow) : true;
  const working =
    channelId !== null &&
    waits.length === 0 &&
    agentTurnsInChannel(signals, channelId, nowMs).some(
      turn => turn.state === 'working' && idKey(turn.memberId) === idKey(agent.id),
    );
  const answering = !failedLoad && lastPending?.status !== 'failed' && (lastIsMine || working);

  const newestSeq = timeline.state.messages.reduce((top, message) => Math.max(top, message.seq), 0);
  useEffect(() => {
    if (ready) onNewest(newestSeq);
  }, [ready, newestSeq, onNewest]);

  // 여기서 본 답은 읽은 것이고 배너를 띄울 까닭이 없다. 시키기 전에 안 읽은 글이 있었으면 읽음은 옮기지 않는다.
  useReportViewedConversation(workspaceId, channelId ?? '', null);
  const foreground = useAppForeground();
  const markRead = useMarkRead();
  const newestShown = lastRow?.seq ?? 0;
  const toldRef = useRef(0);
  useEffect(() => {
    if (channelId === null || hadUnread || !foreground || newestShown <= toldRef.current) return;
    toldRef.current = newestShown;
    markRead(channelId, newestShown, 'arrival_flush').catch(() => {
      // 못 옮겼으면 대화에 안 읽음으로 남는다. 다음 글이 다시 옮긴다.
      toldRef.current = 0;
    });
  }, [channelId, hadUnread, foreground, newestShown, markRead]);

  return (
    <View testID="quick-ask-turns">
      {!ready ? ask.asks.map((text, index) => <Said key={index} text={text} />) : null}
      {failedLoad ? (
        <View style={GUTTER}>
          <FailureBanner
            message={formatMessage('connection.load.conversationTitle')}
            retryLabel={formatMessage('connection.action.retry')}
            onRetry={timeline.reload}
            testID="quick-ask-load-failed"
          />
        </View>
      ) : null}
      {rows.map((message, index) =>
        mine(message) ? (
          <Said key={message.id} text={message.body ?? ''} />
        ) : (
          <MessageRow
            key={message.id}
            message={message}
            startsGroup={startsAuthorGroup(rows[index - 1], message)}
            directory={directory}
            channels={NO_CHANNELS}
            chips={NO_CHIPS}
            nowMs={nowMs}
            channelKind="dm"
            viewerMemberId={member.id}
            rollup={null}
            unfurls={undefined}
            approvalGates={gates}
            approvalReceipts={receipts}
            approvalOffline={!connection.canDecide}
            approvalsProvided={provided}
            onApprovalSettled={onApprovalSettled}
          />
        ),
      )}
      {pending.map(row =>
        row.status === 'failed' ? (
          <PendingRow
            key={row.clientMsgId}
            pending={row}
            startsGroup
            directory={directory}
            onResend={id => void timeline.resend(id)}
            onDiscard={id => void timeline.discard(id)}
            failureKind={timeline.failureKinds.get(row.clientMsgId) ?? null}
            failure={timeline.failures.get(row.clientMsgId) ?? null}
          />
        ) : (
          <Said key={row.clientMsgId} text={row.body} />
        ),
      )}
      {answering ? <Waiting key={ask.asks.length} agent={agent} directory={directory} /> : null}
    </View>
  );
}

const GUTTER = {paddingHorizontal: SAFE_GUTTER} as const;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    said: {
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.md,
      paddingBottom: space.xs,
      fontSize: font.body,
      lineHeight: line.body,
      color: color.textMuted,
    },
    waiting: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
    },
    waitingText: {flex: 1, fontSize: font.label, color: color.textMuted},
  });
