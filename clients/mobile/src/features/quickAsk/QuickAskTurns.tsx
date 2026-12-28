import {LINK_ONCE_LEAD} from '@momo/core/features/approvals/secretOnce';
import type {Channel} from '@momo/core/lib/api';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject} from 'react';
import {AccessibilityInfo, Animated, StyleSheet, useWindowDimensions, View} from 'react-native';

import {FailureBanner, Sentence} from '../../design/atoms';
import {
  ASK_ANSWER_DELAY_MS,
  ASK_ANSWER_MS,
  ASK_ANSWER_RISE,
  ASK_SAID_MS,
  EASE_OUT,
} from '../../design/motion';
import {CONFIRM_ARM_MS} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {ASK_LAYER, font, line, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {useConnectionGates} from '../connection/useConnectionGates';
import {linkOnceFrom} from '../conversation/approvalGate';
import {bubbleFor} from '../conversation/bubble';
import {CONV} from '../conversation/convDesign';
import {MessageBody} from '../conversation/MessageBody';
import {MessageRow, PendingRow} from '../conversation/MessageRow';
import {ApprovalsCheckingContext, DecisionFlightContext, type DecisionFlight} from '../conversation/rowContexts';
import {decisionReceiptCopy} from '../inbox/ApprovalDecision';
import {useInvalidateApprovals} from '../inbox/useInbox';
import {deskKey, type AskBook, type AskDecision, type AskReceipts, type AskSecret} from './askBook';
import {unsentTurns, type AskTurn, type AskTurns} from './useAskTurns';
import {useVeiled} from './useVeiled';

// =============================================================================
// 시킨 말 → 답 → 승인 카드 (#8126, 확정 시안 phone-1228 1 A).
//
// 답과 카드는 대화에 서는 그 줄(`MessageRow`)이다. 카드마다 자기 단추가 자기 승인으로만 간다. 시각 · 이름 · 얼굴은 없다: 바로 위에 얼굴과 이름이
// 있고, 이 자리에는 방금 시킨 일만 선다. 화면을 읽어 주는 기능은 줄마다 누가 쓴 글인지를 그대로 듣는다.
//
// 한 번만 보이는 값(연결 코드 · 초대 링크)은 책의 메모리에만 있다(`askBook` 의 `receipts`). 다른 에이전트를 보고 와도 그대로이고, 층이 닫히면 함께 사라진다
// (ADR-0186 D4). 결정의 답이 오기 전에 이 자리가 사라져도 책이 받는다.
// =============================================================================

const claim = () => true;
const NO_CHIPS: [] = [];
const NO_CHANNELS: readonly Channel[] = [];

/** `MessageRow` 가 스스로 지는 위아래 여백: 묶음을 여는 줄의 위 · 묶음을 닫는 줄의 아래. */
const ROW_LEAD = 13;
const ROW_TAIL = 3;

/** 앞 글과의 사이. 답의 줄은 제 여백을 지므로 모자라는 만큼만 더한다. */
function gapAbove(turn: AskTurn, before: AskTurn | undefined): number {
  if (before === undefined) return 0;
  // 서버의 한 줄은 제 여백이 없고 어느 쪽에도 붙지 않는다.
  if (turn.kind === 'notice' || before.kind === 'notice') return ASK_LAYER.turnGap - (before.kind === 'answer' || before.kind === 'failed' ? ROW_TAIL : 0);
  const row = (each: AskTurn) => each.kind !== 'said';
  if (turn.kind !== 'answer' && before.kind !== 'answer') return row(turn) || row(before) ? 0 : ASK_LAYER.turnJoin;
  if (turn.kind !== 'answer') return ASK_LAYER.turnGap - ROW_TAIL - (row(turn) ? ROW_LEAD : 0);
  if (before.kind !== 'answer') return Math.max(0, ASK_LAYER.turnGap - ROW_LEAD - (row(before) ? ROW_TAIL : 0));
  return before.card ? ASK_LAYER.cardGap - ASK_LAYER.turnJoin : 0;
}

/**
 * 줄이 서거나 카드가 정해져 자리가 밀린 뒤 잠깐은 아무 단추도 눌리지 않는다. 누르려던 손 밑으로 다른 카드의 「승인」이 올라올 수 있다(앱의 다른
 * 확인과 같은 시간, `CONFIRM_ARM_MS`). `what` 이 바뀔 때마다 다시 세고, 처음 설 때도 카드가 있으면(`armed` 가 거짓) 센다 — 층이 손 없이 이 자리로
 * 돌아왔을 수 있다.
 */
function useSettled(what: string, armed: boolean): boolean {
  const [settled, setSettled] = useState(armed ? what : null);
  useEffect(() => {
    if (settled === what) return undefined;
    const timer = setTimeout(() => setSettled(what), CONFIRM_ARM_MS);
    return () => clearTimeout(timer);
  }, [settled, what]);
  return settled === what;
}

/** 새로 온 글의 등장. 내 말은 입력칸에서 올라오고, 답은 제자리에서 조금 올라오며 나타난다. 이미 서 있던 글과 「동작 줄이기」는 그대로 선다. */
function Arrive({rise, said, children}: {rise: number | null; said: boolean; children: React.ReactNode}): React.JSX.Element {
  const [plan] = useState(() => (rise === null ? null : {rise, said}));
  const here = useRef(new Animated.Value(plan === null ? 1 : 0)).current;
  useEffect(() => {
    if (plan === null) return undefined;
    const run = Animated.timing(here, {
      toValue: 1,
      duration: plan.said ? ASK_SAID_MS : ASK_ANSWER_MS,
      delay: plan.said ? 0 : ASK_ANSWER_DELAY_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
    run.start();
    return () => run.stop();
  }, [here, plan]);
  if (plan === null) return <>{children}</>;
  return (
    <Animated.View
      style={[
        plan.said ? null : {opacity: here},
        {transform: [{translateY: here.interpolate({inputRange: [0, 1], outputRange: [plan.rise, 0]})}]},
      ]}>
      {children}
    </Animated.View>
  );
}

export function QuickAskTurns({
  book,
  data,
  directory,
  viewerMemberId,
  nowMs,
  fresh,
  sayRise,
  top,
  receipts,
  deciding,
  spots,
  heldKey,
  shake,
  onDecided,
}: {
  book: AskBook;
  data: AskTurns;
  directory: Directory;
  viewerMemberId: string;
  nowMs: number;
  /** 층이 열려 있는 동안 온 글만 움직인다. 처음 그릴 때 이미 있던 글은 그대로 선다. */
  fresh: boolean;
  /** 입력칸에서 내 말이 설 자리까지의 거리. */
  sayRise: number;
  /** 말이 이어지는 자리의 위 끝과 높이(창 좌표). 바뀌면 글과 카드가 함께 밀린다. */
  top: string;
  /** 이 층에서 정한 승인의 결과. */
  receipts: AskReceipts;
  /** 서버에 나가 있는 결정. */
  deciding: ReadonlyMap<string, AskDecision>;
  /** 글마다의 자리(말이 이어지는 자리 안에서). 붙잡은 카드를 보이는 곳으로 민다. */
  spots: MutableRefObject<Map<string, {y: number; height: number}>>;
  /** 붙잡은 카드와 그 카드가 옆으로 흔들리는 자리. */
  heldKey: string | null;
  shake: Animated.AnimatedInterpolation<number>;
  onDecided: (approved: boolean) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const look = useStyles(buildLook);
  const veiled = useVeiled();
  const reduceMotion = useReduceMotionRef();
  const {width} = useWindowDimensions();
  const connection = useConnectionGates();
  const invalidateApprovals = useInvalidateApprovals();
  const {turns, timeline, approvals} = data;
  const steady = useSettled([top, ...turns.map(turn => turn.key), ...receipts.keys()].join(' '), !turns.some(turn => turn.card));

  const settle = useCallback(
    (turnKey: string, approvalId: string, outcome: DecisionOutcome) => {
      const note = decisionReceiptCopy(outcome, formatMessage);
      const secretOnce = linkOnceFrom(outcome);
      const secret: AskSecret | null =
        secretOnce === undefined
          ? null
          : {deskKey: deskKey(data.session.agent), turnKey, approvalId, copied: false, shown: false, heldAtMs: 0};
      book.settle(
        approvalId,
        {
          note,
          status: outcome.status,
          ...(outcome.decidedByMemberId === undefined ? {} : {decidedByMemberId: outcome.decidedByMemberId}),
          ...(secret === null || secretOnce === undefined
            ? {}
            : {
                secretOnce,
                onSecretCopied: () => {
                  secret.copied = true;
                },
              }),
        },
        secret,
      );
      AccessibilityInfo.announceForAccessibility(secretOnce === undefined ? note : `${note} ${LINK_ONCE_LEAD}`);
      onDecided(outcome.kind === 'committed' && outcome.status === 'approved');
      invalidateApprovals();
    },
    [book, data.session.agent, formatMessage, invalidateApprovals, onDecided],
  );
  const key = deskKey(data.session.agent);
  const flight = useMemo(
    (): DecisionFlight => ({
      ids: new Map([...deciding].map(([id, {direction}]) => [id, direction])),
      tell: (approvalId, direction) => book.decide(key, approvalId, direction),
    }),
    [book, deciding, key],
  );
  // 줄(`MessageRow`)은 넘겨받은 함수가 그대로면 다시 그리지 않는다. 줄마다 하나씩 붙들어 둔다.
  const settlers = useRef(new Map<string, (approvalId: string, outcome: DecisionOutcome) => void>());
  const latest = useRef(settle);
  latest.current = settle;
  const settlerFor = (turnKey: string) => {
    const known = settlers.current.get(turnKey);
    if (known !== undefined) return known;
    const made = (approvalId: string, outcome: DecisionOutcome) => latest.current(turnKey, approvalId, outcome);
    settlers.current.set(turnKey, made);
    return made;
  };

  const draw = (turn: AskTurn): React.JSX.Element => {
    if (turn.kind === 'said') {
      return (
        <View style={[place.said, {maxWidth: width * CONV.mineMaxRatio}]} testID="quick-ask-said">
          <MessageBody
            body={turn.text}
            bubble="mine"
            corners={turn.shape?.corners}
            directory={directory}
            selfMemberId={viewerMemberId}
          />
        </View>
      );
    }
    if (turn.kind === 'notice') {
      return (
        <View accessible onStartShouldSetResponder={claim} style={[look.notice, {backgroundColor: veiled}]} testID="quick-ask-notice">
          <Sentence style={look.noticeText}>{turn.text}</Sentence>
        </View>
      );
    }
    if (turn.kind === 'failed') {
      const id = turn.pending.clientMsgId;
      return (
        <PendingRow
          pending={turn.pending}
          startsGroup
          shape={turn.shape}
          endsGroup={false}
          directory={directory}
          onResend={sent => void timeline.resend(sent)}
          onDiscard={sent => void timeline.discard(sent)}
          failureKind={timeline.failureKinds.get(id) ?? null}
          failure={timeline.failures.get(id) ?? null}
        />
      );
    }
    return (
      <MessageRow
        message={turn.message}
        startsGroup
        shape={turn.shape}
        endsGroup={false}
        sideTime={null}
        directory={directory}
        channels={NO_CHANNELS}
        chips={NO_CHIPS}
        nowMs={nowMs}
        channelKind="dm"
        viewerMemberId={viewerMemberId}
        rollup={null}
        unfurls={undefined}
        approvalGates={approvals.gates}
        approvalReceipts={receipts}
        approvalOffline={!connection.canDecide}
        approvalsProvided={approvals.provided}
        onApprovalSettled={settlerFor(turn.key)}
      />
    );
  };

  return (
    <ApprovalsCheckingContext.Provider value={data.checking}>
    <DecisionFlightContext.Provider value={flight}>
    <View pointerEvents={steady ? 'auto' : 'box-only'} onStartShouldSetResponder={steady ? undefined : claim} testID="quick-ask-turns">
      {turns.map((turn, at) => {
        const rise = !fresh || reduceMotion.current ? null : turn.kind === 'answer' ? ASK_ANSWER_RISE : sayRise;
        return (
          <Animated.View
            key={turn.key}
            testID="quick-ask-turn"
            onLayout={({nativeEvent: {layout}}) => spots.current.set(turn.key, {y: layout.y, height: layout.height})}
            // 카드는 폭을 다 쓴다. 단추가 아닌 곳을 눌러도 층이 닫히지 않는다.
            onStartShouldSetResponder={turn.card ? claim : undefined}
            style={[
              {marginTop: gapAbove(turn, turns[at - 1])},
              heldKey === turn.key && {transform: [{translateX: shake}]},
            ]}>
            <Arrive rise={rise} said={turn.kind !== 'answer'}>
              {draw(turn)}
            </Arrive>
          </Animated.View>
        );
      })}
      {data.failedLoad ? (
        <View style={place.trouble}>
          <FailureBanner
            message={formatMessage('connection.load.conversationTitle')}
            retryLabel={formatMessage('connection.action.retry')}
            onRetry={timeline.reload}
            testID="quick-ask-load-failed"
          />
        </View>
      ) : null}
    </View>
    </DecisionFlightContext.Provider>
    </ApprovalsCheckingContext.Provider>
  );
}

/**
 * 대화를 열지 못해 나가지 못한 말. 입력칸에 다른 말을 쓰고 있으면 여기 못 보낸 말풍선으로 서서, 다시 보내거나 지울 때까지 남는다. 대화의 못 보낸 줄과 같은
 * 부품이고, 까닭은 바로 위의 한 줄이 말한다.
 */
export function UnsentAsks({bodies, directory, viewerMemberId, onResend, onDiscard}: {
  bodies: readonly string[];
  directory: Directory;
  viewerMemberId: string;
  onResend: (at: number) => void;
  onDiscard: (at: number) => void;
}): React.JSX.Element {
  const {radius} = bubbleFor(usePalette());
  return (
    <View onStartShouldSetResponder={claim} testID="quick-ask-unsent">
      {unsentTurns(bodies, viewerMemberId, directory, radius).map(({pending, shape}, at) => (
        <PendingRow
          key={pending.clientMsgId}
          pending={pending}
          startsGroup
          shape={shape}
          endsGroup={false}
          directory={directory}
          onResend={() => onResend(at)}
          onDiscard={() => onDiscard(at)}
        />
      ))}
    </View>
  );
}

const buildLook = (color: Palette) =>
  StyleSheet.create({
    notice: {
      alignSelf: 'center',
      maxWidth: ASK_LAYER.noticeMaxWidth,
      paddingHorizontal: space.lg,
      paddingVertical: ASK_LAYER.restPadY,
      borderRadius: ASK_LAYER.noticeRadius,
    },
    noticeText: {fontSize: font.label, lineHeight: line.label, textAlign: 'center', color: color.textMuted},
  });

const place = StyleSheet.create({
  said: {alignSelf: 'flex-end', marginHorizontal: SAFE_GUTTER},
  trouble: {paddingHorizontal: SAFE_GUTTER, paddingTop: ASK_LAYER.turnGap},
});
