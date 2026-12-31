import type {RailAgent} from '@momo/core/features/agents/activityRail';
import {cancelFailureOutcomeWith, type CancelOutcome, type CancelWording} from '@momo/core/features/agents/runCancel';
import {ledgerRows} from '@momo/core/features/agents/runLedger';
import {isOpenRunPhase, turnsAheadWord} from '@momo/core/features/agents/runPhase';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import {runReportDurationText} from '@momo/core/features/agents/workReport';
import {channelAsks} from '@momo/core/features/approvals/channelAsks';
import {comettoPlan, type ComettoPlan} from '@momo/core/features/cometto/doing';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type AgentRunProgress, type Approval, type Message, type RosterMember} from '@momo/core/lib/api';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import React, {useContext, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, Easing, Image, ScrollView, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {BAR_CONTROL_MAX_SCALE, HEAD_MAX_SCALE, OutlineButton, PrimaryButton} from '../../design/atoms';
import {ComettoSprite} from '../../design/brand/ComettoSprite';
import {LiftedPressable} from '../../design/LiftedPress';
import {GlassSurface} from '../../design/glass';
import {HOME_ICONS} from '../../design/icons';
import {estimateTextWidth} from '../../design/textEstimate';
import {useStyles} from '../../design/theme';
import {ds2Radius, font, PRESSED_OPACITY, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {useSession} from '../../session/useSession';
import {TalkCovered, useComettoFloor} from '../agents/comettoFloor';
import {wearsCometto} from '../agents/ComettoSpot';
import {RUN_LEDGER_POLL_MS, runLedgerQueryOptions, useRunLedgerFrames} from '../agents/runLedgerQuery';
import {StopTurnControl} from '../agents/StopTurnControl';
import {useAppForeground} from '../readState/useViewingBeat';
import type {DmSight} from './agentDmSight';
import {cardMessage, dmWord, useDmFinish, useDmView} from './agentDmState';
import {Avatar} from './Avatar';
import {CONV} from './convDesign';

type Format = ReturnType<typeof useFormatMessage>;
type Mood = 'rest' | 'wait' | 'work' | 'ask' | 'done';
// Phone A stays seated even on long jobs. A greeting or a finish settles
// back into the same idle pose instead of disappearing into an avatar.
const seated = (doing: 'hello' | 'waiting' | 'working' | 'asking' | 'done'): ComettoPlan => {
  const plan = comettoPlan({doing, handed: false, forMs: 0});
  return plan.then === 'face' ? {steps: [...plan.steps, {move: 'idle', laps: 1}], then: 'stay'} : plan;
};
const plans: Record<Mood, ComettoPlan> = {
  rest: seated('waiting'), wait: seated('waiting'), work: seated('working'), ask: seated('asking'), done: seated('done'),
};
const hello = seated('hello');
const CELL = 67.6; // crown .096 to foot .924 = 56pt
const SEAT = CELL * 0.818;
const NAME = font.body;
const ARROW = 12;
const CARD = 222;
const seatTop = (safe: number) => Math.ceil(SEAT - CELL * 0.096) - Math.min(7, Math.max(0, safe - 55));
const twoLines = (scale: number) => Math.max(42, Math.ceil(34 * scale) + space.sm);

// Reserve the standing height once. Scrolling and opening details change the
// obscured edge, never the position of the first message.
export const dmListInset = (safe: number, scale: number) =>
  safe + seatTop(safe) + twoLines(Math.min(scale, BAR_CONTROL_MAX_SCALE)) + space.sm + 1; // border and clearance

function DmCometto({mood, live}: {mood: Mood; live: boolean}) {
  const first = useComettoFloor('talk', live);
  const greeted = useRef(mood !== 'rest');
  if (mood !== 'rest') greeted.current = true;
  return <ComettoSprite dm={mood} size={CELL} pad={0} plan={greeted.current ? plans[mood] : hello} paused={first !== true} />;
}

function usePerch(compact: boolean, twoRows: boolean, still: boolean) {
  const amount = useRef(new Animated.Value(Number(compact))).current;
  const ink = useRef(new Animated.Value(1)).current;
  const previous = useRef(compact);
  const lines = useRef(twoRows);
  const moving = useRef(false);
  useLayoutEffect(() => {
    const changed = previous.current !== compact;
    previous.current = compact;
    const toValue = Number(compact);
    if (still || !changed) {
      amount.setValue(toValue);
      ink.setValue(1);
      return undefined;
    }
    // The name already has its destination insets. Keep it out of the path
    // of the feet, including when the reader reverses the motion halfway.
    moving.current = true;
    ink.setValue(0);
    const motion = Animated.timing(amount, {
      toValue, duration: 260, easing: Easing.bezier(0.38, 0.7, 0.125, 1), useNativeDriver: true,
    });
    motion.start(({finished}) => {
      if (!finished) return;
      moving.current = false;
      Animated.timing(ink, {toValue: 1, duration: 120, useNativeDriver: true}).start();
    });
    return () => {
      moving.current = false;
      motion.stop();
    };
  }, [amount, compact, ink, still]);
  // A status line only grows downwards. If it changes in transit the same
  // arrival above will reveal the latest layout.
  useLayoutEffect(() => {
    const changed = lines.current !== twoRows;
    lines.current = twoRows;
    if (still || moving.current || !changed) return;
    ink.setValue(0);
    const fade = Animated.timing(ink, {toValue: 1, duration: 120, useNativeDriver: true});
    fade.start();
    return () => fade.stop();
  }, [ink, still, twoRows]);
  return {perch: amount, ink};
}

interface Props {
  title: string;
  directory: Directory;
  peer: RosterMember;
  channelId: string;
  messages: readonly Message[];
  runs: readonly AgentRunProgress[];
  lead?: RailAgent;
  peerStatus?: RailAgent['status'];
  turn?: AgentWorkingSignal;
  approvals?: readonly Approval[];
  asking: ReadonlySet<string>;
  nowMs: number;
  live: boolean;
  covered: boolean;
  keyboardHeight: number;
  sight: DmSight;
  onInfo: () => void;
  onRecord: (run: AgentRunProgress) => void;
  onJump: (id: string, isReply: boolean) => void;
  onOutcome: (runId: string, outcome: CancelOutcome) => void;
}

export function AgentDmHeader({title, directory, peer, channelId, messages, runs, lead, turn, peerStatus, approvals, asking, nowMs,
  live, covered: obscured, keyboardHeight, sight, onInfo, onRecord, onJump, onOutcome}: Props) {
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  const {member} = useSession();
  const foreground = useAppForeground();
  const covered = useContext(TalkCovered) || obscured;
  const reduce = useReduceMotion();
  const insets = useSafeAreaInsets();
  const {width, height, fontScale} = useWindowDimensions();
  const asks = useMemo(() => channelAsks({
    channelId, approvals: approvals ?? [], runs, viewer: member, nowMs, settled: id => !asking.has(id),
  }).filter(ask => ask.mine && !ask.agentCall && uuidEq(ask.agentMemberId, peer.id)),
  [channelId, approvals, runs, member, nowMs, asking, peer.id]);
  const questions = useMemo(() => asks.map(item => ({item, id: cardMessage(item, messages)})), [asks, messages]);
  const cards = useMemo(() => questions.flatMap(q => q.id ?? []), [questions]);
  // A card can wait while the agent works on something newer. Once every card is on screen, the name tells the newer work.
  const newer = !!lead?.active && !lead.needsHuman && !asks.some(item => uuidEq(item.runId, lead.runId));
  const first = asks.length > 0 && !newer;
  const current = first ? asks[0]?.runId : (turn?.source === 'run' ? turn.runId : undefined);
  // A status frame identifies a short answer even without a cancellable run.
  const tracking = !first && turn?.source === 'status' ? turn.runId : current;
  const {done, reply, record: latest, finish} = useDmFinish(tracking, live && foreground, peer.id, runs, messages);
  const keyboard = keyboardHeight > 0;
  const view = useDmView(sight, cards, reply, done, finish, keyboard, covered);
  const {compact, expand} = view;
  const away = view.away && cards.includes(view.away) ? view.away : undefined;
  const ask = first || (asks.length > 0 && !!away);
  // When one card is visible, both actions must point at the other one.
  const active = away ? questions.find(q => q.id === away)?.item.runId : current;
  const record = ask ? runs.find(run => uuidEq(run.id, active) && uuidEq(run.agentMemberId, peer.id)) : latest;
  const related = !ask || uuidEq(lead?.runId, active);
  const target = away ?? (done && view.replyAway ? reply : undefined);
  const action = target ? t(away ? 'timeline.ask.view' : 'activity.workJobs.openAnswer') : '';
  const ahead = ask ? undefined : turnsAheadWord(lead?.server, t);
  const busy = !ask && lead?.active && lead.server?.leaseState !== 'stale';
  const mood: Mood = !live ? 'rest' : ask ? 'ask' : busy ? 'work' : done ? 'done' : lead ? 'wait' : 'rest';
  const state = peerStatus ?? lead?.status;
  const unseen = live && !ask && state?.kind === 'unseen';
  const word = dmWord(t, lead, live, ask, !!away || (ask && !cards.length), state?.label);
  const stage = (related ? lead?.stage : undefined) ?? record?.latestStage?.trim();
  const role = memberFor(directory, member.id)?.role;
  const own = record && (record.ours === 'mine' || messages.some(m => uuidEq(m.id, record?.triggerMessageId) && uuidEq(m.authorMemberId, member.id)));
  // A short answer has no record, only the run its signal names. That run stops from here too, as it does in a channel.
  const stopRun = active ?? (busy && related ? lead?.runId : undefined);
  const canStop = live && !!stopRun && (record ? isOpenRunPhase(record.phase) && (own || role === 'owner' || role === 'admin') : uuidEq(lead?.runId, stopRun));
  // Nothing to show means nothing to unfold: the name then opens the conversation details.
  const expandable = !!(ahead || ((ask || done) && (target || record)) ||
    (!ask && lead && !lead.needsHuman && lead.phase !== 'received' && (record || stage || canStop)));
  const open = expandable && view.open;
  useEffect(() => { if (!expandable) expand(false); }, [expandable, expand]);
  const phase = ask ? 'ask' : done ? 'done' : state?.kind ?? lead?.phase;
  const previous = useRef(phase);
  useEffect(() => {
    // The answer row already announces completion.
    if (!done && phase !== previous.current && word && !covered && foreground) AccessibilityInfo.announceForAccessibility([title, word].join(', '));
    previous.current = phase;
  }, [phase, title, word, covered, foreground, done]);
  const duration = done && record?.startedAtMs !== undefined && record.finishedAtMs !== undefined
    ? runReportDurationText(record.finishedAtMs - record.startedAtMs, t) : undefined;
  const since = turn?.startedAtMs ?? turn?.server?.startedAtMs;
  const elapsed = open && since !== undefined && nowMs - since >= 60_000 ? runReportDurationText(nowMs - since, t) : undefined;
  const status = open && busy && live && !ask ? [word, elapsed].filter(Boolean).join(' · ') : open && duration ? duration : word;
  const JumpButton = away ? PrimaryButton : OutlineButton;
  const jump = () => {
    if (!target) return;
    expand(false);
    onJump(target, !away);
  };
  const still = reduce || !foreground || covered || !live;
  const {perch, ink} = usePerch(compact, !!status, still);
  const move = (from: number, to: number) => perch.interpolate({inputRange: [0, 1], outputRange: [from, to]});
  // At 402pt the free interval is 68…290. Centre on the screen until the
  // right edge hits Search, then grow left. Tighten only the gaps at 320.
  const room = width - 3 * TOUCH_TARGET - 2 * (width < 360 ? 5 : CONV.headPadX + CONV.headGap);
  const scale = Math.min(fontScale, BAR_CONTROL_MAX_SCALE);
  const inline = !open && !!action;
  const tight = inline && room < 120 + 64 * scale;
  const actionWidth = inline ? tight ? TOUCH_TARGET : Math.max(TOUCH_TARGET, Math.min(room / 3, estimateTextWidth(action, font.label, scale) + space.lg)) : 0;
  const hitEnd = inline ? actionWidth + space.xs : 0;
  const cell = tight ? 38 : status ? 60 : 48;
  const indent = compact ? cell + space.xs : tight ? space.sm : space.lg;
  const end = inline ? space.xs : compact ? space.md : space.lg;
  const words = Math.max(estimateTextWidth(title, NAME, scale) + (expandable ? space.lg : 0), estimateTextWidth(status, font.label, scale) + (unseen ? 8 + space.xs + 2 * space.sm : 0));
  const pill = open ? Math.min(room, Math.max(CARD, words + indent + end)) :
    Math.min(room, Math.max(CELL, Math.ceil(words + indent + end + actionWidth + (inline ? space.xs : 0))));
  // The open card hangs below the bar controls, so it may reach past the free interval and stay under the name.
  const shift = open && width >= 360 ? TOUCH_TARGET : Math.max(0, Math.min(TOUCH_TARGET, room - pill));
  const top = seatTop(insets.top);
  const tall = status ? twoLines(scale) : Math.max(36, Math.ceil(19 * scale) + space.sm);
  const small = Math.max(status ? 48 : TOUCH_TARGET, tall);
  // Anchor both poses at their two-line top. The feet extend 7.2pt below
  // the seat, so the two-line name reserves space.sm (8pt) above its ink.
  const base = Math.max(0, (CONV.headHeight - Math.max(48, twoLines(scale))) / 2);
  const offset = compact ? base : top;
  const body = wearsCometto(peer);
  const label = [title, status].filter(Boolean).join(', ');
  const [down, setDown] = useState(false);
  const press = () => expandable ? expand(!open) : onInfo();
  return (
    <View pointerEvents="box-none" style={{width: pill, marginLeft: shift, minHeight: compact ? CONV.headHeight : top + tall}} testID="agent-dm-header">
      <LiftedPressable accessible accessibilityRole="button" accessibilityLabel={label}
        accessibilityHint={t(expandable ? 'chat.agentDm.steps' : 'chat.header.openConversationInfo')}
        accessibilityState={expandable ? {expanded: open} : undefined}
        onAccessibilityEscape={() => expand(false)} onPress={press}
        onPressIn={() => setDown(true)} onPressOut={() => setDown(false)}
        testID="conversation-info-button" style={[styles.hit, {
          right: hitEnd, height: offset + (compact ? small : tall),
        }]} />
      <Animated.View testID="agent-dm-pill" pointerEvents="box-none" style={[styles.pill, open && styles.open, down && styles.pressed, {marginTop: offset, transform: [{translateY: move(top - offset, base - offset)}, {scale: down && !still ? 0.972 : 1}]}]}>
        <GlassSurface radius={open ? space.xl : ds2Radius.pill} style={StyleSheet.absoluteFill} testID="conversation-info-glass" />
        <View pointerEvents="box-none" style={[styles.row, {minHeight: compact ? small : tall}]}>
          <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
            testID="agent-dm-words" style={[styles.press, {paddingLeft: indent, paddingRight: end, opacity: ink},
              !compact && !!status && {paddingTop: space.sm}]}>
            <View style={styles.nameRow}>
              <Text numberOfLines={1} maxFontSizeMultiplier={tight ? HEAD_MAX_SCALE : BAR_CONTROL_MAX_SCALE} style={styles.name} testID="conversation-title">{title}</Text>
              {expandable ? <Image source={HOME_ICONS.down} style={[styles.arrow, open && styles.up]} /> : null}
            </View>
            {status ? <View style={unseen && styles.unseen}>
              {unseen && <View testID="agent-dm-ring" style={styles.ring} />}
              <Text numberOfLines={1} adjustsFontSizeToFit={!!target || unseen} maxFontSizeMultiplier={tight ? HEAD_MAX_SCALE : BAR_CONTROL_MAX_SCALE} testID="agent-dm-status"
                style={[styles.status, ask && styles.warn, mood === 'work' && styles.work, done && styles.ok, !ask && state?.kind === 'disconnected' && styles.danger]}>{status}</Text>
            </View> : null}
          </Animated.View>
          {inline ? <LiftedPressable accessibilityRole="button" accessibilityLabel={action} onPress={jump} testID="agent-dm-view"
            style={({pressed}) => [styles.action, {width: actionWidth}, pressed && styles.pressed]}>
            <Text numberOfLines={1} adjustsFontSizeToFit={estimateTextWidth(action, font.label, scale) + space.sm > actionWidth} minimumFontScale={0.8}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.actionText, !!away && styles.primary]}>{action}</Text>
          </LiftedPressable> : null}
        </View>
        {open ? <ScrollView keyboardShouldPersistTaps="handled" testID="agent-dm-work"
          style={{maxHeight: Math.max(TOUCH_TARGET * 2, height - keyboardHeight - insets.top - insets.bottom - top - tall - CONV.headHeight)}}
          contentContainerStyle={styles.details}>
          {record && !ahead ? <Steps run={record} latest={stage} current={!!busy && !ask && !done} /> :
            stage && !ahead ? <Trail stages={[stage]} current={!!busy && !ask} /> : null}
          <View style={styles.buttons}>
            {record ? <OutlineButton size="small" testID="agent-dm-record" onPress={() => { expand(false); onRecord(record); }}
              label={t('chat.agentDm.record')} /> : null}
            {target ? <JumpButton size="small" testID="agent-dm-jump" onPress={jump} label={action} /> : null}
            {canStop && stopRun && !target ? <StopTurnControl key={stopRun} runId={stopRun} agentName={title} runCount={turn?.runCount}
              wording={stopWords(t, !!ahead)} testIDPrefix={'turn-stop-' + peer.id}
              onOutcome={outcome => { expand(false); onOutcome(stopRun, outcome); }} /> : null}
          </View>
        </ScrollView> : null}
      </Animated.View>
      <Animated.View testID="conversation-title-face" pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        style={[styles.face, {left: (pill - CELL) / 2, top: top - SEAT, transform: [
          {translateX: move(0, (cell - pill) / 2 + 2)}, {translateY: move(0, base + small / 2 - (top - SEAT + CELL / 2))},
          {scale: move(1, cell / CELL)},
        ]}]}>
        {body ? <DmCometto mood={mood} live={!still} /> : <Avatar memberId={peer.id} directory={directory} size={TOUCH_TARGET} ground="muted" />}
      </Animated.View>
    </View>
  );
}

