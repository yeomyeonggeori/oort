import { useSyncExternalStore } from "react";

// 조용히 하기를 바꾼 뒤의 한 줄(#4344 확정 시안 2장 A). 메뉴는 이미 닫혔고 줄은 사이드바에도 대화 머리에도 있어서, 말하는 자리는 셸에 하나다.

export interface QuietReceipt {
  id: number;
  text: string;
  /** 되돌릴 수 있으면 단추가 선다. 되돌리지 못했다는 말에는 없다. */
  undo?: () => void;
}

let current: QuietReceipt | null = null;
let turn = 0;
const listeners = new Set<() => void>();

function put(next: QuietReceipt | null): void {
  if (current === next) return;
  current = next;
  for (const listener of listeners) listener();
}

export function sayQuiet(text: string, undo?: () => void): void {
  turn += 1;
  put({ id: turn, text, ...(undo === undefined ? {} : { undo }) });
}

export const clearQuietReceipt = (): void => put(null);

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useQuietReceipt = (): QuietReceipt | null =>
  useSyncExternalStore(subscribe, () => current, () => current);
