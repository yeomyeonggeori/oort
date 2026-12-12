import { describe, expect, it } from "vitest";
import { applyReactionDelta, emptyReactions, type ReactionChange, type ReactionMap } from "./reactions";
import {
  AGENT_STATUS_CHECK,
  AGENT_STATUS_EYE,
  AGENT_STATUS_SWAP_WINDOW_MS,
  REACTION_MOTION_MAX_AGE_MS,
  REACTION_MOTION_MAX_CONCURRENT,
  REACTION_MOTION_STAGGER_MS,
  claimReactionMotionSlot,
  drainReactionMotionGate,
  dropPendingReactionChanges,
  emptyReactionMotionGate,
  offerReactionChange,
  reactionMotionEligible,
  readReactionChange,
  releaseDueReactionChanges,
  resyncReactionMotion,
  type ReactionChangeKind,
  type ReactionChangeSource,
  type ReactionMotionContext,
  type ReactionMotionEvent,
  type ReactionMotionGate,
} from "./reactionMotion";

// 반응 프레임의 id는 대문자로 온다(reactions.ts 머리말). 시험도 대문자로 넣고, 읽기는 소문자로 접힌 값을 돌려준다.
const MSG = "3F1A2B4C-5D6E-7F80-9A1B-2C3D4E5F6071";
const MSG_LOWER = MSG.toLowerCase();
const ME = "11111111-2222-3333-4444-555555555555".toUpperCase();
const HUMAN = "99999999-8888-7777-6666-555555555555".toUpperCase();
const HUMAN_2 = "77777777-8888-7777-6666-555555555555".toUpperCase();
const AGENT = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const AGENT_LOWER = AGENT.toLowerCase();
const AGENT_2 = "BBBBBBBB-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const MSG_2 = "4F1A2B4C-5D6E-7F80-9A1B-2C3D4E5F6071";

const CTX: ReactionMotionContext = {
  myMemberId: ME,
  isAgent: (id) => id === AGENT_LOWER || id === AGENT_2.toLowerCase(),
  slotMs: 180,
};

const T0 = 1_000_000;

function delta(
  memberId: string,
  emoji: string,
  action: "added" | "removed",
  messageId = MSG
): ReactionChange {
  return { messageId, memberId, emoji, action };
}

function mapWith(...entries: [string, string[]][]): ReactionMap {
  let map = emptyReactions();
  for (const [emoji, members] of entries) {
    for (const member of members) map = applyReactionDelta(map, delta(member, emoji, "added"));
  }
  return map;
}

function chipOrder(map: ReactionMap): string[] {
  return Object.keys(map[MSG_LOWER] ?? {});
}

function plays(events: ReactionMotionEvent[]): number {
  return events.filter((event) => event.motion.play).length;
}

// ---- 1. 변화 읽기: 종류 다섯 × 누가 셋 --------------------------------------

describe("readReactionChange", () => {
  const actors = [
    ["me", ME],
    ["other", HUMAN],
    ["agent", AGENT],
  ] as const;

  // 앞 상태는 「그 사람 말고 한 사람(HUMAN_2)이 이미 👍를 단」 것과 「아무도 없는」 것 둘로 다섯 종류를 만든다.
  const cases: {
    kind: ReactionChangeKind;
    before: (actor: string) => ReactionMap;
    action: "added" | "removed";
    counts: [number, number];
  }[] = [
    { kind: "chip-added", before: () => emptyReactions(), action: "added", counts: [0, 1] },
    { kind: "count-up", before: () => mapWith(["👍", [HUMAN_2]]), action: "added", counts: [1, 2] },
    { kind: "count-down", before: (a) => mapWith(["👍", [HUMAN_2, a]]), action: "removed", counts: [2, 1] },
    { kind: "chip-removed", before: (a) => mapWith(["👍", [a]]), action: "removed", counts: [1, 0] },
    { kind: "none", before: (a) => mapWith(["👍", [a]]), action: "added", counts: [1, 1] },
  ];

  for (const [actor, memberId] of actors) {
    for (const c of cases) {
      it(`${c.kind} × ${actor}`, () => {
        const before = c.before(memberId);
        const { next, read } = readReactionChange(before, delta(memberId, "👍", c.action), CTX);
        expect(read).toEqual({
          kind: c.kind,
          actor,
          messageId: MSG_LOWER,
          memberId: memberId.toLowerCase(),
          emoji: "👍",
          countBefore: c.counts[0],
          countAfter: c.counts[1],
        });
        // 읽기와 적용은 같은 앞 상태를 본다: 「변화 없음」이면 같은 참조, 아니면 숫자가 읽은 대로다.
        if (c.kind === "none") expect(next).toBe(before);
        else expect(next[MSG_LOWER]?.["👍"]?.length ?? 0).toBe(c.counts[1]);
      });
    }
  }

  it("removing what is not there is also none", () => {
    const { read } = readReactionChange(emptyReactions(), delta(HUMAN, "👍", "removed"), CTX);
    expect(read.kind).toBe("none");
  });

  it("the same change twice: the second reads as none", () => {
    const first = readReactionChange(emptyReactions(), delta(ME, "👍", "added"), CTX);
    expect(first.read.kind).toBe("chip-added");
    const second = readReactionChange(first.next, delta(ME, "👍", "added"), CTX);
    expect(second.read.kind).toBe("none");
    expect(second.next).toBe(first.next);
  });

  it("my reaction from another device is actor me", () => {
    const { read } = readReactionChange(emptyReactions(), delta(ME.toLowerCase(), "👍", "added"), CTX);
    expect(read.actor).toBe("me");
  });
});

