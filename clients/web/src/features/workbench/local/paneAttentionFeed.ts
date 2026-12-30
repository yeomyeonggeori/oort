import { useSyncExternalStore } from "react";
import type { PaneAttention, PaneAttentionEntry } from "./paneAttention";

// 칸 알림을 **읽기만** 하는 문 (#8029). 사이드바와 인박스 배지는 늘 서 있지만 칸은 맥 앱에만 있다. 여기서 `paneAttention.ts`를 부르면 칸
// 관리자 전체가 브라우저의 첫 채널까지 따라온다. 칸이 생기면 그쪽이 자기를 여기 세운다. 그 전에는 칸이 없는 것이다.

type Readable = Pick<PaneAttention, "subscribe" | "entries">;

const NONE: readonly PaneAttentionEntry[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
let served: Readable | null = null;

const feed: Readable = {
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  entries: () => served?.entries() ?? NONE,
};

/** 앱에 하나인 칸 알림이 처음 만들어질 때 한 번 부른다(`paneAttention()`). */
export function servePaneAttention(store: Readable): void {
  served = store;
  store.subscribe(emit);
  // 갓 만든 것은 비어 있다: 그리는 중에 만들어질 수 있어 알릴 것이 있을 때만 알린다.
  if (store.entries().length > 0) emit();
}

export function useLocalPaneAttention(store: Readable = feed): readonly PaneAttentionEntry[] {
  return useSyncExternalStore(store.subscribe, store.entries, store.entries);
}
