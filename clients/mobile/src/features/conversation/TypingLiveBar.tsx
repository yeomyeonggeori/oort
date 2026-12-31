import {liveTypists, type TypingSignal} from '@momo/core/features/chat/typing';
import {memberNameParts, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type AgentRunProgress, type Message} from '@momo/core/lib/api';
import React, {useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef} from 'react';

import {TYPING_TEXT_MS} from '../../design/motion';
import {endedRunResult} from '../agents/endedRuns';
import {replyTo} from './agentDmState';
import {sweepTyping, useTypingNow, useTypingSnapshot, useTypistRule} from './typingSignals';

export type Writer = Pick<TypingSignal, 'memberId' | 'sentAtMs'> & {name: string};
const NONE: Writer[] = [];
export const Writers = React.createContext<readonly Writer[] | null>(null);

// 시계는 채널에 하나. 신호가 바뀔 때만 본류와 열린 스레드에 명부를 건넨다.
export function TypingLiveBar({channelId, myMemberId, directory, hidden, children}: {
  channelId: string;
  myMemberId: string;
  directory: Directory;
  hidden?: boolean;
  children: React.ReactNode;
}) {
  const nowMs = useTypingNow();
  useEffect(() => sweepTyping(nowMs), [nowMs]);
  const list = useTypingSnapshot();
  const isEligible = useTypistRule(directory);
  const writers = useMemo(() => {
    if (hidden || !list.length) return NONE;
    const ids = liveTypists(list, {channelId, myMemberId, isEligible, nowMs: Date.now()});
    const byId = new Map(list.filter(s => s.channelId.toLowerCase() === channelId.toLowerCase())
      .map(s => [s.memberId.toLowerCase(), s]));
    return ids.map(id => ({
      memberId: id.toLowerCase(), name: memberNameParts(directory, id, '').name,
      sentAtMs: byId.get(id.toLowerCase())!.sentAtMs,
    }));
  }, [channelId, myMemberId, isEligible, directory, list, hidden]);
  return <Writers.Provider value={hidden ? null : writers}>{children}</Writers.Provider>;
}

const HOLD = 420;
type DmWriter = {memberId: string; runId?: string};
type Seat = Writer & {key: string; atMs: number; until?: number; agent?: DmWriter; sinceSeq?: number};
type State = {
  room: string;
  seats: Seat[];
  // 글이 있는 동안에만 보존한다. 그 다음 글은 같은 사람이어도 새 열쇠다.
  landed: Map<string, string>;
  summaryKey?: string;
  answered?: DmWriter;
};
const NO_TAIL: TypingItem[] = [];
const EMPTY: State = {room: '', seats: [], landed: new Map()};

function reconcile(previous: State, room: string, messages: readonly Message[], writers: readonly Writer[], now: number, foldMs: number): State {
  const before = previous.room === room ? previous : EMPTY;
  if (!writers.length && !before.seats.length && !before.landed.size) return EMPTY;
  const landed = new Map<string, string>();
  const latest = new Map<string, number>();
  let summaryKey = before.summaryKey;
  const waiting = new Map(before.seats.map(seat => [seat.memberId, seat]));
  for (const message of messages) {
    const id = message.authorMemberId.toLowerCase();
    latest.set(id, Math.max(latest.get(id) ?? 0, message.createdAtMs));
    const key = before.landed.get(message.id);
    if (key) landed.set(message.id, key);
    const seat = waiting.get(id);
    if (seat && message.createdAtMs >= seat.atMs && !key) {
      landed.set(message.id, summaryKey ?? seat.key);
      summaryKey = undefined;
      waiting.delete(id);
    }
  }

  const seats: Seat[] = [];
  for (const writer of writers) {
    const {memberId: id, sentAtMs} = writer;
    // 늦게 도착한 신호는 이미 선 글 뒤에 두 번째 칸을 열지 않는다.
    if ((latest.get(id) ?? -Infinity) >= sentAtMs) continue;
    const seat = waiting.get(id);
    waiting.delete(id);
    seats.push({...writer, atMs: seat?.atMs ?? sentAtMs, key: seat?.key ?? `typing:${id}:${sentAtMs}`});
  }
  // message.new가 명부부터 비울 수도 있다. 그때도 이 칸에 곧바로 글을 채울 수 있다.
  for (const seat of waiting.values()) {
    const until = seat.until ?? now + HOLD;
    if (until + foldMs > now) seats.push({...seat, until});
  }
  // 멈춘 사람이 420ms 머무는 동안 다른 사람의 칸과 순서를 바꾸지 않는다.
  seats.sort((a, b) => a.atMs - b.atMs || (a.memberId < b.memberId ? -1 : 1));
  if (seats.length >= 3) {
    summaryKey ??= `typing:many:${seats.map(s => s.key).join('/')}`;
  } else summaryKey = undefined;
  return {room, seats, landed, summaryKey};
}

