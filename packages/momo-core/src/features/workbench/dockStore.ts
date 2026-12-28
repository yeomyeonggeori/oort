// =============================================================================
// 대화 옆 터미널의 자리와 크기 (#8091, ADR-0190 증보 2026-12-25). 앞 판(#2774)은 본문 판 바닥에 붙은 도크의 높이 비율 하나였다.
//
// - 자리는 둘이다: 대화 오른쪽(처음) · 아래. 사람이 고른 자리만 저장한다. 창이 `DOCK_NARROW_PX`보다 좁으면 그리는 자리만
//   아래가 되고(`dockPlaceNow`), 넓히면 고른 자리로 돌아간다.
// - 오른쪽 폭은 px, 아래 높이는 판 높이에 대한 몫이다. 몫은 v1의 `ratio`와 같은 값이라 옛 높이를 잃지 않고 이어받는다.
// - 크기를 자르는 일은 그릴 때만 한다(`dockSize`). 창을 잠깐 줄였다고 사람이 고른 크기가 줄지 않는다.
//
// 이 기기에만 둔다(ADR-0174 「외양 = 이 기기」). 이 파일은 저장소를 만지지 않는다: 원문을 읽고 쓸 문자열을 만든다.
// 모르는 값은 칸마다 처음 값으로 읽는다.
// =============================================================================

import { parseDockView, type DockPlace, type DockView } from "./dockView";

/** 저장소 항목 이름. 접미사가 `_KEY`가 아닌 이유는 layoutStore.ts와 같다. */
export const DOCK_ENTRY = "momo.web.workbench.dock.v2";
/** 앞 판의 항목(높이 비율만). 새 항목이 없을 때 한 번 읽고, 지우지 않는다. */
export const DOCK_ENTRY_V1 = "momo.web.workbench.dock.v1";

/** 창이 이보다 좁으면 오른쪽에 둘 폭이 없다: 목록 324 + 대화 400 + 터미널 340 + 틈 16 + 여유 80. */
export const DOCK_NARROW_PX = 1160;
/** 판과 판 사이의 틈. 웹 토큰 `--spacing-2`와 같은 값이다. */
export const DOCK_GAP_PX = 8;
export const DOCK_MIN_WIDTH_PX = 340;
export const DOCK_MIN_HEIGHT_PX = 170;
/** 창의 높이가 이보다 낮으면 터미널이 조금 더 낮아진다: 아래 자리에서 입력 칸이 창 밖으로 잘리지 않게(#8126). */
export const DOCK_LOW_WINDOW_PX = 520;
export const DOCK_LOW_MIN_HEIGHT_PX = 150;
/** 오른쪽에 두었을 때 대화에 남기는 폭. */
export const CHAT_MIN_WIDTH_PX = 400;
/** 아래에 두었을 때 대화와 틈에 남기는 높이(머리 · 글 몇 줄 · 입력 칸). */
export const CHAT_MIN_HEIGHT_PX = 300;

/** 경계를 두 번 누르면 오가는 두 단계. 앞이 처음 값이다. */
export const DOCK_WIDTH_STEPS = [500, 720] as const;
export const DOCK_RATIO_STEPS = [0.4, 0.72] as const;
/** 경계에서 화살표 한 번이 움직이는 몫(판의 그 방향 길이에 대한). */
export const DOCK_NUDGE_STEP = 0.05;
/** 머리를 이만큼 끌어야 옮기기로 본다. 그 전은 누르기다. */
export const DOCK_DRAG_THRESHOLD_PX = 6;

/** 대화와 터미널이 나눠 쓰는 자리 전체(px). */
export interface DockBox {
  width: number;
  height: number;
  /** 창의 높이. 낮은 창에서 가장 낮은 높이를 고른다. 모르면 보통 창으로 본다. */
  windowHeight?: number;
}

export interface DockPrefs {
  v: 2;
  /** 사람이 고른 자리. */
  place: DockPlace;
  /** 오른쪽 자리의 폭(px). */
  width: number;
  /** 아래 자리의 높이, `DockBox.height`에 대한 몫. */
  ratio: number;
  /** 어느 세션을 나란히 두었는가. 없으면 세션 배치에서 정한다(`reconcileDockView`). */
  view: DockView | null;
}

export function defaultDockPrefs(): DockPrefs {
  return { v: 2, place: "right", width: DOCK_WIDTH_STEPS[0], ratio: DOCK_RATIO_STEPS[0], view: null };
}

/** 가장 작은 값이 이긴다: 자리가 모자라면 대화 쪽이 줄어든다(터미널이 한 줄도 안 보이면 터미널이 아니다). */
function within(value: number, min: number, max: number): number {
  return Math.min(Math.max(min, max), Math.max(min, value));
}

