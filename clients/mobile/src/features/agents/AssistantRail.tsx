import {composerRail, type ActivityRail, type RailAgent} from '@momo/core/features/agents/activityRail';
import {activityRows} from '@momo/core/features/agents/activityRows';
import {ASSISTANT_LATE_MS} from '@momo/core/features/agents/assistantMotion';
import type {CancelOutcome} from '@momo/core/features/agents/runCancel';
import {isOpenRunPhase} from '@momo/core/features/agents/runPhase';
import {agentLabel} from '@momo/core/features/agents/turnCopy';
import {railStageLabel} from '@momo/core/features/agents/workTimeline';
import {railAssistantBrand} from '@momo/core/features/workspace/avatar';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type AgentRunProgress} from '@momo/core/lib/api';
import React, {useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {AccessibilityInfo, Animated, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {BAR_CONTROL_MAX_SCALE, STACK_PILL_SCALE} from '../../design/atoms';
import {LiftedPressable} from '../../design/LiftedPress';
import {EASE_OUT, REQUEST_SLOT_FOLD_MS} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {COMETTO_WORK, font, line as lineHeight, PRESSED_OPACITY, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {AgentRailLiveActivityControl} from '../../liveActivity/LiveActivityControls';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {Avatar} from '../conversation/Avatar';
import {DockFollowContext} from '../conversation/dockFollow';
import {ARRIVAL_SURFACE_CHANNEL, arrivalsInFlight, subscribeArrivals} from '../conversation/sendArrival';
import {useAppForeground} from '../readState/useViewingBeat';
import {ActivityGroup, ActivityWindow} from './ActivityWindow';
import {AssistantMotion, assistantMoves, type AssistantMood} from './AssistantMotion';
import {TalkCovered} from './comettoFloor';
import {ComettoSpot, wearsCometto} from './ComettoSpot';
import {endedRunResult, useEndedRuns} from './endedRuns';
import {RecallAssistant} from './RecallAssistant';
import {RespondingDots} from './RespondingDots';
import {RUN_LEDGER_POLL_MS, runLedgerQueryOptions, useRunLedgerFrames} from './runLedgerQuery';
import {StopTurnControl} from './StopTurnControl';
import {stopWords} from './stopWords';

type Outcome = (runId: string, memberId: string, outcome: CancelOutcome) => void;

function LiveGroup({agent, record, requesterId, close, onOutcome}: {
  agent: RailAgent; record?: AgentRunProgress; requesterId?: string;
  close?: () => void; onOutcome: Outcome;
}) {
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  const {workspaceId} = useSession();
  const id = agent.runId;
  const key = id?.toLowerCase() ?? null;
  const query = useGuardedCachedQuery({...runLedgerQueryOptions(workspaceId, key), enabled: !!key,
    refetchInterval: RUN_LEDGER_POLL_MS});
  useRunLedgerFrames(key, query.refetch);
  const name = agentLabel(agent.name);
  // 대화의 멤버면 멈출 수 있다(판정은 서버). 부른 글을 아직 못 읽었다고 단추를 숨기지 않는다. 웹의 작은 창과 같다.
  const canStop = !record || isOpenRunPhase(record.phase);
  const waiting = agent.phase === 'received' || agent.phase === 'woken';
  return <>
    <ActivityGroup name={name} rows={activityRows(agent, query.data?.events ?? [], t)} close={close}>
      {canStop && id && <StopTurnControl key={id + String(waiting)} runId={id} agentName={name}
        wording={stopWords(t, waiting)} testIDPrefix={'turn-stop-' + agent.memberId}
        onOutcome={result => onOutcome(id, agent.memberId, result)} />}
    </ActivityGroup>
    {query.isError && <Text style={styles.warning}>{t('timeline.agentRail.retry')}</Text>}
    {record && <AgentRailLiveActivityControl workspaceId={workspaceId} channelId={record.channelId} runId={record.id}
      agentMemberId={agent.memberId} agentName={name} phase={record.phase} requesterId={requesterId} systemRun={record.system} />}
  </>;
}

const size = COMETTO_WORK.talk;
/** 두 줄까지 자리를 미리 둔다. 큰 글자에서는 「아직 못 봤어요」가 잘리지 않게 그 말만 더 자란다. */
const railHeight = (fontScale: number) => Math.max(size, lineHeight.label * 2 * Math.min(fontScale, BAR_CONTROL_MAX_SCALE));

/** 보낸 말풍선이 아직 오르는 중인가. */
const bubbleRising = () => arrivalsInFlight().some(arrival => arrival.surface === ARRIVAL_SURFACE_CHANNEL);

/**
 * 줄의 키. 그림과 한 몸으로 열리고 접힌다: 머리부터 드러나므로 자리만 먼저 생기는 프레임이 없다. 목록은 키가 바뀌는 프레임마다 바닥을 따라온다
 * (`dockFollow`). 들어왔을 때 이미 일하고 있었으면 처음부터 열려 있다.
 */
function useStanding(wanted: boolean, still: boolean) {
  const reduceMotion = useReduceMotionRef();
  const dock = useContext(DockFollowContext);
  const [phase, enter] = useState<'closed' | 'moving' | 'open'>(wanted ? 'open' : 'closed');
  const amount = useRef(new Animated.Value(Number(wanted))).current;
  const goal = useRef(wanted);
  const at = useRef({still, dock});
  at.current = {still, dock};
  useLayoutEffect(() => {
    if (goal.current === wanted) return undefined;
    goal.current = wanted;
    const settle = () => {
      enter(wanted ? 'open' : 'closed');
      at.current.dock?.notify();
    };
    if (at.current.still || reduceMotion.current) {
      amount.setValue(Number(wanted));
      settle();
      return undefined;
    }
    enter('moving');
    const follow = amount.addListener(() => at.current.dock?.notify());
    const move = Animated.timing(amount, {toValue: Number(wanted), duration: REQUEST_SLOT_FOLD_MS, easing: EASE_OUT, useNativeDriver: false});
    move.start(({finished}) => finished && settle());
    return () => {
      move.stop();
      amount.removeListener(follow);
    };
  }, [wanted, amount, reduceMotion]);
  return {phase, amount};
}

interface Shown {
  agent: RailAgent;
  mood: AssistantMood;
  line: string;
  /** 일이 끝나 그림만 남았다. */
  over: boolean;
}

/**
 * 일을 받은 비서가 입력창 위에 서는 줄 (#8092). 부르는 동안에는 서지 않는다(코어 `composerRail`): 그때는 이름 알약이 말하고, 여기서는 그림만 미리 풀어
 * 둔다. 그림이 풀리고 보낸 말풍선이 다 오른 뒤에 줄이 열린다. 그림이 늦으면 정지한 얼굴로 연다.
 *
 * 설명할 일이 없는 짧은 답은 목록의 점 셋이 맡는다. 실행이 있는 부탁은 입력창에서만 움직인다.
 */
export function AssistantRail({rail, directory, runs, requesterIdByRunId, direct, covered, onOutcome}: {
  /** 이 대화의 모두. 아직 부르는 중인 비서도 들어 있다. */
  rail: ActivityRail | null; directory: Directory; runs: readonly AgentRunProgress[];
  requesterIdByRunId: ReadonlyMap<string, string>; direct: boolean; covered: boolean; onOutcome: Outcome;
}) {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const anchor = useRef<View>(null);
  const hidden = useContext(TalkCovered);
  const foreground = useAppForeground();
  const visible = foreground && !covered && !hidden;
  const standing = useMemo(() => composerRail(rail, t), [rail, t]);
  const ended = useEndedRuns();
  const lead = standing?.lead.runId && ended.has(standing.lead.runId.toLowerCase()) ? undefined : standing?.lead;
  const [opened, show] = useState<string>();
  const [last, remember] = useState<RailAgent>();
  const [error, setError] = useState<string>();
  const close = () => { show(undefined); setError(undefined); };
  const open = !!opened && visible && !!rail?.agents.some(agent => (agent.runId ?? agent.key) === opened);
  useEffect(() => {
    if (!open) { show(undefined); setError(undefined); }
  }, [open]);
  useEffect(() => {
    if (!visible) remember(undefined);
    else if (lead) remember(lead.active && lead.runId ? lead : undefined);
  }, [lead, visible]);
  const record = last?.runId ? runs.find(run => uuidEq(run.id, last.runId)) : undefined;
  const result = last?.runId && (endedRunResult(last.runId) ?? (record && !isOpenRunPhase(record.phase) ? record.phase : undefined));
  const done = visible && !lead && result === 'succeeded';
  // 답이 끝 소식보다 먼저 온다. 그 사이에 접었다 다시 열지 않는다.
  const held = visible && !lead && !!last && !result;
  useEffect(() => {
    if (!done && !held) return undefined;
    const timer = setTimeout(() => remember(undefined), done ? 3600 : ASSISTANT_LATE_MS);
    return () => clearTimeout(timer);
  }, [done, held]);
  const phase = rail?.lead.status?.kind ?? rail?.lead.phase;
  const previous = useRef(phase);
  useEffect(() => {
    if (visible && !direct && rail && previous.current !== phase) AccessibilityInfo.announceForAccessibility(rail.label);
    previous.current = phase;
  }, [phase, rail, visible, direct]);

  let shown: Shown | undefined;
  if (lead) {
    const stage = lead.active ? railStageLabel(lead.stage ?? '', t) : '';
    // 확정한 장면 그대로 1:1에서도 누가 무엇을 하는지 말한다(#8092). 이름 알약의 낱말과 같은 모형에서 나온다.
    const what = lead.unseen ?? [standing?.leadLabel, stage || lead.word].join(' · ');
    shown = {agent: lead, mood: stage === t('timeline.agentRail.making') ? 'making' : 'working', line: standing?.extra ? what + ' +' + standing.extra : what, over: false};
  }
  const kept = useRef<Shown | undefined>(undefined);
  if (!shown && last && (done || held)) shown = {agent: last, mood: done ? 'done' : kept.current?.mood ?? 'working', line: '', over: true};
  const coming = visible && !shown ? rail?.agents.find(agent => agent.runId) : undefined;

  const [pictured, picture] = useState<string>();
  const rising = useSyncExternalStore(subscribeArrivals, bubbleRising);
  const shownKey = shown && (shown.agent.runId ?? shown.agent.key);
  const member = shown && memberFor(directory, shown.agent.memberId);
  const still = !shown?.agent.active || !(wearsCometto(member) || assistantMoves(railAssistantBrand(member)));
  const ready = still || pictured === shownKey || !visible;
  const stood = useRef(!!shown);
  const {phase: pose, amount} = useStanding(!!shown && (stood.current || (ready && !rising)), !visible);
  stood.current = pose !== 'closed';
  useEffect(() => {
    if (ready || !shownKey) return undefined;
    const timer = setTimeout(() => picture(shownKey), ASSISTANT_LATE_MS);
    return () => clearTimeout(timer);
  }, [ready, shownKey]);
  const [tall, measure] = useState(railHeight(fontScale));
  if (shown) kept.current = shown;
  else if (pose === 'closed') kept.current = undefined;

  // 열려 있거나 접히는 중인 것, 아니면 곧 받을 비서의 그림을 미리 푼다.
  const face = shown ?? kept.current ?? (coming && {agent: coming, mood: 'working' as const, line: '', over: true});
  if (!face) return null;
  const {agent, mood, line, over} = face;
  const key = agent.runId ?? agent.key;
  const waiting = pose === 'closed';
  const leaving = !shown && !waiting;
  const owner = memberFor(directory, agent.memberId);
  const brand = railAssistantBrand(owner);
  const plays = (visible || leaving) && !open && (agent.active || agent === coming);
  const avatar = <Avatar directory={directory} memberId={agent.memberId} size={size} />;
  const finish = () => remember(undefined);
  const stands = () => picture(key);
  const body = plays && brand && assistantMoves(brand) ?
    <AssistantMotion key={key} brand={brand} mood={mood} size={size} fallback={avatar} paused={waiting} onDone={finish} onReady={stands} /> :
    plays && wearsCometto(owner) ?
      <ComettoSpot key={key} turn={mood === 'done' ? null : {...agent, state: 'working' as const}} was={agent} face={avatar} place="talk" live={!waiting} room={size} size={size} stays onOver={finish} onShown={stands} /> : avatar;
  return (
    <Animated.View
      pointerEvents={shown && !waiting ? 'auto' : 'none'}
      accessibilityElementsHidden={!shown || waiting}
      importantForAccessibility={!shown || waiting ? 'no-hide-descendants' : 'auto'}
      style={pose !== 'open' && [styles.clip, {height: amount.interpolate({inputRange: [0, 1], outputRange: [0, tall]})}]}
      testID="assistant-rail-clip">
    <View ref={anchor} collapsable={false} onLayout={event => measure(event.nativeEvent.layout.height)}
      style={[styles.rail, !!agent.unseen && fontScale >= STACK_PILL_SCALE && styles.wrap, {minHeight: railHeight(fontScale)}]} testID="assistant-rail">
      {over ? body : <LiftedPressable accessibilityRole="button" accessibilityLabel={t('timeline.agentRail.open', {label: line})}
        accessibilityState={{expanded: open}} testID="assistant-open" onPress={() => show(key)}
        style={({pressed}) => [styles.trigger, pressed && styles.pressed]}>
        {body}
        <Text style={styles.label} numberOfLines={!agent.unseen ? 1 : fontScale >= STACK_PILL_SCALE ? undefined : 2} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID="assistant-text">{line}</Text>
        {agent.active && <RespondingDots paused={!visible || open} />}
      </LiftedPressable>}
      {visible && shown && agent.unseen && <RecallAssistant key={agent.key} lead={agent} runs={runs} directory={directory} />}
      {open && rail && <ActivityWindow anchor={anchor} close={close}>
        {rail.agents.map((each, index) => <LiveGroup key={each.runId ?? each.key} agent={each}
          record={runs.find(run => uuidEq(run.id, each.runId))}
          requesterId={requesterIdByRunId.get(each.runId?.toLowerCase() ?? '')} close={index === 0 ? close : undefined}
          onOutcome={(id, memberId, outcome) => {
            if (outcome.kind === 'error') setError(outcome.sentence);
            else close();
            onOutcome(id, memberId, outcome);
          }} />)}
        {error && <Text style={styles.warning}>{error}</Text>}
      </ActivityWindow>}
    </View>
    </Animated.View>
  );
}

/**
 * 배경 사진 위에서 줄의 글자가 딛는 바탕(#8092). 기본 바닥에서는 지나가는 글을 띠(`RailFade`)가 지우는데, 사진에 띠를 칠하면 사진이 끊긴다.
 * 그래서 사진 위에서만 글자가 상대 말풍선과 같은 바탕을 입는다.
 */
export const railTextGround = (color: Palette) => color.backdrop === 'image'
  ? {backgroundColor: color.surface, borderRadius: radius.row, overflow: 'hidden' as const, paddingHorizontal: space.md, paddingVertical: space.xs}
  : undefined;

const buildStyles = (color: Palette) => StyleSheet.create({
  rail: {flexDirection: 'row', alignItems: 'center', paddingHorizontal: COMETTO_WORK.left, gap: space.sm},
  wrap: {flexWrap: 'wrap'},
  clip: {overflow: 'hidden'},
  trigger: {flexDirection: 'row', alignItems: 'center', flexShrink: 1, gap: COMETTO_WORK.gap},
  label: {fontSize: font.label, lineHeight: lineHeight.label, color: color.textMuted, flexShrink: 1, ...railTextGround(color)},
  warning: {fontSize: font.label, color: color.danger},
  pressed: {opacity: PRESSED_OPACITY},
});
