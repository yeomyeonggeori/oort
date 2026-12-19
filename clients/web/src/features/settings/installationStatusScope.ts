// =============================================================================
// 설치 상태 · 경보 주소 쿼리 팩토리 (ADR-0234 D1 · D4 · #7472 wh-U5).
//
// - 모든 React Query `queryFn`을 모듈 스코프에 고정해 컴포넌트 내부 인라인 queryFn을 0으로 유지한다.
// - 설치 운영자 판정은 `GET /v1/installation/alert-config` 서버 응답(200 승인)을 정본으로 쓴다.
//   공간 관리자 · 일반 멤버(403) 또는 미지원 서버(404/405/501)에서는 `state !== "allowed"`가 되어
//   입구 · 상세 상태 요청(`GET /v1/status`) · 경보 주소 변경이 모두 0건으로 닫힌다.
// - 운영자 상태 토큰(`X-Oort-Status-Token`)은 `queryKey`에 평문으로 넣지 않고,
//   호출 회차(`detailRevision`)로만 키를 구분해 캐시 키·로그·스냅샷에 토큰 원문이 남지 않게 한다.
// =============================================================================

import { ApiError } from "@momo/core/lib/api";
import { serverSaysAbsent } from "@momo/core/features/capabilities/serverSurfaces";
import {
  fetchInstallationAlertConfig,
  fetchInstallationStatus,
  type InstallationAlertConfig,
  type InstallationStatusSnapshot,
} from "@momo/core/features/settings/installationStatus";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

export const INSTALLATION_ALERT_CONFIG_QUERY_KEY = [
  "settings",
  "installation-alert-config",
] as const;

export function installationAlertConfigQuery(enabled = true) {
  return {
    queryKey: INSTALLATION_ALERT_CONFIG_QUERY_KEY,
    queryFn: ({ signal }: { signal: AbortSignal }): Promise<InstallationAlertConfig> =>
      fetchInstallationAlertConfig(signal),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always" as const,
    enabled,
  };
}

/**
 * Fetches `GET /v1/status` ONLY when the installation operator gate is approved.
 * The raw status token is passed through a ref reader instead of the React Query key
 * so the secret never appears in query keys, devtools, or serialized caches.
 */
export function installationStatusQuery(
  enabled: boolean,
  hasToken: boolean,
  revision: number,
  readToken: () => string,
  readPinnedOrigin?: () => string | null
) {
  return {
    queryKey: [
      "settings",
      "installation-status",
      hasToken ? "detailed" : "public",
      revision,
    ] as const,
    queryFn: ({ signal }: { signal: AbortSignal }): Promise<InstallationStatusSnapshot> =>
      fetchInstallationStatus({
        statusToken: hasToken ? readToken() : undefined,
        pinnedOrigin: hasToken && readPinnedOrigin ? readPinnedOrigin() : undefined,
        signal,
      }),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    enabled,
  };
}

export type InstallationOperatorGateState =
  | { state: "loading" }
  | { state: "allowed"; config: InstallationAlertConfig }
  | { state: "denied" }
  | { state: "unavailable" };

/**
 * Server-authoritative installation operator gate.
 * Space admins and regular members receive 403 -> `denied` (entry, detail status, alert writes = 0).
 */
export function useInstallationOperatorGate(
  enabled = true,
  options?: { onDenied?: (error: unknown) => void }
): InstallationOperatorGateState & {
  refetch: () => Promise<unknown>;
  deny: (error: unknown, status: number) => void;
} {
  const query = useGuardedCachedQuery({
    ...installationAlertConfigQuery(enabled),
    freshOnly: true,
    onDenied: options?.onDenied,
  });

  if (!enabled) {
    return { state: "denied", refetch: query.refetch, deny: query.deny };
  }
  if (query.isPending) {
    return { state: "loading", refetch: query.refetch, deny: query.deny };
  }
  if (query.isError || query.data === undefined) {
    if (serverSaysAbsent(query.error)) {
      return { state: "unavailable", refetch: query.refetch, deny: query.deny };
    }
    if (query.error instanceof ApiError && (query.error.status === 401 || query.error.status === 403)) {
      return { state: "denied", refetch: query.refetch, deny: query.deny };
    }
    // Fail closed: any unknown/network/shape error never opens the operator entry.
    return { state: "denied", refetch: query.refetch, deny: query.deny };
  }
  return { state: "allowed", config: query.data, refetch: query.refetch, deny: query.deny };
}