/** 지금 그릴 자리. 창 폭을 모르면(0) 고른 자리 그대로다. */
export function dockPlaceNow(place: DockPlace, windowWidth: number): DockPlace {
  return windowWidth > 0 && windowWidth < DOCK_NARROW_PX ? "bottom" : place;
}

/** 그릴 크기(px, 정수). 저장한 값은 바꾸지 않는다. */
export function dockSize(prefs: Pick<DockPrefs, "width" | "ratio">, box: DockBox): { width: number; height: number } {
  const lowest = (box.windowHeight ?? DOCK_LOW_WINDOW_PX) < DOCK_LOW_WINDOW_PX ? DOCK_LOW_MIN_HEIGHT_PX : DOCK_MIN_HEIGHT_PX;
  return {
    width: Math.round(within(prefs.width, DOCK_MIN_WIDTH_PX, box.width - CHAT_MIN_WIDTH_PX - DOCK_GAP_PX)),
    height: Math.round(within(prefs.ratio * box.height, lowest, box.height - CHAT_MIN_HEIGHT_PX)),
  };
}

/** 끌거나 키로 고른 크기(px)를 그 자리의 값으로 적는다. 판의 크기를 모르면 그대로 둔다. */
export function resizeDock(prefs: DockPrefs, at: DockPlace, px: number, box: DockBox): DockPrefs {
  if (!(box.width > 0 && box.height > 0) || !Number.isFinite(px)) return prefs;
  if (at === "right") return { ...prefs, width: dockSize({ width: px, ratio: prefs.ratio }, box).width };
  return { ...prefs, ratio: dockSize({ width: prefs.width, ratio: px / box.height }, box).height / box.height };
}

/** 화살표 한 번. `grow`가 1이면 터미널이 커진다. */
export function nudgeDock(prefs: DockPrefs, at: DockPlace, grow: 1 | -1, box: DockBox): DockPrefs {
  const now = dockSize(prefs, box);
  return at === "right"
    ? resizeDock(prefs, at, now.width + grow * DOCK_NUDGE_STEP * box.width, box)
    : resizeDock(prefs, at, now.height + grow * DOCK_NUDGE_STEP * box.height, box);
}

/** 두 단계 오가기. 지금 크기가 두 단계의 가운데보다 작으면 크게, 아니면 처음 크기로 간다. */
export function toggleDockSize(prefs: DockPrefs, at: DockPlace, box: DockBox): DockPrefs {
  const now = dockSize(prefs, box);
  const [low, high] = at === "right" ? DOCK_WIDTH_STEPS : DOCK_RATIO_STEPS.map((step) => step * box.height);
  const shown = at === "right" ? now.width : now.height;
  return resizeDock(prefs, at, shown < (low! + high!) / 2 ? high! : low!, box);
}

/**
 * 머리를 끌고 있는 점(판 왼쪽 위에서 잰 px)이 가리키는 자리. 두 자리의 사이와 판 밖(왼쪽 목록 · 창 머리)은 null이고,
 * 거기서 놓으면 옮기지 않는다.
 */
export function dockDropAt(point: { x: number; y: number }, box: DockBox): DockPlace | null {
  if (point.x < 0 || point.y < 0 || point.x > box.width || point.y > box.height) return null;
  if (point.y > box.height * 0.5 && point.x < box.width * 0.76) return "bottom";
  return point.x > box.width * 0.44 ? "right" : null;
}

// ---- 저장 -------------------------------------------------------------------

export function serializeDockPrefs(prefs: DockPrefs): string {
  return JSON.stringify(prefs);
}

function record(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isRatio = (value: unknown): value is number => typeof value === "number" && value > 0 && value < 1;
const isWidth = (value: unknown): value is number => typeof value === "number" && value > 0 && value < 10_000;

/**
 * 저장된 원문을 읽는다. 새 항목이 없거나 깨졌으면 앞 판(v1)의 높이 비율을 아래 자리의 높이로 이어받는다. 자리는 처음 값
 * (오른쪽)이다. 칸 하나가 틀리면 그 칸만 처음 값이다.
 */
export function readDockPrefs(raw: string | null | undefined, rawV1: string | null | undefined): DockPrefs {
  const start = defaultDockPrefs();
  const now = record(raw);
  if (now === null || now.v !== 2) {
    const old = record(rawV1);
    return old !== null && old.v === 1 && isRatio(old.ratio) ? { ...start, ratio: old.ratio } : start;
  }
  return {
    v: 2,
    place: now.place === "bottom" ? "bottom" : start.place,
    width: isWidth(now.width) ? now.width : start.width,
    ratio: isRatio(now.ratio) ? now.ratio : start.ratio,
    view: parseDockView(now.view),
  };
}
