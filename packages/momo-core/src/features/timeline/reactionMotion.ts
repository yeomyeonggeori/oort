import type { ReactionSnapshotWire } from "../../lib/api";
import { resyncReactionMap } from "./reconnectResync";
import {
  applyReactionDelta,
  type ReactionChange,
  type ReactionMap,
} from "./reactions";

// =============================================================================
// 반응 변화 읽기 (#6736) — 무엇이 바뀌었나 · 누가 했나 · 지금 움직여도 되나.
//
// `reactions.ts`는 반응의 **지금 상태**만 안다. 칩이 움직이려면 화면이 「방금 무슨 일이
// 일어났는지」를 알아야 하는데, 그 판정을 웹과 폰이 따로 적으면 둘이 갈라진다. 그래서 이
// 파일이 한 벌만 둔다. 순수 함수뿐이다: 시계 · 타이머 · 화면을 모른다. 지금 시각은 인자로
// 받고, 미뤄 둔 변화를 언제 다시 불러야 하는지는 `nextDueAtMs`로 돌려준다 — 타이머는
// 화면이 건다.
//
// 네 덩이:
//   1. 변화 읽기(`readReactionChange`) — 앞 상태 + 변화 하나 → 종류 다섯 × 누가 셋.
//      같은 변화를 두 번 넣으면 둘째는 앞 상태가 이미 바뀌어 있어서 저절로 「변화 없음」이다
//      (내 누름 + 서버가 되돌려 보낸 같은 변화 = 움직임 1번).
//   2. 움직임 자격(`reactionMotionEligible`) — 실시간으로 온 변화와 내 누름만, 1초 안의 것만.
//   3. 동시 상한(`claimReactionMotionSlot`) — 한 화면에서 같은 때 3개까지, 40ms 간격.
//      내 누름은 셈 밖이고 늘 움직인다.
//   4. 에이전트 상태 바꿈 묶기(`offerReactionChange` · `releaseDueReactionChanges`) —
//      같은 글 · 같은 에이전트의 👀 뗌과 ✅ 닮이 창 안에 오면 「바꿈」 하나.
//
// 이 파일은 와이어 · 저장 꼴을 바꾸지 않는다. 지도에 쓰는 것은 여전히 `applyReactionDelta`
// 하나이고, 묶기는 그것을 **언제** 부르는지만 늦춘다.
// =============================================================================

/** 서버가 에이전트 이름으로 다는 상태 반응: 일을 가져간 동안의 눈. 서버 값과 같은 글자다(변이 선택자 없음). */
export const AGENT_STATUS_EYE = "\u{1F440}";
/** 서버가 에이전트 이름으로 다는 상태 반응: 실행이 성공으로 끝남. */
export const AGENT_STATUS_CHECK = "\u{2705}";

/** 일어난 지 이만큼이 지난 변화는 움직이지 않는다(끝 상태만 맞는다). */
export const REACTION_MOTION_MAX_AGE_MS = 1000;
/** 한 화면에서 같은 때 움직이는 칩의 수. 내 누름은 이 셈에 들어가지 않는다. */
export const REACTION_MOTION_MAX_CONCURRENT = 3;
/** 같은 때 움직이는 칩 사이의 시작 간격. 차례 n은 n × 이 값만큼 늦게 시작한다. */
export const REACTION_MOTION_STAGGER_MS = 40;
/**
 * 에이전트의 👀 뗌과 ✅ 닮을 「바꿈」 하나로 묶는 창.
 *
 * 묶으려면 에이전트의 👀 뗌을 이만큼 미뤄 지도에 적어야 한다 — 바로 적으면 칩이 한 번
 * 사라졌다 생겨 줄 높이가 두 번 바뀐다. 그래서 **에이전트의 👀가 빠지는 것은 늘 이만큼
 * 늦다**(실패로 끝날 때도). 사람의 반응과 내 누름은 미루지 않는다(0ms).
 *
 * 처음 값이다. 서버는 실행이 성공으로 끝나는 트랜잭션 하나에서 👀 뗌을 먼저, ✅ 닮을 바로 뒤에
 * 적는다(종결 처리). 실패 · 시간 초과 · 취소는 👀 뗌만 있고, 승인 만료 · 버려진 임대로 끝난 실행의
 * 👀는 뒤따르는 정리가 따로 뗀다(이때도 ✅는 없다). 같은 글에서 같은 에이전트의 다른 실행이 아직
 * 일하는 중이면 👀는 남고 ✅만 온다 — 그 ✅는 짝을 기다리다 창 끝에 혼자 선다. 화면에 두 프레임이
 * 얼마나 붙어 오는지는 재지 않았다. 실측으로 고치는 것은 이 한 줄이다.
 */
