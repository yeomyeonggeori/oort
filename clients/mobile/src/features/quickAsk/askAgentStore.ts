import {captureSlotGeneration} from '../../storage/secureSession';
import {ApiError, fetchMainAgent, setMainAgent} from '@momo/core/lib/api';
import {idKey} from '@momo/core/features/workspace/directory';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useMemo} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {boundRequest} from '../../session/boundSend';
import {NON_SECRET_KEYS, nonSecretStore} from '../../storage/kv';

// =============================================================================
// 부르기의 상대 — 내 에이전트 (ADR-0239 D7, #8125 · #8126). 사람마다 하나이고 **서버가 정본**이라 폰과 맥이 같은 얼굴을 본다.
//
// 이 폰의 저장소에는 마지막으로 안 값을 둔다: 첫 그림이 기본 얼굴로 번쩍이지 않고, 길이 없는 옛 서버에서는 이 폰의 선택으로 남는다. 옛 서버에서 고른 값은
// 서버가 길을 갖춘 뒤 **비어 있을 때 한 번** 올린다. 앱으로 돌아올 때 다시 읽는다(다른 기기에서 바꿨을 수 있다).
//
// 고른 상대가 쉬거나 떠났을 때 누구에게 가는지는 코어 `askTarget` 이 정한다.
// =============================================================================

interface Held {
  id: string | null;
  /** 서버와 맞춘 값인가. 아니면 이 폰만 아는 선택이다. */
  synced: boolean;
}

const NOTHING: Held = {id: null, synced: true};

function readAll(): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(nonSecretStore().getString(NON_SECRET_KEYS.askAgent) ?? '{}');
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readHeld(key: string): Held {
  const held = readAll()[key] as Partial<Held> | undefined;
  if (typeof held !== 'object' || held === null) return NOTHING;
  return {id: typeof held.id === 'string' ? held.id : null, synced: held.synced === true};
}

function hold(key: string, held: Held): void {
  nonSecretStore().set(NON_SECRET_KEYS.askAgent, JSON.stringify({...readAll(), [key]: held}));
}

const routeAbsent = (error: unknown) =>
  error instanceof ApiError && (error.status === 404 || error.status === 405 || error.status === 501);

/** 서버의 값. 길이 없으면 이 폰의 값이다. 읽고 올리는 두 걸음 사이에 계정을 옮겨도 둘 다 시작한 계정의 것으로 나간다(#4289). */
async function readMainAgent(workspaceId: string, key: string): Promise<string | null> {
  const holds = captureSlotGeneration();
  const ask = boundRequest();
  let server: string | null;
  try {
    server = await fetchMainAgent(workspaceId, ask);
  } catch (error) {
    if (routeAbsent(error)) return readHeld(key).id;
    throw error;
  }
  if (!holds()) return null;
  const held = readHeld(key);
  if (server === null && !held.synced && held.id !== null) {
    try {
      server = await setMainAgent(workspaceId, held.id, ask);
    } catch (error) {
      // 이제 고를 수 없는 에이전트다 — 기본으로 돌아간다. 그 밖의 실패는 다음에 다시 올린다.
      if (!routeAbsent(error)) return held.id;
    }
  }
  if (holds()) hold(key, {id: server, synced: true});
  return server;
}

export function useChosenAskAgent(
  workspaceId: string,
  memberId: string,
): [string | null, (agentId: string) => Promise<boolean>] {
  const client = useQueryClient();
  const key = `${idKey(workspaceId)}:${idKey(memberId)}`;
  const queryKey = useMemo(() => ['main-agent', workspaceId, memberId] as const, [workspaceId, memberId]);
  const {data} = useGuardedCachedQuery<string | null>({
    queryKey,
    queryFn: () => readMainAgent(workspaceId, key),
    refetchOnWindowFocus: 'always',
  });
  /** 바로 바꿔 그리고 서버에 적는다. 적지 못하면 앞의 얼굴로 돌아가고 거짓이다. */
  const choose = useCallback(
    async (agentId: string): Promise<boolean> => {
      const holds = captureSlotGeneration();
      const before = readHeld(key);
      const drawn = client.getQueryData<string | null>(queryKey) ?? before.id;
      void client.cancelQueries({queryKey}, {revert: false});
      hold(key, {id: agentId, synced: false});
      client.setQueryData(queryKey, agentId);
      try {
        const id = await setMainAgent(workspaceId, agentId);
        if (!holds()) return false;
        hold(key, {id, synced: true});
        return true;
      } catch (error) {
        if (!holds()) return false;
        // 길이 없는 서버: 이 폰의 선택으로 남는다. 길은 있는데 거절한 404(고를 수 없는 에이전트)는 다시 읽으면 서버의 값이 온다.
        if (routeAbsent(error)) {
          await client.invalidateQueries({queryKey});
          return client.getQueryData(queryKey) === agentId;
        }
        hold(key, before);
        client.setQueryData(queryKey, drawn);
        return false;
      }
    },
    [client, key, queryKey, workspaceId],
  );
  // 아직 읽지 못했으면 이 폰이 마지막으로 안 얼굴이다.
  return [data === undefined ? readHeld(key).id : data, choose];
}
