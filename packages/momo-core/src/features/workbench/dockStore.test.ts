import { describe, expect, it } from "vitest";
import {
  CHAT_MIN_HEIGHT_PX,
  CHAT_MIN_WIDTH_PX,
  DOCK_GAP_PX,
  DOCK_MIN_HEIGHT_PX,
  DOCK_MIN_WIDTH_PX,
  DOCK_NARROW_PX,
  DOCK_RATIO_STEPS,
  DOCK_WIDTH_STEPS,
  defaultDockPrefs,
  dockDropAt,
  dockPlaceNow,
  dockSize,
  nudgeDock,
  readDockPrefs,
  resizeDock,
  serializeDockPrefs,
  toggleDockSize,
  type DockPrefs,
} from "./dockStore";

/** 1440×860 창: 목록 324와 오른쪽 틈 8, 창 머리 40과 아래 틈 8을 뺀 자리. */
const BOX = { width: 1108, height: 812 };
const start = defaultDockPrefs();

describe("저장: 옛 값 이어받기와 못 읽는 값", () => {
  it("처음은 대화 오른쪽, 폭 500", () => {
    expect(readDockPrefs(null, null)).toEqual({ v: 2, place: "right", width: 500, ratio: 0.4, view: null });
  });

  it("앞 판(v1)의 높이 비율은 아래 자리의 높이로 이어받는다. 자리는 처음 값이다", () => {
    const prefs = readDockPrefs(null, '{"v":1,"ratio":0.55}');
    expect(prefs).toEqual({ ...start, ratio: 0.55 });
    // 앞 판에서 812 높이의 판이 447px이던 도크는 아래로 옮겨도 447px이다.
    expect(dockSize(prefs, BOX).height).toBe(Math.round(0.55 * 812));
  });

  it("새 항목이 있으면 그것이 이긴다", () => {
    const raw = serializeDockPrefs({ ...start, place: "bottom", width: 612, ratio: 0.3 });
    expect(readDockPrefs(raw, '{"v":1,"ratio":0.55}')).toMatchObject({ place: "bottom", width: 612, ratio: 0.3 });
  });

  it("나눠 둔 모습도 함께 왕복한다", () => {
    const view = { show: ["p2", "p5"], shares: [0.25, 0.75], way: "column" as const, focused: "p5", solo: true };
    expect(readDockPrefs(serializeDockPrefs({ ...start, view }), null).view).toEqual(view);
  });

  it("읽지 못하는 원문은 처음 값이다", () => {
    for (const raw of ["", "{", "[]", "null", "7", '{"v":3,"place":"bottom"}', '{"place":"bottom"}']) {
      expect(readDockPrefs(raw, null)).toEqual(start);
      expect(readDockPrefs(null, raw)).toEqual(start);
    }
    for (const old of ['{"v":1,"ratio":1}', '{"v":1,"ratio":"0.5"}', '{"v":1,"ratio":-1}', '{"v":1}']) {
      expect(readDockPrefs(null, old)).toEqual(start);
    }
  });

  it("칸 하나가 틀리면 그 칸만 처음 값이다", () => {
    expect(readDockPrefs('{"v":2,"place":"left","width":612,"ratio":9,"view":{"show":[]}}', null)).toEqual({ ...start, width: 612 });
    expect(readDockPrefs('{"v":2,"place":"bottom","width":"612","ratio":0.3}', null)).toEqual({ ...start, place: "bottom", ratio: 0.3 });
  });
});

describe("자리: 좁은 창", () => {
  it("1,160보다 좁으면 아래로 가고, 넓히면 고른 자리로 돌아온다. 고른 자리는 바뀌지 않는다", () => {
    const prefs: DockPrefs = { ...start, place: "right" };
    expect([1440, DOCK_NARROW_PX - 1, 720, DOCK_NARROW_PX, 1440].map((w) => dockPlaceNow(prefs.place, w))).toEqual([
      "right",
      "bottom",
      "bottom",
      "right",
      "right",
    ]);
    expect(prefs.place).toBe("right");
    expect(dockPlaceNow("bottom", 1440)).toBe("bottom");
    // 창 폭을 모르면 고른 자리다.
    expect(dockPlaceNow("right", 0)).toBe("right");
  });

  it("문턱에서도 가장 좁은 터미널 340과 대화 400이 함께 선다", () => {
    const area = DOCK_NARROW_PX - 324 - DOCK_GAP_PX;
    expect(area - DOCK_GAP_PX - CHAT_MIN_WIDTH_PX).toBeGreaterThanOrEqual(DOCK_MIN_WIDTH_PX);
  });
});

