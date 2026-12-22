import {createContext, useContext, useEffect, useState, type MutableRefObject} from 'react';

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
} from '@momo/core/features/timeline/reactionMotion';
import type {ReactionChange, ReactionChip, ReactionMap} from '@momo/core/features/timeline/reactions';

import {REACTION_EMOJI_BUMP_MS, REACTION_LEAVE_MS} from '../../design/motion';
import {ReduceMotionRefContext} from './LandedTintFade';
import {RowViewabilityContext} from './rowViewability';

// =============================================================================
// 폰 반응 칩의 움직임 (#8030, 장면 R-1 ~ R-4) — 「언제 · 무엇이」 움직이는지만 여기 산다. 웹 짝은
// `clients/web/src/features/timeline/reactionChipMotion.ts` 이고 변화 읽기 · 자격 · 동시 상한은 같은 코어 함수다.
//
//   1. 장부(`ingestReactionChange`) — 반응 지도를 바꾸는 문. 실시간 프레임과 내 손의 누름만 「방금 일어난 변화」로 적는다. 처음
//      불러오기 · 다시 맞추기 · 되돌림은 적히지 않고, 서버가 되돌려 보낸 같은 변화는 「변화 없음」이라 적히지 않는다.
//   2. 허락(`decideReactionChipMotion`) — 동작 줄이기 · 1초가 지난 변화는 0. 실시간 도착은 화면에 없는 줄 · 손가락이 끈 스크롤
//      중에도 0이고, 한 화면에서 같은 때 3개까지다. 내 손은 셈 밖이다.
//   3. 훅(`useReactionChipsMotion`) — 줄이 그려지는 **그 렌더 안에서** 앞 칩과 지금 칩을 견준다. 효과로 미루면 사라지는 칩이 없는
//      줄이 한 번 놓였다가 다시 서서 줄 높이가 두 번 바뀐다. 줄이 새로 붙을 때는 장부 번호만 적으므로 0번이다.
//
// 가만히 있는 줄의 값은 상태 하나뿐이다: `Animated.Value` · 타이머 · 구독이 없다.
// =============================================================================

/** 목록이 손가락이 끈 스크롤 중인가. 목록이 없는 표면(측정 하네스 · 검색 미리보기)은 `null` 이다. */
export const ListScrollingRefContext = createContext<MutableRefObject<boolean> | null>(null);

// ---- 1. 장부 ------------------------------------------------------------------

export interface ReactionChipNote {
  seq: number;
  kind: ReactionChangeKind;
  source: ReactionChangeSource;
  occurredAtMs: number;
  countAfter: number;
  /** 이 변화가 이미 받은 자리. 대화와 스레드가 같은 변화를 그리거나 렌더가 다시 돌아도 자리를 둘 쓰지 않는다. */
  grant?: ReactionMotionGrant;
}

/** 기억하는 줄 수. 「방금」은 1초라 오래된 줄은 버려도 된다. */
const MAX_NOTES = 512;
const notes = new Map<string, ReactionChipNote>();
let lastSeq = 0;
let slots: readonly ReactionMotionSlot[] = [];
let playTokens = 0;

const NO_ACTOR: ReactionActorLookup = {myMemberId: undefined, isAgent: () => false};

const keyOf = (messageId: string, emoji: string) => `${messageId.toLowerCase()}\u0000${emoji}`;

/**
 * 반응 변화 하나를 지도에 넣는다. `occurredAtMs` 는 이 기기 시계로 그 변화가 일어난 때(실시간 프레임은 서버 시각에서 시계 차를
 * 뺀 값)다. 모르면 지금.
 */
export function ingestReactionChange(
  map: ReactionMap,
  change: ReactionChange,
  source: ReactionChangeSource,
  occurredAtMs: number = Date.now(),
): ReactionMap {
  const {next, read} = readReactionChange(map, change, NO_ACTOR);
  if (read.kind !== 'none' && (source === 'live' || source === 'mine')) {
    lastSeq += 1;
    const key = keyOf(read.messageId, read.emoji);
    notes.delete(key);
    notes.set(key, {seq: lastSeq, kind: read.kind, source, occurredAtMs, countAfter: read.countAfter});
    if (notes.size > MAX_NOTES) {
      const oldest = notes.keys().next().value;
      if (oldest !== undefined) notes.delete(oldest);
    }
  }
  return next;
}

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

