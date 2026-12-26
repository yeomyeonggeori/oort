import { describe, expect, it } from "vitest";
import {
  DOCK_MAX_PANES,
  DOCK_SPLIT_GAP_PX,
  appendSession,
  canSplitDock,
  cycleDockFocus,
  dockAxis,
  dragBoundary,
  endTab,
  fitDockView,
  moveDockFocus,
  nudgeBoundary,
  oneView,
  parseDockView,
  placeBeside,
  reconcileDockView,
  seedDockView,
  showTab,
  takeOut,
  toggleBoundary,
  toggleSolo,
  type DockView,
  type DockViewResult,
} from "./dockView";
import {
  WORKBENCH_MAX_PANES,
  WORKBENCH_MIN_PANE,
  computeGeometry,
  defaultWorkbenchLayout,
  paneIds,
  splitPane,
  type WorkbenchLayout,
} from "./layoutTree";
import { parseWorkbenchLayout, serializeWorkbenchLayout } from "./layoutStore";

function must(result: DockViewResult): DockView {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.view;
}

const TABS = ["p1", "p2", "p3", "p4"];
const two = must(placeBeside(oneView("p1"), "p2"));
const three = must(placeBeside(two, "p3"));

describe("나누는 방향은 자리가 정한다", () => {
  it("오른쪽에서는 위아래로만, 아래에서는 좌우로만, 키웠을 때만 고른 방향", () => {
    for (const way of ["row", "column"] as const) {
      expect(dockAxis("right", way)).toBe("column");
      expect(dockAxis("bottom", way)).toBe("row");
      expect(dockAxis("max", way)).toBe(way);
    }
  });
});

describe("탭", () => {
  it("숨은 세션을 고르면 지금 칸의 자리에 들어오고, 있던 세션은 탭으로 남는다", () => {
    const next = showTab(two, "p4");
    expect(next.show).toEqual(["p1", "p4"]);
    expect(next.focused).toBe("p4");
    // 세션의 목록은 이 모습이 정하지 않는다: 돌아오면 그대로 있다.
    expect(showTab(next, "p2").show).toEqual(["p1", "p2"]);
  });

  it("보이는 세션을 고르면 그 칸으로 가고 배치는 그대로다", () => {
    expect(showTab(two, "p1")).toEqual({ ...two, focused: "p1" });
    expect(showTab(two, "p2")).toBe(two);
  });

  it("한 칸만 크게 보던 중에 숨은 탭을 고르면 그 탭이 크게, 보이는 다른 칸을 고르면 풀린다", () => {
    const solo = must(toggleSolo(two));
    expect(showTab(solo, "p4").solo).toBe(true);
    expect(showTab(solo, "p1").solo).toBe(false);
  });

  it("⌘] ⌘[: 나눴으면 칸을, 하나면 탭을 돈다", () => {
    expect(cycleDockFocus(two, TABS, 1).focused).toBe("p1");
    expect(cycleDockFocus(two, TABS, 1).show).toEqual(["p1", "p2"]);
    expect(cycleDockFocus(oneView("p4"), TABS, 1).show).toEqual(["p1"]);
    expect(cycleDockFocus(oneView("p1"), TABS, -1).show).toEqual(["p4"]);
    expect(cycleDockFocus(oneView("p1"), ["p1"], 1)).toEqual(oneView("p1"));
  });
});

