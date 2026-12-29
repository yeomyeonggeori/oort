import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  AppState,
  ActivityIndicator,
  Animated,
  findNodeHandle,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import {SafeAreaProvider, SafeAreaView} from 'react-native-safe-area-context';
import type {AgentRunProgress} from '@momo/core/lib/api';
import type {AgentApprovalCardModel} from '@momo/core/features/timeline/agentCardModel';
import {formatMicroUsd, formatPayloadRow} from '@momo/core/features/timeline/agentCardModel';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {
  type DecisionStageModel,
  createDecisionStage,
  decisionStageModel,
  decisionStageDragAction,
  moveDecisionStage,
  nextPendingDecisionStage,
} from '@momo/core/features/timeline/decisionStage';
import {
  memberFor,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {roleRequiredCopy} from '@momo/core/features/approvals/actionRole';
import {
  BAR_CONTROL_MAX_SCALE,
  Sentence,
  STACK_PILL_SCALE,
} from '../../design/atoms';
import {GlassSurface, LiquidGlassAllowed} from '../../design/glass';
import {CloseCircle} from '../../design/SheetChrome';
import {useStyles} from '../../design/theme';

import {
  DISABLED_OPACITY,
  ds2Radius,
  font,
  line,
  radius,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {haptics} from '../../lib/haptics';
import {useDismissOnEntry} from '../../lib/useDismissOnEntry';
import {StageHero} from '../attachments/StageHero';
import {phoneRequestBundle} from '../conversation/requestLoop';
import {useApprovalBlockedLine} from '../connection/useApprovalBlockedLine';
import {
  linkOnceFrom,
  type ApprovalGate,
  type ApprovalReceipt,
} from '../conversation/approvalGate';
import {LinkOnce} from '../conversation/LinkOnce';
import {ApprovalDecision, decisionReceiptCopy} from '../inbox/ApprovalDecision';
import type {DecisionStageSource} from './openDecisionStage';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useDecisionStageHero} from './useDecisionStageHero';

export interface DecisionStageEntry {
  id: string;
  card: AgentApprovalCardModel;
  gate: ApprovalGate | null;
  receipt?: ApprovalReceipt;
  run?: AgentRunProgress;
}

/** 본문이 끝에 닿았다고 보는 여유(pt). 대화 입력창 후보 시트의 「아래에 더 있다」 표지와 같은 판정이다. */
const BODY_END_SLOP = 2;

export function DecisionStage({
  entries,
  selectedId,
  source,
  directory,
  viewerMemberId,
  nowMs,
  offline = false,
  loading = false,
  error,
  onRetry,
  onSettled,
  onClose,
}: {
  entries: readonly DecisionStageEntry[];
  selectedId?: string;
  source?: DecisionStageSource;
  directory: Directory;
  viewerMemberId: string;
  nowMs: number;
  offline?: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onSettled: (approvalId: string, outcome: DecisionOutcome) => void;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const positionLabel = (model: DecisionStageModel) => formatMessage(model.position.key, model.position.values as never);
  // 막은 원인의 문장(#5262): 연결 모델이 없는 곳(하네스·시험)은 undefined 라 기존 문장으로 물러난다.
  const blockedLine = useApprovalBlockedLine();
  // 알림이 새 입구로 들어오면 걷는다(#4667). 영웅 모션으로 돌아가는 `hero.close()` 가 아니라 부모의 `onClose` 다 — 그 모션은
  // 무대를 연 카드로 돌아가는 것인데, 알림은 그 카드가 있는 자리에서 사람을 데려가는 입구다. 진행 중인 결정은 서버에 이미
  // 나갔고 영수증은 무대 밖(`onSettled`)에서 받는다.
  useDismissOnEntry(onClose);
  const [receipts, setReceipts] = useState<
    ReadonlyMap<string, ApprovalReceipt>
  >(new Map());
  const [clock, setClock] = useState(nowMs);
  const time = Math.max(nowMs, clock);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') setClock(Date.now());
    });
    return () => subscription.remove();
  }, []);
  const cards = useMemo(
    () =>
      entries.map(entry => ({
        id: entry.id,
        bundle: phoneRequestBundle(
          formatMessage,
          entry.card,
          directory,
          viewerMemberId,
          entry.gate,
          receipts.get(entry.id) ?? entry.receipt,
          time,
          offline,
          entry.run,
        ),
      })),
    [entries, directory, viewerMemberId, receipts, time, offline, formatMessage],
  );
  const [selection, setSelection] = useState(() =>
    createDecisionStage(cards, selectedId),
  );
  const model = decisionStageModel(selection, cards);
  const current = model.current;
  const entry = entries.find(candidate => candidate.id === current?.id);
  const [feedback, setFeedback] = useState<{
    id: string;
    receipt: ApprovalReceipt;
  } | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [complete, setComplete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setExpanded(false), [current?.id]);
  // 큰 글씨(접근성 크기, 다른 폰 표면과 같은 문턱)에서는 결정 패널이 본문 아래 고정 칸을 떠나 본문 끝에서 함께 흐른다(#4921).
  // 고정 패널·썸네일이 화면을 나눠 가지면 본문 창은 제목 한 덩이로 차서 값·되돌릴 수 없음·비용이 접힌 아래에 숨고
  // 결정 단추만 남았다. 흐르는 칸에서는 단추가 언제나 그 내용 뒤에 선다.
  const {fontScale} = useWindowDimensions();
  const flowing = fontScale >= STACK_PILL_SCALE;
  const body = useRef<ScrollView | null>(null);
  const bodyMetrics = useRef({viewport: 0, content: 0, offset: 0});
  const [bodyFrame, setBodyFrame] = useState({y: 0, height: 0});
  const [moreBelow, setMoreBelow] = useState(false);
  const syncMoreBelow = () => {
    const {viewport, content, offset} = bodyMetrics.current;
    setMoreBelow(viewport > 0 && content - (offset + viewport) > BODY_END_SLOP);
  };
  const onBodyLayout = (event: LayoutChangeEvent) => {
    const {y, height} = event.nativeEvent.layout;
    bodyMetrics.current.viewport = height;
    setBodyFrame({y, height});
    syncMoreBelow();
  };
  const onBodyContentSize = (_width: number, height: number) => {
    bodyMetrics.current.content = height;
    syncMoreBelow();
  };
  const onBodyScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const {contentOffset, layoutMeasurement, contentSize} = event.nativeEvent;
    bodyMetrics.current = {
      viewport: layoutMeasurement.height,
      content: contentSize.height,
      offset: contentOffset.y,
    };
    syncMoreBelow();
  };
  // 다른 장으로 넘기면 본문은 그 장의 맨 위에서 시작한다. 흐르는 본문은 길어서, 앞 장에서 내린 자리가 남으면 새 장의
  // 제목·값을 지나쳐 단추 앞에서 시작한다.
  useEffect(() => {
    body.current?.scrollTo({y: 0, animated: false});
  }, [current?.id]);
  const busyRef = useRef(false);
  const multipleTouches = useRef(false);
  const heading = useRef<View | Text | null>(null);
  const alive = useRef(true);
  const hero = useDecisionStageHero(
    current?.id === selectedId ? source : undefined,
    onClose,
  );
  const canNavigate =
    hero.stage.phase === 'open' &&
    !busy &&
    !feedback &&
    !complete &&
    !loading &&
    !error;
  const move = (direction: 'next' | 'previous') => {
    if (!canNavigate || busyRef.current) return;
    const next = moveDecisionStage(selection, cards, direction);
    if (next === selection) return;
    hero.restore();
    setSelection(next);
    haptics.event('filterChanged');
  };
  const gestureRef = useRef({
    canNavigate,
    move,
    close: hero.close,
    restore: hero.restore,
  });
  gestureRef.current = {
    canNavigate,
    move,
    close: hero.close,
    restore: hero.restore,
  };
  const responder = useMemo(
    () =>
      PanResponder.create({
        // This dedicated drag handle has no nested ScrollView/buttons to steal touches from.
        onStartShouldSetPanResponder: () =>
          gestureRef.current.canNavigate && !busyRef.current,
        onPanResponderGrant: () => {
          multipleTouches.current = false;
          hero.drag.stopAnimation();
        },
        onPanResponderStart: event => {
          if (event.nativeEvent.touches.length > 1)
            multipleTouches.current = true;
        },
        onPanResponderMove: (_event, gesture) => {
          if (gesture.numberActiveTouches > 1) multipleTouches.current = true;
          if (
            !gestureRef.current.canNavigate ||
            busyRef.current ||
            multipleTouches.current
          )
            return;
          hero.offset.current = {x: gesture.dx, y: gesture.dy};
          hero.drag.setValue(hero.offset.current);
        },
        onPanResponderRelease: (_event, gesture) => {
          if (
            !gestureRef.current.canNavigate ||
            busyRef.current ||
            multipleTouches.current ||
            gesture.numberActiveTouches > 1
          ) {
            gestureRef.current.restore();
            return;
          }
          const action = decisionStageDragAction({
            x: gesture.dx,
            y: gesture.dy,
            velocityX: gesture.vx,
            velocityY: gesture.vy,
          });
          if (action === 'close') void gestureRef.current.close();
          else if (action === 'next' || action === 'previous') {
            gestureRef.current.move(action);
            gestureRef.current.restore();
          } else gestureRef.current.restore();
        },
        onPanResponderTerminationRequest: () => false,
        onPanResponderTerminate: () => gestureRef.current.restore(),
      }),
    [hero.drag, hero.offset],
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!selection.cardIds.length && cards.length)
      setSelection(createDecisionStage(cards, selectedId));
  }, [selection.cardIds.length, cards, selectedId]);
  useEffect(() => {
    const future = entries.flatMap(item => {
      const expiry = item.gate?.expiresAtMs ?? item.card.expiresAtMs;
      return expiry !== undefined && expiry > time ? [expiry] : [];
    });
    const timer = setTimeout(
      () => setClock(Date.now()),
      future.length ? Math.min(60_000, Math.min(...future) - time) : 60_000,
    );
    return () => clearTimeout(timer);
  }, [entries, time]);
  useEffect(() => {
    if (hero.stage.phase !== 'open') return;
    const handle = findNodeHandle(heading.current);
    if (handle) AccessibilityInfo.setAccessibilityFocus(handle);
  }, [hero.stage.phase, current?.id, complete, loading, error]);
  const restoreDrag = hero.restore;
  const advance = useCallback(() => {
    setFeedback(null);
    restoreDrag();
    if (model.allProcessed) {
      setComplete(true);
      AccessibilityInfo.announceForAccessibility(formatMessage('timeline.decisionStage.complete'));
    } else setSelection(previous => nextPendingDecisionStage(previous, cards));
  }, [cards, model.allProcessed, restoreDrag, formatMessage]);
  useEffect(() => {
    if (!feedback || feedback.receipt.secretOnce) return;
    // The receipt stays long enough to read; an explicit next button also works with VoiceOver.
    const timer = setTimeout(advance, 260);
    return () => clearTimeout(timer);
  }, [feedback, advance]);
  const settle = (id: string, outcome: DecisionOutcome) => {
    if (outcome.kind === 'error') return;
    onSettled(id, outcome);
    if (!alive.current) return;
    if (!outcome.status || outcome.status === 'pending') {
      setUnconfirmed(id);
      return;
    }
    const receipt: ApprovalReceipt = {
      status: outcome.status,
      note: decisionReceiptCopy(outcome, formatMessage),
      secretOnce: linkOnceFrom(outcome),
    };
    setReceipts(previous => new Map(previous).set(id, receipt));
    setUnconfirmed(null);
    setFeedback({id, receipt});
  };
  // 넘겨 볼 것이 있는가. 하나뿐이면 이전 · 다음 · 「1건 중 1번」 · 썸네일 · 끌어 넘기기가 모두 서지 않는다(#8126).
  const many = model.cards.length > 1;
  // 「결정은 버튼을 눌러요」는 한 곳에서만 말한다: 카드의 끌기 안내가 서면 거기, 아니면 단추 위다.
  const guided = many && !flowing;
  const summary = (
    <View style={styles.card}>
      <Sentence style={styles.title}>
        {current?.bundle.headline ?? formatMessage('timeline.decisionStage.title')}
      </Sentence>
      {current?.bundle.valueChips.map((value, index) => (
        <Sentence key={index} style={styles.body}>
          {value.labelText}
        </Sentence>
      ))}
    </View>
  );
  const stageOpen = hero.stage.phase === 'open';
  // 결정 패널. 기본 크기에서는 본문 아래 고정 칸에, 큰 글씨(`flowing`)에서는 본문 끝에 선다(위 주석).
  const actions =
    stageOpen &&
    !loading &&
    !error &&
    !complete &&
    !feedback &&
    current?.bundle.canDecide &&
    current.bundle.state === 'approval' &&
    entry ? (
      <GlassSurface
        radius={ds2Radius.card}
        style={styles.actions}
        testID="decision-stage-actions-glass"
      >
        <ApprovalDecision
          key={current.id}
          approvalId={current.bundle.approvalId!}
          execution={entry.card.execution}
          shape="request"
          subject={current.bundle.headline}
          lead={guided ? null : formatMessage('timeline.decisionStage.decideHint')}
          forbiddenCopy={
            entry.card.action?.requiredRole
              ? roleRequiredCopy(entry.card.action.requiredRole, formatMessage)
              : null
          }
          testIDPrefix="decision-stage"
          onBusyChange={value => {
            busyRef.current = value;
            if (alive.current) setBusy(value);
          }}
          onSettled={outcome => settle(current.id, outcome)}
        />
      </GlassSurface>
    ) : null;

  // 이전/다음이 눌리지 않는 때: 첫 장·마지막 장이거나, 넘길 수 없는 순간(보내는 중·영수증·불러오는 중). 눌리지 않는 단추는 눌리는
  // 단추와 다르게 보인다(#4982) - 같은 모양이면 눌러도 아무 일도 없는 단추가 된다.
  const previousDisabled = !canNavigate || model.index <= 0;
  const nextDisabled = !canNavigate || model.index >= model.cards.length - 1;

  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      presentationStyle="overFullScreen"
      onShow={() => {
        void hero.enter();
      }}
      onRequestClose={() => {
        void hero.close();
      }}
    >
      <SafeAreaProvider>
        <View
          style={styles.root}
          testID="decision-stage"
          accessibilityViewIsModal
          onAccessibilityEscape={() => {
            void hero.close();
          }}
        >
          <LiquidGlassAllowed.Provider value={false}>
            <GlassSurface
              radius={0}
              style={StyleSheet.absoluteFill}
              testID="decision-stage-backdrop"
            />
          </LiquidGlassAllowed.Provider>
          <SafeAreaView style={styles.layout}>
            <View style={styles.header}>
              <Sentence style={styles.meta}>{formatMessage('timeline.decisionStage.title')}</Sentence>
              <CloseCircle
                label={formatMessage('timeline.decisionStage.close')}
                onPress={() => {
                  void hero.close();
                }}
                testID="decision-stage-close"
              />
            </View>
            <ScrollView
              ref={body}
              style={styles.bodyScroll}
              contentContainerStyle={[
                styles.bodyContent,
                flowing && styles.bodyContentFlow,
              ]}
              keyboardShouldPersistTaps="handled"
              testID="decision-stage-body"
              scrollEventThrottle={16}
              onLayout={flowing ? onBodyLayout : undefined}
              onContentSizeChange={flowing ? onBodyContentSize : undefined}
              onScroll={flowing ? onBodyScroll : undefined}
            >
              <Animated.View
                ref={hero.content}
                onLayout={() => {
                  void hero.enter();
                }}
                style={[
                  styles.card,
                  {transform: hero.drag.getTranslateTransform()},
                  hero.stage.phase !== 'open' && styles.hidden,
                ]}
                pointerEvents={hero.stage.phase === 'open' ? 'auto' : 'none'}
                accessibilityElementsHidden={hero.stage.phase !== 'open'}
                testID="decision-stage-card"
              >
                {loading ? (
                  <>
                    <ActivityIndicator />
                    <Sentence style={styles.body}>
                      {formatMessage('timeline.decisionStage.loading')}
                    </Sentence>
                  </>
                ) : error ? (
                  <>
                    <Sentence style={styles.body}>{error}</Sentence>
                    {onRetry ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={formatMessage('common.action.reload')}
                        onPress={onRetry}
                        style={styles.control}
                      >
                        <Sentence style={styles.body}>{formatMessage('common.action.reload')}</Sentence>
                      </Pressable>
                    ) : null}
                  </>
                ) : complete ? (
                  <Text
                    ref={heading}
                    style={styles.title}
                    accessibilityRole="header"
                    lineBreakStrategyIOS="hangul-word"
                  >
                    {formatMessage('timeline.decisionStage.complete')}
                  </Text>
                ) : current && entry ? (
                  <>
                    <View
                      ref={heading}
                      // 큰 글씨(`flowing`)에서는 끌기 응답자를 달지 않는다(#4921). 제목·안내 줄(= 이 손잡이)이 첫 화면을 거의 다 덮어서,
                      // 터치 시작에서 가로채는 손잡이가 본문을 내리려는 세로 끌기를 스크롤 대신 「무대 닫기」로 읽는다(시뮬레이터에서
                      // 확인). 가로 끌기만 움직임에서 가져가는 길도 시험했지만 시뮬레이터의 가로 끌기가 넘어가지 않았다. 이 크기의 넘기기·닫기는
                      // 이전/다음·썸네일·닫기 단추와 VoiceOver 동작(아래 `accessibilityActions`)이 맡는다. 없는 끌기를 말하는 안내 문장(낭독 힌트·
                      // 「끌어 넘겨 보기」 줄)도 이 크기에서는 서지 않는다.
                      {...(flowing ? undefined : responder.panHandlers)}
                      testID="decision-stage-drag"
                      accessible
                      accessibilityRole={many ? 'adjustable' : 'header'}
                      accessibilityLabel={many ? `${current.bundle.headline}. ${positionLabel(model)}` : current.bundle.headline}
                      accessibilityHint={guided ? formatMessage('timeline.decisionStage.touchHint') : undefined}
                      accessibilityActions={[
                        ...(many ? [
                          {name: 'increment', label: formatMessage('timeline.decisionStage.next')},
                          {name: 'decrement', label: formatMessage('timeline.decisionStage.previous')},
                        ] : []),
                        {name: 'close', label: formatMessage('timeline.decisionStage.close')},
                      ]}
                      onAccessibilityAction={event => {
                        const action = event.nativeEvent.actionName;
                        if (action === 'close') void hero.close();
                        else if (action === 'increment') move('next');
                        else if (action === 'decrement') move('previous');
                      }}
                    >
                      <Sentence style={styles.title} accessibilityRole="header">
                        {current.bundle.headline}
                      </Sentence>
                      {guided ? (
                        <Sentence style={styles.meta}>
                          {formatMessage('timeline.decisionStage.touchGuide')}
                        </Sentence>
                      ) : null}
                    </View>
                    {offline ? (
                      <Sentence style={styles.body} testID="decision-stage-offline">
                        {blockedLine ?? formatMessage('timeline.decisionStage.offline')}
                      </Sentence>
                    ) : null}
                    {current.bundle.valueChips.map((value, index) => (
                      <View
                        key={index}
                        style={styles.value}
                        accessible
                        accessibilityLabel={value.labelText}
                      >
                        <Sentence style={styles.meta}>{value.label}</Sentence>
                        <Sentence style={styles.body}>
                          {value.before !== undefined
                            ? `${value.before} → `
                            : ''}
                          {value.after ?? value.value}
                        </Sentence>
                      </View>
                    ))}
                    {entry.card.isReversible !== undefined ? (
                      <Sentence style={styles.body}>
                        {formatMessage(entry.card.isReversible
                          ? 'timeline.decisionStage.reversible'
                          : 'timeline.decisionStage.irreversible')}
                      </Sentence>
                    ) : null}
                    {entry.card.estimatedMicroUsd !== undefined ? (
                      <Sentence style={styles.body}>
                        {formatMessage('timeline.decisionStage.estimatedCost', {cost: formatMicroUsd(entry.card.estimatedMicroUsd, formatMessage, 'inline')})}
                      </Sentence>
                    ) : null}
                    {current.bundle.waitingFor ? (
                      <Sentence style={styles.body}>
                        {current.bundle.waitingFor}
                      </Sentence>
                    ) : null}
                    {current.bundle.state !== 'approval' ? (
                      <Sentence style={styles.body}>
                        {current.bundle.sentence}
                      </Sentence>
                    ) : null}
                    {unconfirmed === current.id ? (
                      <Sentence style={styles.body}>
                        {formatMessage('timeline.decisionStage.unconfirmed')}
                      </Sentence>
                    ) : null}
                    {/* 「자세히」는 한 번만 선다(#4982). 코어의 조용한 줄(`quietLine`)이 이미 「… · 자세히」로 끝나서, 이 줄을
                        눌리지 않는 글로 두고 같은 낱말의 단추를 하나 더 세우면 첫째는 눌리지 않았다. 대화 안의 묶음 카드와 같은
                        모양으로 그 줄 자체가 단추다. 낭독 이름은 보이는 글(남은 시간)을 그대로 말한다. */}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        expanded ? formatMessage('chat.request.collapseDetails') : current.bundle.quietLine
                      }
                      onPress={() => setExpanded(value => !value)}
                      accessibilityState={{expanded}}
                      style={styles.control}
                      testID="decision-stage-details-toggle"
                    >
                      <Sentence style={styles.meta}>
                        {current.bundle.quietLine}
                      </Sentence>
                    </Pressable>
                    {expanded
                      ? current.bundle.details.rows
                          .filter(row => {
                            const viewer = memberFor(directory, viewerMemberId);
                            return (
                              viewer?.role === 'owner' ||
                              viewer?.role === 'admin' ||
                              !entry.card.detail.rows.some(detailRow => detailRow === row)
                            );
                          })
                          .map(row => formatPayloadRow(formatMessage, row))
                          .map((row, index) => (
                            <Sentence key={index} style={styles.body}>
                              {row.label} · {row.value}
                            </Sentence>
                          ))
                      : null}
                    {feedback?.id === current.id ? (
                      <View accessibilityLiveRegion="polite">
                        <Sentence style={styles.body}>
                          {feedback.receipt.note}
                        </Sentence>
                        {feedback.receipt.secretOnce ? (
                          <LinkOnce
                            secret={feedback.receipt.secretOnce}
                            testIDPrefix="decision-stage"
                          />
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={formatMessage('timeline.decisionStage.nextReview')}
                          style={styles.control}
                          onPress={advance}
                        >
                          <Sentence style={styles.body}>{formatMessage('timeline.decisionStage.nextReview')}</Sentence>
                        </Pressable>
                      </View>
                    ) : null}
                  </>
                ) : (
                  <Text
                    ref={heading}
                    style={styles.body}
                    lineBreakStrategyIOS="hangul-word"
                  >
                    {formatMessage('timeline.decisionStage.empty')}
                  </Text>
                )}
              </Animated.View>
              {flowing ? actions : null}
            </ScrollView>
            {flowing && moreBelow && stageOpen ? (
              // 흐르는 본문이 창보다 길고 끝이 아닐 때 「아래에 더 있다」. 대화 입력창 후보 시트의 표지와 같은 도형이고
              // 눌리지 않으며 보조기술에는 서지 않는다(스크린리더는 순서대로 읽어 내려간다). 높이를 먹지 않는 겹침이다.
              <View
                style={[
                  styles.moreCue,
                  {top: bodyFrame.y + bodyFrame.height - space.xl},
                ]}
                pointerEvents="none"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                testID="decision-stage-more-cue"
              >
                <View style={styles.moreChevron} />
              </View>
            ) : null}
            {flowing ? null : actions}
            {many ? (
            <View style={styles.navigation}>
              <View style={styles.header}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={formatMessage('timeline.decisionStage.previous')}
                  accessibilityState={{disabled: previousDisabled}}
                  disabled={previousDisabled}
                  onPress={() => move('previous')}
                  style={[
                    styles.control,
                    previousDisabled && styles.controlDisabled,
                  ]}
                  testID="decision-stage-previous"
                >
                  <Sentence
                    style={styles.body}
                    maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                  >
                    {formatMessage('timeline.decisionStage.previousShort')}
                  </Sentence>
                </Pressable>
                <Sentence
                  style={styles.meta}
                  maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                  accessibilityLiveRegion="polite"
                  testID="decision-stage-position"
                >
                  {positionLabel(model)}
                </Sentence>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={formatMessage('timeline.decisionStage.next')}
                  accessibilityState={{disabled: nextDisabled}}
                  disabled={nextDisabled}
                  onPress={() => move('next')}
                  style={[styles.control, nextDisabled && styles.controlDisabled]}
                  testID="decision-stage-next"
                >
                  <Sentence
                    style={styles.body}
                    maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                  >
                    {formatMessage('timeline.decisionStage.nextShort')}
                  </Sentence>
                </Pressable>
              </View>
              <ScrollView
                horizontal
                style={styles.thumbnails}
                contentContainerStyle={styles.thumbnailRow}
                testID="decision-stage-thumbnails"
              >
                {model.cards.map(card => (
                  <Pressable
                    key={card.id}
                    accessibilityRole="button"
                    accessibilityLabel={`${card.bundle.headline}, ${card.bundle.word}`}
                    accessibilityState={{
                      selected: current?.id === card.id,
                      disabled: !canNavigate,
                    }}
                    disabled={!canNavigate}
                    onPress={() => {
                      if (!canNavigate || busyRef.current) return;
                      hero.restore();
                      setSelection(previous => ({
                        ...previous,
                        selectedId: card.id,
                      }));
                      haptics.event('filterChanged');
                    }}
                    style={[
                      styles.thumbnail,
                      current?.id === card.id && styles.selected,
                      !canNavigate && styles.controlDisabled,
                    ]}
                    testID={`decision-stage-thumbnail-${card.id}`}
                  >
                    {/* 큰 글씨(`flowing`)에서는 한 줄 머리말만 서고 상태 낱말은 낭독 이름(위 `accessibilityLabel`)에만 둔다: 넘기기 줄이
                        본문 창을 나눠 갖는 몫을 줄인다(#4982, #4921 남은 한계). 기본 크기는 그대로 두 줄 + 낱말이다. */}
                    <Sentence
                      style={styles.meta}
                      numberOfLines={flowing ? 1 : 2}
                      maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                    >
                      {card.bundle.headline}
                    </Sentence>
                    {flowing ? null : (
                      <Sentence
                        style={styles.meta}
                        maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                      >
                        {card.bundle.word}
                      </Sentence>
                    )}
                  </Pressable>
                ))}
              </ScrollView>
            </View>
            ) : null}
          </SafeAreaView>
          {hero.hero ? (
            <StageHero
              key={`${hero.stage.ticket}-${hero.hero.closing}`}
              {...hero.hero}
              rectRef={hero.rect}
              onArrive={hero.arrived}
            >
              {summary}
            </StageHero>
          ) : null}
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    layout: {flex: 1, paddingHorizontal: space.lg, paddingBottom: space.sm, gap: space.sm},
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: space.sm,
    },
    bodyScroll: {flex: 1},
    bodyContent: {
      flexGrow: 1,
      justifyContent: 'center',
      paddingVertical: space.md,
    },
    // 큰 글씨: 위에서부터 읽고(가운데 정렬은 패널이 열릴 때 카드를 밀어 올린다), 카드와 패널 사이를 띄운다.
    bodyContentFlow: {justifyContent: 'flex-start', gap: space.md},
    moreCue: {
      position: 'absolute',
      left: 0,
      right: 0,
      height: space.xl,
      alignItems: 'center',
      justifyContent: 'flex-end',
      paddingBottom: space.xs,
    },
    moreChevron: {
      width: 10,
      height: 10,
      borderRightWidth: 2,
      borderBottomWidth: 2,
      borderColor: color.textMuted,
      transform: [{rotate: '45deg'}],
    },
    card: {
      backgroundColor: color.surface,
      borderRadius: ds2Radius.card,
      padding: space.lg,
      gap: space.md,
    },
    title: {
      fontSize: font.title,
      lineHeight: line.title,
      fontWeight: '600',
      color: color.text,
    },
    body: {fontSize: font.body, lineHeight: line.body, color: color.text},
    meta: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    value: {
      backgroundColor: color.surfaceMuted,
      borderRadius: radius.md,
      padding: space.sm,
      gap: space.xs,
    },
    control: {
      minHeight: TOUCH_TARGET,
      minWidth: TOUCH_TARGET,
      justifyContent: 'center',
      padding: space.sm,
    },
    // 눌리지 않는 이전/다음/썸네일. 저장소의 비활성 모양(`rowDisabled` 등)과 같은 값이다.
    controlDisabled: {opacity: DISABLED_OPACITY},
    actions: {padding: space.md},
    navigation: {gap: space.xs},
    thumbnails: {flexGrow: 0, flexShrink: 1},
    thumbnailRow: {gap: space.sm},
    thumbnail: {
      minHeight: TOUCH_TARGET,
      minWidth: TOUCH_TARGET,
      maxWidth: TOUCH_TARGET * 3,
      padding: space.sm,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: color.border,
    },
    selected: {borderColor: color.text, backgroundColor: color.surfaceMuted},
    hidden: {opacity: 0},
  });
