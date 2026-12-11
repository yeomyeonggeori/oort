import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  NO_REACTION_MOTION,
  claimReactionMotionSlot,
  reactionMotionEligible,
  readReactionChange,
  type ReactionActorLookup,
  type ReactionChangeKind,
  type ReactionChangeSource,
  type ReactionMotionGrant,
  type ReactionMotionSlot,
} from "@momo/core/features/timeline/reactionMotion";
import type { ReactionChange, ReactionChip, ReactionMap } from "@momo/core/features/timeline/reactions";
import { prefersReducedMotion } from "@/app/sidebarPane";
import { REACTION_MOTION, REACTION_RECENT_WINDOW_MS, REACTION_SPRING_WINDOW_MS } from "@/design/motion";
import { heldScrollerAround, listScrollingAround } from "./scrollHold";

// =============================================================================
// 반응 칩의 움직임 (#6847, 장면 R-1 ~ R-4) — 「언제 · 무엇이」 움직이는지만 여기 산다.
//
// 칩의 모양 · 여백 · 자리는 `ReactionChips.tsx` 가 진다. 이 파일은 그 배치를 모른다: 칩 줄 상자 하나(`rowRef`)와 이모지마다의
// 「이번에 틀 움직임」만 돌려준다. 값(길이 · 크기 · 가감속)은 `motion.css` 의 이름(`REACTION_MOTION`)에서만 오고, 여기에는 숫자가 없다.
//
// 세 덩이:
//   1. 장부(`ingestReactionChange`) — 반응 지도를 바꾸는 문. 코어 `readReactionChange` 로 변화를 읽고, 실시간 프레임과 내 손의 누름만
//      「방금 일어난 변화」로 적는다. 처음 불러오기 · 다시 맞추기 · 올려 읽기는 이 문을 지나지 않아 적히지 않는다. 같은 변화가 두 번
//      오면(내 누름 + 서버가 되돌려 보낸 같은 변화) 둘째는 지도가 이미 바뀌어 있어 「변화 없음」이라 적히지 않는다.
//   2. 허락(`decideReactionChipMotion`) — 그려지는 순간에 정한다: 동작 줄이기 · 1초가 지난 변화 · 화면 밖의 줄 · 스크롤 중인 목록은
//      0이고, 내 손이 아닌 변화는 한 화면에서 같은 때 3개까지(코어 `claimReactionMotionSlot`, 40ms 간격).
//   3. 훅(`useReactionChipsMotion`) — 칩 줄 하나가 앞 렌더와 지금의 칩을 견줘 바뀐 이모지를 찾고, 장부에 그 변화가 이 줄이 마지막으로
//      본 뒤에 적혀 있을 때만 움직인다. 그래서 대화를 열 때 · 줄이 다시 그려질 때(가상 목록이 줄을 다시 붙임)는 0번이고, 같은 글이 대화
//      목록과 스레드 패널에 함께 떠 있으면 두 곳이 같은 변화를 한 번씩 그린다.
//
// 에이전트의 👀 → ✅ 묶기(R-8, 코어 `offerReactionChange`)는 이 칸 밖이다: 지도를 바꾸는 문은 `ingestReactionChange` 하나라, 그
// 칸이 이 문 안에서 묶기를 들이면 된다.
// =============================================================================

/** 장부의 한 줄: 이 글 · 이 이모지에 방금 일어난 변화. */
export interface ReactionChipNote {
  seq: number;
  kind: ReactionChangeKind;
  source: ReactionChangeSource;
  occurredAtMs: number;
  countAfter: number;
}

/** 기억하는 줄 수. 「방금」은 1초라 오래된 줄은 버려도 된다. */
const MAX_NOTES = 512;
const notes = new Map<string, ReactionChipNote>();
let lastSeq = 0;
/** 한 화면(문서)에서 지금 움직이는 칩들의 자리. 대화 목록과 스레드 패널이 나눠 쓴다. */
let slots: readonly ReactionMotionSlot[] = [];

