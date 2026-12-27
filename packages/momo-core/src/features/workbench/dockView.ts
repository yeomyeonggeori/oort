// =============================================================================
// 대화 옆 터미널의 탭과 칸 (#8091, ADR-0190 증보 2026-12-25).
//
// 「하던 일」(세션)과 「보이는 자리」(칸)를 나눈다.
// - 세션의 목록과 차례는 세션 배치(`WorkbenchLayout`)의 잎 순서 그대로다(`paneIds`). 탭의 차례 = ⌃1..9 = 알림의 번호이고, 저장된 글 ·
//   에이전트 묶음 · 공유가 쓰는 id(`p3`)도 거기서만 나온다. 「작업」 화면은 앞 판처럼 그 배치를 통째로 그린다.
// - 이 파일의 `DockView`는 그 가운데 지금 나란히 보이는 것 하나에서 셋이다. 탭을 바꾸면 여기만 바뀌고 세션은 그대로 돈다.
//
// 나누는 방향은 저장하지 않는다. 자리가 정한다(`dockAxis`): 오른쪽이면 위아래, 아래면 좌우, 키웠을 때만 고른 방향이다.
// 순수 함수만 둔다. 크기가 필요한 셈은 호스트가 잰 길이를 받는다.
// =============================================================================

import {
  WORKBENCH_MAX_PANES,
  WORKBENCH_MIN_PANE,
  computeGeometry,
  paneCount,
  paneIdFor,
  splitIdFor,
  type Direction,
  type LayoutNode,
  type LayoutResult,
  type PaneId,
  type Size,
  type SplitAxis,
  type WorkbenchLayout,
} from "./layoutTree";

/** 사람이 고르는 자리 둘: 대화 오른쪽 · 아래. */
export type DockPlace = "right" | "bottom";

/** 나란히 볼 수 있는 칸 수. */
export const DOCK_MAX_PANES = 3;
/** 나눈 칸 사이의 틈(px). 경계 손잡이의 폭이기도 하다. */
export const DOCK_SPLIT_GAP_PX = 6;

export interface DockView {
  /** 보이는 세션, 왼쪽(위)부터. 하나에서 셋. */
  show: readonly PaneId[];
  /** 칸마다의 몫. `show`와 같은 길이이고 합이 1이다. */
  shares: readonly number[];
  /** 키웠을 때 나누는 방향. */
  way: SplitAxis;
  /** 지금 칸. 늘 `show` 안에 있다. */
  focused: PaneId;
  /** 나눈 채로 지금 칸만 크게 본다(⌘⇧↵). 다른 칸은 그대로 돌고 있다. */
  solo: boolean;
}

export type DockViewRefusal = "limit" | "too-small" | "single";
export type DockViewResult = { ok: true; view: DockView } | { ok: false; reason: DockViewRefusal };

/** 지금 나누는 방향. `max`는 터미널을 키운 동안이다. */
export function dockAxis(at: DockPlace | "max", way: SplitAxis): SplitAxis {
  if (at === "max") return way;
  return at === "right" ? "column" : "row";
}

function normal(shares: readonly number[]): number[] {
  const sum = shares.reduce((a, b) => a + b, 0);
  return shares.map((share) => share / sum);
}

export function oneView(id: PaneId, way: SplitAxis = "row"): DockView {
  return { show: [id], shares: [1], way, focused: id, solo: false };
}

/** 저장된 모습이 없을 때(앞 판에서 올라온 때): 나눠 두었던 칸을 지금 칸 둘레로 셋까지 보이고, 나머지는 탭으로 남긴다. */
export function seedDockView(tabs: readonly PaneId[], focused: PaneId): DockView {
  const count = Math.min(DOCK_MAX_PANES, tabs.length);
  if (count < 2) return oneView(tabs.includes(focused) ? focused : (tabs[0] ?? focused));
  const from = Math.min(Math.max(0, tabs.indexOf(focused) - 1), tabs.length - count);
  const show = tabs.slice(from, from + count);
  return { show, shares: show.map(() => 1 / count), way: "row", focused: show.includes(focused) ? focused : show[0]!, solo: false };
}

