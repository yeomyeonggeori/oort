import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {
  getHostedConnection,
  getMyPersonalExternalRegistration,
  hostedSeatRequestsQueryKey,
  listHostedConnections,
  listOwnHostedAgentSeatRequests,
  personalExternalRegistrationQueryKey,
} from '@momo/core/features/hostedAgents/api';
import {ApiError} from '@momo/core/lib/api';
import type {HostedSeatRequestRow} from '@momo/core/features/hostedAgents/seatRequest';
import {parseHostedConnections} from '@momo/core/features/hostedAgents/model';
import {
  parseHostedConnectionDetail,
  type HostedConnectionDetail,
} from '@momo/core/features/hostedAgents/disconnect';
import type {HostedAgentConnection} from '@momo/core/features/hostedAgents/model';
import {QueryClient, QueryClientContext, skipToken} from '@tanstack/react-query';
import {useContext} from 'react';

// =============================================================================
// 호스티드 연결 조회 (goal HAP-UX3 / #1359). 쓰기는 없다.
//
// ADR-0137 D3 keeps react-query hooks in the HOST, so this is the RN sibling of
// the web `features/hostedAgents/hostedCredentialScope.ts` — and, exactly as the
// other query modules do, **the query keys are the web client's, character for
// character**. The list key is the wizard's own list key; the detail key is the
// one UX2's web disconnect section uses (`connection-detail`), so a phone that
// re-reads after the desktop acted lands on the same cache line rather than a
// parallel one.
//
// ## 이 화면은 관전이다 — retry 도, 폴링도 조심한다
//
// 목록/단건 모두 `retry: false`. 이 표면의 403 은 「누가 볼 수 있는가」의 답이지
// 장애가 아니고(`isHostedOperatorDenied`), 기본 retry 는 그 답을 얻으려 두 번 더
// 왕복한다. 폴링은 걸지 않는다: 웹 마법사는 pairing→detected 전이를 기다리느라
// 폴링하지만, 이 화면은 그 전이를 **일으키는** 자리가 아니라 이미 일어난 것을
// 보는 자리다. 새로고침이 필요하면 당겨서 다시 읽는다.
//
// ## 아무것도 `fetch` 하지 않는다
//
// 모든 요청은 `@momo/core/features/hostedAgents/api` 를 지나고, 그 파일은 비밀값을
// 로그하지 않는 규율과 `no-store` 를 든다. 여기서 `fetch` 를 부르면 그 규율의 두
// 번째 답이 된다.
// =============================================================================

export const hostedKeys = {
  /** 웹 `hostedListQueryKey` 와 글자 그대로 같다. */
  connections: (workspaceId: string) =>
    ['hosted-agents', 'connections', workspaceId] as const,
  /** 웹(UX2) `hostedConnectionDetailQueryKey` 와 글자 그대로 같다. */
  detail: (workspaceId: string, connectionId: string) =>
    ['hosted-agents', 'connection-detail', workspaceId, connectionId] as const,
};

/**
 * 비밀값 없는 목록. 공간의 사람 멤버(게스트 제외)라면 읽고, 남의 개인 연결은 빠진다 — 멤버는 자기 개인 연결만
 * 받는다(#6651 · ADR-0229 R04, 엔진 `hosted_agent_connections.rs` `list`). 게스트 · 에이전트는 403 이고, 그것은
 * 화면이 문장으로 답한다.
 */
export function useHostedConnections(workspaceId: string) {
  return useGuardedCachedQuery<HostedAgentConnection[]>({
    queryKey: hostedKeys.connections(workspaceId),
    queryFn: async () => parseHostedConnections(await listHostedConnections(workspaceId)),
    retry: false,
  });
}

/**
 * 단건 조회 — 커넥션 한 줄과 cleanup 장부 전체. 해제 전에는 장부가 빈 목록이다.
 */
export function useHostedConnection(workspaceId: string, connectionId: string) {
  return useGuardedCachedQuery<HostedConnectionDetail>({
    queryKey: hostedKeys.detail(workspaceId, connectionId),
    queryFn: async () =>
      parseHostedConnectionDetail(await getHostedConnection(workspaceId, connectionId)),
    retry: false,
  });
}

// 입력창만 그리는 곳에서는 조회하지 않는다.
const noProviderClient = new QueryClient({defaultOptions: {queries: {gcTime: 0}}});

export function useRegistrationEnabled(viewer?: {workspaceId: string; id: string}): boolean | undefined {
  const client = useContext(QueryClientContext);
  const query = useGuardedCachedQuery({
    queryKey: personalExternalRegistrationQueryKey(viewer?.workspaceId ?? '', viewer?.id ?? ''),
    enabled: !!(client && viewer?.workspaceId && viewer.id),
    queryFn: client && viewer?.workspaceId && viewer.id
      ? () => getMyPersonalExternalRegistration(viewer.workspaceId)
      : skipToken,
    retry: false,
  }, client ?? noProviderClient);
  // 다시 읽기가 실패하면 캐시에 남은 이전 허용 값도 쓰지 않는다.
  return query.isSuccess ? query.data : undefined;
}

/**
 * 내 앉히기 요청 읽기(ADR-0229 R97) — 답이 부르는 사람마다 다르다(자기 요청만). key 는 코어
 * `hostedSeatRequestsQueryKey` 그대로라 웹과 같은 줄이다. viewer · connectionId 가 없으면 읽지 않고(요청한 사람이
 * 아닌 사람은 넘기지 않는다), 못 읽었으면 undefined 다(이전 캐시 값도 쓰지 않는다).
 */
export function useOwnHostedSeatRequests(
  viewer: {workspaceId: string; id: string} | undefined,
  connectionId: string | undefined,
): readonly HostedSeatRequestRow[] | undefined {
  const client = useContext(QueryClientContext);
  const query = useGuardedCachedQuery({
    queryKey: hostedSeatRequestsQueryKey(viewer?.workspaceId ?? '', viewer?.id ?? '', connectionId ?? ''),
    enabled: !!(client && viewer?.workspaceId && viewer.id && connectionId),
    queryFn: client && viewer?.workspaceId && viewer.id && connectionId
      ? async () => {
          const result = await listOwnHostedAgentSeatRequests(viewer.workspaceId, connectionId);
          // This endpoint returns failures as values. Only a 200 can unlock a read.
          if (result.kind === 'notFound') throw new ApiError(404, 'not found');
          if (result.kind === 'failed') {
            if (result.status !== undefined) throw new ApiError(result.status, 'seat request failed');
            throw new Error('seat request failed');
          }
          return result;
        }
      : skipToken,
    retry: false,
  }, client ?? noProviderClient);
  return query.isSuccess && query.data?.kind === 'ok' ? query.data.requests : undefined;
}