// ---- 2. 움직임 자격 ---------------------------------------------------------

describe("reactionMotionEligible", () => {
  it.each<[ReactionChangeSource, boolean]>([
    ["live", true],
    ["mine", true],
    ["initial", false],
    ["resync", false],
    ["backfill", false],
  ])("%s → %s", (source, eligible) => {
    expect(reactionMotionEligible({ source, occurredAtMs: T0, nowMs: T0 })).toBe(eligible);
  });

  it("a change older than the max age does not move; at the edge it still does", () => {
    expect(REACTION_MOTION_MAX_AGE_MS).toBe(1000);
    expect(reactionMotionEligible({ source: "live", occurredAtMs: T0, nowMs: T0 + 1000 })).toBe(true);
    expect(reactionMotionEligible({ source: "live", occurredAtMs: T0, nowMs: T0 + 1001 })).toBe(false);
  });

  it("an unknown time is read as now", () => {
    expect(reactionMotionEligible({ source: "live", nowMs: T0 })).toBe(true);
  });
});

// ---- 3. 동시 상한 -----------------------------------------------------------

describe("claimReactionMotionSlot", () => {
  it("frees a slot once its motion has ended", () => {
    let slots = claimReactionMotionSlot([], T0, 180).slots;
    slots = claimReactionMotionSlot(slots, T0, 180).slots;
    slots = claimReactionMotionSlot(slots, T0, 180).slots;
    expect(claimReactionMotionSlot(slots, T0 + 10, 180).grant).toEqual({ play: false });
    // 첫 자리는 T0+180에, 둘째는 T0+220에 끝난다.
    expect(claimReactionMotionSlot(slots, T0 + 180, 180).grant).toEqual({
      play: true,
      order: 2,
      delayMs: 0,
    });
  });
});

// ---- 4. 문(gate): 같은 변화 · 불러오기 · 동시 상한 ----------------------------

function run(
  steps: { change: ReactionChange; source: ReactionChangeSource; nowMs: number; occurredAtMs?: number }[],
  start: ReactionMap = emptyReactions(),
  ctx: ReactionMotionContext = CTX
): { map: ReactionMap; gate: ReactionMotionGate; events: ReactionMotionEvent[]; nextDueAtMs: number | null } {
  let map = start;
  let gate = emptyReactionMotionGate();
  const events: ReactionMotionEvent[] = [];
  let nextDueAtMs: number | null = null;
  for (const step of steps) {
    const out = offerReactionChange(map, gate, step, ctx);
    map = out.map;
    gate = out.gate;
    events.push(...out.events);
    nextDueAtMs = out.nextDueAtMs;
  }
  return { map, gate, events, nextDueAtMs };
}

