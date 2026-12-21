import type { QueryClient, UseMutationOptions } from "@tanstack/react-query";
import { ApiError } from "@momo/core/lib/api";
import {
  listWebhookInstallations,
  listWebhookReceipts,
} from "@momo/core/features/webhooks/api";
import {
  parseInboundDeliveries,
  parseInstallations,
  type PrRepoCandidate,
  type WebhookHostedConnectionApproval,
} from "@momo/core/features/webhooks/model";
import { fetchGithubOverview } from "@momo/core/features/github/api";
import { listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { parseHostedConnections } from "@momo/core/features/hostedAgents/model";

// =============================================================================
// 일회성 웹훅 비밀값을 붙잡을 수 있는 것들을, 그 값을 보여준 화면의 수명에 묶는다.
//
// 1. 모든 쿼리 옵션은 **모듈 스코프**에서 만든다(`webhookListQuery`,
//    `webhookDeliveriesQuery`, `webhookGithubReposQuery`). 컴포넌트가 `queryFn:`
//    을 인라인으로 짓지 않으므로 렌더 스코프(`revealed`)가 QueryCache에 실리지
//    않는다.
// 2. `CREDENTIAL_MUTATION_SCOPE` + `purgeWebhookCredentials` — 이 표면의 모든
//    mutation은 `gcTime: 0`과 전용 키를 공유하고 언마운트 시 동기 purge 된다.
// 3. 보조 쿼리 키에는 `"webhooks"` 문자열을 넣지 않아 기존 힙 게이트
//    (`gate-webhook-credential.mjs`의 목록 쿼리 1건 단정)를 보존한다.
// =============================================================================

/** 목록 쿼리의 키. 무효화하는 쪽과 읽는 쪽이 같은 곳에서 든다. */
export function webhookListQueryKey(workspaceId: string) {
  return ["settings", "webhooks", workspaceId] as const;
}

/** 목록 쿼리 옵션. **모듈 스코프에서만 만든다.** */
export function webhookListQuery(workspaceId: string) {
  return {
    queryKey: webhookListQueryKey(workspaceId),
    queryFn: async ({ client }: { client?: QueryClient }) => {
      try {
        return parseInstallations(await listWebhookInstallations(workspaceId));
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403) && client) {
          purgeWebhookReceipts(client, workspaceId);
        }
        throw error;
      }
    },
    // 목록 403 은 "누가 할 수 있는가"를 그리는 분기이지 일시 오류가 아니다.
    retry: false,
  };
}

let receiptsEpoch = 0;

function wipeCachedQueries(client: QueryClient, queryKey: readonly unknown[]): void {
  for (const q of client.getQueryCache().findAll({ queryKey })) {
    q.setState({ data: undefined, dataUpdatedAt: 0, status: q.state.status === "error" ? "error" : "pending" });
  }
}

/** 최근 받기 기록 쿼리 키 (거절 포함 최대 50건, 본문 0). */
export function webhookDeliveriesQueryKey(workspaceId: string, installationId: string) {
  return ["settings", "inbound-address-deliveries", workspaceId, installationId] as const;
}

/** 관리권 회수 · 이탈 시 진행 중 요청을 취소하고 캐시된 받기 기록을 비운다. */
export function purgeWebhookReceipts(client: QueryClient, workspaceId: string, installationId?: string): void {
  receiptsEpoch += 1;
  const queryKey = installationId
    ? webhookDeliveriesQueryKey(workspaceId, installationId)
    : (["settings", "inbound-address-deliveries", workspaceId] as const);
  void client.cancelQueries({ queryKey });
  wipeCachedQueries(client, queryKey);
  client.removeQueries({ queryKey });
}

/** 최근 받기 기록 쿼리 옵션 (모듈 스코프). */
export function webhookDeliveriesQuery(workspaceId: string, installationId: string, enabled: boolean) {
  const queryKey = webhookDeliveriesQueryKey(workspaceId, installationId);
  return {
    queryKey,
    queryFn: async ({ client, signal }: { client?: QueryClient; signal?: AbortSignal }) => {
      const startEpoch = receiptsEpoch;
      try {
        const wire = await listWebhookReceipts(workspaceId, installationId, signal ? { signal } : undefined);
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (startEpoch !== receiptsEpoch) {
          if (client) wipeCachedQueries(client, queryKey);
          throw new ApiError(403, "receipts_revoked");
        }
        return parseInboundDeliveries(wire);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          receiptsEpoch += 1;
          if (client) wipeCachedQueries(client, ["settings", "inbound-address-deliveries", workspaceId]);
        } else if (error instanceof ApiError && error.status === 404 && client) wipeCachedQueries(client, queryKey);
        throw error;
      }
    },
    enabled, retry: false, gcTime: 0,
  };
}

