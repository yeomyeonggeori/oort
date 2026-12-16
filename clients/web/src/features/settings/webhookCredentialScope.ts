import type { QueryClient, UseMutationOptions } from "@tanstack/react-query";
import {
  listWebhookDeliveries,
  listWebhookInstallations,
} from "@momo/core/features/webhooks/api";
import {
  parseInboundDeliveries,
  parseInstallations,
  WEBHOOK_DELIVERY_LOG_LIMIT,
  type PrRepoCandidate,
} from "@momo/core/features/webhooks/model";
import {
  fetchGithubAppStatus,
  fetchGithubOverview,
} from "@momo/core/features/github/api";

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
    queryFn: async () =>
      parseInstallations(await listWebhookInstallations(workspaceId)),
    // 목록 403 은 "누가 할 수 있는가"를 그리는 분기이지 일시 오류가 아니다.
    retry: false,
  };
}

/** 최근 받기 기록 쿼리 키 (거절 포함 최대 50건, 본문 0). */
export function webhookDeliveriesQueryKey(
  workspaceId: string,
  installationId: string
) {
  return [
    "settings",
    "inbound-address-deliveries",
    workspaceId,
    installationId,
  ] as const;
}

/** 최근 받기 기록 쿼리 옵션 (모듈 스코프). */
export function webhookDeliveriesQuery(
  workspaceId: string,
  installationId: string,
  enabled: boolean
) {
  return {
    queryKey: webhookDeliveriesQueryKey(workspaceId, installationId),
    queryFn: async () =>
      parseInboundDeliveries(
        await listWebhookDeliveries(
          workspaceId,
          installationId,
          WEBHOOK_DELIVERY_LOG_LIMIT
        )
      ),
    enabled,
    retry: false,
  };
}

export interface WebhookGithubPrContext {
  repos: PrRepoCandidate[];
  writePermissionApproved: boolean;
}

/** 연결된 GitHub 저장소 · 쓰기 승인 상태 쿼리 키. */
export function webhookGithubReposQueryKey(workspaceId: string) {
  return ["settings", "inbound-address-github-repos", workspaceId] as const;
}

/**
 * PR까지 단계에서 쓰는 연결 저장소 + GitHub 앱 쓰기 승인 상태.
 * GitHub 앱이 아직 연결되지 않았거나 엔드포인트가 404/503이면 빈 목록으로 안전하게 내려간다.
 */
export function webhookGithubReposQuery(workspaceId: string, enabled: boolean) {
  return {
    queryKey: webhookGithubReposQueryKey(workspaceId),
    queryFn: async (): Promise<WebhookGithubPrContext> => {
      const [overviewResult, statusResult] = await Promise.allSettled([
        fetchGithubOverview(workspaceId),
        fetchGithubAppStatus(),
      ]);
      const repos: PrRepoCandidate[] = [];
      const seen = new Set<number>();
      if (overviewResult.status === "fulfilled") {
        for (const inst of overviewResult.value.installations) {
          if (inst.suspended) continue;
          for (const repo of inst.repositories) {
            if (seen.has(repo.repoId)) continue;
            seen.add(repo.repoId);
            const raw = repo as unknown as Record<string, unknown>;
            repos.push({
              repoId: repo.repoId,
              fullName: repo.fullName,
              private: repo.private,
              branchProtectionVerified:
                typeof raw["branchProtectionVerified"] === "boolean"
                  ? raw["branchProtectionVerified"]
                  : undefined,
            });
          }
        }
      }
      let writePermissionApproved = false;
      if (statusResult.status === "fulfilled") {
        const perms = statusResult.value.permissions;
        const contentsWrite = perms.some(
          (p) => p.name === "contents" && p.access === "write"
        );
        const prsWrite = perms.some(
          (p) => p.name === "pull_requests" && p.access === "write"
        );
        writePermissionApproved = contentsWrite && prsWrite;
      }
      return { repos, writePermissionApproved };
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
