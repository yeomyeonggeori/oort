import { describe, expect, it } from "vitest";
import { ASSISTANT_COLUMNS, ASSISTANT_SHEETS, assistantLapMs, assistantRows, assistantTracks, isAssistantBrand } from "./assistantMotion";

const sheets = Object.entries(ASSISTANT_SHEETS).flatMap(([brand, moods]) => Object.entries(moods).map(([mood, sheet]) => [`${brand} ${mood}`, sheet] as const));

describe("비서들의 움직임 표", () => {
  it.each(sheets)("%s: 칸을 왼쪽 위부터 하나씩, 제 시간만큼 보인다", (_, sheet) => {
    const { column, row } = assistantTracks(sheet);
    expect(column).toHaveLength(sheet.frames * 2);
    const lap = assistantLapMs(sheet);
    for (let frame = 0; frame < sheet.frames; frame += 1) {
      const [from, to] = [column[frame * 2]!, column[frame * 2 + 1]!];
      expect(Math.abs(row[frame * 2]![1]) * ASSISTANT_COLUMNS + Math.abs(from[1])).toBe(frame);
      expect(to[1]).toBe(from[1]);
      const rest = frame + 1 === sheet.frames ? sheet.rest ?? 0 : 0;
      expect((to[0] - from[0]) * lap).toBeCloseTo(1000 / sheet.fps + rest, 6);
    }
    expect([column[0]![0], column[column.length - 1]![0]]).toEqual([0, 1]);
    // 네이티브의 표는 뒤로 가는 때를 받지 않는다.
    expect(column.every(([at], point) => point === 0 || at >= column[point - 1]![0])).toBe(true);
    expect(Math.max(...row.map(([, value]) => -value))).toBe(assistantRows(sheet) - 1);
  });

  it("움직임이 있는 비서는 다섯이다", () => {
    expect((["muse", "dots", "grokbot", "pickle", "hermes", "claude", null] as const).filter(isAssistantBrand)).toEqual(["muse", "dots", "grokbot", "pickle", "hermes"]);
  });
});