// 누가 했는지는 이 칸이 쓰지 않는다: 움직임의 모양은 출처(내 손 / 실시간)가 정한다. 코어의 읽기는 종류만 쓰려고 부른다.
const NO_ACTOR: ReactionActorLookup = { myMemberId: undefined, isAgent: () => false };

const keyOf = (messageId: string, emoji: string) => `${messageId.toLowerCase()}\u0000${emoji}`;

/**
 * 반응 변화 하나를 지도에 넣는다(지도를 바꾸는 유일한 문). 실시간(`live`)과 내 손(`mine`)에서 온 실제 변화만 장부에 적는다.
 * `occurredAtMs` 는 이 기기 시계의 그 변화가 일어난 때다(실시간 프레임은 서버 시각에서 시계 차를 뺀 값). 모르면 지금.
 */
export function ingestReactionChange(
  map: ReactionMap,
  change: ReactionChange,
  source: ReactionChangeSource,
  occurredAtMs: number = Date.now()
): ReactionMap {
  const { next, read } = readReactionChange(map, change, NO_ACTOR);
  if (read.kind !== "none" && (source === "live" || source === "mine")) {
    lastSeq += 1;
    const key = keyOf(read.messageId, read.emoji);
    notes.delete(key);
    notes.set(key, { seq: lastSeq, kind: read.kind, source, occurredAtMs, countAfter: read.countAfter });
    while (notes.size > MAX_NOTES) {
      const oldest = notes.keys().next().value;
      if (oldest === undefined) break;
      notes.delete(oldest);
    }
  }
  return next;
}

/** 장부의 마지막 번호. 칩 줄은 붙을 때 이 값을 적어 두고, 그 뒤의 줄만 움직임의 근거로 쓴다. */
export function currentReactionChipSeq(): number {
  return lastSeq;
}

/** 이 글 · 이 이모지의 변화가 `sinceSeq` 뒤에 적혔으면 그 줄. */
export function reactionChipNoteSince(messageId: string, emoji: string, sinceSeq: number): ReactionChipNote | null {
  const note = notes.get(keyOf(messageId, emoji));
  return note !== undefined && note.seq > sinceSeq ? note : null;
}

/** 시험 전용: 장부와 자리를 비운다. */
export function resetReactionChipMotionForTests(): void {
  notes.clear();
  lastSeq = 0;
  slots = [];
}

// ---- 2. 허락 ------------------------------------------------------------------

export interface ReactionChipMotionInput {
  note: ReactionChipNote;
  nowMs: number;
  reducedMotion: boolean;
  /** 칩 줄이 화면(목록 상자와 창)에 걸쳐 있는가. */
  onScreen: boolean;
  /** 칩 줄을 품은 목록이 스크롤되는 중인가. */
  scrolling: boolean;
}

/**
 * 움직여도 되는가(순수). 내 손이 한 변화는 동시 상한의 셈 밖이라 자리를 청하지 않는다. 목록 스크롤은 실시간 도착에만 묻는다 —
 * 누른 칩은 손 아래에 있고, 바로 앞의 내 누름이 줄을 키워 바닥 붙이기가 스크롤을 옮긴 직후에도 다음 누름은 움직여야 한다.
 * `slotMs` 는 움직임 하나가 자리를 차지하는 길이다.
 */
export function decideReactionChipMotion(
  input: ReactionChipMotionInput,
  current: readonly ReactionMotionSlot[],
  slotMs: number
): { grant: ReactionMotionGrant; slots: readonly ReactionMotionSlot[] } {
  const { note, nowMs } = input;
  if (input.reducedMotion || !input.onScreen) return { grant: NO_REACTION_MOTION, slots: current };
  if (!reactionMotionEligible({ source: note.source, occurredAtMs: note.occurredAtMs, nowMs })) {
    return { grant: NO_REACTION_MOTION, slots: current };
  }
  if (note.source === "mine") return { grant: { play: true, order: null, delayMs: 0 }, slots: current };
  if (input.scrolling) return { grant: NO_REACTION_MOTION, slots: current };
  return claimReactionMotionSlot(current, nowMs, slotMs);
}