export const AGENT_STATUS_SWAP_WINDOW_MS = 80;

// ---- 1. 변화 읽기 -----------------------------------------------------------

/**
 * 변화의 종류.
 * - `chip-added`: 새 칩(그 이모지의 첫 사람)
 * - `count-up`: 숫자 오름(이미 있는 칩에 한 사람 더)
 * - `count-down`: 숫자 내림(칩은 남음)
 * - `chip-removed`: 칩 사라짐(마지막 사람이 뗌)
 * - `none`: 변화 없음(이미 단 것을 또 닮 · 없는 것을 뗌 — 되돌아온 같은 변화가 여기다)
 */
export type ReactionChangeKind =
  | "chip-added"
  | "count-up"
  | "count-down"
  | "chip-removed"
  | "none";

/** 누가 했나. 다른 기기에서 온 내 반응도 `me`다 — 「내 손」(출처 `mine`)과는 다르다. */
export type ReactionActor = "me" | "other" | "agent";

/** 누가 했는지 가르는 데 필요한 것. 화면이 이미 아는 사실을 받는다. */
export interface ReactionActorLookup {
  myMemberId: string | undefined;
  /** 소문자로 접힌 멤버 id를 받는다. `member.kind === "agent"`인지. */
  isAgent: (memberId: string) => boolean;
}

/** 변화 하나를 읽은 것. id는 모두 소문자로 접혀 있다. */
export interface ReactionChangeRead {
  kind: ReactionChangeKind;
  actor: ReactionActor;
  messageId: string;
  memberId: string;
  emoji: string;
  countBefore: number;
  countAfter: number;
}

function fold(id: string): string {
  return id.toLowerCase();
}

function actorOf(memberId: string, who: ReactionActorLookup): ReactionActor {
  if (who.myMemberId !== undefined && fold(who.myMemberId) === memberId) {
    return "me";
  }
  return who.isAgent(memberId) ? "agent" : "other";
}

/**
 * 앞 상태에 변화 하나를 넣고, 무엇이 바뀌었는지와 새 상태를 함께 돌려준다.
 *
 * 새 상태를 같이 돌려주는 까닭: 읽기와 적용이 늘 같은 앞 상태를 보게 하려고. 적용한 뒤에
 * 읽으면 모든 변화가 「변화 없음」이 된다. `next`는 `applyReactionDelta`의 결과 그대로라,
 * 변화가 없으면 같은 참조다.
 */
export function readReactionChange(
  before: ReactionMap,
  change: ReactionChange,
  who: ReactionActorLookup
): { next: ReactionMap; read: ReactionChangeRead } {
  const messageId = fold(change.messageId);
  const memberId = fold(change.memberId);
  const current = before[messageId]?.[change.emoji] ?? [];
  const present = current.includes(memberId);
  const countBefore = current.length;

  let kind: ReactionChangeKind;
  let countAfter = countBefore;
  if (change.action === "added") {
    if (present) kind = "none";
    else {
      countAfter = countBefore + 1;
      kind = countBefore === 0 ? "chip-added" : "count-up";
    }
  } else if (!present) {
    kind = "none";
  } else {
    countAfter = countBefore - 1;
    kind = countAfter === 0 ? "chip-removed" : "count-down";
  }

  return {
    next: applyReactionDelta(before, change),
    read: {
      kind,
      actor: actorOf(memberId, who),
      messageId,
      memberId,
      emoji: change.emoji,
      countBefore,
      countAfter,
    },
  };
}