describe("나누기", () => {
  it("지금 칸 다음에 서고 몫이 고르다", () => {
    expect(two.shares).toEqual([0.5, 0.5]);
    const mid = must(placeBeside(showTab(two, "p1"), "p3"));
    expect(mid.show).toEqual(["p1", "p3", "p2"]);
    mid.shares.forEach((share) => expect(share).toBeCloseTo(1 / 3));
  });

  it("넷째는 거절한다. 이미 보이는 세션은 그 칸으로 간다", () => {
    expect(three.show).toHaveLength(DOCK_MAX_PANES);
    expect(placeBeside(three, "p4")).toEqual({ ok: false, reason: "limit" });
    expect(must(placeBeside(three, "p1")).focused).toBe("p1");
  });

  it("칸의 ×는 나누기에서만 빼고 지금 칸을 옆 칸으로 옮긴다", () => {
    const out = must(takeOut(showTab(three, "p2"), "p2"));
    expect(out.show).toEqual(["p1", "p3"]);
    expect(out.focused).toBe("p3");
    expect(out.shares.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(must(takeOut(three, "p3")).focused).toBe("p2");
    expect(must(takeOut(three, "p1")).focused).toBe("p3");
    expect(takeOut(oneView("p1"), "p1")).toEqual({ ok: false, reason: "single" });
  });

  it("⌘⌥화살표는 나눈 방향으로만 가고 끝에서 감기지 않는다", () => {
    const top = showTab(three, "p1");
    expect(moveDockFocus(top, "column", "down").focused).toBe("p2");
    expect(moveDockFocus(top, "column", "up")).toBe(top);
    expect(moveDockFocus(top, "column", "right")).toBe(top);
    expect(moveDockFocus(top, "row", "right").focused).toBe("p2");
    expect(moveDockFocus(three, "row", "right")).toBe(three);
  });

  it("칸이 하나면 크게 볼 칸이 없다", () => {
    expect(toggleSolo(oneView("p1"))).toEqual({ ok: false, reason: "single" });
    expect(must(toggleSolo(must(toggleSolo(two)))).solo).toBe(false);
  });
});

describe("끝내기", () => {
  it("혼자 보이던 세션이면 다음 탭이, 끝 탭이었으면 앞 탭이 들어온다", () => {
    expect(endTab(oneView("p2"), TABS, "p2")).toEqual(oneView("p3"));
    expect(endTab(oneView("p4"), TABS, "p4")).toEqual(oneView("p3"));
    expect(endTab(oneView("p1"), ["p1"], "p1")).toBeNull();
  });

  it("나눠 보던 칸이면 남은 칸이 자리를 나누고, 안 보이던 세션이면 아무것도 바뀌지 않는다", () => {
    expect(endTab(two, TABS, "p2")!.show).toEqual(["p1"]);
    expect(endTab(two, TABS, "p4")).toBe(two);
  });
});

describe("앞 판의 배치와 바깥의 변화에 맞추기", () => {
  it("저장된 모습이 없으면 지금 칸 둘레로 셋까지 보이고 나머지는 탭이다", () => {
    expect(seedDockView(["p1"], "p1")).toEqual(oneView("p1"));
    expect(seedDockView(["p1", "p2"], "p2").show).toEqual(["p1", "p2"]);
    expect(seedDockView(TABS, "p1").show).toEqual(["p1", "p2", "p3"]);
    expect(seedDockView(TABS, "p4")).toMatchObject({ show: ["p2", "p3", "p4"], focused: "p4" });
  });

  it("끝난 세션은 빠지고, 다른 화면에서 고른 세션이 지금 칸에 들어온다", () => {
    expect(reconcileDockView(two, TABS, "p2")).toBe(two);
    expect(reconcileDockView(two, ["p1", "p3"], "p1")).toMatchObject({ show: ["p1"], shares: [1], focused: "p1" });
    expect(reconcileDockView(two, TABS, "p4")).toMatchObject({ show: ["p1", "p4"], focused: "p4" });
    expect(reconcileDockView(two, ["p7"], "p7")).toMatchObject({ show: ["p7"], focused: "p7" });
    expect(reconcileDockView(null, TABS, "p1").show).toHaveLength(3);
  });

  it("어떤 끝내기 · 고르기 차례에서도 지금 칸은 보이고, 보이는 것은 모두 살아 있는 세션이다", () => {
    let tabs = ["p1", "p2", "p3", "p4", "p5"];
    let view: DockView | null = seedDockView(tabs, "p3");
    for (const id of ["p3", "p1", "p5", "p2", "p4"]) {
      view = endTab(view!, tabs, id);
      tabs = tabs.filter((tab) => tab !== id);
      if (tabs.length === 0) break;
      expect(view!.show.every((shown) => tabs.includes(shown))).toBe(true);
      expect(view!.show).toContain(view!.focused);
      expect(view!.shares).toHaveLength(view!.show.length);
      expect(view!.shares.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    }
    expect(view).toBeNull();
  });
});

describe("칸의 최소 크기", () => {
  const MIN = WORKBENCH_MIN_PANE.height;

  it("나눈 뒤의 칸이 최소보다 작아지면 거절한다", () => {
    const need = MIN * 2 + DOCK_SPLIT_GAP_PX;
    expect(canSplitDock(oneView("p1"), "column", need)).toBeNull();
    expect(canSplitDock(oneView("p1"), "column", need - 1)).toBe("too-small");
    expect(canSplitDock(oneView("p1"), "column", 0)).toBe("too-small");
    expect(canSplitDock(three, "column", 5000)).toBe("limit");
  });

  it("줄어든 자리에서는 작은 칸을 최소까지 올리고, 그래도 모자라면 지금 칸만 보인다. 저장한 몫은 그대로다", () => {
    const view: DockView = { ...three, shares: [0.8, 0.1, 0.1] };
    const length = MIN * 4 + DOCK_SPLIT_GAP_PX * 2;
    const fit = fitDockView(view, "column", length);
    expect(fit.cramped).toBe(false);
    fit.shares.forEach((share) => expect(share * MIN * 4).toBeGreaterThanOrEqual(MIN - 0.01));
    expect(fit.shares.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(view.shares).toEqual([0.8, 0.1, 0.1]);
    expect(fitDockView(view, "column", MIN * 3).cramped).toBe(true);
    expect(fitDockView(view, "column", 5000).shares).toBe(view.shares);
    expect(fitDockView(oneView("p1"), "column", 10).cramped).toBe(false);
    expect(fitDockView(view, "column", 0).cramped).toBe(false);
  });

  it("경계를 끌면 양쪽 두 칸만 바뀌고 둘 다 최소를 지킨다", () => {
    const length = 1000 + DOCK_SPLIT_GAP_PX * 2;
    const view: DockView = { ...three, shares: [0.3, 0.3, 0.4] };
    const moved = dragBoundary(view, "column", 0, 400, length);
    expect(moved.shares[0]).toBeCloseTo(0.4);
    expect(moved.shares[1]).toBeCloseTo(0.2);
    expect(moved.shares[2]).toBe(0.4);
    expect(dragBoundary(view, "column", 0, -50, length).shares[0]).toBeCloseTo(MIN / 1000);
    expect(dragBoundary(view, "column", 0, 9999, length).shares[1]).toBeCloseTo(MIN / 1000);
    // 둘째 경계의 자리는 첫 틈을 지나서 잰다.
    expect(dragBoundary(view, "column", 1, 700 + DOCK_SPLIT_GAP_PX, length).shares[1]).toBeCloseTo(0.4);
    expect(dragBoundary(view, "column", 5, 10, length)).toBe(view);
    expect(dragBoundary(view, "column", 0, 10, 0)).toBe(view);
  });

  it("화살표는 한 걸음, 두 번 누르기는 반반과 ⅔을 오간다", () => {
    const length = 1000 + DOCK_SPLIT_GAP_PX;
    expect(nudgeBoundary(two, "column", 0, 0.05, length).shares[0]).toBeCloseTo(0.55);
    const big = toggleBoundary(two, "column", 0, length);
    expect(big.shares[0]).toBeCloseTo(2 / 3);
    expect(toggleBoundary(big, "column", 0, length).shares[0]).toBeCloseTo(0.5);
  });
});

describe("저장된 모습 읽기", () => {
  it("왕복하고, 어긋나면 null", () => {
    expect(parseDockView(JSON.parse(JSON.stringify(three)))).toEqual(three);
    const base = { show: ["p1", "p2"], shares: [0.5, 0.5], way: "row", focused: "p1", solo: false };
    expect(parseDockView(base)).toEqual(base);
    for (const bad of [
      null,
      "p1",
      { ...base, show: [] },
      { ...base, show: ["p1", "p1"] },
      { ...base, show: ["p1", "p2", "p3", "p4"], shares: [0.25, 0.25, 0.25, 0.25] },
      { ...base, show: ["p1", 2] },
      { ...base, shares: [1] },
      { ...base, shares: [1, 0] },
      { ...base, shares: ["0.5", "0.5"] },
      { ...base, way: "diagonal" },
      { ...base, focused: "p9" },
    ]) {
      expect(parseDockView(bad)).toBeNull();
    }
  });
});

describe("새 세션은 배치의 끝에", () => {
  function grow(count: number): WorkbenchLayout {
    let layout = defaultWorkbenchLayout();
    for (let i = 1; i < count; i++) {
      const next = appendSession(layout);
      if (!next.ok) throw new Error(next.reason);
      layout = next.layout;
    }
    return layout;
  }

  it("번호가 맨 뒤이고, 저장 형식으로 왕복하며, 16개를 넘지 않는다", () => {
    for (let count = 2; count <= WORKBENCH_MAX_PANES; count++) {
      const layout = grow(count);
      expect(paneIds(layout.root)).toEqual(Array.from({ length: count }, (_, i) => `p${i + 1}`));
      expect(layout.focused).toBe(`p${count}`);
      expect(parseWorkbenchLayout(serializeWorkbenchLayout(layout))).toEqual(layout);
    }
    expect(appendSession(grow(WORKBENCH_MAX_PANES))).toMatchObject({ ok: false, reason: "limit" });
  });

  it("「작업」 화면에서 볼 때 넷은 2×2, 여섯까지 80칸에 가까운 폭을 지킨다", () => {
    const area = { width: 1200, height: 760 };
    const four = [...computeGeometry(grow(4).root, area).panes.values()];
    four.forEach((rect) => expect([Math.round(rect.width), Math.round(rect.height)]).toEqual([596, 376]));
    for (const rect of computeGeometry(grow(6).root, area).panes.values()) {
      expect(rect.width).toBeGreaterThan(560);
      expect(rect.height).toBeGreaterThan(WORKBENCH_MIN_PANE.height * 1.5);
    }
  });

  it("사람이 나눠 둔 칸들의 크기 비는 그대로 두고 최대화만 푼다", () => {
    const size = { width: 1600, height: 1000 };
    const mine = splitPane(defaultWorkbenchLayout(), "p1", "column", size).layout;
    const kept = { ...mine, root: { ...mine.root, ratio: 0.7 }, maximized: "p1" } as WorkbenchLayout;
    const next = appendSession(kept);
    expect(next.ok && next.layout.maximized).toBeNull();
    const at = computeGeometry(next.layout.root, size).panes;
    expect(at.get("p1")!.height / at.get("p2")!.height).toBeCloseTo(0.7 / 0.3, 1);
  });
});
