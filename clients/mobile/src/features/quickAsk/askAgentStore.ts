import {idKey} from '@momo/core/features/workspace/directory';
import {useCallback, useSyncExternalStore} from 'react';

import {NON_SECRET_KEYS, nonSecretStore} from '../../storage/kv';

// =============================================================================
// 바로 시키기의 상대 (#8125). 사람이 고른 상대를 이 폰에 워크스페이스 · 사람마다 하나씩 적는다. 고르지 않았으면 없음이고 그때의
// 상대(코메토)는 코어 `askTarget` 이 정한다. 단추와 시트가 같은 얼굴을 그리므로 바뀌면 함께 다시 그린다.
// =============================================================================

type Chosen = Record<string, string>;

const listeners = new Set<() => void>();

function readAll(): Chosen {
  try {
    const value: unknown = JSON.parse(nonSecretStore().getString(NON_SECRET_KEYS.askAgent) ?? '{}');
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Chosen) : {};
  } catch {
    return {};
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useChosenAskAgent(
  workspaceId: string,
  memberId: string,
): [string | null, (agentId: string) => void] {
  const key = `${idKey(workspaceId)}:${idKey(memberId)}`;
  const chosen = useSyncExternalStore(subscribe, () => {
    const id = readAll()[key];
    return typeof id === 'string' ? id : null;
  });
  const choose = useCallback(
    (agentId: string) => {
      nonSecretStore().set(NON_SECRET_KEYS.askAgent, JSON.stringify({...readAll(), [key]: agentId}));
      for (const listener of listeners) listener();
    },
    [key],
  );
  return [chosen, choose];
}