// ---- 2. 움직임 자격 ---------------------------------------------------------

/**
 * 변화가 어디서 왔나.
 * - `live`: 실시간 프레임
 * - `mine`: 이 화면에서 내 손으로 누름(낙관 적용)
 * - `initial`: 처음 불러오기
 * - `resync`: 다시 맞추기(재연결 · 다시 읽기)
 * - `backfill`: 올려 읽으며 불러오기
 */
export type ReactionChangeSource =
  | "live"
  | "mine"
  | "initial"
  | "resync"
  | "backfill";

export interface ReactionMotionEligibilityInput {
  source: ReactionChangeSource;
  /** 변화가 일어난 때. `nowMs`와 같은 시계로. 모르면 지금으로 본다. */
  occurredAtMs?: number;
  nowMs: number;
}

/**
 * 움직임 자격. 실시간으로 온 변화와 내 누름만 자격이 있고, 일어난 지
 * `REACTION_MOTION_MAX_AGE_MS`가 지난 변화는 자격이 없다. 불러오기 · 다시 맞추기로
 * 생긴 차이는 자격이 없다 — 없으면 대화를 열 때마다 칩이 튄다.
 */
export function reactionMotionEligible(
  input: ReactionMotionEligibilityInput
): boolean {
  if (input.source !== "live" && input.source !== "mine") return false;
  const occurredAtMs = input.occurredAtMs ?? input.nowMs;
  return input.nowMs - occurredAtMs <= REACTION_MOTION_MAX_AGE_MS;
}

// ---- 3. 동시 상한 -----------------------------------------------------------

/** 한 화면에서 지금 움직이는 칩 하나가 차지한 자리. */
export interface ReactionMotionSlot {
  startsAtMs: number;
  endsAtMs: number;
}

/**
 * 움직임 허락.
 * - `play: false`: 움직이지 않고 끝 상태로 바로 선다.
 * - `play: true`: `delayMs` 뒤에 시작한다. `order`는 같은 때 움직이는 칩 가운데 차례(0 · 1 · 2),
 *   내 누름이면 `null`(셈 밖).
 */
export type ReactionMotionGrant =
  | { play: false }
  | { play: true; order: number | null; delayMs: number };

export const NO_REACTION_MOTION: ReactionMotionGrant = { play: false };

/**
 * 자리 하나를 청한다. 끝난 자리는 먼저 비운다. 자리가 `REACTION_MOTION_MAX_CONCURRENT`개 다
 * 차 있으면 움직임 없음. 자리를 받으면 앞 자리의 시작에서 `REACTION_MOTION_STAGGER_MS`만큼
 * 뒤에 시작한다 — 한꺼번에 8개가 오면 0 · 40 · 80ms의 셋만 움직인다.
 *
 * `slotMs`는 그 움직임이 자리를 차지하는 길이다. 움직임의 길이는 화면의 움직임 값이 정하므로
 * 코어에 숫자를 두지 않고 화면이 넘긴다.
 */
export function claimReactionMotionSlot(
  slots: readonly ReactionMotionSlot[],
  nowMs: number,
  slotMs: number
): { slots: ReactionMotionSlot[]; grant: ReactionMotionGrant } {
  const active = slots.filter((slot) => slot.endsAtMs > nowMs);
  if (active.length >= REACTION_MOTION_MAX_CONCURRENT) {
    return { slots: active, grant: NO_REACTION_MOTION };
  }
  const lastStart = active.reduce(
    (latest, slot) => Math.max(latest, slot.startsAtMs),
    Number.NEGATIVE_INFINITY
  );
  const startsAtMs = Math.max(nowMs, lastStart + REACTION_MOTION_STAGGER_MS);
  const order = active.length;
  return {
    slots: [...active, { startsAtMs, endsAtMs: startsAtMs + slotMs }],
    grant: { play: true, order, delayMs: startsAtMs - nowMs },
  };
}

// ---- 4. 에이전트 상태 바꿈 묶기 ---------------------------------------------

