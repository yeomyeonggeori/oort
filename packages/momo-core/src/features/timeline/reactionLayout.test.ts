import { describe, expect, it } from "vitest";
import { reactionLayout, reactionPillMetrics } from "./reactionLayout";

function layout(bubbleWidth: number, count: number, options: Partial<Parameters<typeof reactionLayout>[0]> = {}) {
  return reactionLayout({
    bubbleWidth, faceWidths: Array(count).fill(25), mine: false, screen: "phone", expanded: false,
    ...options,
  });
}

describe("reactionLayout", () => {
  it.each([
    [1, false, 25, 29, 31],
    [2, true, 33, 37, 39],
    [9, true, 33, 37, 39],
    [10, true, 41, 45, 47],
  ] as const)("R-1 count %i", (count, showCount, faceWidth, width, hitWidth) => {
    expect(reactionPillMetrics(count)).toEqual({ showCount, faceWidth, width, hitWidth });
  });

  it("R-1 / R-5 keeps hit areas adjacent and leaves 14 below the rim", () => {
    const { rows, nextGap } = layout(200, 3, { faceWidths: [25, 33, 41] });
    expect(rows[0]).toEqual({
      width: 115, y: -8,
      pills: [
        { kind: "reaction", x: 5, width: 29, hitWidth: 31 },
        { kind: "reaction", x: 36, width: 37, hitWidth: 39 },
        { kind: "reaction", x: 75, width: 45, hitWidth: 47 },
      ],
    });
    expect(nextGap).toBe(30);
    expect(nextGap - (rows[0].y + 24)).toBe(14);
  });

  it.each([
    // bubble, received x, sent x, metadata lift
    [45, 8, 8, 0],
    [52, 11.5, 11.5, 0],
    [53, 5, 16, 0],
    [54, 5, 17, 0],
  ])("M-2 / R-6 one pill at %i", (width, received, sent, lift) => {
    for (const mine of [false, true]) {
      const result = layout(width, 1, { mine });
      expect(result.rows[0].pills[0].x).toBe(mine ? sent : received);
      expect(result.metadataLift).toBe(lift);
    }
  });

  it.each([
    [45, 0, -46, 10],
    [90, 0, -1, 10],
    [91, 0, 0, 0],
    [92, 0.5, 0.5, 0],
  ])("R-6 three pills at %i", (width, received, sent, lift) => {
    for (const mine of [false, true]) {
      const result = layout(width, 3, { mine });
      expect(result.rows[0].width).toBe(91);
      expect(result.rows[0].pills[0].x).toBe(mine ? sent : received);
      expect(result.metadataLift).toBe(lift);
    }
  });

  it("R-6 centers reactions below bare emoji", () => {
    const result = layout(61, 1, { mine: true, emojiOnly: true });
    expect(result.rows[0]).toMatchObject({ y: -2, pills: [{ x: 16 }] });
    expect(result.nextGap).toBe(36);
  });

  it.each([[45, 3], [168, 3], [169, 2], [170, 2]])("R-7 phone at %i", (width, hidden) => {
    const { rows, hiddenCount } = layout(width, 6);
    expect(rows).toHaveLength(1);
    expect(hiddenCount).toBe(hidden);
    expect(rows[0].pills).toHaveLength(6 - hidden + 1);
    expect(rows[0].pills.at(-1)).toMatchObject({ kind: "more", width: 35 });
  });

  it("R-7 shows all four if they fit without a control", () => {
    expect(layout(45, 4).hiddenCount).toBe(0);
    expect(layout(45, 4, { faceWidths: [25, 25, 25, 41] }).hiddenCount).toBe(1);
  });

  it("R-7 expands in place and includes the measured collapse control", () => {
    const result = layout(45, 6, { expanded: true, controlFaceWidth: 34 });
    expect(result.hiddenCount).toBe(0);
    expect(result.rows.map(row => row.y)).toEqual([-8, 20]);
    expect(result.rows[1].pills.at(-1)).toMatchObject({ kind: "collapse", width: 38 });
    expect(result.nextGap).toBe(58);
  });

  it("R-7 desktop reserves more only on overflow and aligns rows to the sent edge", () => {
    const options = { screen: "desktop", mine: true } as const;
    const full = layout(150, 12, options);
    expect(full.hiddenCount).toBe(0);
    expect(full.rows[2].pills.at(-1)?.kind).toBe("reaction");
    const result = layout(150, 13, options);
    expect(result.hiddenCount).toBe(2);
    expect(result.rows.map(row => row.y)).toEqual([-8, 20, 48]);
    // The widest row is 128. Center the block with 11 on each side and align right.
    expect(result.rows.map(row => row.pills[0].x)).toEqual([17, 17, 11]);
    expect(result.rows[2].pills.at(-1)?.kind).toBe("more");
    expect(result.nextGap).toBe(86);
    expect(layout(150, 13, { ...options, expanded: true }).rows).toHaveLength(4);
  });

  it("reserves no space without reactions", () => {
    expect(layout(45, 0, { expanded: true })).toEqual({
      rows: [], hiddenCount: 0, metadataLift: 0, nextGap: 0,
    });
  });
});
