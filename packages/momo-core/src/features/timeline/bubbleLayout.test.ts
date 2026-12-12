import { describe, expect, it } from "vitest";
import { bubbleLayout, type BubbleRow } from "./bubbleLayout";

const start = new Date(2026, 0, 12, 10, 41).getTime();
function row(seconds: number, fields: Partial<BubbleRow> = {}): BubbleRow {
  return { kind: "message", authorMemberId: "a", createdAtMs: start + seconds * 1000, ...fields };
}

const base = { current: row(0), screen: "phone", conversation: "channel", mine: false } as const;
const round = { topLeft: 18, topRight: 18, bottomLeft: 18, bottomRight: 18 };

describe("bubbleLayout", () => {
  it("M-2: 바로 앞 글과 3분 미만, 분이 바뀔 때만 시각을 남긴다", () => {
    const current = row(179, { authorMemberId: "A" });
    expect(bubbleLayout({ ...base, previous: row(0), current, next: row(358) })).toMatchObject({
      shapePosition: "middle", showTime: true, showName: false, avatarSize: 0,
    });
    for (const next of [row(180), row(181), row(-1), row(1, { authorMemberId: "b" })]) {
      expect(bubbleLayout({ ...base, next })).toMatchObject({ shapePosition: "single", showTime: true });
    }
    expect(bubbleLayout({ ...base, current: row(59), next: row(60) })).toMatchObject({
      shapePosition: "first", showTime: true,
    });
    const next = row(1, { kind: "pending" });
    expect(bubbleLayout({ ...base, next }).showTime).toBe(false);
    expect(bubbleLayout({ ...base, next: { ...next, startsGroup: true } }).showTime).toBe(true);
  });

  it("날짜 줄이 없어도 자정을 넘지 않는다", () => {
    const createdAtMs = new Date(2026, 0, 13).getTime();
    const current = row(0, { createdAtMs: createdAtMs - 1 });
    expect(bubbleLayout({ ...base, current, next: row(0, { createdAtMs }) }).shapePosition).toBe("single");
  });

  it.each(["day", "unread", "recovery", "system", "working"] as const)("%s 양쪽을 끊는다", (kind) => {
    expect(bubbleLayout({ ...base, previous: { kind }, next: { kind } })).toMatchObject({
      shapePosition: "single", cornerPosition: "single", showName: true, avatarSize: 28, showTime: true,
    });
  });

  it("C-1b: 보낸 쪽만 작아지고 설정 반경을 넘지 않는다", () => {
    const first = bubbleLayout({ ...base, next: row(1) });
    expect(first.corners).toEqual({ ...round, bottomLeft: 4 });
    const last = { ...base, previous: row(0), current: row(1) };
    expect(bubbleLayout(last).corners).toEqual({ ...round, topLeft: 4 });
    expect(bubbleLayout({ ...last, mine: true }).corners).toEqual({ ...round, topRight: 4 });
    const middle = { ...last, next: row(2), mine: true };
    expect(bubbleLayout(middle)).toMatchObject({
      cornerPosition: "middle", corners: { ...round, topRight: 4, bottomRight: 4 },
    });
    expect(bubbleLayout({ ...middle, radius: 22 }).corners).toEqual({
      topLeft: 22, topRight: 4, bottomLeft: 22, bottomRight: 4,
    });
    expect(bubbleLayout({ ...middle, radius: 3 }).corners).toEqual({
      topLeft: 3, topRight: 3, bottomLeft: 3, bottomRight: 3,
    });
  });

  it.each(["hasReactions", "hasThreadRow"] as const)("R-5a: %s 아래 모서리만 끊는다", (key) => {
    const marked = row(1, { [key]: true });
    expect(bubbleLayout({ ...base, previous: row(0), current: marked, next: row(2) })).toMatchObject({
      shapePosition: "middle", cornerPosition: "last", corners: { ...round, topLeft: 4 },
      showTime: false, avatarSize: 0, showName: false,
    });
    expect(bubbleLayout({ ...base, previous: marked, current: row(2), next: row(3) })).toMatchObject({
      shapePosition: "middle", cornerPosition: "first", corners: { ...round, bottomLeft: 4 },
      showName: false, avatarSize: 0, showTime: false,
    });
  });

  it.each(["fullCard", "codeBlock", "table", "largeEmoji"] as const)("%s 앞뒤는 R", (content) => {
    const block = row(1, { content });
    expect(bubbleLayout({ ...base, next: block }).corners).toEqual(round);
    expect(bubbleLayout({ ...base, previous: row(0), current: block, next: row(2) })).toMatchObject({
      shapePosition: "middle", cornerPosition: "single", corners: round,
    });
    expect(bubbleLayout({ ...base, previous: block, current: row(2) }).corners).toEqual(round);
  });

  it.each([
    ["phone", "dm", false, 0],
    ["phone", "groupDm", true, 28],
    ["phone", "channel", true, 28],
    ["desktop", "dm", false, 28],
    ["desktop", "groupDm", false, 28],
    ["desktop", "channel", true, 28],
  ] as const)("M-2~4, D-2, D-3b: %s %s", (screen, conversation, showName, avatarSize) => {
    const options = { ...base, screen, conversation };
    expect(bubbleLayout({ ...options, next: row(1) })).toMatchObject({
      shapePosition: "first", showName, avatarSize: 0,
    });
    expect(bubbleLayout({ ...options, previous: row(0), current: row(1) })).toMatchObject({
      shapePosition: "last", showName: false, avatarSize,
    });
    expect(bubbleLayout({ ...options, mine: true })).toMatchObject({ showName: false, avatarSize: 0 });
  });
});