describe("크기", () => {
  it("오른쪽은 340보다 좁지 않고, 대화는 400 아래로 줄지 않는다", () => {
    const at = (px: number) => dockSize(resizeDock(start, "right", px, BOX), BOX).width;
    expect(at(10)).toBe(DOCK_MIN_WIDTH_PX);
    expect(at(5000)).toBe(700);
    expect(BOX.width - DOCK_GAP_PX - at(5000)).toBe(CHAT_MIN_WIDTH_PX);
    expect(at(512.4)).toBe(512);
  });

  it("아래는 170보다 낮지 않고, 대화 몫 300을 남긴다", () => {
    const at = (px: number) => dockSize(resizeDock(start, "bottom", px, BOX), BOX).height;
    expect(at(10)).toBe(DOCK_MIN_HEIGHT_PX);
    expect(at(5000)).toBe(BOX.height - CHAT_MIN_HEIGHT_PX);
    expect(at(330)).toBe(330);
  });

  it("창의 높이가 520보다 낮으면 아래 터미널의 바닥이 150이 된다: 입력 칸이 잘리지 않는다 (#8126)", () => {
    const at = (windowHeight: number | undefined) => dockSize(start, { width: 1000, height: 432, windowHeight }).height;
    expect(at(480)).toBe(150);
    expect(at(519)).toBe(150);
    expect(at(520)).toBe(DOCK_MIN_HEIGHT_PX);
    expect(at(undefined)).toBe(DOCK_MIN_HEIGHT_PX);
  });

  it("두 크기를 따로 기억한다", () => {
    const wide = resizeDock(start, "right", 620, BOX);
    const both = resizeDock(wide, "bottom", 400, BOX);
    expect(dockSize(both, BOX)).toEqual({ width: 620, height: 400 });
  });

  it("창을 줄이면 그리는 크기만 줄고, 다시 넓히면 고른 크기로 돌아온다", () => {
    const wide = resizeDock(start, "right", 700, BOX);
    expect(dockSize(wide, { width: 828, height: 560 }).width).toBe(420);
    expect(dockSize(wide, BOX).width).toBe(700);
  });

  it("자리가 두 바닥의 합보다 작으면 터미널의 가장 작은 크기가 이긴다", () => {
    expect(dockSize(start, { width: 500, height: 300 })).toEqual({ width: DOCK_MIN_WIDTH_PX, height: DOCK_MIN_HEIGHT_PX });
  });

  it("판의 크기를 모르거나 값이 수가 아니면 바꾸지 않는다", () => {
    expect(resizeDock(start, "right", 600, { width: 0, height: 0 })).toBe(start);
    expect(resizeDock(start, "bottom", Number.NaN, BOX)).toBe(start);
  });

  it("두 번 누르면 두 단계를 오간다. 어중간한 크기에서도 한쪽에 선다", () => {
    const big = { width: 1500, height: 1200 };
    const width = (px: number) => dockSize(toggleDockSize(resizeDock(start, "right", px, big), "right", big), big).width;
    expect([500, 720, 560, 700].map(width)).toEqual([720, 500, 720, 500]);
    const height = (ratio: number) => toggleDockSize({ ...start, ratio }, "bottom", big).ratio;
    expect(height(DOCK_RATIO_STEPS[0])).toBeCloseTo(DOCK_RATIO_STEPS[1], 3);
    expect(height(DOCK_RATIO_STEPS[1])).toBeCloseTo(DOCK_RATIO_STEPS[0], 3);
    expect(DOCK_WIDTH_STEPS[0]).toBe(start.width);
  });

  it("화살표 한 번은 판의 5%", () => {
    expect(dockSize(nudgeDock(start, "right", 1, BOX), BOX).width).toBe(Math.round(500 + 0.05 * BOX.width));
    expect(dockSize(nudgeDock(start, "bottom", -1, BOX), BOX).height).toBe(Math.round(Math.round(0.4 * 812) - 0.05 * 812));
  });
});

describe("머리를 끌어 놓을 자리", () => {
  it("오른쪽 절반은 오른쪽, 아래쪽 왼편은 아래, 그 사이와 판 밖은 없음", () => {
    expect(dockDropAt({ x: 1000, y: 100 }, BOX)).toBe("right");
    expect(dockDropAt({ x: 1000, y: 700 }, BOX)).toBe("right");
    expect(dockDropAt({ x: 300, y: 700 }, BOX)).toBe("bottom");
    expect(dockDropAt({ x: 800, y: 700 }, BOX)).toBe("bottom");
    expect(dockDropAt({ x: 200, y: 100 }, BOX)).toBeNull();
    for (const out of [{ x: -1, y: 700 }, { x: 900, y: -1 }, { x: 1200, y: 100 }, { x: 300, y: 900 }]) {
      expect(dockDropAt(out, BOX)).toBeNull();
    }
  });
});
