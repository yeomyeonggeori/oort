import { describe, expect, it } from "vitest";
import { bubbleLayout, type BubbleRow } from "./bubbleLayout";

const start = new Date(2026, 0, 12, 10, 41).getTime();
function row(seconds: number, fields: Partial<BubbleRow> = {}): BubbleRow {
  return { kind: "message", authorMemberId: "a", createdAtMs: start + seconds * 1000, ...fields };
}

const base = { screen: "phone", conversation: "channel", viewerMemberId: "viewer" } as const;
const round = { topLeft: 18, topRight: 18, bottomLeft: 18, bottomRight: 18 };

describe("bubbleLayout", () => {
  it("M-2: 작성자 ID 대소문자를 무시하고 바로 앞 글과 3분 미만, 분이 바뀔 때만 시각을 남긴다", () => {
    const current = row(179, { authorMemberId: "A" });
    expect(bubbleLayout({ ...base, rows: [row(0), current, row(358)] })[1]).toMatchObject({
      shapePosition: "middle", showTime: true, showName: false, avatarSize: 0,
    });
    for (const next of [row(180), row(181), row(-1), row(1, { authorMemberId: "b" })]) {
      expect(bubbleLayout({ ...base, rows: [row(0), next] })[0]).toMatchObject({ shapePosition: "single", showTime: true });
    }
    expect(bubbleLayout({ ...base, rows: [row(59), row(60)] })[0]).toMatchObject({
      shapePosition: "first", showTime: true,
    });
    const next = row(1, { kind: "pending" });
    expect(bubbleLayout({ ...base, rows: [row(0), next] })[0]!.showTime).toBe(false);
    expect(bubbleLayout({ ...base, rows: [row(0), { ...next, startsGroup: true }] })[0]!.showTime).toBe(true);
  });

  it("보내는 중인 글은 어림 시각이 앞 글보다 조금 앞서도 이어진다 (#5641)", () => {
    const echo = (seconds: number) => bubbleLayout({ ...base, rows: [row(0), row(seconds, { kind: "pending" })] })[1]!.shapePosition;
    expect([echo(-1), echo(-179)]).toEqual(["last", "last"]);
    // 못 보낸 채 남은 옛 글은 잇지 않는다.
    expect(echo(-180)).toBe("single");
  });

  it("날짜 줄이 없어도 자정을 넘지 않는다", () => {
    const createdAtMs = new Date(2026, 0, 13).getTime();
    const current = row(0, { createdAtMs: createdAtMs - 1 });
    expect(bubbleLayout({ ...base, rows: [current, row(0, { createdAtMs })] })[0]!.shapePosition).toBe("single");
  });

  it.each(["day", "unread", "recovery", "system", "working"] as const)("%s 양쪽을 끊는다", (kind) => {
    const divider = { ...row(1), kind };
    const layouts = bubbleLayout({ ...base, rows: [row(0), divider, row(2)] });
    for (const index of [0, 2]) expect(layouts[index]).toMatchObject({
      shapePosition: "single", cornerPosition: "single", showName: true, avatarSize: 28, showTime: true,
    });
    expect(layouts[1]).toBeNull();
  });

  it("C-1b: 보낸 쪽만 작아지고 설정 반경을 넘지 않는다", () => {
    const first = bubbleLayout({ ...base, rows: [row(0), row(1)] })[0]!;
    expect(first.corners).toEqual({ ...round, bottomLeft: 4 });
    const last = { ...base, rows: [row(0), row(1)] };
    expect(bubbleLayout(last)[1]!.corners).toEqual({ ...round, topLeft: 4 });
    expect(bubbleLayout({ ...last, viewerMemberId: "a" })[1]!.corners).toEqual({ ...round, topRight: 4 });
    const middle = { ...last, rows: [...last.rows, row(2)], viewerMemberId: "a" };
    expect(bubbleLayout(middle)[1]).toMatchObject({
      cornerPosition: "middle", corners: { ...round, topRight: 4, bottomRight: 4 },
    });
    expect(bubbleLayout({ ...middle, radius: 22 })[1]!.corners).toEqual({
      topLeft: 22, topRight: 4, bottomLeft: 22, bottomRight: 4,
    });
    expect(bubbleLayout({ ...middle, radius: 3 })[1]!.corners).toEqual({
      topLeft: 3, topRight: 3, bottomLeft: 3, bottomRight: 3,
    });
  });

  it.each(["hasReactions", "hasThreadRow"] as const)("R-5a: %s 아래 모서리만 끊는다", (key) => {
    const marked = row(1, { [key]: true });
    expect(bubbleLayout({ ...base, rows: [row(0), marked, row(2)] })[1]).toMatchObject({
      shapePosition: "middle", cornerPosition: "last", corners: { ...round, topLeft: 4 },
      showTime: false, avatarSize: 0, showName: false,
    });
    expect(bubbleLayout({ ...base, rows: [marked, row(2), row(3)] })[1]).toMatchObject({
      shapePosition: "middle", cornerPosition: "first", corners: { ...round, bottomLeft: 4 },
      showName: false, avatarSize: 0, showTime: false,
    });
  });

  it.each(["fullCard", "codeBlock", "table", "largeEmoji"] as const)("%s 앞뒤는 R", (content) => {
    const block = row(1, { content });
    expect(bubbleLayout({ ...base, rows: [row(0), block] })[0]!.corners).toEqual(round);
    expect(bubbleLayout({ ...base, rows: [row(0), block, row(2)] })[1]).toMatchObject({
      shapePosition: "middle", cornerPosition: "single", corners: round,
    });
    expect(bubbleLayout({ ...base, rows: [block, row(2)] })[1]!.corners).toEqual(round);
  });

  const card = (seconds: number) => row(seconds, { content: "fullCard" });
  const bare = { showName: false, avatarSize: 0, showTime: false };

  it.each([["phone", 28], ["desktop", 36]] as const)("M-4 · D-3b: %s 끝의 넓은 카드 앞에 사진 %i을 둔다", (screen, face) => {
    const other = row(31, { authorMemberId: "b" });
    const rows = [row(0), row(15), card(30), other];
    expect(bubbleLayout({ ...base, screen, rows })).toMatchObject([
      { showName: true, avatarSize: 0 }, { showName: false, avatarSize: face },
      { ...bare, shapePosition: "last" }, { showName: true, avatarSize: face },
    ]);
    expect(bubbleLayout({ ...base, screen, rows: [row(0), card(30), other] })).toMatchObject([
      { showName: true, avatarSize: face }, bare, { showName: true, avatarSize: face },
    ]);
  });

  it("넓은 카드가 앞뒤와 사이에 이어져도 첫 말풍선에 이름, 마지막에 사진을 둔다", () => {
    const rows = [card(0), card(1), row(2), card(3), card(4), row(5), card(6), card(7)];
    expect(bubbleLayout({ ...base, rows })).toMatchObject([
      bare, bare, { showName: true, avatarSize: 0 }, bare, bare, { showName: false, avatarSize: 28 }, bare, bare,
    ]);
    expect(bubbleLayout({ ...base, rows: [card(0)] })).toMatchObject([bare]);
  });

  it.each(["codeBlock", "table", "largeEmoji"] as const)("%s에는 이름과 사진을 둔다", (content) => {
    expect(bubbleLayout({ ...base, rows: [card(0), row(1, { content }), card(2)] })[1])
      .toMatchObject({ showName: true, avatarSize: 28 });
  });

  it.each([
    ["phone", "dm", false, 0],
    ["phone", "groupDm", true, 28],
    ["phone", "channel", true, 28],
    ["desktop", "dm", false, 36],
    ["desktop", "groupDm", true, 36],
    ["desktop", "channel", true, 36],
  ] as const)("M-2~4, D-2, D-3b: %s %s", (screen, conversation, showName, avatarSize) => {
    const options = { ...base, screen, conversation, rows: [row(0), row(1)] };
    expect(bubbleLayout(options)[0]).toMatchObject({
      shapePosition: "first", showName, avatarSize: 0,
    });
    expect(bubbleLayout(options)[1]).toMatchObject({
      shapePosition: "last", showName: false, avatarSize,
    });
    expect(bubbleLayout({ ...options, rows: [row(0)], viewerMemberId: "a" })[0]).toMatchObject({ showName: false, avatarSize: 0 });
  });
});