/**
 * 화면에 내보내는 사건.
 * - `change`: 변화 하나.
 * - `swap`: 같은 글 · 같은 에이전트의 👀 뗌 + ✅ 닮을 하나로 묶은 것. `inPlace`는 제자리
 *   바꿈의 조건(그 👀가 에이전트 혼자 단 것 · 그 줄의 마지막 칩 · ✅ 칩이 아직 없음)이 맞는지다.
 *   맞지 않으면 화면은 `removed`를 「빠짐」으로, `added`를 「도착」으로 그린다. 움직임 자리는
 *   하나만 쓴다.
 */
export type ReactionMotionEvent =
  | { type: "change"; read: ReactionChangeRead; motion: ReactionMotionGrant }
  | {
      type: "swap";
      inPlace: boolean;
      removed: ReactionChangeRead;
      added: ReactionChangeRead;
      motion: ReactionMotionGrant;
    };

/** 묶을 짝을 기다리며 미뤄 둔 에이전트의 변화 하나. id는 접혀 있다. */
export interface PendingReactionChange {
  change: ReactionChange;
  source: ReactionChangeSource;
  occurredAtMs: number;
  dueAtMs: number;
}

/** 한 화면이 드는 상태: 미뤄 둔 변화와 움직이는 자리. */
export interface ReactionMotionGate {
  pending: readonly PendingReactionChange[];
  slots: readonly ReactionMotionSlot[];
}

export function emptyReactionMotionGate(): ReactionMotionGate {
  return { pending: [], slots: [] };
}

/** 화면이 이미 아는 사실 + 자리 길이. */
export interface ReactionMotionContext extends ReactionActorLookup {
  /** 움직임 하나가 동시 상한의 자리를 차지하는 길이(화면의 움직임 값). */
  slotMs: number;
}

export interface ReactionGateInput {
  change: ReactionChange;
  source: ReactionChangeSource;
  /** 변화가 일어난 때(`nowMs`와 같은 시계). 모르면 지금. */
  occurredAtMs?: number;
  nowMs: number;
}

/** 한 걸음의 결과. 화면은 `map` · `gate`를 들고, `nextDueAtMs`에 `releaseDueReactionChanges`를 부른다. */
export interface ReactionGateStep {
  map: ReactionMap;
  gate: ReactionMotionGate;
  events: ReactionMotionEvent[];
  /** 미뤄 둔 변화가 끝나는 가장 이른 때. 없으면 null. */
  nextDueAtMs: number | null;
}

function foldChange(change: ReactionChange): ReactionChange {
  return {
    ...change,
    messageId: fold(change.messageId),
    memberId: fold(change.memberId),
  };
}

function sameTarget(a: ReactionChange, b: ReactionChange): boolean {
  return (
    a.messageId === b.messageId &&
    a.memberId === b.memberId &&
    a.emoji === b.emoji
  );
}

function hasReacted(
  map: ReactionMap,
  messageId: string,
  memberId: string,
  emoji: string
): boolean {
  return map[messageId]?.[emoji]?.includes(memberId) ?? false;
}

function nextDue(pending: readonly PendingReactionChange[]): number | null {
  if (pending.length === 0) return null;
  return pending.reduce(
    (earliest, entry) => Math.min(earliest, entry.dueAtMs),
    Number.POSITIVE_INFINITY
  );
}

/** 짝을 기다릴 변화인가: 실시간으로 온 에이전트의 👀 뗌, 또는 👀를 단 채인 에이전트의 ✅ 닮. */
function waitsForPartner(
  map: ReactionMap,
  change: ReactionChange,
  source: ReactionChangeSource,
  who: ReactionActorLookup
): boolean {
  if (source !== "live") return false;
  if (actorOf(change.memberId, who) !== "agent") return false;
  const holdsEye = hasReacted(
    map,
    change.messageId,
    change.memberId,
    AGENT_STATUS_EYE
  );
  if (!holdsEye) return false;
  if (change.emoji === AGENT_STATUS_EYE) return change.action === "removed";
  if (change.emoji === AGENT_STATUS_CHECK) {
    return (
      change.action === "added" &&
      !hasReacted(map, change.messageId, change.memberId, AGENT_STATUS_CHECK)
    );
  }
  return false;
}