/** 탭을 고른다. 보이는 세션이면 그 칸으로 가고, 아니면 지금 칸의 자리에 들어온다(있던 세션은 탭으로 남아 계속 돈다). */
export function showTab(view: DockView, id: PaneId): DockView {
  if (view.focused === id) return view;
  if (view.show.includes(id)) return { ...view, focused: id, solo: false };
  return { ...view, show: view.show.map((shown) => (shown === view.focused ? id : shown)), focused: id };
}

/**
 * 저장된 모습을 지금 세션에 맞춘다. 끝난 세션은 빼고, 지금 세션(`focused`)이 보이게 한다: 「작업」 화면이나 인박스에서 고른
 * 세션이 여기서도 이어진다. 바뀐 것이 없으면 같은 값을 돌려준다.
 */
export function reconcileDockView(view: DockView | null, tabs: readonly PaneId[], focused: PaneId): DockView {
  if (view === null) return seedDockView(tabs, focused);
  let next = view;
  for (const id of view.show) {
    if (tabs.includes(id)) continue;
    const without = takeOut(next, id);
    if (!without.ok) return oneView(focused, view.way);
    next = without.view;
  }
  return tabs.includes(focused) ? showTab(next, focused) : next;
}

/** 지금 칸 다음에 나란히 둔다. 셋이면 거절하고, 이미 보이면 그 칸으로 간다. 있던 칸들의 몫은 서로의 비를 지킨다. */
export function placeBeside(view: DockView, id: PaneId, way: SplitAxis = view.way): DockViewResult {
  if (view.show.includes(id)) return { ok: true, view: showTab(view, id) };
  const count = view.show.length;
  if (count >= DOCK_MAX_PANES) return { ok: false, reason: "limit" };
  const at = view.show.indexOf(view.focused) + 1;
  const show = [...view.show.slice(0, at), id, ...view.show.slice(at)];
  const kept = view.shares.map((share) => share * (count / (count + 1)));
  return {
    ok: true,
    view: { show, shares: normal([...kept.slice(0, at), 1 / (count + 1), ...kept.slice(at)]), way, focused: id, solo: false },
  };
}

/** 나누기에서 뺀다. 세션은 탭으로 남는다. 지금 칸을 빼면 그 자리에 온 칸이, 끝이었으면 앞 칸이 지금 칸이 된다. */
export function takeOut(view: DockView, id: PaneId): DockViewResult {
  const at = view.show.indexOf(id);
  if (at === -1) return { ok: true, view };
  if (view.show.length === 1) return { ok: false, reason: "single" };
  const show = view.show.filter((shown) => shown !== id);
  const focused = view.focused === id ? (show[at] ?? show[at - 1]!) : view.focused;
  return { ok: true, view: { ...view, show, shares: normal(view.shares.filter((_, i) => i !== at)), focused, solo: view.solo && focused === view.focused && show.length > 1 } };
}

/**
 * 세션 하나를 끝낸 뒤의 모습. `tabs`는 끝내기 전의 차례다. 혼자 보이던 세션이면 다음 탭이, 끝 탭이었으면 앞 탭이 들어온다.
 * 남은 세션이 없으면 null이다.
 */
export function endTab(view: DockView, tabs: readonly PaneId[], id: PaneId): DockView | null {
  const without = takeOut(view, id);
  if (without.ok) return without.view;
  const at = tabs.indexOf(id);
  const heir = tabs[at + 1] ?? tabs[at - 1];
  return heir === undefined || heir === id ? null : oneView(heir, view.way);
}

/** ⌘⌥화살표. 나눈 방향으로만 움직이고 끝에서 감기지 않는다. */
export function moveDockFocus(view: DockView, axis: SplitAxis, direction: Direction): DockView {
  const along = axis === "row" ? ["left", "right"] : ["up", "down"];
  const step = along.indexOf(direction);
  if (step === -1) return view;
  const target = view.show[view.show.indexOf(view.focused) + (step === 0 ? -1 : 1)];
  return target === undefined ? view : showTab(view, target);
}

