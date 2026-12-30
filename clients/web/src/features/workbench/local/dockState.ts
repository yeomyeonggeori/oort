import { useSyncExternalStore } from "react";

// =============================================================================
// 대화 옆 터미널의 여닫기 (#2774 · #8091). 대화 머리의 ⋮ 메뉴와 전역 키가 같은 터미널을 연다. 각자 상태를 들면 하나가
// 낡으므로 모듈 저장소 하나에 둔다. 열림은 저장하지 않는다: 앱을 열자마자 첫 화면이 대화여야 한다.
//
// 이 파일은 대화 화면이 첫 묶음에서 읽는다. 자리 · 크기 · 키움(`dockPlace.ts`)과 탭은 터미널 묶음에 있고, 거기서 바뀌는 값은
// 이 저장소를 깨우지 않는다(폭을 끄는 동안 대화가 다시 그려지지 않는다).
// =============================================================================

export interface DockState {
  open: boolean;
}

let state: DockState = { open: false };
const listeners = new Set<() => void>();

function set(open: boolean) {
  state = { open };
  listeners.forEach((l) => l());
}

export function subscribeDock(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function dockSnapshot(): DockState {
  return state;
}

export function useDockState(): DockState {
  return useSyncExternalStore(subscribeDock, dockSnapshot, dockSnapshot);
}

/** 터미널을 연 컨트롤. 숨길 때 캐럿을 돌려준다. */
let opener: HTMLElement | null = null;

export function openDock(from?: Element | null) {
  if (state.open) return;
  const active = from ?? document.activeElement;
  opener = active instanceof HTMLElement ? active : null;
  set(true);
}

/** 터미널을 보인다. 이미 보이고 있으면 캐럿만 보낸다. 그 자리에 다른 칸(`dockGuest`)이 서 있으면 다시 알려 자리를 내주게 한다. */
export function showDock(from?: Element | null) {
  const pane = document.querySelector<HTMLElement>(".dock-pane[data-focused] .xterm-helper-textarea");
  if (!state.open) openDock(from);
  else if (pane) pane.focus();
  else set(true);
}

/** 캐럿을 터미널을 연 곳으로 보낸다. 그곳이 사라졌으면(그새 대화를 옮겼다) 본문이다. */
export function returnCaret() {
  const target = opener?.isConnected ? opener : document.getElementById("app-route");
  target?.focus({ preventScroll: true });
}

/** 숨긴다. 세션은 계속 돈다. 사람이 이미 다른 곳(대화의 입력 칸)에 있으면 캐럿을 건드리지 않는다. */
export function closeDock() {
  if (!state.open) return;
  const active = document.activeElement;
  const free = active === null || active === document.body || active.closest(".local-dock") !== null;
  set(false);
  if (free) returnCaret();
}

export function toggleDock(from?: Element | null) {
  if (state.open) closeDock();
  else openDock(from);
}

/** 시험용. */
export function resetDockStateForTest(next: Partial<DockState> = {}) {
  opener = null;
  set(next.open ?? false);
}