/** 미뤄 둔 것과 이것이 👀 뗌 + ✅ 닮의 짝인가(차례는 묻지 않는다). */
function isSwapPair(a: ReactionChange, b: ReactionChange): boolean {
  if (a.messageId !== b.messageId || a.memberId !== b.memberId) return false;
  const eyeOff = (c: ReactionChange) =>
    c.emoji === AGENT_STATUS_EYE && c.action === "removed";
  const checkOn = (c: ReactionChange) =>
    c.emoji === AGENT_STATUS_CHECK && c.action === "added";
  return (eyeOff(a) && checkOn(b)) || (checkOn(a) && eyeOff(b));
}

/** 제자리 바꿈의 조건 — 묶어 내보내는 때의 상태로 본다(미룬 동안 사람이 👀를 얹을 수 있다). */
function swapsInPlace(
  map: ReactionMap,
  messageId: string,
  agentId: string
): boolean {
  const bucket = map[messageId];
  if (!bucket) return false;
  const eye = bucket[AGENT_STATUS_EYE] ?? [];
  if (eye.length !== 1 || eye[0] !== agentId) return false;
  if ((bucket[AGENT_STATUS_CHECK]?.length ?? 0) > 0) return false;
  const emojis = Object.keys(bucket);
  return emojis[emojis.length - 1] === AGENT_STATUS_EYE;
}

function grantFor(
  slots: readonly ReactionMotionSlot[],
  source: ReactionChangeSource,
  occurredAtMs: number,
  nowMs: number,
  slotMs: number
): { slots: readonly ReactionMotionSlot[]; grant: ReactionMotionGrant } {
  if (!reactionMotionEligible({ source, occurredAtMs, nowMs })) {
    return { slots, grant: NO_REACTION_MOTION };
  }
  // 내 손이 한 변화는 셈 밖이고 늘 움직인다.
  if (source === "mine") {
    return { slots, grant: { play: true, order: null, delayMs: 0 } };
  }
  return claimReactionMotionSlot(slots, nowMs, slotMs);
}

/** 변화 하나를 지금 적용하고 사건 하나를 만든다. */
function applyNow(
  map: ReactionMap,
  slots: readonly ReactionMotionSlot[],
  change: ReactionChange,
  source: ReactionChangeSource,
  occurredAtMs: number,
  nowMs: number,
  ctx: ReactionMotionContext
): {
  map: ReactionMap;
  slots: readonly ReactionMotionSlot[];
  event: ReactionMotionEvent;
} {
  const { next, read } = readReactionChange(map, change, ctx);
  if (read.kind === "none") {
    return {
      map: next,
      slots,
      event: { type: "change", read, motion: NO_REACTION_MOTION },
    };
  }
  const claimed = grantFor(slots, source, occurredAtMs, nowMs, ctx.slotMs);
  return {
    map: next,
    slots: claimed.slots,
    event: { type: "change", read, motion: claimed.grant },
  };
}

/** 지도를 바꾸지 않는 변화의 읽기(이미 미뤄 둔 것과 같은 변화). */
function unchangedRead(
  map: ReactionMap,
  change: ReactionChange,
  who: ReactionActorLookup
): ReactionChangeRead {
  const count = map[change.messageId]?.[change.emoji]?.length ?? 0;
  return {
    kind: "none",
    actor: actorOf(change.memberId, who),
    messageId: change.messageId,
    memberId: change.memberId,
    emoji: change.emoji,
    countBefore: count,
    countAfter: count,
  };
}

/** 끝난 미룸을 차례(끝나는 때 → 들어온 차례)대로 내보낸다. */
function releaseDue(
  map: ReactionMap,
  gate: ReactionMotionGate,
  nowMs: number,
  ctx: ReactionMotionContext
): { map: ReactionMap; gate: ReactionMotionGate; events: ReactionMotionEvent[] } {
  const due = gate.pending
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.dueAtMs <= nowMs)
    .sort((a, b) => a.entry.dueAtMs - b.entry.dueAtMs || a.index - b.index);
  if (due.length === 0) return { map, gate, events: [] };
  const keep = gate.pending.filter((entry) => entry.dueAtMs > nowMs);
  let nextMap = map;
  let slots = gate.slots;
  const events: ReactionMotionEvent[] = [];
  for (const { entry } of due) {
    const applied = applyNow(
      nextMap,
      slots,
      entry.change,
      entry.source,
      entry.occurredAtMs,
      nowMs,
      ctx
    );
    nextMap = applied.map;
    slots = applied.slots;
    events.push(applied.event);
  }
  return { map: nextMap, gate: { pending: keep, slots }, events };
}