describe("offerReactionChange — once, loads, cap", () => {
  it("my click + the server's echo of it = one motion", () => {
    const out = run([
      { change: delta(ME, "👍", "added"), source: "mine", nowMs: T0 },
      { change: delta(ME.toLowerCase(), "👍", "added"), source: "live", nowMs: T0 + 120 },
    ]);
    expect(out.events.map((e) => e.type === "change" && e.read.kind)).toEqual(["chip-added", "none"]);
    expect(plays(out.events)).toBe(1);
    expect(out.events[0].motion).toEqual({ play: true, order: null, delayMs: 0 });
  });

  it.each<ReactionChangeSource>(["initial", "resync", "backfill"])(
    "a %s difference changes the map but never moves",
    (source) => {
      const out = run([
        { change: delta(HUMAN, "👍", "added"), source, nowMs: T0 },
        { change: delta(ME, "🎉", "added"), source, nowMs: T0 },
        // 에이전트의 👀 뗌도 불러오기에서 온 것은 미루지 않는다.
        { change: delta(AGENT, AGENT_STATUS_EYE, "removed"), source, nowMs: T0 },
      ], mapWith([AGENT_STATUS_EYE, [AGENT]]));
      expect(out.events).toHaveLength(3);
      expect(plays(out.events)).toBe(0);
      expect(out.gate.pending).toHaveLength(0);
      expect(chipOrder(out.map)).toEqual(["👍", "🎉"]);
    }
  );

  it("a live change older than the max age lands without motion", () => {
    const out = run([
      { change: delta(HUMAN, "👍", "added"), source: "live", occurredAtMs: T0, nowMs: T0 + 1001 },
    ]);
    expect(out.events).toHaveLength(1);
    expect(out.events[0].motion).toEqual({ play: false });
  });

  it("eight at once: exactly three move, 40ms apart; my click still moves", () => {
    expect(REACTION_MOTION_MAX_CONCURRENT).toBe(3);
    expect(REACTION_MOTION_STAGGER_MS).toBe(40);
    const emojis = ["👍", "🎉", "🙏", "😄", "🔥", "💯", "👏", "🚀"];
    const out = run([
      ...emojis.map((emoji) => ({ change: delta(HUMAN, emoji, "added"), source: "live" as const, nowMs: T0 })),
      { change: delta(ME, "❤️", "added"), source: "mine", nowMs: T0 },
    ]);
    expect(out.events.map((e) => e.motion)).toEqual([
      { play: true, order: 0, delayMs: 0 },
      { play: true, order: 1, delayMs: 40 },
      { play: true, order: 2, delayMs: 80 },
      { play: false },
      { play: false },
      { play: false },
      { play: false },
      { play: false },
      { play: true, order: null, delayMs: 0 },
    ]);
    // 움직이지 않은 다섯도 지도에는 다 있다.
    expect(chipOrder(out.map)).toEqual([...emojis, "❤️"]);
  });
});

// ---- 5. 에이전트 상태 바꿈 묶기 ----------------------------------------------

const EYE_OFF = delta(AGENT, AGENT_STATUS_EYE, "removed");
const CHECK_ON = delta(AGENT, AGENT_STATUS_CHECK, "added");

function swapOf(events: ReactionMotionEvent[]) {
  const swaps = events.filter((e) => e.type === "swap");
  expect(swaps).toHaveLength(1);
  return swaps[0] as Extract<ReactionMotionEvent, { type: "swap" }>;
}

