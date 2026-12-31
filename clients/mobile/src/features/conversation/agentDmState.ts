import {railSaid, type RailAgent} from '@momo/core/features/agents/activityRail';
import {turnsAheadWord} from '@momo/core/features/agents/runPhase';
import {turnStaleSentence} from '@momo/core/features/agents/turnCopy';
import type {ChannelAsk} from '@momo/core/features/approvals/channelAsks';
import {agentCardModel} from '@momo/core/features/timeline/agentCardModel';
import {teamAiReplyRunId} from '@momo/core/features/timeline/teamAiReply';
import {turnRecordRunId} from '@momo/core/features/timeline/cascadeModel';
import type {MessageService} from '@momo/core/i18n/types';
import {uuidEq, type AgentRunProgress, type Message} from '@momo/core/lib/api';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {endedRunResult, useEndedRuns} from '../agents/endedRuns';
import {dmReading, type DmSight} from './agentDmSight';

export function cardMessage(ask: ChannelAsk, messages: readonly Message[]) {
  return ask.messageId ?? messages.find(message => {
    if (message.type !== 'approval_request' || message.state === 'deleted') return false;
    const card = agentCardModel(message);
    return card?.kind === 'approval' && uuidEq(card.approvalId ?? undefined, ask.approvalId);
  })?.id;
}

// A short reply can arrive without a progress record. Never pair by timestamp.
export function replyTo(runId: string, peerId: string, messages: readonly Message[]) {
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i]!;
    if (message.state !== 'sent' || !uuidEq(message.authorMemberId, peerId)) continue;
    const source = turnRecordRunId(message, 'agent') ?? teamAiReplyRunId(message, 'agent');
    if (typeof source === 'string' && uuidEq(source, runId)) return message.id;
  }
}

export function useDmFinish(active: string | undefined, live: boolean, peerId: string, runs: readonly AgentRunProgress[], messages: readonly Message[]) {
  const last = useRef<string | undefined>(undefined);
  const [done, finish] = useState<string>();
  const ended = useEndedRuns();
  const id = active ?? last.current ?? done;
  const record = id ? runs.find(run => uuidEq(run.id, id) && uuidEq(run.agentMemberId, peerId)) : undefined;
  const reply = !active && id ? record?.result?.messageId ?? replyTo(id, peerId, messages) : undefined;
  useEffect(() => {
    if (!live || active) {
      last.current = live ? active : undefined;
      finish(undefined);
    } else if (last.current) {
      const result = endedRunResult(last.current) ?? record?.phase;
      if (result === 'succeeded' || (reply && result !== 'failed' && result !== 'cancelled' && result !== 'timed_out')) {
        finish(last.current);
        last.current = undefined;
      }
    }
  }, [active, live, ended, record, reply]);
  return {done: live && !active ? done : undefined, reply, record, finish};
}

export function useDmView(sight: DmSight, cards: readonly string[], reply: string | undefined, done: string | undefined,
  finish: (value: undefined) => void, keyboard: boolean, covered: boolean) {
  const [open, expand] = useState(false);
  const [view, set] = useState({compact: false, far: false, bottom: true, away: undefined as string | undefined, replyAway: false});
  const last = useRef(view);
  useLayoutEffect(() => sight.watch(({distance, visible}, readingUp) => {
    const was = last.current;
    const compact = dmReading(was.compact, distance, readingUp);
    const far = distance > 96;
    const bottom = distance < 4;
    const away = cards.find(id => !visible(id));
    const replyAway = !!reply && !visible(reply);
    if (was.compact === compact && was.far === far && was.bottom === bottom && was.away === away && was.replyAway === replyAway) return;
    last.current = {compact, far, bottom, away, replyAway};
    set(last.current);
  }, () => expand(false)), [sight, cards, reply]);
  useEffect(() => { expand(false); }, [keyboard, covered]);

  // After the first 3.4s, wait for the reader to come back or close the history.
  const [due, defer] = useState<'open' | 'far'>();
  const held = useRef({open, far: view.far});
  held.current = {open, far: view.far};
  useEffect(() => {
    defer(undefined);
    if (!done) return undefined;
    const timer = setTimeout(() => {
      if (held.current.open) defer('open');
      else if (held.current.far) defer('far');
      else finish(undefined);
    }, 3400);
    return () => clearTimeout(timer);
  }, [done, finish]);
  useEffect(() => {
    if (!done || !due || open) return undefined;
    if (view.far) {
      defer('far');
      return undefined;
    }
    if (due === 'far' && !view.bottom) return undefined;
    const timer = setTimeout(() => finish(undefined), due === 'far' ? 1300 : 900);
    return () => clearTimeout(timer);
  }, [done, due, finish, open, view.far, view.bottom]);
  return {...view, compact: keyboard || view.compact, open, expand};
}

export function dmWord(t: MessageService['formatMessage'], lead: RailAgent | undefined, live: boolean, asking: boolean,
  away: boolean, done: boolean, quiet: boolean) {
  if (!live && (lead || asking)) return turnStaleSentence(t);
  if (asking) return away ? t('timeline.agentCard.approvalNeeded') : '';
  if (quiet) return t('timeline.workLog.quiet');
  if (lead?.phase === 'received') return turnsAheadWord(lead.server, t) ?? t('chat.agentDm.received');
  if (lead && !lead.needsHuman) return railSaid(lead);
  return done ? t('chat.agentDm.done') : '';
}
