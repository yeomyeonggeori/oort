import type { QueryClient, UseMutationOptions } from "@tanstack/react-query";
import {
  getHostedConnection,
  listHostedConnections,
} from "@momo/core/features/hostedAgents/api";
import { hostedOAuthAvailable } from "@momo/core/features/hostedAgents/listRow";
import {
  parseHostedConnection,
  parseHostedConnections,
  type HostedAgentConnection,
} from "@momo/core/features/hostedAgents/model";
import { hostedAwaitsRemoteEvent } from "@momo/core/features/hostedAgents/wizard";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { uuidEq } from "@momo/core/lib/api";

// =============================================================================
// 호스티드 연결의 일회성 비밀값 둘을, 그 값을 보여준 화면의 수명에 묶는다.
//
// 규율은 발명이 아니라 인용이다 — features/settings/webhookCredentialScope.ts 가
// 힙 스냅샷으로 찾아낸 리테이너 경로가 그대로 여기에도 있다:
//
//   Window → DOMTimer → [closure] → 목록/단건 Query
//     → options.queryFn ← **컴포넌트 안에서 만든 인라인 클로저**
//       → 그 클로저의 컨텍스트(= 렌더 스코프)
//         → revealed.pairingCredential / revealed.credential
//
// V8 은 한 함수 호출의 컨텍스트를 하나 만들므로, 렌더 스코프의 클로저 중 **아무
// 하나**만 세션 수명 캐시에 얹혀도 그 렌더가 본 것 전부가 함께 산다. 그래서 규율은
// "비밀값을 넘기지 마라"가 아니라 이것이다:
//
//   **세션 수명 캐시에는 이 표면의 렌더 스코프에서 태어난 클로저를 얹지 않는다.**
//
// 이 표면은 웹훅보다 한 가지가 더 나쁘다: 비밀값이 **둘**이고 서로 다른 시점에
// 뜬다(연결 값과 active 자격증명). 그래서 두 값을 나르는 mutation 셋(create,
// regenerate, confirm)이 전부 같은 키를 달고 함께 지워진다.
//
// ## 폴링이 이 파일에 사는 이유
//
// 감지와 증명은 **다른 프로세스가** 일으키는 사건이고 이 서버에는 그 전이를 실어
// 나르는 realtime 채널이 없다(Centrifugo 는 채널·에이전트 turn 만 싣는다). 그래서
// 마법사는 단건 조회를 되묻는다. 그 간격을 컴포넌트가 아니라 여기서 정하는 이유도
// 같다: `queryFn` 이 렌더 스코프를 캡처하지 않게 하려면 옵션 전체가 모듈 스코프에서
// 나와야 한다.
// =============================================================================

/** 기다리는 동안의 되묻는 간격. 사람의 인내와 서버 부하 사이의 값이다. */
export const HOSTED_POLL_MS = 5_000;

export function hostedListQueryKey(workspaceId: string) {
  return ["hosted-agents", "connections", workspaceId] as const;
}

/**
 * 목록 캐시에 사는 값. 목록 응답 한 번에서 연결 배열과 `oauthAvailable`(ADR-0162 증보 11 OA1)을
 * 함께 읽어 두어, 고르는 창이 그 값을 알려고 목록을 한 번 더 읽지 않는다(#6952).
 * 이 키에 `setQueryData`로 쓰는 쪽은 이 모양으로 쓴다(`writeHostedListRow`).
 */
export interface HostedListRead {
  connections: HostedAgentConnection[];
  oauthAvailable: boolean;
}

const selectHostedConnections = (read: HostedListRead) => read.connections;
const selectHostedOauthAvailable = (read: HostedListRead) => read.oauthAvailable;

function hostedListRead(workspaceId: string) {
  return {
    queryKey: hostedListQueryKey(workspaceId),
    queryFn: async (): Promise<HostedListRead> => {
      const wire = await listHostedConnections(workspaceId);
      return { connections: parseHostedConnections(wire), oauthAvailable: hostedOAuthAvailable(wire) };
    },
    // 403 은 "누가 할 수 있는가"를 그리는 분기이지 일시 오류가 아니다.
    retry: false,
  };
}

/**
 * 목록 쿼리 옵션. **모듈 스코프에서만 만든다.**
 *
 * 돌려주는 `queryFn` 이 붙잡는 것은 이 팩토리의 인자(`workspaceId`) 하나뿐이라,
 * 그 쿼리가 자기 gcTime 을 다 살아도 함께 사는 것은 문자열 하나다. `select`도 모듈 스코프 함수다.
 */
export function hostedListQuery(workspaceId: string) {
  return { ...hostedListRead(workspaceId), select: selectHostedConnections };
}

/** 상대가 연결을 풀어도 이 화면에는 소식이 오지 않는다. 연결 상태를 말하는 자리는 보이는 동안 이 간격으로 다시 읽는다(#8092). */
export const HOSTED_LIST_REFRESH_MS = 30_000;

/**
 * 주소 연결(OAuth)을 이 서버에서 쓸 수 있는가. 관리자 목록 응답의 `oauthAvailable`이
 * 정확히 `true`일 때만 참이다. 목록과 같은 키 · 같은 읽기라 목록이 이미 있으면 요청 0이다.
 */
export function hostedOauthAvailableQuery(workspaceId: string) {
  return { ...hostedListRead(workspaceId), select: selectHostedOauthAvailable };
}