export interface ReactionChipSurface {
  reducedMotion: boolean;
  /** 이 줄이 지금 화면에 걸쳐 있는가. */
  onScreen: boolean;
  /** 목록이 손가락이 끈 스크롤 중인가. */
  scrolling: boolean;
}

/** 움직여도 되는가. 누른 칩은 손 아래에 있으므로 화면 안 · 스크롤은 실시간 도착에만 묻는다. */
export function decideReactionChipMotion(
  note: ReactionChipNote,
  surface: ReactionChipSurface,
  nowMs: number,
): ReactionMotionGrant {
  if (surface.reducedMotion) return NO_REACTION_MOTION;
  if (!reactionMotionEligible({source: note.source, occurredAtMs: note.occurredAtMs, nowMs})) return NO_REACTION_MOTION;
  if (note.source === 'mine') return {play: true, order: null, delayMs: 0};
  if (!surface.onScreen || surface.scrolling) return NO_REACTION_MOTION;
  if (note.grant === undefined) {
    // 자리를 차지하는 길이는 반응 움직임 가운데 가장 긴 것(240ms)으로 센다.
    const claimed = claimReactionMotionSlot(slots, nowMs, REACTION_EMOJI_BUMP_MS);
    slots = claimed.slots;
    note.grant = claimed.grant;
  }
  return note.grant;
}

// ---- 3. 훅 --------------------------------------------------------------------

/** 칩 하나가 이번에 틀 움직임. `token` 이 바뀌면 앞의 움직임을 끊고 새로 튼다. */
export interface ReactionChipPlay {
  token: number;
  /** 이때가 지나 새로 붙은 칩(접었다 편 줄)은 이 움직임을 다시 틀지 않는다. */
  untilMs: number;
  delayMs: number;
  /** 새 칩: 튀어 나옴(내 손, R-1) 또는 조용히 뜸(실시간, R-4). */
  enter?: 'pop' | 'arrive';
  /** 숫자 한 칸(R-2 · R-3 · R-4). */
  roll?: {from: number; dir: 'up' | 'down'};
  /** 이모지 튐(R-2): 내 손으로 숫자를 올렸을 때만. */
  bump?: boolean;
}

/** 줄에 그려지는 것: 칩, 또는 자리를 잠깐 더 지키며 사라지는 칩(`leaving`). */
export interface ReactionChipEntry {
  chip: ReactionChip;
  play?: ReactionChipPlay;
  /** 사라지는 칩의 움직임 번호. 누르거나 읽을 수 없다. */
  leaving?: number;
}

interface Ghost {
  chip: ReactionChip;
  index: number;
  token: number;
}

interface MotionState {
  messageId: string;
  chips: readonly ReactionChip[];
  seq: number;
  plays: Readonly<Record<string, ReactionChipPlay>>;
  ghosts: readonly Ghost[];
}

const NO_PLAYS: MotionState['plays'] = {};
const NO_GHOSTS: readonly Ghost[] = [];
/** 네이티브 애니메이션은 한 프레임쯤 늦게 시작한다. 그만큼 더 두어 마지막 프레임이 잘리지 않게 한다. */
const LEAVE_SLACK_MS = 17;

function sameValues(a: readonly ReactionChip[], b: readonly ReactionChip[]): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((chip, i) => chip.emoji === b[i].emoji && chip.count === b[i].count && chip.mine === b[i].mine))
  );
}

function transitionKind(before: number, after: number): ReactionChangeKind {
  if (before === after) return 'none';
  if (before === 0) return 'chip-added';
  if (after === 0) return 'chip-removed';
  return after > before ? 'count-up' : 'count-down';
}

