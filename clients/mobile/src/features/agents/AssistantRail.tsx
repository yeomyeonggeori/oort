import type {ActivityRail, RailAgent} from '@momo/core/features/agents/activityRail';
import {activityRows} from '@momo/core/features/agents/activityRows';
import type {CancelOutcome} from '@momo/core/features/agents/runCancel';
import {isOpenRunPhase} from '@momo/core/features/agents/runPhase';
import {agentLabel} from '@momo/core/features/agents/turnCopy';
import {railStageLabel} from '@momo/core/features/agents/workTimeline';
import {railAssistantBrand} from '@momo/core/features/workspace/avatar';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type AgentRunProgress} from '@momo/core/lib/api';
import React, {useContext, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {BAR_CONTROL_MAX_SCALE, STACK_PILL_SCALE} from '../../design/atoms';
import {LiftedPressable} from '../../design/LiftedPress';
import {useStyles} from '../../design/theme';
import {COMETTO_WORK, font, line as lineHeight, PRESSED_OPACITY, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {AgentRailLiveActivityControl} from '../../liveActivity/LiveActivityControls';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {Avatar} from '../conversation/Avatar';
import {useAppForeground} from '../readState/useViewingBeat';
import {ActivityGroup, ActivityWindow} from './ActivityWindow';
import {AssistantMotion, assistantMoves} from './AssistantMotion';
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

/** 설명할 일이 없는 짧은 답은 목록의 점 셋이 맡는다. 실행이 있는 부탁은 입력창에서만 움직인다. */
export function AssistantRail({rail, directory, runs, requesterIdByRunId, direct, covered, onOutcome}: {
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
  const lead = rail?.lead;
  const [opened, show] = useState<string>();
  const [last, remember] = useState<RailAgent>();
  const ended = useEndedRuns();
  const [error, setError] = useState<string>();
  const close = () => { show(undefined); setError(undefined); };
  const open = !!opened && visible && rail?.agents.some(agent => (agent.runId ?? agent.key) === opened);
  useEffect(() => {
    if (!open) { show(undefined); setError(undefined); }
  }, [open]);
  useEffect(() => {
    if (!visible) remember(undefined);
    else if (lead) remember(lead.active && lead.runId ? lead : undefined);
  }, [lead, visible]);
  const result = last?.runId && (endedRunResult(last.runId) ?? runs.find(run => uuidEq(run.id, last.runId))?.phase);
  const done = visible && !lead && result === 'succeeded';
  useEffect(() => {
    if (!done) return undefined;
    const timer = setTimeout(() => remember(undefined), 3600);
    return () => clearTimeout(timer);
  }, [done]);
  const phase = lead?.status?.kind ?? lead?.phase;
  const previous = useRef(phase);
  useEffect(() => {
    if (visible && !direct && rail && previous.current !== phase) AccessibilityInfo.announceForAccessibility(rail.label);
    previous.current = phase;
  }, [phase, rail, visible, direct]);
  const agent = lead ?? (done ? last : undefined);
  if (!agent || (agent.runId && ended.has(agent.runId.toLowerCase()) && !done)) return null;
  const member = memberFor(directory, agent.memberId);
  const brand = railAssistantBrand(member);
  const cometto = wearsCometto(member);
  const moving = visible && !open && brand && assistantMoves(brand) && (agent.active || agent.status?.kind === 'calling');
  const stage = agent.active ? railStageLabel(agent.stage ?? '', t) : '';
  const mood = done ? 'done' : !agent.active ? 'calling' : stage === t('timeline.agentRail.making') ? 'making' : 'working';
  const face = <Avatar directory={directory} memberId={agent.memberId} size={size} />;
  const finish = () => remember(undefined);
  const picture = moving && brand ?
    <AssistantMotion key={agent.runId} brand={brand} mood={mood} size={size} fallback={face} onDone={finish} /> :
    visible && !open && cometto && agent.active ?
      <ComettoSpot key={agent.runId} turn={done ? null : agent} was={agent} face={face} place="talk" live room={size} size={size} onOver={finish} /> : face;
  // 확정한 장면 그대로 1:1에서도 누가 무엇을 하는지 말한다(#8092 A). 이름 알약의 낱말과 같은 모형에서 나온다.
  const what = agent.unseen ?? [rail?.leadLabel, stage || agent.word].join(' · ');
  const line = rail?.extra ? what + ' +' + rail.extra : what;
  return (
    <View ref={anchor} collapsable={false} style={[styles.rail, !!agent.unseen && fontScale >= STACK_PILL_SCALE && styles.wrap, {minHeight: railHeight(fontScale)}]} testID="assistant-rail">
      {done ? picture : <LiftedPressable accessibilityRole="button" accessibilityLabel={t('timeline.agentRail.open', {label: line})}
        accessibilityState={{expanded: !!open}} testID="assistant-open" onPress={() => show(agent.runId ?? agent.key)}
        style={({pressed}) => [styles.trigger, pressed && styles.pressed]}>
        {picture}
        <Text style={styles.label} numberOfLines={!agent.unseen ? 1 : fontScale >= STACK_PILL_SCALE ? undefined : 2} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID="assistant-text">{line}</Text>
        {agent.active && <RespondingDots paused={!visible || !!open} />}
      </LiftedPressable>}
      {visible && agent.unseen && <RecallAssistant key={agent.key} lead={agent} runs={runs} directory={directory} />}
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
  trigger: {flexDirection: 'row', alignItems: 'center', flexShrink: 1, gap: COMETTO_WORK.gap},
  label: {fontSize: font.label, lineHeight: lineHeight.label, color: color.textMuted, flexShrink: 1, ...railTextGround(color)},
  warning: {fontSize: font.label, color: color.danger},
  pressed: {opacity: PRESSED_OPACITY},
});