/**
 * 변화 하나를 들인다. 지도를 바꾸는 유일한 문으로 쓴다(실시간 프레임 · 내 누름 · 되돌림 모두).
 *
 * - 끝난 미룸이 있으면 먼저 내보낸다(창 밖에 온 짝은 묶이지 않는다).
 * - 미룬 것과 짝(👀 뗌 + ✅ 닮, 어느 차례든)이면 둘을 지금 적용하고 `swap` 하나를 낸다.
 * - 미룬 것과 같은 대상의 같은 변화(되돌아온 프레임)면 버린다 — 미룸이 둘 생기지 않는다.
 * - 미룬 것과 같은 대상의 반대 변화(예: 미룬 👀 뗌 뒤에 같은 에이전트가 👀를 다시 닮)면 미룸을
 *   지운다. 미룬 것은 지도에 아직 적히지 않았으므로 지도는 그대로가 맞다.
 * - 짝을 기다릴 변화(실시간으로 온 에이전트의 👀 뗌, 👀를 단 채인 에이전트의 ✅ 닮)면 창만큼 미룬다.
 * - 그 밖은 바로 적용한다(사람의 반응 · 내 누름은 늘 0ms).
 */
export function offerReactionChange(
  map: ReactionMap,
  gate: ReactionMotionGate,
  input: ReactionGateInput,
  ctx: ReactionMotionContext
): ReactionGateStep {
  const { nowMs, source } = input;
  const change = foldChange(input.change);
  const occurredAtMs = input.occurredAtMs ?? nowMs;

  const released = releaseDue(map, gate, nowMs, ctx);
  let nextMap = released.map;
  let slots = released.gate.slots;
  let pending = released.gate.pending;
  const events = released.events;

  const partner = pending.find((entry) => isSwapPair(entry.change, change));
  if (partner && source === "live") {
    pending = pending.filter((entry) => entry !== partner);
    const inPlace = swapsInPlace(nextMap, change.messageId, change.memberId);
    const [first, second] =
      partner.change.emoji === AGENT_STATUS_EYE
        ? [partner.change, change]
        : [change, partner.change];
    const removedStep = readReactionChange(nextMap, first, ctx);
    const addedStep = readReactionChange(removedStep.next, second, ctx);
    nextMap = addedStep.next;
    const pairAtMs = Math.min(partner.occurredAtMs, occurredAtMs);
    if (removedStep.read.kind === "none" || addedStep.read.kind === "none") {
      // 미루는 동안 다시 맞추기가 끝 상태를 먼저 적었거나(👀가 이미 없음 · ✅가 이미 있음), 같은 글의
      // 앞 실행이 ✅를 이미 달았다. 바꿈이 아니다: 남은 반쪽만 변화 하나로 내고, 둘 다 없으면 움직임 0.
      for (const read of [removedStep.read, addedStep.read]) {
        if (read.kind === "none") {
          events.push({ type: "change", read, motion: NO_REACTION_MOTION });
          continue;
        }
        const claimed = grantFor(slots, source, pairAtMs, nowMs, ctx.slotMs);
        slots = claimed.slots;
        events.push({ type: "change", read, motion: claimed.grant });
      }
    } else {
      const claimed = grantFor(slots, source, pairAtMs, nowMs, ctx.slotMs);
      slots = claimed.slots;
      events.push({
        type: "swap",
        inPlace,
        removed: removedStep.read,
        added: addedStep.read,
        motion: claimed.grant,
      });
    }
    return {
      map: nextMap,
      gate: { pending, slots },
      events,
      nextDueAtMs: nextDue(pending),
    };
  }

  const sameTargetPending = pending.find((entry) =>
    sameTarget(entry.change, change)
  );
  if (sameTargetPending) {
    if (sameTargetPending.change.action === change.action) {
      // 되돌아온 같은 변화: 미룸은 하나뿐이고, 이것은 「변화 없음」이다.
      events.push({
        type: "change",
        read: unchangedRead(nextMap, change, ctx),
        motion: NO_REACTION_MOTION,
      });
      return {
        map: nextMap,
        gate: { pending, slots },
        events,
        nextDueAtMs: nextDue(pending),
      };
    }
    // 반대 변화: 둘이 서로 지운다. 아래에서 들어온 변화를 그대로 적용하면 「변화 없음」이 된다.
    pending = pending.filter((entry) => entry !== sameTargetPending);
  }

  if (waitsForPartner(nextMap, change, source, ctx)) {
    pending = [
      ...pending,
      {
        change,
        source,
        occurredAtMs,
        dueAtMs: nowMs + AGENT_STATUS_SWAP_WINDOW_MS,
      },
    ];
    return {
      map: nextMap,
      gate: { pending, slots },
      events,
      nextDueAtMs: nextDue(pending),
    };
  }

  const applied = applyNow(
    nextMap,
    slots,
    change,
    source,
    occurredAtMs,
    nowMs,
    ctx
  );
  events.push(applied.event);
  return {
    map: applied.map,
    gate: { pending, slots: applied.slots },
    events,
    nextDueAtMs: nextDue(pending),
  };
}