describe("offerReactionChange — agent 👀 → ✅", () => {
  it("the window is one named value", () => {
    expect(AGENT_STATUS_SWAP_WINDOW_MS).toBe(80);
  });

  it("an agent's 👀 removal is held, not written, for the window", () => {
    const start = mapWith(["👍", [HUMAN]], [AGENT_STATUS_EYE, [AGENT]]);
    const out = run([{ change: EYE_OFF, source: "live", nowMs: T0 }], start);
    expect(out.events).toHaveLength(0);
    expect(out.map).toBe(start);
    expect(out.nextDueAtMs).toBe(T0 + AGENT_STATUS_SWAP_WINDOW_MS);

    const early = releaseDueReactionChanges(out.map, out.gate, T0 + AGENT_STATUS_SWAP_WINDOW_MS - 1, CTX);
    expect(early.events).toHaveLength(0);
    expect(early.map).toBe(start);

    // 창이 끝날 때까지 ✅가 오지 않으면(실패 · 시간 초과 · 취소) 그때 「빠짐」.
    const done = releaseDueReactionChanges(out.map, out.gate, T0 + AGENT_STATUS_SWAP_WINDOW_MS, CTX);
    expect(done.events).toHaveLength(1);
    const ev = done.events[0];
    expect(ev.type === "change" && ev.read.kind).toBe("chip-removed");
    expect(ev.type === "change" && ev.read.actor).toBe("agent");
    expect(ev.motion.play).toBe(true);
    expect(chipOrder(done.map)).toEqual(["👍"]);
    expect(done.nextDueAtMs).toBeNull();
    expect(done.gate.pending).toHaveLength(0);
  });

  it("a person's 👀 removal is not held (0ms)", () => {
    const start = mapWith([AGENT_STATUS_EYE, [HUMAN]]);
    const out = run([{ change: delta(HUMAN, AGENT_STATUS_EYE, "removed"), source: "live", nowMs: T0 }], start);
    expect(out.events).toHaveLength(1);
    expect(out.events[0].type === "change" && out.events[0].read.kind).toBe("chip-removed");
    expect(out.gate.pending).toHaveLength(0);
    expect(out.nextDueAtMs).toBeNull();
    expect(chipOrder(out.map)).toEqual([]);
  });

  it("my own 👀 removal is not held (0ms)", () => {
    const start = mapWith([AGENT_STATUS_EYE, [ME]]);
    const out = run([{ change: delta(ME, AGENT_STATUS_EYE, "removed"), source: "mine", nowMs: T0 }], start);
    expect(out.events).toHaveLength(1);
    expect(out.gate.pending).toHaveLength(0);
  });

  it("an agent's other reactions are not held", () => {
    const out = run([{ change: delta(AGENT, "👍", "added"), source: "live", nowMs: T0 }]);
    expect(out.events).toHaveLength(1);
    expect(out.gate.pending).toHaveLength(0);
  });

  it("✅ from an agent that holds no 👀 lands at once", () => {
    const out = run([{ change: CHECK_ON, source: "live", nowMs: T0 }]);
    expect(out.events).toHaveLength(1);
    expect(out.events[0].type === "change" && out.events[0].read.kind).toBe("chip-added");
    expect(out.gate.pending).toHaveLength(0);
  });

  // 조건 안: 👀는 에이전트 혼자 단 것이고 그 줄의 마지막 칩이다.
  const inside = () => mapWith(["👍", [HUMAN]], [AGENT_STATUS_EYE, [AGENT]]);
  // 조건 밖 셋: 사람이 같은 👀를 얹음 / 👀 뒤에 다른 칩 / ✅ 칩이 이미 있음.
  const outside: [string, () => ReactionMap, ReactionChangeKind, ReactionChangeKind, string[]][] = [
    ["shared with a person", () => mapWith([AGENT_STATUS_EYE, [HUMAN, AGENT]]), "count-down", "chip-added", [AGENT_STATUS_EYE, AGENT_STATUS_CHECK]],
    ["not the last chip", () => mapWith([AGENT_STATUS_EYE, [AGENT]], ["👍", [HUMAN]]), "chip-removed", "chip-added", ["👍", AGENT_STATUS_CHECK]],
    ["✅ already a chip", () => mapWith([AGENT_STATUS_CHECK, [HUMAN]], [AGENT_STATUS_EYE, [AGENT]]), "chip-removed", "count-up", [AGENT_STATUS_CHECK]],
  ];

  const orders = [
    ["removal first", [EYE_OFF, CHECK_ON]],
    ["check first", [CHECK_ON, EYE_OFF]],
  ] as const;

  for (const [orderName, [a, b]] of orders) {
    it(`inside the condition, ${orderName}: one in-place swap`, () => {
      const out = run([
        { change: a, source: "live", nowMs: T0 },
        { change: b, source: "live", nowMs: T0 + 30 },
      ], inside());
      const swap = swapOf(out.events);
      expect(out.events).toHaveLength(1);
      expect(swap.inPlace).toBe(true);
      expect(swap.removed.kind).toBe("chip-removed");
      expect(swap.removed.emoji).toBe(AGENT_STATUS_EYE);
      expect(swap.added.kind).toBe("chip-added");
      expect(swap.added.emoji).toBe(AGENT_STATUS_CHECK);
      expect(swap.added.actor).toBe("agent");
      expect(swap.motion).toEqual({ play: true, order: 0, delayMs: 0 });
      // 제자리: ✅가 👀가 있던 자리(마지막)에 선다.
      expect(chipOrder(out.map)).toEqual(["👍", AGENT_STATUS_CHECK]);
      expect(out.gate.pending).toHaveLength(0);
      expect(out.nextDueAtMs).toBeNull();
    });

    for (const [name, start, removedKind, addedKind, finalOrder] of outside) {
      it(`outside the condition (${name}), ${orderName}: removal + arrival`, () => {
        const out = run([
          { change: a, source: "live", nowMs: T0 },
          { change: b, source: "live", nowMs: T0 + 30 },
        ], start());
        const swap = swapOf(out.events);
        expect(swap.inPlace).toBe(false);
        expect(swap.removed.kind).toBe(removedKind);
        expect(swap.added.kind).toBe(addedKind);
        expect(chipOrder(out.map)).toEqual(finalOrder);
      });
    }
  }

  it("both orders give the same events and the same map", () => {
    const one = run([
      { change: EYE_OFF, source: "live", nowMs: T0 },
      { change: CHECK_ON, source: "live", nowMs: T0 + 30 },
    ], inside());
    const two = run([
      { change: CHECK_ON, source: "live", nowMs: T0 },
      { change: EYE_OFF, source: "live", nowMs: T0 + 30 },
    ], inside());
    expect(two.events).toEqual(one.events);
    expect(two.map).toEqual(one.map);
  });

  it("outside the window: removal then arrival, each on its own", () => {
    const first = run([{ change: EYE_OFF, source: "live", nowMs: T0 }], inside());
    // 창이 끝난 뒤에 ✅가 오면, 먼저 미룬 뗌이 나가고 ✅는 따로 도착한다.
    const late = offerReactionChange(first.map, first.gate, {
      change: CHECK_ON,
      source: "live",
      nowMs: T0 + AGENT_STATUS_SWAP_WINDOW_MS,
    }, CTX);
    expect(late.events.map((e) => e.type)).toEqual(["change", "change"]);
    expect(late.events.map((e) => e.type === "change" && e.read.kind)).toEqual(["chip-removed", "chip-added"]);
    expect(chipOrder(late.map)).toEqual(["👍", AGENT_STATUS_CHECK]);
  });

  it("outside the window, check first: the held ✅ lands, then the removal", () => {
    const first = run([{ change: CHECK_ON, source: "live", nowMs: T0 }], inside());
    expect(first.events).toHaveLength(0);
    const done = releaseDueReactionChanges(first.map, first.gate, T0 + AGENT_STATUS_SWAP_WINDOW_MS, CTX);
    expect(done.events.map((e) => e.type === "change" && e.read.kind)).toEqual(["chip-added"]);
    const late = offerReactionChange(done.map, done.gate, { change: EYE_OFF, source: "live", nowMs: T0 + 200 }, CTX);
    // ✅는 이미 섰지만 에이전트는 아직 👀를 단 채라, 늦게 온 👀 뗌도 창만큼 미룬 뒤 「빠짐」으로 나간다.
    expect(late.events).toHaveLength(0);
    const end = releaseDueReactionChanges(late.map, late.gate, T0 + 200 + AGENT_STATUS_SWAP_WINDOW_MS, CTX);
    expect(end.events.map((e) => e.type === "change" && e.read.kind)).toEqual(["chip-removed"]);
    expect(chipOrder(end.map)).toEqual(["👍", AGENT_STATUS_CHECK]);
  });

  it("a duplicate removal frame while held does not hold a second one", () => {
    const out = run([
      { change: EYE_OFF, source: "live", nowMs: T0 },
      { change: EYE_OFF, source: "live", nowMs: T0 + 10 },
    ], inside());
    expect(out.gate.pending).toHaveLength(1);
    expect(out.events).toHaveLength(1);
    expect(out.events[0].type === "change" && out.events[0].read.kind).toBe("none");
    expect(out.events[0].motion.play).toBe(false);
  });

  it("the agent puts 👀 back while its removal is held: the removal is cancelled", () => {
    const out = run([
      { change: EYE_OFF, source: "live", nowMs: T0 },
      { change: delta(AGENT, AGENT_STATUS_EYE, "added"), source: "live", nowMs: T0 + 10 },
    ], inside());
    expect(out.gate.pending).toHaveLength(0);
    expect(out.nextDueAtMs).toBeNull();
    expect(plays(out.events)).toBe(0);
    const later = releaseDueReactionChanges(out.map, out.gate, T0 + 1000, CTX);
    expect(later.events).toHaveLength(0);
    expect(later.map[MSG_LOWER][AGENT_STATUS_EYE]).toEqual([AGENT_LOWER]);
  });

  it("a person's reaction while the removal is held lands at once", () => {
    const out = run([
      { change: EYE_OFF, source: "live", nowMs: T0 },
      { change: delta(HUMAN_2, "🎉", "added"), source: "live", nowMs: T0 + 10 },
    ], inside());
    expect(out.events).toHaveLength(1);
    expect(out.events[0].type === "change" && out.events[0].read.kind).toBe("chip-added");
    expect(out.gate.pending).toHaveLength(1);
  });

  it("a person stacking on 👀 while held turns the swap into removal + arrival", () => {
    const out = run([
      { change: EYE_OFF, source: "live", nowMs: T0 },
      { change: delta(HUMAN_2, AGENT_STATUS_EYE, "added"), source: "live", nowMs: T0 + 10 },
      { change: CHECK_ON, source: "live", nowMs: T0 + 20 },
    ], inside());
    expect(swapOf(out.events).inPlace).toBe(false);
  });

  // 음성 대조: 짝은 「같은 글 · 같은 에이전트」의 👀 뗌 + ✅ 닮뿐이다.
  it.each([
    ["a person's ✅", delta(HUMAN, AGENT_STATUS_CHECK, "added")],
    ["another agent's ✅", delta(AGENT_2, AGENT_STATUS_CHECK, "added")],
    ["the same agent's ✅ on another message", delta(AGENT, AGENT_STATUS_CHECK, "added", MSG_2)],
  ])("%s while the removal is held is not a swap", (_name, other) => {
    const out = run([
      { change: EYE_OFF, source: "live", nowMs: T0 },
      { change: other, source: "live", nowMs: T0 + 10 },
    ], inside());
    expect(out.events.filter((e) => e.type === "swap")).toHaveLength(0);
    expect(out.events).toHaveLength(1);
    expect(out.events[0].type === "change" && out.events[0].read.kind).toBe("chip-added");
    // 미룬 👀 뗌은 그대로 남아 창 끝에 혼자 나간다.
    expect(out.gate.pending).toHaveLength(1);
    const done = releaseDueReactionChanges(out.map, out.gate, T0 + AGENT_STATUS_SWAP_WINDOW_MS, CTX);
    expect(done.events.map((e) => e.type === "change" && e.read.kind)).toEqual(["chip-removed"]);
  });

  it("resync keeps the snapshot's 👀 even after the held removal expires", () => {
    const held = run([{ change: EYE_OFF, source: "live", nowMs: T0 }], inside());
    expect(held.gate.pending).toHaveLength(1);
    const synced = resyncReactionMotion(held.map, held.gate, { [MSG]: { [AGENT_STATUS_EYE]: [AGENT] } });
    expect(synced.map).toEqual(mapWith([AGENT_STATUS_EYE, [AGENT]]));
    expect(synced.events).toEqual([]);
    const after = releaseDueReactionChanges(synced.map, synced.gate, T0 + AGENT_STATUS_SWAP_WINDOW_MS + 1, CTX);
    expect(after.events).toEqual([]);
    expect(after.map).toBe(synced.map);
    expect(synced.nextDueAtMs).toBeNull();
  });

  it("resync clears a held removal even when the map is unchanged", () => {
    const held = run([{ change: EYE_OFF, source: "live", nowMs: T0 }], inside());
    const synced = resyncReactionMotion(held.map, held.gate, held.map);
    expect(synced.map).toBe(held.map);
    expect(synced.gate.pending).toHaveLength(0);
    expect(synced.events).toEqual([]);
  });

  it("resync drops missing rows but keeps the deadline and swap for a skipped row", () => {
    const start = applyReactionDelta(inside(), delta(AGENT, AGENT_STATUS_EYE, "added", MSG_2));
    const held = run([
      { change: EYE_OFF, source: "live", nowMs: T0 },
      { change: { ...EYE_OFF, messageId: MSG_2 }, source: "live", nowMs: T0 + 1 },
    ], start);
    const synced = resyncReactionMotion(held.map, held.gate, {}, new Set([MSG_2.toLowerCase()]));
    expect(synced.map).toEqual({ [MSG_2.toLowerCase()]: { [AGENT_STATUS_EYE]: [AGENT_LOWER] } });
    expect(synced.events).toEqual([]);
    expect(synced.nextDueAtMs).toBe(T0 + 1 + AGENT_STATUS_SWAP_WINDOW_MS);
    const paired = offerReactionChange(synced.map, synced.gate, {
      change: { ...CHECK_ON, messageId: MSG_2 }, source: "live", nowMs: T0 + 2,
    }, CTX);
    expect(paired.events.map((event) => event.type)).toEqual(["swap"]);
    expect(paired.gate.pending).toHaveLength(0);
  });

  it("a resync wrote the end state while held: the pair is no swap and does not move", () => {
    const first = run([{ change: EYE_OFF, source: "live", nowMs: T0 }], inside());
    // 다시 맞추기가 끝 상태(👀 없음 · ✅ 있음)를 지도에 먼저 적었다.
    const resynced = mapWith(["👍", [HUMAN]], [AGENT_STATUS_CHECK, [AGENT]]);
    const out = offerReactionChange(resynced, first.gate, { change: CHECK_ON, source: "live", nowMs: T0 + 20 }, CTX);
    expect(out.events.filter((e) => e.type === "swap")).toHaveLength(0);
    expect(out.events.map((e) => e.type === "change" && e.read.kind)).toEqual(["none", "none"]);
    expect(plays(out.events)).toBe(0);
    expect(out.gate.slots).toHaveLength(0);
    expect(out.gate.pending).toHaveLength(0);
    expect(out.map).toBe(resynced);
  });

  it("the agent's ✅ is already there (an earlier run): only the removal moves", () => {
    const start = mapWith(["👍", [HUMAN]], [AGENT_STATUS_CHECK, [AGENT]], [AGENT_STATUS_EYE, [AGENT]]);
    const out = run([
      { change: EYE_OFF, source: "live", nowMs: T0 },
      { change: CHECK_ON, source: "live", nowMs: T0 + 20 },
    ], start);
    expect(out.events.filter((e) => e.type === "swap")).toHaveLength(0);
    expect(out.events.map((e) => e.type === "change" && e.read.kind)).toEqual(["chip-removed", "none"]);
    expect(out.events.map((e) => e.motion.play)).toEqual([true, false]);
    expect(out.gate.slots).toHaveLength(1);
    expect(chipOrder(out.map)).toEqual(["👍", AGENT_STATUS_CHECK]);
  });

  it("another run still holds 👀 and only ✅ comes: it waits, then lands alone", () => {
    const out = run([{ change: CHECK_ON, source: "live", nowMs: T0 }], inside());
    expect(out.events).toHaveLength(0);
    const done = releaseDueReactionChanges(out.map, out.gate, T0 + AGENT_STATUS_SWAP_WINDOW_MS, CTX);
    expect(done.events.map((e) => e.type === "change" && e.read.kind)).toEqual(["chip-added"]);
    expect(chipOrder(done.map)).toEqual(["👍", AGENT_STATUS_EYE, AGENT_STATUS_CHECK]);
  });

  it("leaving while held: end state only, no motion", () => {
    const out = run([{ change: EYE_OFF, source: "live", nowMs: T0 }], inside());
    const left = drainReactionMotionGate(out.map, out.gate);
    expect(chipOrder(left.map)).toEqual(["👍"]);
    expect(left.gate).toEqual(emptyReactionMotionGate());
  });

  it("a deleted message drops what was held for it", () => {
    const out = run([{ change: CHECK_ON, source: "live", nowMs: T0 }], inside());
    expect(out.gate.pending).toHaveLength(1);
    const gate = dropPendingReactionChanges(out.gate, MSG);
    expect(gate.pending).toHaveLength(0);
    const other = dropPendingReactionChanges(out.gate, "00000000-0000-0000-0000-000000000000");
    expect(other).toBe(out.gate);
  });
});