/**
 * 창이 읽은 연결 하나를 목록 캐시에 옮겨 적는다(목록 줄과 창의 상태가 어긋나지 않게, #6952).
 * 목록에 그 연결이 없거나 상태 · 기한 · 승인 채널이 그대로면 쓰지 않는다(읽을 때마다 다시 그리지 않게).
 */
export function writeHostedListRow(client: QueryClient, workspaceId: string, next: HostedAgentConnection) {
  client.setQueryData<HostedListRead>(hostedListQueryKey(workspaceId), (read) => {
    if (read === undefined) return read;
    const index = read.connections.findIndex((row) => uuidEq(row.id, next.id));
    const row = read.connections[index];
    if (
      row === undefined ||
      (row.status === next.status &&
        row.authorizationExpiresAtMs === next.authorizationExpiresAtMs &&
        row.approvedChannelIds.join() === next.approvedChannelIds.join())
    ) {
      return read;
    }
    const connections = [...read.connections];
    connections[index] = next;
    return { ...read, connections };
  });
}

export function hostedConnectionQueryKey(
  workspaceId: string,
  connectionId: string
) {
  return ["hosted-agents", "connection", workspaceId, connectionId] as const;
}

/**
 * 단건 쿼리 옵션. 같은 이유로 모듈 스코프에서 만든다.
 *
 * @param reachable 지금 서버에 닿을 수 있는가. 오프라인이면 되물을 상대가 없다.
 *
 * 되묻는 **구간**은 인자가 아니라 쿼리 자신이 정한다. 그 판단의 근거는 방금 받은
 * 서버 상태이고, 그것을 호출부가 대신 계산하면 한 박자 묵은 답으로 다음 간격을
 * 정하게 된다: 감지가 도착한 렌더에서도 화면은 아직 이전 상태를 들고 있으므로,
 * 이미 끝난 대기를 위해 한 번 더 두드리거나 막 시작된 대기를 한 박자 놓친다.
 * `refetchInterval` 을 함수로 두면 react-query 가 **매 간격마다** 최신 캐시를
 * 들고 다시 물어본다.
 *
 * 이 클로저가 렌더 스코프를 붙잡지 않는다는 것이 이 파일의 규율이고, 여기서도
 * 지켜진다: 이 함수는 모듈 스코프에 있고 클로저가 잡는 것은 자기 인자
 * (`reachable`) 하나이며, 판단은 코어에서 import 한 순수 함수가 한다.
 */
export function hostedConnectionQuery(
  workspaceId: string,
  connectionId: string,
  reachable: boolean
) {
  return {
    queryKey: hostedConnectionQueryKey(workspaceId, connectionId),
    queryFn: async () =>
      parseHostedConnection(await getHostedConnection(workspaceId, connectionId)),
    refetchInterval: reachable
      ? (query: { state: { data?: HostedAgentConnection } }) =>
          hostedAwaitsRemoteEvent(query.state.data ?? null)
            ? HOSTED_POLL_MS
            : (false as const)
      : (false as const),
    retry: false,
  };
}

/**
 * 워크스페이스 이름 하나를 읽는 쿼리. routine 이름이 그 이름을 쓴다.
 *
 * 키는 설정·사이드바가 이미 쓰는 것과 같아서 캐시를 나눠 쓰고, 옵션은 같은 이유로
 * 모듈 스코프에서 만든다: 이 표면의 렌더 스코프에서 태어난 `queryFn` 은 그 렌더가
 * 본 비밀값까지 함께 붙잡는다.
 */
export function hostedWorkspaceQuery(workspaceId: string) {
  return {
    queryKey: ["settings", "workspace", workspaceId] as const,
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  };
}

/**
 * 이 키를 단 mutation 은 일회성 비밀값의 수명 규율 아래 있다고 선언한다.
 *
 * 셋 다 응답 본문에 원문을 담는다(create·regenerate 는 연결 값, confirm 은 active
 * 자격증명). 하나라도 빼면 그 하나가 나머지의 렌더 스코프를 붙잡는다.
 */
export const HOSTED_CREDENTIAL_MUTATION_KEY = [
  "hosted-agents",
  "credential",
] as const;

/** 이 표면의 mutation 이 지켜야 하는 옵션. 펼쳐 넣는다. */
export const HOSTED_CREDENTIAL_MUTATION_SCOPE = {
  mutationKey: HOSTED_CREDENTIAL_MUTATION_KEY,
  // 기본값은 브라우저에서 300000. 일회성 비밀값의 올바른 수명은 "그것을 보여주던
  // 화면과 같다"이다.
  gcTime: 0,
} satisfies Pick<UseMutationOptions, "mutationKey" | "gcTime">;

/**
 * 캐시에 남은 이 표면의 mutation 을 전부 지운다 — 본문과, 그 본문이 사는 스코프를
 * 붙잡고 있는 클로저까지. 전체 함수이고 멱등이다.
 *
 * @returns 지운 mutation 수. 테스트가 "정말 있었고 정말 사라졌다"를 잴 수 있게.
 */
export function purgeHostedCredentials(client: QueryClient): number {
  const cache = client.getMutationCache();
  const held = cache.findAll({
    mutationKey: HOSTED_CREDENTIAL_MUTATION_KEY,
    exact: true,
  });
  for (const mutation of held) cache.remove(mutation);
  return held.length;
}