/** ⌘] · ⌘[. 나눴으면 칸을, 하나면 탭을 돈다. */
export function cycleDockFocus(view: DockView, tabs: readonly PaneId[], delta: 1 | -1): DockView {
  const ring = view.show.length > 1 ? view.show : tabs;
  const at = ring.indexOf(view.focused);
  return at === -1 ? view : showTab(view, ring[(at + delta + ring.length) % ring.length]!);
}

export function toggleSolo(view: DockView): DockViewResult {
  if (view.show.length === 1) return { ok: false, reason: "single" };
  return { ok: true, view: { ...view, solo: !view.solo } };
}

// ---- 칸의 크기 -----------------------------------------------------------------

function paneMin(axis: SplitAxis): number {
  return axis === "row" ? WORKBENCH_MIN_PANE.width : WORKBENCH_MIN_PANE.height;
}

/** 틈을 뺀, 칸들이 나눠 쓰는 길이. */
function room(count: number, length: number): number {
  return length - DOCK_SPLIT_GAP_PX * (count - 1);
}

/** 한 칸 더 나눌 수 있는가. 나눈 뒤의 칸이 모두 최소 크기 이상이어야 한다. 길이를 모르면(0) 좁은 것으로 본다. */
export function canSplitDock(view: DockView, axis: SplitAxis, length: number): DockViewRefusal | null {
  const count = view.show.length + 1;
  if (count > DOCK_MAX_PANES) return "limit";
  return room(count, length) / count < paneMin(axis) ? "too-small" : null;
}

/**
 * 지금 길이에서 그릴 몫. 저장한 몫은 바꾸지 않는다. 모자라는 칸을 최소 크기로 올리고 나머지가 그만큼 비례로 낸다. 모두 최소
 * 크기로도 들어가지 않으면(`cramped`) 지금 칸만 보인다. 길이를 모르면(0) 그대로 둔다.
 */
export function fitDockView(view: DockView, axis: SplitAxis, length: number): { shares: readonly number[]; cramped: boolean } {
  const count = view.show.length;
  if (count === 1 || !(length > 0)) return { shares: view.shares, cramped: false };
  const least = paneMin(axis) / room(count, length);
  if (!(least > 0) || least * count > 1) return { shares: view.shares, cramped: true };
  if (view.shares.every((share) => share >= least)) return { shares: view.shares, cramped: false };
  let low = new Set<number>();
  for (;;) {
    const free = 1 - least * low.size;
    const sum = view.shares.reduce((a, share, i) => (low.has(i) ? a : a + share), 0);
    const shares = view.shares.map((share, i) => (low.has(i) ? least : (share / sum) * free));
    const next = new Set(shares.flatMap((share, i) => (share <= least ? [i] : [])));
    if (next.size === low.size || next.size === count) return { shares, cramped: false };
    low = next;
  }
}

/** `index`번째 경계를 `position`(칸 영역의 처음에서 잰 px)에 둔다. 양쪽 두 칸만 바뀌고 둘 다 최소 크기를 지킨다. */
export function dragBoundary(view: DockView, axis: SplitAxis, index: number, position: number, length: number): DockView {
  const all = room(view.show.length, length);
  const before = view.shares.slice(0, index).reduce((a, b) => a + b, 0);
  const pair = (view.shares[index] ?? 0) + (view.shares[index + 1] ?? 0);
  const least = paneMin(axis) / all;
  if (view.shares[index + 1] === undefined || !(all > 0) || !Number.isFinite(position) || least * 2 > pair) return view;
  const first = Math.min(pair - least, Math.max(least, (position - DOCK_SPLIT_GAP_PX * index) / all - before));
  return withPair(view, index, first, pair - first);
}

export function nudgeBoundary(view: DockView, axis: SplitAxis, index: number, delta: number, length: number): DockView {
  const all = room(view.show.length, length);
  const end = view.shares.slice(0, index + 1).reduce((a, b) => a + b, 0) * all + DOCK_SPLIT_GAP_PX * index;
  return dragBoundary(view, axis, index, end + delta * all, length);
}

