import { useEffect, useState, useSyncExternalStore } from "react";
import { useEffectiveAppearance } from "@/design/theme";

// =============================================================================
// 입어 보기 머리 칸 규격 · 크기 고름 · 덮는 판 우선순위 (#6245, owner 2026-12-16 확정 ②).
//
// 1. 꼴 고름(Q2 가): 제목은 지금 폭을 지키고, 칸은 남는 자리만 써서
//    알약(322) → 줄인 알약(236) → 칩(아이콘 + 짧은 말) → 아이콘만(32×32 / 폰 44×44) 차례로 작아진다.
//    아이콘만조차 안 들어갈 때만 제목이 최소 몫만큼 양보하며, 머리는 언제나 한 줄을 지킨다.
// 2. 덮는 판 우선순위: 스레드 · 작업 패널(900 미만 또는 몰입 배치) · 관제 서랍 ·
//    터미널 전체 화면이 라우트를 덮으면 칸은 덮은 판의 머리로 옮겨 가고,
//    밑에 깔린 라우트의 칸은 DOM에서 물러나 중복 0을 지킨다.
// =============================================================================

export const TRY_ON_PHONE_QUERY = "(width < 600px)";
export const TRY_ON_PANE_OVERLAY_QUERY = "(width < 900px)";

export const TRY_ON_PILL_WIDTH = 322;
export const TRY_ON_COMPACT_WIDTH = 236;
export const TRY_ON_CHIP_WIDTH = 78;
export const TRY_ON_ICON_CHIP_WIDTH = 32;
export const TRY_ON_PHONE_CHIP_SIZE = 44;
export const TRY_ON_UNDO_PILL_MIN_WIDTH = 236;
export const TRY_ON_UNDO_CHIP_WIDTH = 92;
export const TRY_ON_REVERTED_MIN_WIDTH = 236;
export const TRY_ON_REVERTED_CHIP_WIDTH = 48;

export type TryOnHeadForm = "pill" | "compact" | "chip";
export type TryOnChipDensity = "labeled" | "icon";
export type TryOnHeadKind = "try-on" | "undo" | "reverted";

export interface TryOnFormThresholds {
  readonly pill?: number;
  readonly compact?: number;
}

export type TryOnSlotLayer =
  | "route"
  | "pane-overlay"
  | "drawer-overlay"
  | "fullscreen-overlay";

const LAYER_PRIORITY: Readonly<Record<TryOnSlotLayer, number>> = {
  route: 0,
  "pane-overlay": 1,
  "drawer-overlay": 2,
  "fullscreen-overlay": 3,
};

export interface PickTryOnHeadFormInput {
  readonly isPhone: boolean;
  readonly pillOpen: boolean;
  readonly availableWidth: number;
  readonly kind: TryOnHeadKind;
  /** 현재 글자 크기 · 언어에서 실측한 각 꼴의 폭(px). 기본 규격보다 크면 큰 값을 문턱으로 쓴다. */
  readonly thresholds?: TryOnFormThresholds;
}

/**
 * 머리 줄의 남는 폭에서 머리 높이가 바뀌지 않는 가장 큰 꼴을 고른다.
 * - 폰 폭(< 600px): 늘 44×44 칩(누르면 아래 시트).
 * - 넓은 창 입어 보기: 빛줄기로 접었으면(`!pillOpen`) 칩, 아니면 322 → 236 → 칩(실측 폭이 더 크면 실측 폭 기준).
 * - 넓은 창 되돌리기 · 되돌림 알림: 236(또는 실측 폭) 이상이면 알약, 모자라면 칩.
 */
export function pickTryOnHeadForm({
  isPhone,
  pillOpen,
  availableWidth,
  kind,
  thresholds,
}: PickTryOnHeadFormInput): TryOnHeadForm {
  if (isPhone) return "chip";
  if (kind === "try-on") {
    if (!pillOpen) return "chip";
    const pillMin = Math.max(TRY_ON_PILL_WIDTH, thresholds?.pill ?? 0);
    const compactMin = Math.max(TRY_ON_COMPACT_WIDTH, thresholds?.compact ?? 0);
    if (availableWidth >= pillMin) return "pill";
    if (availableWidth >= compactMin) return "compact";
    return "chip";
  }
  if (kind === "undo") {
    const undoMin = Math.max(TRY_ON_UNDO_PILL_MIN_WIDTH, thresholds?.pill ?? 0);
    return availableWidth >= undoMin ? "pill" : "chip";
  }
  const revertedMin = Math.max(TRY_ON_REVERTED_MIN_WIDTH, thresholds?.pill ?? 0);
  return availableWidth >= revertedMin ? "pill" : "chip";
}

