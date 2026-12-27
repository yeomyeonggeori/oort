import { useSyncExternalStore, type ReactNode } from "react";

// =============================================================================
// 터미널 자리에 잠깐 서는, 터미널이 아닌 칸 (#8080, ADR-0190 D3-l): 저장소 붙이기. 터미널처럼 보이지만 PTY도 셸도 세션도 아니다.
//
// 그래서 세션의 목록 · 알약 · 공유 · 저장 · 되살리기 · 상태 읽기에 들지 않고, 칸을 세운다고 셸이 뜨지도 않는다(`dockState`의 열림을 건드리지 않는다).
// 서 있는 동안 있던 세션은 숨긴 것과 같고, 칸이 사라지면 그대로 돌아온다. 칸의 내용은 세우는 화면의 것이라 터미널 묶음은 모른다.
// =============================================================================

export interface DockGuest {
  title: string;
  folder: string;
  /** 정해진 명령이 도는 중이다. 세션으로 가는 키가 도는 것을 끊지 않는다. */
  busy: boolean;
  body: ReactNode;
  /** 사람이 칸을 닫았다. 도는 것을 끝내는 것은 세운 화면의 일이다. */
  onClose: () => void;
}

let guest: DockGuest | null = null;
const listeners = new Set<() => void>();

export function setDockGuest(next: DockGuest | null): void {
  if (guest === next) return;
  guest = next;
  listeners.forEach((l) => l());
}

export function dockGuestSnapshot(): DockGuest | null {
  return guest;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDockGuest(): DockGuest | null {
  return useSyncExternalStore(subscribe, dockGuestSnapshot, dockGuestSnapshot);
}