// An agent can send a card or a progress message before the answer. Match
// the final reply by run, even if the terminal frame arrives first.
function reconcileDm(previous: State, room: string, messages: readonly Message[], writer: DmWriter | null,
  runs: readonly AgentRunProgress[] | undefined, now: number, foldMs: number): State {
  const before = previous.room === room ? previous : EMPTY;
  const seat = before.seats[0];
  if (!seat && !writer && !before.landed.size) return EMPTY;
  const landed = new Map<string, string>();
  for (const message of messages) {
    const key = before.landed.get(message.id);
    if (key) landed.set(message.id, key);
  }
  const next: State = {room, seats: [], landed};
  const runId = seat?.agent?.runId;
  const record = runId ? runs?.find(run => uuidEq(run.id, runId)) : undefined;
  const resultId = record?.result?.messageId;
  const reply = runId
    ? replyTo(runId, seat.memberId, messages) ?? (resultId && messages.find(m =>
        uuidEq(m.id, resultId) && uuidEq(m.authorMemberId, seat.memberId) && m.state === 'sent')?.id)
    : seat && messages.find(m => m.seq > (seat.sinceSeq ?? 0) && uuidEq(m.authorMemberId, seat.memberId)
        && m.type === 'text' && m.state === 'sent')?.id;
  if (seat && reply) landed.set(reply, seat.key);
  if (writer) {
    // A new message can render before the active signal disappears.
    const same = (other?: DmWriter) => other && uuidEq(writer.memberId, other.memberId) && writer.runId === other.runId;
    const continuing = same(seat?.agent);
    const answered = continuing ? reply : writer.runId && replyTo(writer.runId, writer.memberId, messages);
    if (same(before.answered) || answered) next.answered = writer;
    else if (continuing) next.seats.push(seat);
    else next.seats.push({agent: writer, memberId: writer.memberId, name: '', sentAtMs: now, atMs: now,
      sinceSeq: messages.at(-1)?.seq, key: `typing:agent:${writer.runId ?? now}`});
  } else if (seat && !reply && (endedRunResult(runId) ?? record?.phase) === 'succeeded') {
    const until = seat.until ?? now + HOLD;
    if (until + foldMs > now) next.seats.push({...seat, until});
  }
  return next;
}

export type TypingItem = {kind: 'typing'; key: string; atMs: number; memberId: string; names: string[]; dotsOnly?: boolean; closing?: boolean};

/** 보이는 것이 같은 두 칸. 쓰는 동안 3초마다 오는 신호는 끝나는 때만 늦춘다. */
function sameItem(a: TypingItem, b: TypingItem) {
  return a.key === b.key && a.memberId === b.memberId && a.closing === b.closing && a.atMs === b.atMs
    && a.names.length === b.names.length && a.names.every((name, index) => name === b.names[index]);
}

export function useTypingTail(room: string, messages: readonly Message[], reduce: React.RefObject<boolean>,
  agent?: DmWriter | null, runs?: readonly AgentRunProgress[]) {
  const writers = useContext(Writers);
  const previous = useRef(EMPTY);
  const shown = useRef(NO_TAIL);
  const [tick, wake] = useReducer(n => n + 1, 0);
  const {state, tail, deadline} = useMemo(() => {
    void tick; // 신호가 끝나는 때에 시계가 깨우면 지금 시각으로 다시 셈한다.
    const now = Date.now();
    const foldMs = reduce.current ? 0 : TYPING_TEXT_MS;
    // 검색을 열어도 글이 물려받은 열쇠는 유지한다. 점만 머무름 없이 바로 걷는다.
    const before = previous.current;
    const next = writers === null
      ? reconcile({...before, seats: [], summaryKey: undefined}, room, messages, NONE, now, foldMs)
      : agent === undefined
        ? reconcile(before, room, messages, writers, now, foldMs)
        : reconcileDm(before, room, messages, agent, runs, now, foldMs);
    const {seats, summaryKey} = next;
    const closing = (seat: Seat) => seat.until !== undefined && seat.until <= now;
    const deadline = Math.min(...seats.map(s => (s.until ?? Infinity) + (closing(s) ? foldMs : 0)));
    const current: TypingItem[] = !seats.length ? NO_TAIL : summaryKey
      ? [{kind: 'typing', key: summaryKey, memberId: '', atMs: seats[0].atMs, names: seats.map(s => s.name), closing: seats.every(closing)}]
      : seats.map(s => ({kind: 'typing', key: s.key, memberId: s.memberId, atMs: s.atMs, names: [s.name], dotsOnly: !!s.agent, closing: closing(s)}));
    // 보이는 것이 그대로면 배열도 그대로 둔다: 목록이 신호마다 칸을 다시 그리지 않는다.
    const kept = shown.current;
    const tail = current.length === kept.length && current.every((item, index) => sameItem(item, kept[index])) ? kept : current;
    return {state: next, tail, deadline};
  }, [room, messages, writers, tick, reduce, agent, runs]);
  useLayoutEffect(() => { previous.current = state; shown.current = tail; }, [state, tail]);
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, tick]);
  return {tail, landed: state.landed};
}
