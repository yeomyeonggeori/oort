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

  it("grows with large text: rows, the fold button and the gap below follow the scale, the overlap does not", () => {
    // 배수 1은 지금 값 그대로다(웹은 넘기지 않는다).
    expect(layout(200, 8, { scale: 1, expanded: true })).toEqual(layout(200, 8, { expanded: true }));
    const { rows, nextGap } = layout(120, 8, { faceWidths: Array(8).fill(25 * 1.6), scale: 1.6 });
    expect(rows).toHaveLength(1);
    expect(rows[0].y).toBe(-8);
    expect(rows[0].pills.at(-1)).toMatchObject({ kind: "more", width: 31 * 1.6 + 4 });
    expect(nextGap - (rows[0].y + 20 * 1.6 + 4)).toBe(14);
    const open = layout(120, 8, { faceWidths: Array(8).fill(25 * 1.6), scale: 1.6, expanded: true });
    expect(open.rows[1].y - open.rows[0].y).toBe(20 * 1.6 + 8);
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
    [114, 11.5, 11.5, 0],
    [115, 5, 16, 0],
    [116, 5, 17, 0],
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
    expect(result.rows[0]).toMatchObject({ y: -4, pills: [{ x: 16 }] });
    expect(result.nextGap).toBe(34);
    expect(result.metadataLift).toBe(0);
  });

  it.each([[3, 91, 0], [6, 128, 3]])("R-6 / R-7 keeps %i reactions inside the phone edges", (count, width, hidden) => {
    for (const mine of [false, true]) {
      const { rows, metadataLift, hiddenCount } = layout(48, count, { mine, emojiOnly: true });
      expect(rows).toHaveLength(1);
      expect(hiddenCount).toBe(hidden);
      expect(metadataLift).toBe(10);
      expect(rows[0].width).toBe(width);
      const pills = rows[0].pills;
      expect(pills[0].x).toBe(mine ? 48 - width : 0);
      const last = pills.at(-1)!;
      expect(last.kind).toBe(hidden ? "more" : "reaction");
      expect(last.x + last.width).toBe(mine ? 48 : width);
    }
  });

  it.each([[174, 3], [175, 2], [176, 2]])("R-7 sent phone row at %i", (width, hidden) => {
    // Four pills and the control need 159, plus 8 on each side.
    expect(layout(width, 6, { mine: true }).hiddenCount).toBe(hidden);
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

  it("R-6 / R-7 centers the expanded phone container at equal available and bubble widths", () => {
    const result = layout(128, 5, { mine: true, expanded: true });
    expect(result.rows.map(row => row.width)).toEqual([122, 66]);
    expect(result.rows.map(row => row.pills[0].x)).toEqual([6, 62]);
    expect(result.metadataLift).toBe(0);
  });

  it("R-6 / R-7 lifts the time when only the desktop container overflows", () => {
    const result = layout(125, 5, { screen: "desktop" });
    expect(result.rows.map(row => row.width)).toEqual([122, 29]);
    expect(result.rows.map(row => row.pills[0].x)).toEqual([0, 0]);
    expect(result.metadataLift).toBe(10);
  });

  it("R-7 desktop reserves more only on overflow and aligns rows to the sent edge", () => {
    const options = { screen: "desktop", mine: true } as const;
    const full = layout(150, 12, options);
    expect(full.hiddenCount).toBe(0);
    expect(full.rows[2].pills.at(-1)?.kind).toBe("reaction");
    const result = layout(150, 13, options);
    expect(result.hiddenCount).toBe(2);
    expect(result.rows.map(row => row.y)).toEqual([-8, 20, 48]);
    expect(result.rows.map(row => row.pills[0].x)).toEqual([20, 20, 14]);
    expect(result.rows[2].pills.at(-1)?.kind).toBe("more");
    expect(result.nextGap).toBe(86);
    expect(layout(150, 13, { ...options, expanded: true }).rows).toHaveLength(4);
  });

  it("R-7 keeps wrapped received rows at the usual inset", () => {
    const { rows } = layout(140, 13, { screen: "desktop" });
    expect(rows.map(row => row.pills[0].x)).toEqual([5, 5, 5]);
  });

  it("reserves no space without reactions", () => {
    expect(layout(45, 0, { expanded: true })).toEqual({
      rows: [], hiddenCount: 0, metadataLift: 0, nextGap: 0,
    });
  });
});