export interface PickTryOnChipDensityInput {
  readonly isPhone: boolean;
  readonly availableWidth: number;
  readonly kind: TryOnHeadKind;
  /** 현재 글자 크기 · 언어에서 실측한 아이콘 + 짧은 말 칩의 폭(px). */
  readonly labeledWidth?: number;
}

/**
 * 칩 꼴일 때 아이콘 + 짧은 말(`labeled`)이 남는 폭에 들어가면 그대로,
 * 그조차 모자라면 아이콘만(`icon`, 32×32)으로 한 단계 더 줄여 머리를 한 줄로 지킨다.
 */
export function pickTryOnChipDensity({
  isPhone,
  availableWidth,
  kind,
  labeledWidth,
}: PickTryOnChipDensityInput): TryOnChipDensity {
  if (isPhone) return "icon";
  const baseMin =
    kind === "undo"
      ? TRY_ON_UNDO_CHIP_WIDTH
      : kind === "reverted"
        ? TRY_ON_REVERTED_CHIP_WIDTH
        : TRY_ON_CHIP_WIDTH;
  const needed = Math.max(baseMin, labeledWidth ?? 0);
  return availableWidth >= needed ? "labeled" : "icon";
}

function readMediaMatch(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(query).matches;
}

/** 폰 폭(< 600px) 여부. 첫 렌더에서 이미 참 값을 읽어 깜빡임을 막는다. */
export function useIsPhoneWidth(): boolean {
  const [matches, setMatches] = useState(() => readMediaMatch(TRY_ON_PHONE_QUERY));
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(TRY_ON_PHONE_QUERY);
    const sync = () => setMatches(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return matches;
}

/** 스레드 · 작업 패널이 라우트를 덮는 상태(900px 미만 또는 몰입 배치). AppShell · ChatShell과 같은 식이다. */
export function usePaneOverlaysRoute(): boolean {
  const [narrow, setNarrow] = useState(() => readMediaMatch(TRY_ON_PANE_OVERLAY_QUERY));
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(TRY_ON_PANE_OVERLAY_QUERY);
    const sync = () => setNarrow(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const { threadLayout } = useEffectiveAppearance();
  return narrow || threadLayout === "focus";
}

// -----------------------------------------------------------------------------
// 덮는 판 우선순위 등록부: 한 화면에 활성 머리 칸이 둘 서지 않게 한다.
// -----------------------------------------------------------------------------

interface SlotEntry {
  readonly id: number;
  readonly layer: TryOnSlotLayer;
  readonly priority: number;
}

let nextSlotId = 1;
const activeSlots = new Map<number, SlotEntry>();
const slotListeners = new Set<() => void>();
let activeWinnerId: number | null = null;

function recomputeWinner(): void {
  let winner: SlotEntry | null = null;
  for (const entry of activeSlots.values()) {
    if (
      winner === null ||
      entry.priority > winner.priority ||
      (entry.priority === winner.priority && entry.id > winner.id)
    ) {
      winner = entry;
    }
  }
  const nextId = winner?.id ?? null;
  if (nextId === activeWinnerId) return;
  activeWinnerId = nextId;
  for (const listener of slotListeners) listener();
}

function subscribeSlots(listener: () => void): () => void {
  slotListeners.add(listener);
  return () => {
    slotListeners.delete(listener);
  };
}

function getActiveWinnerId(): number | null {
  return activeWinnerId;
}

/**
 * 지금 마운트된 머리 칸 중 가장 위 층의 칸 하나만 `true`를 받는다.
 * 덮는 판(스레드 · 작업 패널 · 관제 서랍 · 터미널 전체 화면)이 열리면 밑에 깔린
 * 라우트의 칸이 자동으로 물러난다.
 */
export function useTryOnSlotOwner(layer: TryOnSlotLayer, enabled: boolean): boolean {
  const [slotId] = useState(() => {
    const id = nextSlotId;
    nextSlotId += 1;
    return id;
  });

  useEffect(() => {
    if (!enabled) {
      if (activeSlots.delete(slotId)) recomputeWinner();
      return;
    }
    activeSlots.set(slotId, { id: slotId, layer, priority: LAYER_PRIORITY[layer] });
    recomputeWinner();
    return () => {
      if (activeSlots.delete(slotId)) recomputeWinner();
    };
  }, [slotId, layer, enabled]);

  const winnerId = useSyncExternalStore(subscribeSlots, getActiveWinnerId, getActiveWinnerId);
  if (!enabled) return false;
  // 첫 커밋 직전(effect 실행 전)에는 아직 등록되지 않았을 수 있어, 더 높은 층이 없으면 그린다.
  if (winnerId === null) return true;
  return winnerId === slotId;
}

/** 시험 전용: 우선순위 등록부를 깨끗이 비운다. */
export function resetTryOnSlotRegistryForTest(): void {
  activeSlots.clear();
  activeWinnerId = null;
}

// -----------------------------------------------------------------------------
// 머리 줄 남는 폭 계산 (제목 본래 폭 · 다른 컨트롤 폭을 지키고, 토픽 꼬리만 줄인다).
// -----------------------------------------------------------------------------

function parsePx(raw: string): number {
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : 0;
}

function isHiddenElement(el: HTMLElement): boolean {
  const style = getComputedStyle(el);
  return style.display === "none" || style.visibility === "hidden";
}

function isPureFlexSpacer(el: HTMLElement): boolean {
  if (el.childElementCount > 0) return false;
  if ((el.textContent ?? "").trim().length > 0) return false;
  const style = getComputedStyle(el);
  return parsePx(style.flexGrow) > 0;
}

function measureElementNaturalWidth(el: HTMLElement): number {
  const rectWidth = Math.ceil(el.getBoundingClientRect().width);
  const scrollWidth = Math.ceil(el.scrollWidth);
  let natural = Math.max(rectWidth, scrollWidth);
  if (el.matches("h1, h2")) {
    const interactive = el.querySelector<HTMLElement>("button, a");
    if (interactive && !isHiddenElement(interactive)) {
      natural = Math.max(
        natural,
        Math.ceil(interactive.getBoundingClientRect().width),
        Math.ceil(interactive.scrollWidth)
      );
    }
  }
  return natural;
}

/**
 * 가로 `flex-wrap` 묶음(`channel-header-controls` · `FilterTabs` 등)이 일시적으로
 * 두 줄로 접혀 있더라도, 한 줄에 설 때 필요한 본래 폭을 잰다.
 */
function measureSingleLineWidth(el: HTMLElement, depth = 0): number {
  const rectWidth = Math.ceil(el.getBoundingClientRect().width);
  if (depth >= 2) return rectWidth;
  const style = getComputedStyle(el);
  if (
    style.display.includes("flex") &&
    !style.flexDirection.startsWith("column") &&
    style.flexWrap !== "nowrap"
  ) {
    const gap = parsePx(style.columnGap) || parsePx(style.gap);
    const pad = parsePx(style.paddingLeft) + parsePx(style.paddingRight);
    let sum = 0;
    let count = 0;
    for (const rawChild of Array.from(el.children)) {
      if (!(rawChild instanceof HTMLElement) || isHiddenElement(rawChild) || isPureFlexSpacer(rawChild)) {
        continue;
      }
      const w = measureSingleLineWidth(rawChild, depth + 1);
      if (w <= 0) continue;
      sum += w;
      count += 1;
    }
    if (count > 0) {
      const singleLine = sum + (count > 1 ? gap * (count - 1) : 0) + pad;
      return Math.max(rectWidth, singleLine);
    }
  }
  return rectWidth;
}

/** 현재 렌더된 입어 보기 칸의 실제 가로 폭(px). 레이아웃이 0인 jsdom 기본값에서는 null을 돌린다. */
export function measureSlotNaturalWidth(slotEl: HTMLElement): number | null {
  const rectWidth = Math.ceil(slotEl.getBoundingClientRect().width);
  const scrollWidth = Math.ceil(slotEl.scrollWidth);
  const width = Math.max(rectWidth, scrollWidth);
  return width > 0 ? width : null;
}

/**
 * `.channel-head-main` 안의 줄일 수 없는 몫(서랍 단추 · 아이콘 · 제목 본래 폭 · 핸들)만 잰다.
 * `.channel-head-tail`(토픽 · 허들 참가자 글)과 `.channel-head-note`(이름 뒤의 한 마디)는 알약에 자리를 내줄 수 있어 뺀다(시안 B1).
 */
function measureChannelHeadMainEssential(mainEl: HTMLElement): number {
  const style = getComputedStyle(mainEl);
  const gap = parsePx(style.columnGap) || parsePx(style.gap);
  let total = 0;
  let visibleCount = 0;

  for (const rawChild of Array.from(mainEl.children)) {
    if (!(rawChild instanceof HTMLElement) || isHiddenElement(rawChild)) continue;
    if (rawChild.classList.contains("channel-head-body")) {
      const bodyStyle = getComputedStyle(rawChild);
      const bodyGap = parsePx(bodyStyle.columnGap) || parsePx(bodyStyle.gap);
      let bodyTotal = 0;
      let bodyVisible = 0;
      for (const rawInner of Array.from(rawChild.children)) {
        if (!(rawInner instanceof HTMLElement) || isHiddenElement(rawInner)) continue;
        if (rawInner.classList.contains("channel-head-tail") || rawInner.classList.contains("channel-head-note")) continue;
        if (rawInner.classList.contains("sr-only")) continue;
        if (rawInner.classList.contains("channel-head-handle")) {
          // 핸들은 좁으면 통째로 숨는 보조 글이라 알약 폭을 막지 않는다.
          continue;
        }
        const w = measureElementNaturalWidth(rawInner);
        if (w <= 0) continue;
        bodyTotal += w;
        bodyVisible += 1;
      }
      if (bodyVisible > 1) bodyTotal += bodyGap * (bodyVisible - 1);
      total += bodyTotal;
      visibleCount += 1;
      continue;
    }
    const w = measureElementNaturalWidth(rawChild);
    if (w <= 0) continue;
    total += w;
    visibleCount += 1;
  }

  if (visibleCount > 1) total += gap * (visibleCount - 1);
  // 넓은 창에서는 이 칸이 안쪽 여백을 가진 알약이다(`channel-head-pill`).
  return total + parsePx(style.paddingLeft) + parsePx(style.paddingRight);
}

function measureSiblingWidth(el: HTMLElement): number {
  if (el.classList.contains("channel-head-main")) {
    return measureChannelHeadMainEssential(el);
  }
  if (isPureFlexSpacer(el)) return 0;
  const heading = el.matches("h1, h2") ? el : el.querySelector<HTMLElement>("h1, h2");
  if (heading !== null && heading === el) {
    return measureElementNaturalWidth(el);
  }
  if (heading !== null) {
    const style = getComputedStyle(el);
    if (style.display.includes("flex") && !style.flexDirection.startsWith("column")) {
      const gap = parsePx(style.columnGap) || parsePx(style.gap);
      let sum = 0;
      let count = 0;
      for (const rawChild of Array.from(el.children)) {
        if (!(rawChild instanceof HTMLElement) || isHiddenElement(rawChild)) continue;
        if (rawChild.classList.contains("sr-only")) continue;
        const w = measureElementNaturalWidth(rawChild);
        if (w <= 0) continue;
        sum += w;
        count += 1;
      }
      if (count > 1) sum += gap * (count - 1);
      return sum;
    }
  }
  return measureSingleLineWidth(el);
}

export interface HeaderRowContext {
  readonly row: HTMLElement;
  readonly branch: HTMLElement;
}

/** `slotEl`이 들어 있는 머리 가로 줄(`row`)과 그 줄의 직계 자식(`branch`)을 찾는다. */
export function findHeaderRowContext(slotEl: HTMLElement): HeaderRowContext | null {
  let node: HTMLElement = slotEl;
  for (let depth = 0; depth < 3; depth += 1) {
    const parent = node.parentElement;
    if (!parent) return null;
    const hasHeadingSibling = Array.from(parent.children).some(
      (child) =>
        child !== node &&
        child instanceof HTMLElement &&
        (child.matches("h1, h2, .channel-head-main") ||
          child.querySelector("h1, h2, [data-testid='open-sidebar-drawer']") !== null)
    );
    if (hasHeadingSibling || parent.tagName === "HEADER") {
      return { row: parent, branch: node };
    }
    node = parent;
  }
  return null;
}

/**
 * 머리 줄에서 `slotEl` 자신이 차지하지 않은 남는 폭을 잰다.
 * `slotEl` 자신의 폭은 계산에서 빼므로 알약 ↔ 줄인 알약 ↔ 칩 전환 때 ResizeObserver 진동이 생기지 않는다.
 * 레이아웃이 0인 환경(jsdom 기본값)에서는 `null`을 돌려 호출부가 기본 꼴을 고르게 한다.
 */
export function measureHeaderSpareWidth(slotEl: HTMLElement): number | null {
  const ctx = findHeaderRowContext(slotEl);
  if (!ctx) return null;
  const { row, branch } = ctx;
  const rowStyle = getComputedStyle(row);
  const padLeft = parsePx(rowStyle.paddingLeft);
  const padRight = parsePx(rowStyle.paddingRight);
  const rowWidth = row.clientWidth > 0 ? row.clientWidth : Math.ceil(row.getBoundingClientRect().width);
  const rowInner = rowWidth - padLeft - padRight;
  if (rowInner <= 0) return null;

  const rowGap = parsePx(rowStyle.columnGap) || parsePx(rowStyle.gap);
  const branchRect = branch.getBoundingClientRect();
  const branchHasBox = branchRect.height > 0;

  const visibleChildren = Array.from(row.children).filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement && !isHiddenElement(child) && !isPureFlexSpacer(child)
  );
  const branchIndex = visibleChildren.indexOf(branch);

  let used = 0;
  let sameRowItems = 1; // branch 자리 1개 포함
  let lineOneWithoutSlot = 0;
  let lineOneItems = 0;

  for (let i = 0; i < visibleChildren.length; i += 1) {
    const child = visibleChildren[i]!;
    if (child === branch) continue;
    const w = measureSiblingWidth(child);

    // branch 앞쪽 형제(제목 등)는 branch가 둘째 줄로 내려가 있더라도 한 줄 기준 폭에서 반드시 뺀다(r4 High 1).
    if (branchIndex < 0 || i < branchIndex) {
      used += w;
      sameRowItems += 1;
      lineOneWithoutSlot += (lineOneItems > 0 ? rowGap : 0) + w;
      lineOneItems += 1;
      continue;
    }

    // branch 뒤쪽 형제(인박스 FilterTabs 등)는 알약 없이도 첫 줄에 못 서는 폭일 때만(이미 2줄) 건너뛴다.
    // 알약이 크다는 이유로만 아래로 밀렸다면 첫 줄 폭에서 빼서 알약이 스스로 줄어들게 한다.
    const childRect = child.getBoundingClientRect();
    const isBelowBranch = branchHasBox && childRect.height > 0 && childRect.top >= branchRect.bottom - 2;
    const nextLineOne = lineOneWithoutSlot + (lineOneItems > 0 ? rowGap : 0) + w;
    if (isBelowBranch && nextLineOne > rowInner) {
      continue;
    }
    used += w;
    sameRowItems += 1;
    lineOneWithoutSlot = nextLineOne;
    lineOneItems += 1;
  }

  if (sameRowItems > 1) {
    used += rowGap * (sameRowItems - 1);
  }

  // `branch`가 `channel-head-tools` 같은 묶음이면 `slotEl`을 뺀 나머지 단추의 한 줄 폭 + 틈도 뺀다.
  if (branch !== slotEl) {
    const branchStyle = getComputedStyle(branch);
    const branchGap = parsePx(branchStyle.columnGap) || parsePx(branchStyle.gap);
    let siblingTools = 0;
    let siblingCount = 0;
    for (const rawSibling of Array.from(branch.children)) {
      if (!(rawSibling instanceof HTMLElement) || rawSibling === slotEl) continue;
      if (isHiddenElement(rawSibling) || isPureFlexSpacer(rawSibling)) continue;
      const w = measureSingleLineWidth(rawSibling);
      if (w <= 0) continue;
      siblingTools += w;
      siblingCount += 1;
    }
    if (siblingCount > 0) {
      used += siblingTools + branchGap * siblingCount;
    }
  }

  return Math.floor(rowInner - used);
}
