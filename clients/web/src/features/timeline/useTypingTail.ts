import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { startsAuthorGroup, type GroupingRow } from "@momo/core/features/timeline/model";
import type { TypingSignal } from "@momo/core/features/chat/typing";
import { uuidEq, type Message } from "@momo/core/lib/api";
import { useHidden } from "@/features/moderation/hiddenContext";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useLiveTyping } from "@/features/chat/typingStore";

const HOLD_MS = 420;
const FOLD_MS = 150; // motion.css의 --motion-modal-close와 같은 시간
type Seat = { id: string; name: string; key: string; at: number; until?: number };
type State = { room: string; seats: Seat[]; landed: Map<string, string>; summary?: string; generation: number };
const EMPTY: State = { room: "", seats: [], landed: new Map(), generation: 0 };

export type TypingItem = {
  kind: "typing";
  key: string;
  authorMemberId: string;
  createdAtMs: number;
  startsGroup: boolean;
  names: string[];
  closing: boolean;
};

// 가상 목록의 열쇠만 넘긴다. 읽음·복구·메아리와 글 자체의 식별자는 그대로 둔다.
export function useTypingTail(
  channel: string | null, viewer: string | undefined, directory: Directory,
  messages: readonly Message[], previous: GroupingRow | undefined, room = channel
) {
  // 차단한 사람의 「입력 중」은 어느 방에서도 그리지 않는다(ADR-0241 D6). 막힌 1:1을 열어 두었을 때도 같아서 방의 값이 아니라 목록을 본다.
  const { blocks } = useHidden();
  const isEligible = useCallback(
    (id: string) => memberFor(directory, id)?.kind === "human" && !blocks.some((block) => uuidEq(block.memberId, id)),
    [directory, blocks]
  );
  const signals = useLiveTyping({
    channelId: viewer ? channel : null,
    myMemberId: viewer ?? "",
    isEligible,
  });
  const committed = useRef(EMPTY);
  const foldMs = usePrefersReducedMotion() ? 0 : FOLD_MS;
  const [tick, wake] = useReducer(n => n + 1, 0);
  const result = useMemo(() => {
    // 멈춘 사람의 자리를 접는 시각에도 다시 계산한다.
    void tick;
    return reconcile(committed.current, room, channel !== null && !!viewer, messages, previous, signals, directory, foldMs);
  }, [tick, room, channel, viewer, messages, previous, signals, directory, foldMs]);
  const { state, deadline } = result;
  useLayoutEffect(() => {
    committed.current = state;
  }, [state]);
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = window.setTimeout(wake, Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline, tick]);

  return result;
}

function reconcile(
  committed: State, room: string | null, enabled: boolean, messages: readonly Message[],
  previous: GroupingRow | undefined, signals: TypingSignal[], directory: Directory, foldMs: number
) {
  const before = committed.room === room ? committed : EMPTY;
  const now = Date.now();
  const waiting = new Map(before.seats.map(seat => [seat.id, seat]));
  const landed = new Map<string, string>();
  const latest = new Map<string, number>();
  let summary = before.summary;

  if (signals.length || waiting.size || before.landed.size) {
    for (const message of messages) {
      const id = message.authorMemberId.toLowerCase();
      latest.set(id, Math.max(latest.get(id) ?? -Infinity, message.createdAtMs));
      const key = before.landed.get(message.id);
      const seat = waiting.get(id);
      if (key) landed.set(message.id, key);
      else if (seat && message.createdAtMs >= seat.at) {
        landed.set(message.id, summary ?? seat.key);
        summary = undefined;
        waiting.delete(id);
      }
    }
  }

  const seats: Seat[] = [];
  for (const signal of signals) {
    const id = signal.memberId.toLowerCase();
    const name = memberFor(directory, id)?.displayName;
    if (!name || signal.sentAtMs <= (latest.get(id) ?? -Infinity)) continue;
    const seat = waiting.get(id);
    waiting.delete(id);
    const at = seat?.at ?? signal.sentAtMs;
    seats.push({ id, name, at, key: seat?.key ?? `typing:${id}:${at}` });
  }
  // 명부가 먼저 비고 글이 다음 렌더에 오는 사이에도 같은 칸을 쓴다.
  let deadline = Infinity;
  for (const seat of waiting.values()) {
    const until = seat.until ?? now + HOLD_MS;
    if (!enabled || until + foldMs <= now) continue;
    seats.push({ ...seat, until });
    deadline = Math.min(deadline, until > now ? until : until + foldMs);
  }
  seats.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  // 네 번째가 합류했다 먼저 보내면 남은 세 사람은 직전과 같다. 그 글에 넘긴 열쇠를 다시 쓰지 않는다.
  let generation = before.generation;
  if (seats.length < 3) summary = undefined;
  else if (!summary) summary = `typing:many:${room}:${++generation}`;
  const names = seats.map(s => s.name);
  const closing = (seat: Seat) => seat.until !== undefined && seat.until <= now;
  const tail: TypingItem[] = (summary ? seats.slice(0, 1) : seats).map((seat, index) => {
    const author = { authorMemberId: summary ? "" : seat.id, createdAtMs: seat.at };
    return {
      kind: "typing", key: summary ?? seat.key, ...author,
      names: summary ? names : [seat.name],
      closing: summary ? seats.every(closing) : closing(seat),
      startsGroup: !!summary || index > 0 || startsAuthorGroup(previous, author),
    };
  });
  return { tail, seats, names, landed, deadline, state: { room: room ?? "", seats, landed, summary, generation } };
}