function advance(state: MotionState, chips: readonly ReactionChip[], surface: ReactionChipSurface): MotionState {
  const nowMs = Date.now();
  const before = new Map(state.chips.map((chip, index) => [chip.emoji, {chip, index}]));
  const after = new Map(chips.map(chip => [chip.emoji, chip]));
  const plays: Record<string, ReactionChipPlay> = {};
  // 다시 생긴 칩의 사라짐은 곧바로 걷는다.
  const ghosts = state.ghosts.filter(ghost => !after.has(ghost.chip.emoji));

  for (const emoji of new Set([...after.keys(), ...before.keys()])) {
    const was = before.get(emoji);
    const countBefore = was?.chip.count ?? 0;
    const countAfter = after.get(emoji)?.count ?? 0;
    const kind = transitionKind(countBefore, countAfter);
    if (kind === 'none') {
      // 이 칩은 그대로다: 아직 도는 움직임이 있으면 이어 간다.
      if (state.plays[emoji] !== undefined) plays[emoji] = state.plays[emoji];
      continue;
    }
    const note = reactionChipNoteSince(state.messageId, emoji, state.seq);
    if (note === null || note.kind !== kind || note.countAfter !== countAfter) continue;
    const grant = decideReactionChipMotion(note, surface, nowMs);
    if (!grant.play) continue;
    playTokens += 1;
    const token = playTokens;
    if (kind === 'chip-removed') {
      if (was !== undefined) ghosts.push({chip: was.chip, index: was.index, token});
      continue;
    }
    const byHand = note.source === 'mine';
    const base = {token, delayMs: grant.delayMs, untilMs: nowMs + grant.delayMs + REACTION_EMOJI_BUMP_MS};
    plays[emoji] =
      kind === 'chip-added'
        ? {...base, enter: byHand ? 'pop' : 'arrive'}
        : {...base, roll: {from: countBefore, dir: kind === 'count-up' ? 'up' : 'down'}, bump: kind === 'count-up' && byHand};
  }
  return {messageId: state.messageId, chips, seq: lastSeq, plays, ghosts: ghosts.length > 0 ? ghosts : NO_GHOSTS};
}

/** 줄 하나의 반응 칩. 사라지는 칩이 있는 동안은 그 칩도 제자리에 들어 있어서 줄 높이가 한 번만 바뀐다. */
export function useReactionChipsMotion(
  messageId: string,
  rowKey: string,
  chips: readonly ReactionChip[],
): readonly ReactionChipEntry[] {
  const reduceRef = useContext(ReduceMotionRefContext);
  const viewability = useContext(RowViewabilityContext);
  const scrollingRef = useContext(ListScrollingRefContext);
  const [state, setState] = useState<MotionState>(() => ({
    messageId,
    chips,
    seq: lastSeq,
    plays: NO_PLAYS,
    ghosts: NO_GHOSTS,
  }));

  if (state.messageId !== messageId) {
    setState({messageId, chips, seq: lastSeq, plays: NO_PLAYS, ghosts: NO_GHOSTS});
  } else if (!sameValues(state.chips, chips)) {
    setState(
      advance(state, chips, {
        reducedMotion: reduceRef?.current === true,
        onScreen: viewability === null || viewability.visible(rowKey),
        scrolling: scrollingRef?.current === true,
      }),
    );
  }

  const {ghosts} = state;
  useEffect(() => {
    if (ghosts.length === 0) return undefined;
    // 접힌 「+N」 뒤의 칩은 그려지지 않아 끝났다고 알리지 못한다. 그래서 걷는 때는 시계가 정한다.
    const timer = setTimeout(
      () => setState(s => ({...s, ghosts: s.ghosts.filter(ghost => !ghosts.includes(ghost))})),
      REACTION_LEAVE_MS + LEAVE_SLACK_MS,
    );
    return () => clearTimeout(timer);
  }, [ghosts]);

  const entries: ReactionChipEntry[] = chips.map(chip => ({chip, play: state.plays[chip.emoji]}));
  for (const ghost of [...ghosts].sort((a, b) => a.index - b.index)) {
    entries.splice(Math.min(ghost.index, entries.length), 0, {chip: ghost.chip, leaving: ghost.token});
  }
  return entries;
}