function Steps({run, latest, current}: {run: AgentRunProgress; latest?: string; current: boolean}) {
  const {workspaceId} = useSession();
  const t = useFormatMessage();
  const key = run.id.toLowerCase();
  const query = useGuardedCachedQuery({...runLedgerQueryOptions(workspaceId, key), refetchInterval: isOpenRunPhase(run.phase) ? RUN_LEDGER_POLL_MS : false});
  useRunLedgerFrames(key, query.refetch);
  const stages = ledgerRows(query.data?.events ?? [], t).filter(row => row.kind === 'stage' && row.text).map(row => row.text);
  if (latest && latest !== stages.at(-1)) stages.push(latest);
  return <Trail stages={stages.slice(-6)} current={current} />;
}

function Trail({stages, current}: {stages: string[]; current: boolean}) {
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  if (!stages.length) return null;
  return <>
    <Text style={styles.by}>{t('timeline.workSummary.agentReported')}</Text>
    {stages.map((stage, i) => <View key={i} style={styles.step}>
      <View style={[styles.dot, current && i === stages.length - 1 && styles.active]} />
      <Text style={styles.stepText}>{stage}</Text>
    </View>)}
  </>;
}

function stopWords(t: Format, queued: boolean): CancelWording {
  const action = t(queued ? 'timeline.delete.cancel' : 'timeline.requestCard.stop');
  const keep = t('timeline.requestCard.stopKeep');
  const confirm = queued ? [t('mobile.home.cancelAsk'), t('mobile.home.cancelDetail')].join(' ') : t('timeline.requestCard.stopConfirm');
  const other = t(queued ? 'mobile.home.cancelFailed' : 'timeline.requestCard.stopFailed');
  const forbidden = t(queued ? 'mobile.home.cancelForbidden' : 'timeline.requestCard.stopForbidden');
  return {
    action, commit: action, regionName: action, keep, dismissName: keep, armHint: confirm,
    armName: t(queued ? 'mobile.home.cancelAsk' : 'timeline.requestCard.stopAsk'),
    busy: t(queued ? 'mobile.home.cancelBusy' : 'timeline.requestCard.stopBusy'),
    announce: sentence => sentence, consequence: () => confirm,
    receipt: (result, name) => result.linkedWorkSessionIds.length && !result.workSessionsTerminated
      ? t('timeline.requestCard.stopReceiptLinked', {name, count: result.linkedWorkSessionIds.length})
      : queued ? t('mobile.home.didCancel') : t('timeline.requestCard.stopReceipt', {name}),
    failure: (format, error) => {
      const outcome = cancelFailureOutcomeWith(format, error, {forbidden, other, gone: other, tooMany: other, server: other, network: () => other});
      return outcome.kind === 'alreadyOver' ? {...outcome, sentence: t(queued ? 'mobile.home.cancelOver' : 'timeline.requestCard.stopOver')} : outcome;
    },
  };
}

