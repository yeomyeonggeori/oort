import { describe, expect, it } from "vitest";
import { attachmentLayout } from "./attachmentLayout";

const phone = { mine: false, cornerPosition: "single", tileSizes: { 2: 136, 3: 88 } } as const;
const round = { topLeft: 18, topRight: 18, bottomLeft: 18, bottomRight: 18 };
const square = { topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 };

describe("attachmentLayout", () => {
  it("A-1, A-3: one photo, video or file inherits the message joins", () => {
    for (const kind of ["photo", "video", "file"] as const) {
      const blocks = attachmentLayout({
        ...phone, cornerPosition: "middle",
        photoCount: kind === "photo" ? 1 : 0, cards: kind === "photo" ? [] : [kind],
      });
      expect(blocks).toEqual([{
        kind, corners: { ...round, topLeft: 4, bottomLeft: 4 }, gapBefore: 0, isBottom: true, grid: null,
      }]);
    }
  });

  it("A-2: two tiles share only the four outside corners", () => {
    const [block] = attachmentLayout({ ...phone, photoCount: 2, mine: true, cornerPosition: "first" });
    expect(block.grid).toMatchObject({ columns: 2, gap: 2, tiles: [
      { width: 136, height: 136, corners: { ...square, topLeft: 18, bottomLeft: 18 } },
      { width: 136, height: 136, corners: { ...square, topRight: 18, bottomRight: 4 } },
    ] });
  });

  it("A-2: the first of three spans both columns including the gap", () => {
    const [block] = attachmentLayout({ ...phone, photoCount: 3, cornerPosition: "last" });
    expect(block.grid!.tiles).toMatchObject([
      { row: 0, column: 0, span: 2, width: 274, height: 136, corners: { ...square, topLeft: 4, topRight: 18 } },
      { row: 1, column: 0, span: 1, corners: { ...square, bottomLeft: 18 } },
      { row: 1, column: 1, span: 1, corners: { ...square, bottomRight: 18 } },
    ]);
  });

  it("A-2: five leave the opposite bottom cell empty on either side", () => {
    for (const mine of [false, true]) {
      const [block] = attachmentLayout({ ...phone, photoCount: 5, mine });
      expect(block.grid!.columns).toBe(3);
      expect(block.grid!.tiles.map(t => t.span)).toEqual([1, 1, 1, 1, 1]);
      expect(block.grid!.tiles.slice(3)).toMatchObject(mine ? [
        { column: 1, corners: square }, { column: 2, corners: { ...square, bottomRight: 18 } },
      ] : [
        { column: 0, corners: { ...square, bottomLeft: 18 } }, { column: 1, corners: square },
      ]);
    }
  });

  it.each([[6, 0], [7, 1], [12, 6]])("A-2: %i photos show the remainder on tile six only", (photoCount, more) => {
    const [block] = attachmentLayout({ ...phone, photoCount });
    const tiles = block.grid!.tiles;
    expect(tiles.map(t => t.more)).toEqual([0, 0, 0, 0, 0, more]);
    expect(tiles.map(t => t.corners)).toEqual([
      { ...square, topLeft: 18 }, square, { ...square, topRight: 18 },
      { ...square, bottomLeft: 18 }, square, { ...square, bottomRight: 18 },
    ]);
    expect(tiles[5]).toMatchObject({ width: 88, height: 88 });
  });

  it("A-3: a file below the grid owns the indicators", () => {
    const blocks = attachmentLayout({ ...phone, photoCount: 4, cards: ["file"], tileSizes: { 2: 176, 3: 112 } });
    expect(blocks).toMatchObject([
      { kind: "grid", isBottom: false, corners: { ...round, bottomLeft: 4 } },
      { kind: "file", isBottom: true, gapBefore: 2, corners: { ...round, topLeft: 4 } },
    ]);
    expect(blocks[0].grid!.tiles[2]).toMatchObject({ width: 176, corners: { ...square, bottomLeft: 4 } });
  });

  it("A-4: text and photo join on the sender side, indicators follow the last block", () => {
    const input = { ...phone, mine: true, hasText: true, photoCount: 1 };
    expect(attachmentLayout(input)).toMatchObject([
      { kind: "text", gapBefore: 0, isBottom: false, corners: { ...round, bottomRight: 4 } },
      { kind: "photo", gapBefore: 2, isBottom: true, corners: { ...round, topRight: 4 } },
    ]);
    expect(attachmentLayout({ ...input, cards: ["video", "file"], hasLink: true })
      .map(b => [b.kind, b.isBottom])).toEqual([
      ["text", false], ["photo", false], ["video", false], ["file", false], ["link", true],
    ]);
  });
});
