import { beforeEach, describe, expect, it } from "vitest";
import { emptyReactions, type ReactionMap } from "@momo/core/features/timeline/reactions";
import type { ReactionMotionSlot } from "@momo/core/features/timeline/reactionMotion";
import {
  currentReactionChipSeq,
  decideReactionChipMotion,
  ingestReactionChange,
  reactionChipNoteSince,
  resetReactionChipMotionForTests,
  type ReactionChipNote,
} from "./reactionChipMotion";

// 반응 칩 움직임의 장부와 허락(#6847). 화면 없이 도는 표 시험이다. 실제 엔진의 움직임 값은
// `reactionChipMotion.browser.test.ts` 가 잰다.

const MSG = "00000000-0000-4000-8000-000000000001";
const ME = "11111111-2222-3333-4444-555555555555";
const OTHER = "aaaaaaaa-bbbb-cccc-dddd-000000000001";

beforeEach(() => resetReactionChipMotionForTests());

describe("장부: 지도를 바꾸는 문", () => {
  it("실시간 · 내 손의 실제 변화만 적고, 되돌아온 같은 변화와 불러오기 · 되돌림은 적지 않는다", () => {
    let map: ReactionMap = emptyReactions();
    map = ingestReactionChange(map, { messageId: MSG, memberId: ME, emoji: "👍", action: "added" }, "mine", 1000);
    expect(currentReactionChipSeq()).toBe(1);
    expect(reactionChipNoteSince(MSG.toUpperCase(), "👍", 0)).toEqual({ seq: 1, kind: "chip-added", source: "mine", occurredAtMs: 1000, countAfter: 1 });
    // 서버가 되돌려 보낸 같은 변화: 지도도 장부도 그대로.
    const echoed = ingestReactionChange(map, { messageId: MSG.toUpperCase(), memberId: ME.toUpperCase(), emoji: "👍", action: "added" }, "live", 1010);
    expect(echoed).toBe(map);
    expect(currentReactionChipSeq()).toBe(1);
    for (const source of ["initial", "resync", "backfill"] as const) {
      map = ingestReactionChange(map, { messageId: MSG, memberId: OTHER, emoji: "🎉", action: map[MSG]?.["🎉"] ? "removed" : "added" }, source);
    }
    expect(currentReactionChipSeq()).toBe(1);
    expect(reactionChipNoteSince(MSG, "🎉", 0)).toBeNull();
    map = ingestReactionChange(map, { messageId: MSG, memberId: OTHER, emoji: "👍", action: "added" }, "live", 2000);
    expect(reactionChipNoteSince(MSG, "👍", 1)).toMatchObject({ seq: 2, kind: "count-up", countAfter: 2, source: "live" });
    expect(reactionChipNoteSince(MSG, "👍", 2)).toBeNull();
  });
});

describe("허락", () => {
  const note = (over: Partial<ReactionChipNote> = {}): ReactionChipNote => ({ seq: 1, kind: "chip-added", source: "live", occurredAtMs: 10_000, countAfter: 1, ...over });
  const base = { nowMs: 10_000, reducedMotion: false, onScreen: true, scrolling: false };

  it("동작 줄이기 · 화면 밖 · 1초 지난 변화는 0", () => {
    expect(decideReactionChipMotion({ ...base, note: note(), reducedMotion: true }, [], 240).grant.play).toBe(false);
    expect(decideReactionChipMotion({ ...base, note: note(), onScreen: false }, [], 240).grant.play).toBe(false);
    expect(decideReactionChipMotion({ ...base, note: note({ occurredAtMs: 8_999 }) }, [], 240).grant.play).toBe(false);
    expect(decideReactionChipMotion({ ...base, note: note({ occurredAtMs: 9_000 }) }, [], 240).grant.play).toBe(true);
  });

  it("스크롤 중이면 실시간 도착은 0, 내 손은 셈 밖이고 늘 움직인다(자리를 청하지 않는다)", () => {
    expect(decideReactionChipMotion({ ...base, note: note(), scrolling: true }, [], 240).grant.play).toBe(false);
    const full: ReactionMotionSlot[] = [0, 40, 80].map((d) => ({ startsAtMs: 10_000 + d, endsAtMs: 10_240 + d }));
    const mine = decideReactionChipMotion({ ...base, note: note({ source: "mine" }), scrolling: true }, full, 240);
    expect(mine.grant).toEqual({ play: true, order: null, delayMs: 0 });
    expect(mine.slots).toBe(full);
  });

  it("8개가 한꺼번에 오면 셋만(차례 0 · 1 · 2, 늦춤 0 · 40 · 80ms), 나머지 다섯은 0", () => {
    let slots: readonly ReactionMotionSlot[] = [];
    const grants = [];
    for (let i = 0; i < 8; i += 1) {
      const decided = decideReactionChipMotion({ ...base, note: note() }, slots, 240);
      slots = decided.slots;
      grants.push(decided.grant);
    }
    expect(grants.slice(0, 3)).toEqual([0, 40, 80].map((delayMs, order) => ({ play: true, order, delayMs })));
    expect(grants.slice(3).every((grant) => !grant.play)).toBe(true);
  });
});
