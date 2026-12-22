import { useCallback, useSyncExternalStore } from "react";
import { idKey } from "@momo/core/features/workspace/directory";

// =============================================================================
// 바로 시키기의 상대 (#8125). 사람이 고른 상대를 이 기기에 워크스페이스 · 사람마다 하나씩 적는다. 고르지 않았으면 없음이고
// 그때의 상대(코메토)는 코어 `askTarget`이 정한다. 저장이 막혀 있으면 이 창 동안만 기억한다. 칸과 접힌 레일의 문이 같은
// 얼굴을 그리므로 바뀌면 함께 다시 그린다.
// =============================================================================

const keyOf = (workspaceId: string, memberId: string) =>
  `momo.quick-ask.agent.v1:${idKey(workspaceId)}:${idKey(memberId)}`;

const picked = new Map<string, string>();
const listeners = new Set<() => void>();

function read(key: string): string | null {
  const here = picked.get(key);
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

export function useChosenAskAgent(workspaceId: string, memberId: string): [string | null, (agentId: string) => void] {
  const key = keyOf(workspaceId, memberId);
  const chosen = useSyncExternalStore(subscribe, () => read(key), () => null);
  const choose = useCallback(
    (agentId: string) => {
      picked.set(key, agentId);
      try {
        localStorage.setItem(key, agentId);
      } catch {
        // 이 창 동안만 기억한다.
      }
      for (const listener of listeners) listener();
    },
    [key]
  );
  return [chosen, choose];
}

/** 시험용. */
export function resetAskAgentsForTest(): void {
  picked.clear();
}