const buildStyles = (color: Palette) => StyleSheet.create({
  hit: {position: 'absolute', left: 0, top: 0, minHeight: TOUCH_TARGET, zIndex: 1},
  pill: {borderRadius: ds2Radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: color.border, boxShadow: color.elevationRest},
  open: {borderRadius: space.xl, backgroundColor: color.surface},
  row: {flexDirection: 'row', alignItems: 'stretch'},
  press: {flex: 1, alignItems: 'center', justifyContent: 'center', paddingTop: space.xs},
  nameRow: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
  name: {fontSize: font.body, lineHeight: 18, color: color.text, fontWeight: '700', letterSpacing: CONV.titleTracking, flexShrink: 1},
  arrow: {width: ARROW, height: ARROW, tintColor: color.textMuted},
  up: {transform: [{rotate: '180deg'}]},
  unseen: {flexDirection: 'row', alignItems: 'center', gap: space.xs, borderRadius: ds2Radius.pill, backgroundColor: color.surfaceMuted, paddingHorizontal: space.sm, maxWidth: '100%'},
  ring: {width: 8, height: 8, borderWidth: 1, borderColor: color.textMuted, borderRadius: ds2Radius.pill},
  danger: {color: color.dangerText},
  status: {fontSize: font.label, lineHeight: 16, fontWeight: '600', color: color.textMuted, maxWidth: '100%'},
  face: {position: 'absolute', width: CELL, height: CELL, alignItems: 'center', justifyContent: 'center'},
  warn: {color: color.warn},
  ok: {color: color.ok},
  work: {color: color.agent},
  pressed: {opacity: PRESSED_OPACITY},
  action: {justifyContent: 'center', marginRight: space.xs, minHeight: TOUCH_TARGET},
  actionText: {fontWeight: '600', textAlign: 'center', fontSize: font.label, lineHeight: 16, paddingVertical: space.sm, color: color.text, backgroundColor: color.surfacePressed,
    overflow: 'hidden', borderRadius: ds2Radius.pill},
  details: {paddingHorizontal: space.sm, paddingTop: space.xs, paddingBottom: space.sm, gap: space.sm},
  buttons: {flexDirection: 'row', justifyContent: 'center', gap: space.sm, flexWrap: 'wrap'},
  primary: {backgroundColor: color.primary, color: color.onPrimary},
  step: {flexDirection: 'row', gap: space.sm, alignItems: 'center', paddingHorizontal: space.sm},
  dot: {width: space.sm, height: space.sm, borderRadius: space.xs, backgroundColor: color.border},
  active: {backgroundColor: color.agent},
  stepText: {flex: 1, fontSize: font.label, color: color.text},
  by: {fontSize: font.meta, color: color.agent, paddingHorizontal: space.sm},
});
