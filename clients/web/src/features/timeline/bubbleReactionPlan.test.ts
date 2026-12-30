import { describe, expect, it } from "vitest";
import { bubbleReactionPlan, type PillSlot } from "./bubbleReactionPlan";

// 웹 말풍선 꼴의 반응 알약 줄(ADR-0189 증보 8 R-1 · R-5 ~ R-7, #6974). 값은 확정 시안의 장면 값이다.
const plan = (bubbleWidth: number, faceWidths: number[], over: Partial<Parameters<typeof bubbleReactionPlan>[0]> = {}) =>
  bubbleReactionPlan({ bubbleWidth, faceWidths, mine: false, emojiOnly: false, expanded: false, ...over });
const kinds = (rows: PillSlot[][]) => rows.map((row) => row.map((slot) => slot.kind));

describe("bubbleReactionPlan", () => {
  it("R-1: 받은 글은 왼쪽 끝에서 5 + 틈 2 = 첫 면 7, 내 글은 오른쪽 끝에서 8 + 2 = 10, 다음 글까지 틈 끝 아래 16 + 14 = 30", () => {
    const other = plan(200, [25, 33, 41]);
    expect(other).toMatchObject({ edge: 7, hang: 16, lift: false, center: false, hidden: 0 });
    expect(kinds(other.rows)).toEqual([["reaction", "reaction", "reaction"]]);
    expect(plan(200, [25, 33, 41], { mine: true }).edge).toBe(10);
  });

  it.each([
    // 말풍선 폭 · 받은 글 첫 면 · 내 글 첫 면 · 시각 올림 (R-6 ①②③)
    [53, 7, 10, false],
    [52, 13.5, 13.5, false],
  ] as const)("R-6 알약 하나, 말풍선 %i", (width, other, mine, lift) => {
    expect(plan(width, [25])).toMatchObject({ edge: other, lift });
    expect(plan(width, [25], { mine: true })).toMatchObject({ edge: mine, lift });
  });

  it("R-6 ③: 알약 줄이 말풍선보다 넓으면 보낸 쪽 끝(틈 2 안)에서 화면 가운데 쪽으로 자라고 시각 · 보내기 표시가 10 올라간다", () => {
    for (const mine of [false, true]) expect(plan(45, [25, 25, 25], { mine })).toMatchObject({ edge: 2, lift: true });
  });

  it("이모지만 있는 글은 말풍선 안에 들면 가운데, 2만 겹친다(다음 글까지 34)", () => {
    expect(plan(61, [25], { mine: true, emojiOnly: true })).toMatchObject({ center: true, hang: 20, lift: false });
  });

  it("R-7 데스크탑: 세 줄까지 줄바꿈, 넘치면 마지막 줄 끝에 「+N」, 다음 글까지 86", () => {
    const folded = plan(200, Array(20).fill(33));
    expect(folded.rows).toHaveLength(3);
    expect(folded.rows.at(-1)?.at(-1)?.kind).toBe("more");
    expect(folded.hang + 14).toBe(86);
    const shown = folded.rows.flat().filter((slot) => slot.kind === "reaction").length;
    expect(shown + folded.hidden).toBe(20);
    expect(folded.hidden).toBeGreaterThan(0);
    const open = plan(200, Array(20).fill(33), { expanded: true });
    expect(open.rows.flat().filter((slot) => slot.kind === "reaction")).toHaveLength(20);
    expect(open.rows.at(-1)?.at(-1)?.kind).toBe("collapse");
  });

  it("반응이 몇 개든 세 줄 이하이고, 보인 반응 + 「+N」 = 전체이며, 「+N」은 마지막 칸이다", () => {
    for (let count = 1; count <= 40; count++) {
      for (const width of [45, 120, 200, 420, 560]) {
        const result = plan(width, Array(count).fill(33));
        const slots = result.rows.flat();
        expect(result.rows.length).toBeLessThanOrEqual(3);
        expect(slots.filter((slot) => slot.kind === "reaction").length + result.hidden).toBe(count);
        expect(slots.findIndex((slot) => slot.kind === "more")).toBe(result.hidden > 0 ? slots.length - 1 : -1);
      }
    }
  });
});
