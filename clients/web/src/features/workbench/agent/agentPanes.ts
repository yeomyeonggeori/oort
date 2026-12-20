import { useSyncExternalStore } from "react";
import { slotScopedName } from "@momo/core/lib/accountSet";
import {
  AGENT_PANE_BINDINGS_KEY,
  bindAgentPane,
  parseAgentPaneBindings,
  pruneAgentPanes,
  unbindAgentPane,
  type AgentPaneBindings,
} from "@momo/core/features/workbench/agentPane";
import { getCurrentSlot, subscribeAccountSwitch } from "@/lib/session";

// =============================================================================
// 칸 ↔ A 세션 묶음(#2779 · ADR-0227 D5 · #6368). 이 기기 localStorage 에 칸마다 따로 둔다.
// 첫 칸은 `AGENT_PANE_BINDINGS_KEY` 그대로이고 둘째 칸부터 `.slotN`이 붙는다.
// 저장소가 없거나 막혀 있으면 이번 실행에만 기억한다. 서버에 올리지 않는다.
// =============================================================================

export interface AgentPaneStore {
  get(): AgentPaneBindings;
  subscribe(listener: () => void): () => void;
  bind(paneId: string, sessionId: string): void;
  unbind(paneId: string): void;
  prune(livePaneIds: readonly string[]): void;
}

export function agentPaneStorageKey(slot: number = getCurrentSlot()): string {
  return slotScopedName(AGENT_PANE_BINDINGS_KEY, slot);
}

export function createAgentPaneStore(
  storage: () => Pick<Storage, "getItem" | "setItem"> | null = () => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  },
  storageKey: string = AGENT_PANE_BINDINGS_KEY
): AgentPaneStore {
  let current: AgentPaneBindings = (() => {
    try {
      return parseAgentPaneBindings(storage()?.getItem(storageKey) ?? null);
    } catch {
      return {};
    }
  })();
  const listeners = new Set<() => void>();
  const set = (next: AgentPaneBindings) => {
    if (next === current) return;
    current = next;
    try {
      storage()?.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* 이번 실행에만 기억한다 */
    }
    for (const listener of listeners) listener();
  };
  return {
    get: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    bind: (paneId, sessionId) => set(bindAgentPane(current, paneId, sessionId)),
    unbind: (paneId) => set(unbindAgentPane(current, paneId)),
    prune: (ids) => set(pruneAgentPanes(current, ids)),
  };
}

const slotStores = new Map<number, AgentPaneStore>();
const slotListeners = new Set<() => void>();

function notifySlotListeners(): void {
  for (const listener of slotListeners) listener();
}

function storeForSlot(slot: number = getCurrentSlot()): AgentPaneStore {
  let store = slotStores.get(slot);
  if (!store) {
    store = createAgentPaneStore(undefined, agentPaneStorageKey(slot));
    store.subscribe(() => {
      if (slot === getCurrentSlot()) notifySlotListeners();
    });
    slotStores.set(slot, store);
  }
  return store;
}

subscribeAccountSwitch(() => {
  notifySlotListeners();
});

const shared: AgentPaneStore = {
  get: () => storeForSlot().get(),
  subscribe(listener) {
    storeForSlot();
    slotListeners.add(listener);
    return () => {
      slotListeners.delete(listener);
    };
  },
  bind: (paneId, sessionId) => storeForSlot().bind(paneId, sessionId),
  unbind: (paneId) => storeForSlot().unbind(paneId),
  prune: (ids) => storeForSlot().prune(ids),
};

/** 지금 계정 칸의 묶음 스토어. 도크와 「내 작업」 탭이 같은 배치를 그리므로 같은 묶음을 본다. */
export function agentPaneStore(): AgentPaneStore {
  return shared;
}

/** 계정이 기기에서 지워질 때 그 칸의 작업대 ↔ 에이전트 세션 묶음을 비운다(ADR-0227 D5 · I-5). */
export function forgetAgentPanes(slot: number): void {
  slotStores.delete(slot);
  try {
    window.localStorage.removeItem(agentPaneStorageKey(slot));
  } catch {
    // 저장소가 없으면 지울 것도 없다.
  }
  if (slot === getCurrentSlot()) notifySlotListeners();
}

export function useAgentPaneBindings(store: AgentPaneStore): AgentPaneBindings {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
