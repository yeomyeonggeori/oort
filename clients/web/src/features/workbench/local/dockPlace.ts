import { useSyncExternalStore } from "react";
import {
  DOCK_ENTRY,
  DOCK_ENTRY_V1,
  readDockPrefs,
  serializeDockPrefs,
  type DockPrefs,
} from "@momo/core/features/workbench/dockStore";
import type { DockView } from "@momo/core/features/workbench/dockView";

// =============================================================================
// 대화 옆 터미널의 자리 · 크기 · 나눠 둔 모습 (#8091). 이 기기에만 저장한다(ADR-0174). 셈은 코어 `dockStore` · `dockView`가 한다.
//
// 터미널 묶음만 읽는다(첫 묶음의 `dockState.ts`는 여닫기뿐이다). 구독자도 터미널뿐이라, 여기서 무엇이 바뀌든 대화 화면은 다시
// 그려지지 않는다. 끄는 동안의 크기는 이 저장소에도 오지 않는다: `DockFrame`이 CSS 변수로만 그리고 놓을 때 한 번 적는다.
// =============================================================================

export interface DockPlaceState {
  prefs: DockPrefs;
  /** 터미널을 본문 전체로 키웠다. 저장하지 않는다. */
  max: boolean;
  /** 이 기기에 저장하지 못했다. */
  storageFailed: boolean;
}

function load(): DockPlaceState {
  try {
    const { localStorage } = window;
    const prefs = readDockPrefs(localStorage.getItem(DOCK_ENTRY), localStorage.getItem(DOCK_ENTRY_V1));
    return { prefs, max: false, storageFailed: false };
  } catch {
    return { prefs: readDockPrefs(null, null), max: false, storageFailed: true };
  }
}

let state: DockPlaceState | null = null;
const listeners = new Set<() => void>();

export function dockPlaceSnapshot(): DockPlaceState {
  state ??= load();
  return state;
}

export function subscribeDockPlace(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDockPlace(): DockPlaceState {
  return useSyncExternalStore(subscribeDockPlace, dockPlaceSnapshot, dockPlaceSnapshot);
}

function set(patch: Partial<DockPlaceState>) {
  state = { ...dockPlaceSnapshot(), ...patch };
  listeners.forEach((l) => l());
}

function save(prefs: DockPrefs): boolean {
  try {
    window.localStorage.setItem(DOCK_ENTRY, serializeDockPrefs(prefs));
    return true;
  } catch {
    return false;
  }
}

/** 자리나 크기를 바꾼다. */
export function setDockPrefs(next: Partial<DockPrefs>) {
  const prefs = { ...dockPlaceSnapshot().prefs, ...next };
  set({ prefs, storageFailed: !save(prefs) });
}

/** 나눠 둔 모습을 적는다. 저장하지 못해도 이 창에서는 이어진다(「작업」 화면을 다녀와도). */
export function setDockView(view: DockView | null) {
  if (dockPlaceSnapshot().prefs.view !== view) setDockPrefs({ view });
}

export function setDockMax(max: boolean) {
  if (dockPlaceSnapshot().max !== max) set({ max });
}

/** 시험용: 저장소에서 다시 읽는다. */
export function resetDockPlaceForTest() {
  state = null;
  listeners.forEach((l) => l());
}
