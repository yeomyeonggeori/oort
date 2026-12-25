import { useCallback, useSyncExternalStore } from "react";
import { idKey } from "@momo/core/features/workspace/directory";
import { slotScopedName } from "@momo/core/lib/accountSet";
import { getCurrentSlot, subscribeAccountSwitch } from "@/lib/session";

// =============================================================================
// 바로 시키기의 상대 (#8125). 사람이 고른 상대를 이 기기에 계정 칸 · 워크스페이스 · 사람마다 하나씩 적는다. 고르지 않았으면
// 없음이고 그때의 상대(코메토)는 코어 `askTarget`이 정한다. 앱 아이콘 만들기 창(#8158)은 자기 것을 따로 적는다(`purpose`). 저장이 막혀 있으면 이 창 동안만 기억한다. 칸과 접힌 레일의 문이
// 같은 얼굴을 그리므로 바뀌면 함께 다시 그린다. 계정 것이라 계정을 지우면 함께 지운다(ADR-0227 D5, `app/accountData.ts`).
// =============================================================================

const slotPrefix = (slot: number) => `${slotScopedName("momo.quick-ask.agent.v1", slot)}:`;

export const askAgentKey = (workspaceId: string, memberId: string, slot: number = getCurrentSlot(), purpose = "") =>
  `${slotPrefix(slot)}${idKey(workspaceId)}:${idKey(memberId)}${purpose}`;

/** 저장이 막혀 못 남긴 선택. */
const unsaved = new Map<string, string>();
const listeners = new Set<() => void>();

function read(key: string): string | null {
  const here = unsaved.get(key);
  if (here !== undefined) return here;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  for (const listener of listeners) listener();
}

subscribeAccountSwitch(changed);

export function useChosenAskAgent(workspaceId: string, memberId: string, purpose?: ":app-icon"): [string | null, (agentId: string) => void] {
  const chosen = useSyncExternalStore(subscribe, () => read(askAgentKey(workspaceId, memberId, undefined, purpose)), () => null);
  const choose = useCallback(
    (agentId: string) => {
      const key = askAgentKey(workspaceId, memberId, undefined, purpose);
      try {
        localStorage.setItem(key, agentId);
        unsaved.delete(key);
      } catch {
        unsaved.set(key, agentId);
      }
      changed();
    },
    [workspaceId, memberId, purpose]
  );
  return [chosen, choose];
}

/** 계정을 지울 때: 그 칸에서 고른 상대를 모두 지운다. 다른 칸의 것은 남는다. */
export function forgetAskAgent(slot: number): void {
  const prefix = slotPrefix(slot);
  for (const key of [...unsaved.keys()]) if (key.startsWith(prefix)) unsaved.delete(key);
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
  } catch {
    // 저장소가 없으면 지울 것도 없다.
  }
  changed();
}

/** 시험용. */
export function resetAskAgentsForTest(): void {
  unsaved.clear();
}
