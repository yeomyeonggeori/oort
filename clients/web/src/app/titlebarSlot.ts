import { useSyncExternalStore } from "react";

// 창 머리의 터미널 알약이 서는 자리 (#8091). 상단 줄은 첫 묶음에 있고 알약은 나중에 받는 터미널 묶음에 있다. 상단 줄이 빈 자리를 내놓으면
// 터미널이 거기에 포털로 그린다(`sidebarBodySlot`과 같은 꼴). 설정 화면에는 상단 줄이 없어 자리도 알약도 없다.

let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

export function setTitlebarSlot(el: HTMLElement | null): void {
  slot = el;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTitlebarSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => slot, () => null);
}