/** 두 번 누르기: 두 칸을 반반으로, 이미 반반이면 앞 칸을 ⅔로. */
export function toggleBoundary(view: DockView, axis: SplitAxis, index: number, length: number): DockView {
  const pair = (view.shares[index] ?? 0) + (view.shares[index + 1] ?? 0);
  const even = Math.abs((view.shares[index] ?? 0) - pair / 2) <= 0.005;
  const target = (even ? (pair * 2) / 3 : pair / 2) - (view.shares[index] ?? 0);
  return nudgeBoundary(view, axis, index, target, length);
}

function withPair(view: DockView, index: number, first: number, second: number): DockView {
  return { ...view, shares: view.shares.map((share, i) => (i === index ? first : i === index + 1 ? second : share)) };
}

// ---- 저장 -------------------------------------------------------------------

/** 저장된 모습. 하나라도 어긋나면 null이고, 호스트는 세션 배치에서 다시 정한다. */
export function parseDockView(value: unknown): DockView | null {
  if (typeof value !== "object" || value === null) return null;
  const { show, shares, way, focused, solo } = value as Record<string, unknown>;
  if (!Array.isArray(show) || show.length < 1 || show.length > DOCK_MAX_PANES || new Set(show).size !== show.length) return null;
  if (!show.every((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64)) return null;
  if (!Array.isArray(shares) || shares.length !== show.length) return null;
  if (!shares.every((share): share is number => typeof share === "number" && share > 0 && share <= 1)) return null;
  if ((way !== "row" && way !== "column") || typeof focused !== "string" || !show.includes(focused)) return null;
  return { show, shares: normal(shares), way, focused, solo: solo === true && show.length > 1 };
}

// ---- 세션 더하기 -----------------------------------------------------------------

/** 터미널 한 칸이 편한 크기(80칸 × 스무 줄쯤). 「작업」 화면의 격자에서 새 세션이 설 자리를 고를 때 쓴다. */
const COMFORT: Size = { width: 560, height: 320 };
/** 「작업」 화면 격자의 보통 크기. 지금 화면의 크기가 아니라 자리를 고르는 자다. */
const NOMINAL: Size = { width: 1200, height: 760 };

/** 그 축으로 늘어선 줄(열) 수. */
function tracks(node: LayoutNode, axis: SplitAxis): number {
  if (node.kind === "pane") return 1;
  const a = tracks(node.first, axis);
  const b = tracks(node.second, axis);
  return node.axis === axis ? a + b : Math.max(a, b);
}

/**
 * 새 세션을 배치의 **끝**에 더한다: 탭도 번호도 맨 뒤다. 「작업」 화면이 같은 배치를 격자로 그리므로, 오른쪽 아래 가지들 가운데
 * 가장 좁은 칸이 가장 편해지는 자리를 고른다. 있던 배치와 비율은 그대로다. id는 배치의 `seq`에서만 나온다.
 */
export function appendSession(layout: WorkbenchLayout): LayoutResult {
  if (paneCount(layout.root) >= WORKBENCH_MAX_PANES) return { ok: false, reason: "limit", layout };
  const id = paneIdFor(layout.seq);
  let score = 0;
  let root = layout.root;
  const visit = (node: LayoutNode, wrap: (inner: LayoutNode) => LayoutNode) => {
    for (const axis of ["row", "column"] as const) {
      const lines = tracks(node, axis);
      const next = wrap({
        kind: "split",
        id: splitIdFor(layout.seq),
        axis,
        ratio: lines / (lines + 1),
        first: node,
        second: { kind: "pane", id },
      });
      const worst = Math.min(
        ...[...computeGeometry(next, NOMINAL).panes.values()].map(
          (rect) => Math.min(1, rect.width / COMFORT.width) * Math.min(1, rect.height / COMFORT.height)
        )
      );
      if (worst > score + 0.001) [score, root] = [worst, next];
    }
    if (node.kind === "split") visit(node.second, (inner) => wrap({ ...node, second: inner }));
  };
  visit(layout.root, (inner) => inner);
  return { ok: true, layout: { ...layout, root, focused: id, maximized: null, seq: layout.seq + 1 } };
}