/** `node` 가 창과(있으면) 그것을 품은 목록 상자 안에 한 픽셀이라도 걸쳐 있는가. */
function onScreen(node: Element | null): boolean {
  if (node === null || !node.isConnected) return false;
  const box = node.getBoundingClientRect();
  if (box.width === 0 && box.height === 0) return false;
  let top = 0;
  let left = 0;
  let bottom = window.innerHeight;
  let right = window.innerWidth;
  const scroller = heldScrollerAround(node);
  if (scroller !== null) {
    const frame = scroller.getBoundingClientRect();
    top = Math.max(top, frame.top);
    left = Math.max(left, frame.left);
    bottom = Math.min(bottom, frame.bottom);
    right = Math.min(right, frame.right);
  }
  return box.bottom > top && box.top < bottom && box.right > left && box.left < right;
}

/** 그려지는 순간의 허락: 화면을 읽어 `decideReactionChipMotion` 에 넘기고, 받은 자리를 문서의 자리 표에 적는다. */
function grantReactionChipMotion(note: ReactionChipNote, row: Element | null, nowMs: number): ReactionMotionGrant {
  const decided = decideReactionChipMotion(
    {
      note,
      nowMs,
      reducedMotion: prefersReducedMotion(),
      onScreen: onScreen(row),
      scrolling: listScrollingAround(row),
    },
    slots,
    // 자리를 차지하는 길이: 반응 움직임 가운데 가장 긴 창(스프링 240ms)으로 넉넉히 센다. 새 숫자가 아니라 값 칸의 이름이다.
    REACTION_SPRING_WINDOW_MS
  );
  slots = decided.slots;
  return decided.grant;
}

// ---- 3. 훅 --------------------------------------------------------------------

/** 칩 하나가 이번에 틀 움직임. `token` 이 바뀌면 앞의 움직임을 끊고 새로 튼다. */
export interface ReactionChipPlay {
  token: number;
  /** 새 칩: 튀어 나옴(내 손, R-1) 또는 조용히 뜸(실시간, R-4)의 이름과 늦춤(동시 상한의 차례). */
  enter?: { className: string; delayMs: number };
  /** 숫자 한 칸(R-2 · R-3 · R-4): 앞 숫자와 방향. */
  roll?: { from: number; dir: "up" | "down" };
  /** 이모지 튐(R-2, 내 손으로 숫자를 올렸을 때만). */
  bump?: boolean;
}

/** 사라지는 칩(R-3): 자리를 120ms 더 지키며 줄어들고 옅어지는 그림자. 칩 줄은 끝난 뒤 자리를 닫는다. */
export interface ReactionChipGhost {
  chip: ReactionChip;
  /** 사라지기 전의 차례. 그림자는 그 자리에 선다. */
  index: number;
  /** 0이면 아직 허락을 묻는 중(그리기 전 한 번만 서고, 허락이 없으면 칠하기 전에 걷힌다). */
  token: number;
}

export type ReactionChipsEntry =
  | { type: "chip"; chip: ReactionChip }
  | { type: "ghost"; ghost: ReactionChipGhost };

interface MotionState {
  plays: Record<string, ReactionChipPlay>;
  ghosts: ReactionChipGhost[];
  /** 첫 칩과 함께 「+」 단추가 옅게 따라 뜬다(R-1). */
  plusEnter: boolean;
  /** 허락을 묻던 그림자를 걷을 때 다시 그리게 하는 값. */
  rev: number;
}

const EMPTY_STATE: MotionState = { plays: {}, ghosts: [], plusEnter: false, rev: 0 };

interface Seen {
  chip: ReactionChip;
  index: number;
}

let playTokens = 0;

