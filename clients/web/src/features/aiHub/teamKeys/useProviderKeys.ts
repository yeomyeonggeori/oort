import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { TEAM_AI_QUERY_KEYS } from "@momo/core/features/settings/teamAiStageModel";
import {
  checkProviderKeys,
  fetchProviderKeys,
  isLegacyKeysServer,
  isStaleKeysError,
  PROVIDER_KEYS_QUERY_KEY,
  type ProviderKeys,
} from "@momo/core/features/settings/providerKeys";

/**
 * 팀 AI 키 목록의 읽기와 쓰기 (#8099). 키 글자는 부르는 쪽의 함수 안에만 있다: 변이 변수(react-query 캐시)에도 상태에도 싣지 않는다.
 *
 * 쓰기는 한 번에 하나다. 화면을 열 때의 확인처럼 늦게 오는 답이 그 사이의 저장 · 차례를 되돌리지 않게, 먼저 떠난 답은 버린다.
 */
export function useProviderKeys(offline: boolean) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: PROVIDER_KEYS_QUERY_KEY, queryFn: fetchProviderKeys, retry: false });
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
  const { data, refetch } = query;

  const settle = (next: ProviderKeys) => client.setQueryData(PROVIDER_KEYS_QUERY_KEY, next);

  /** `null`이면 다른 쓰기가 도는 중이라 하지 않은 것이다. 목록이 바뀌었다는 거절이면 새로 읽은 뒤에 던진다. */
  async function write(send: () => Promise<ProviderKeys>, guess?: ProviderKeys): Promise<ProviderKeys | null> {
    if (busy) return null;
    setBusy(true);
    turn.current += 1;
    await client.cancelQueries({ queryKey: PROVIDER_KEYS_QUERY_KEY });
    const before = client.getQueryData<ProviderKeys>(PROVIDER_KEYS_QUERY_KEY);
    if (guess) settle(guess);
    try {
      const next = await send();
      settle(next);
      // 인박스의 카드는 서버의 답만 읽으므로 목록도 다시 읽게 한다.
      for (const queryKey of [PROVIDER_KEYS_QUERY_KEY, TEAM_AI_QUERY_KEYS.providerLink, TEAM_AI_QUERY_KEYS.providerLinkChain, TEAM_AI_QUERY_KEYS.providerDefaultAi, ["settings", "provider-chain"]]) {
        void client.invalidateQueries({ queryKey });
      }
      return next;
    } catch (error) {
      if (guess && before) settle(before);
      if (isStaleKeysError(error)) await refetch();
      throw error;
    } finally {
      setBusy(false);
    }
  }

  // 화면을 열면 먼저 그리고, 한 시간이 지난 키만 한 번 더 확인한다. 이어받기가 꺼진 서버는 이 부름에 아무것도 묻지 않는다.
  const opened = useRef(false);
  const ready = data !== undefined && !query.isError;
  useEffect(() => {
    if (opened.current || !ready || offline) return;
    opened.current = true;
    const mine = turn.current;
    checkProviderKeys(false).then(
      (next) => {
        if (mine === turn.current) client.setQueryData(PROVIDER_KEYS_QUERY_KEY, next);
      },
      () => undefined
    );
  }, [ready, offline, client]);

  return { query, busy, write, legacy: data === undefined && isLegacyKeysServer(query.error) };
}

export type ProviderKeysHandle = ReturnType<typeof useProviderKeys>;