/**
 * 창이 끝난 미룸을 내보낸다. 화면은 `nextDueAtMs`에 타이머를 걸어 이것을 부른다. 짝이 오지
 * 않은 👀 뗌은 여기서 「빠짐」(또는 숫자 내림)이 된다.
 */
export function releaseDueReactionChanges(
  map: ReactionMap,
  gate: ReactionMotionGate,
  nowMs: number,
  ctx: ReactionMotionContext
): ReactionGateStep {
  const released = releaseDue(map, gate, nowMs, ctx);
  return { ...released, nextDueAtMs: nextDue(released.gate.pending) };
}

/**
 * 묶기를 쓰는 화면은 재연결 때 지도와 문을 함께 맞춘다. 같은 지도가 돌아와도
 * 스냅샷이 이전 변화를 대신한다. 읽는 동안 바뀌어 덮지 않은 글만 계속 기다린다.
 */
export function resyncReactionMotion(
  map: ReactionMap,
  gate: ReactionMotionGate,
  wire: ReactionSnapshotWire,
  skip: ReadonlySet<string> = new Set()
): ReactionGateStep {
  const pending = gate.pending.filter(({ change }) => skip.has(change.messageId));
  return {
    map: resyncReactionMap(map, wire, skip),
    gate: pending.length === gate.pending.length ? gate : { ...gate, pending },
    events: [],
    nextDueAtMs: nextDue(pending),
  };
}

/**
 * 대화를 떠날 때: 미뤄 둔 변화를 움직임 없이 모두 적용해 끝 상태만 맞춘다. 자리도 비운다.
 */
export function drainReactionMotionGate(
  map: ReactionMap,
  gate: ReactionMotionGate
): { map: ReactionMap; gate: ReactionMotionGate } {
  let nextMap = map;
  for (const entry of gate.pending) {
    nextMap = applyReactionDelta(nextMap, entry.change);
  }
  return { map: nextMap, gate: emptyReactionMotionGate() };
}

/**
 * 글이 지워졌을 때: 그 글에 미뤄 둔 변화를 버린다. 버리지 않으면 창이 끝날 때 지워진 글에
 * ✅가 다시 생긴다(`clearMessageReactions`와 함께 부른다).
 */
export function dropPendingReactionChanges(
  gate: ReactionMotionGate,
  messageId: string
): ReactionMotionGate {
  const key = fold(messageId);
  const pending = gate.pending.filter(
    (entry) => entry.change.messageId !== key
  );
  if (pending.length === gate.pending.length) return gate;
  return { ...gate, pending };
}