function transitionKind(before: number, after: number): ReactionChangeKind {
  if (before === after) return "none";
  if (before === 0) return "chip-added";
  if (after === 0) return "chip-removed";
  return after > before ? "count-up" : "count-down";
}

function withGhosts(chips: readonly ReactionChip[], ghosts: readonly ReactionChipGhost[]): ReactionChipsEntry[] {
  const entries: ReactionChipsEntry[] = chips.map((chip) => ({ type: "chip", chip }));
  for (const ghost of [...ghosts].sort((a, b) => a.index - b.index)) {
    entries.splice(Math.min(ghost.index, entries.length), 0, { type: "ghost", ghost });
  }
  return entries;
}

/**
 * 칩 줄 하나의 움직임. `messageId` 가 없으면(갤러리 · 미리 보기) 아무것도 움직이지 않는다.
 *
 * 판정은 그리기 직전(`useLayoutEffect`)에 한다: 앞 렌더의 칩과 지금의 칩을 견줘 바뀐 이모지마다 장부의 줄을 찾고, 그 줄의 종류와
 * 지금의 숫자가 맞을 때만 허락을 묻는다. 허락 뒤 다시 그리기는 칠하기 전이라 첫 프레임부터 출발 상태다.
 */
export function useReactionChipsMotion(messageId: string | undefined, chips: readonly ReactionChip[]) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<MotionState>(EMPTY_STATE);
  // 붙을 때의 칩과 장부 번호: 붙기 전에 일어난 변화는 이 줄의 몫이 아니다(대화를 열 때 · 줄을 다시 붙일 때 0번).
  const seenRef = useRef<Seen[]>(chips.map((chip, index) => ({ chip, index })));
  const seenSeqRef = useRef(currentReactionChipSeq());
  const timersRef = useRef(new Set<number>());

  // 사라진 칩에 방금 적힌 「칩 사라짐」이 있으면, 허락을 묻는 동안 그 칩을 그림자로 한 번 더 그린다. 그러지 않으면 마지막 칩이
  // 사라질 때 칩 줄 상자가 이 렌더에서 없어져 화면 안인지 잴 곳이 없다. 허락이 없으면 칠하기 전에 걷힌다.
  const asking: ReactionChipGhost[] = [];
  if (messageId !== undefined && !prefersReducedMotion()) {
    for (const seen of seenRef.current) {
      if (chips.some((chip) => chip.emoji === seen.chip.emoji)) continue;
      if (state.ghosts.some((ghost) => ghost.chip.emoji === seen.chip.emoji)) continue;
      const note = reactionChipNoteSince(messageId, seen.chip.emoji, seenSeqRef.current);
      if (note?.kind === "chip-removed") asking.push({ chip: seen.chip, index: seen.index, token: 0 });
    }
  }
  const ghosts = state.ghosts.filter((ghost) => !chips.some((chip) => chip.emoji === ghost.chip.emoji));
  const entries = withGhosts(chips, [...ghosts, ...asking]);

  const later = useCallback((run: () => void) => {
    const timer = window.setTimeout(() => {
      timersRef.current.delete(timer);
      run();
    }, REACTION_RECENT_WINDOW_MS);
    timersRef.current.add(timer);
  }, []);
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const endPlay = useCallback((emoji: string, token: number) => {
    setState((s) => {
      if (s.plays[emoji]?.token !== token) return s;
      const plays = { ...s.plays };
      delete plays[emoji];
      return { ...s, plays };
    });
  }, []);
  const endGhost = useCallback((token: number) => {
    setState((s) => (s.ghosts.some((ghost) => ghost.token === token) ? { ...s, ghosts: s.ghosts.filter((ghost) => ghost.token !== token) } : s));
  }, []);
  const endPlus = useCallback(() => setState((s) => (s.plusEnter ? { ...s, plusEnter: false } : s)), []);

  useLayoutEffect(() => {
    const before = seenRef.current;
    const since = seenSeqRef.current;
    seenRef.current = chips.map((chip, index) => ({ chip, index }));
    seenSeqRef.current = currentReactionChipSeq();
    if (messageId === undefined || since === seenSeqRef.current) return;

    const beforeOf = new Map(before.map((seen) => [seen.chip.emoji, seen]));
    const nowOf = new Map(chips.map((chip) => [chip.emoji, chip]));
    const emojis = [...chips.map((chip) => chip.emoji), ...before.map((seen) => seen.chip.emoji).filter((emoji) => !nowOf.has(emoji))];
    const row = rowRef.current;
    const nowMs = Date.now();
    const plays: Record<string, ReactionChipPlay> = {};
    const newGhosts: ReactionChipGhost[] = [];
    let plusEnter = false;
    let askedGhost = false;

    for (const emoji of emojis) {
      const was = beforeOf.get(emoji);
      const countBefore = was?.chip.count ?? 0;
      const countAfter = nowOf.get(emoji)?.count ?? 0;
      const kind = transitionKind(countBefore, countAfter);
      if (kind === "none") continue;
      const note = reactionChipNoteSince(messageId, emoji, since);
      if (note === null || note.kind !== kind || note.countAfter !== countAfter) continue;
      if (kind === "chip-removed") askedGhost = true;
      const grant = grantReactionChipMotion(note, row, nowMs);
      if (!grant.play) continue;
      playTokens += 1;
      const token = playTokens;
      const byHand = note.source === "mine";
      if (kind === "chip-added") {
        plays[emoji] = { token, enter: { className: byHand ? REACTION_MOTION.pop : REACTION_MOTION.arrive, delayMs: grant.delayMs } };
        if (before.length === 0) plusEnter = true;
      } else if (kind === "count-up") {
        plays[emoji] = { token, roll: { from: countBefore, dir: "up" }, bump: byHand };
      } else if (kind === "count-down") {
        plays[emoji] = { token, roll: { from: countBefore, dir: "down" } };
      } else if (was !== undefined) {
        newGhosts.push({ chip: was.chip, index: was.index, token });
      }
    }

    const playEmojis = Object.keys(plays);
    if (playEmojis.length === 0 && newGhosts.length === 0 && !askedGhost) return;
    setState((s) => {
      const kept: Record<string, ReactionChipPlay> = {};
      // 사라진 칩의 움직임은 버리고, 새로 튼 칩은 앞의 움직임을 끊는다(바꿔 끼움).
      for (const [emoji, play] of Object.entries(s.plays)) if (nowOf.has(emoji)) kept[emoji] = play;
      return {
        plays: { ...kept, ...plays },
        // 다시 생긴 칩의 그림자는 곧바로 걷는다(달았다 떼었다 다시 닮 — 앞의 움직임을 끊는다).
        ghosts: [...s.ghosts.filter((ghost) => !nowOf.has(ghost.chip.emoji)), ...newGhosts],
        plusEnter: plusEnter || (s.plusEnter && nowOf.size > 0),
        rev: s.rev + 1,
      };
    });
    // `animationend` 가 오지 않는 자리(칠해지지 않는 줄)에서도 남지 않게: 「방금」의 창이 지나면 걷는다.
    for (const emoji of playEmojis) {
      const token = plays[emoji].token;
      later(() => endPlay(emoji, token));
    }
    for (const ghost of newGhosts) later(() => endGhost(ghost.token));
  }, [chips, messageId, later, endPlay, endGhost]);

  return {
    rowRef,
    entries,
    playOf: (emoji: string): ReactionChipPlay | undefined => state.plays[emoji],
    plusEnter: state.plusEnter,
    endPlay,
    endGhost,
    endPlus,
  };
}

/** 이 요소에 붙은 움직임이 모두 끝났는가(`animationend` 가 여럿인 이름 — 튀어 나옴은 크기와 불투명도 둘이다). */
export function animationsSettled(element: Element): boolean {
  return typeof element.getAnimations !== "function" || element.getAnimations().length === 0;
}