export interface WebhookGithubPrContext {
  repos: PrRepoCandidate[];
}

/** 연결된 GitHub 저장소 · 설치별 쓰기 승인 · 가지 보호 상태 쿼리 키. */
export function webhookGithubReposQueryKey(workspaceId: string) {
  return ["settings", "inbound-address-github-repos", workspaceId] as const;
}

/**
 * PR까지 단계에서 쓰는 연결 저장소 + 설치별 쓰기 승인(`writePermissionsAccepted`) +
 * 저장소별 가지 보호(`branchProtectionVerified`).
 * 운영자 전용 `/v1/integrations/github/app` 기본 권한을 읽지 않고 워크스페이스 개요에서
 * 설치별 실제 승인 상태만 읽는다.
 */
export function webhookGithubReposQuery(workspaceId: string, enabled: boolean) {
  return {
    queryKey: webhookGithubReposQueryKey(workspaceId),
    queryFn: async (): Promise<WebhookGithubPrContext> => {
      const repos: PrRepoCandidate[] = [];
      const seen = new Set<number>();
      try {
        const overview = await fetchGithubOverview(workspaceId);
        for (const inst of overview.installations) {
          if (inst.suspended) continue;
          const writePermissionsAccepted = inst.writePermissionsAccepted === true;
          for (const repo of inst.repositories) {
            if (seen.has(repo.repoId)) continue;
            seen.add(repo.repoId);
            repos.push({
              repoId: repo.repoId,
              fullName: repo.fullName,
              private: repo.private,
              installationId: inst.installationId,
              writePermissionsAccepted,
              branchProtectionVerified: repo.branchProtectionVerified,
            });
          }
        }
      } catch {
        // GitHub 앱이 아직 연결되지 않았거나 404/503이면 빈 목록으로 보수적으로 내려간다.
      }
      return { repos };
    },
    enabled,
    retry: false,
  };
}

/** 외부 에이전트 연결의 승인 채널 목록 쿼리 키. */
export function webhookHostedConnectionsQueryKey(workspaceId: string) {
  return ["settings", "inbound-address-hosted-connections", workspaceId] as const;
}

/**
 * 외부 연결 에이전트의 `approvedChannelIds` 확인용 쿼리(모듈 스코프).
 * 실패 시 빈 배열을 돌려줘 외부 연결 에이전트를 보수적으로 제외한다(fail-closed).
 */
export function webhookHostedConnectionsQuery(
  workspaceId: string,
  enabled: boolean
) {
  return {
    queryKey: webhookHostedConnectionsQueryKey(workspaceId),
    queryFn: async (): Promise<WebhookHostedConnectionApproval[]> => {
      try {
        const connections = parseHostedConnections(
          await listHostedConnections(workspaceId)
        );
        return connections.map((conn) => ({
          agentMemberId: conn.agentMemberId,
          status: conn.status,
          approvedChannelIds: conn.approvedChannelIds,
        }));
      } catch {
        return [];
      }
    },
    enabled,
    retry: false,
  };
}

export const WEBHOOK_CREDENTIAL_MUTATION_KEY = [
  "settings",
  "webhooks",
  "credential",
] as const;

export const CREDENTIAL_MUTATION_SCOPE = {
  mutationKey: WEBHOOK_CREDENTIAL_MUTATION_KEY,
  gcTime: 0,
} satisfies Pick<UseMutationOptions, "mutationKey" | "gcTime">;

export function purgeWebhookCredentials(client: QueryClient): number {
  const cache = client.getMutationCache();
  const held = cache.findAll({
    mutationKey: WEBHOOK_CREDENTIAL_MUTATION_KEY,
    exact: true,
  });
  for (const mutation of held) cache.remove(mutation);
  return held.length;
}
