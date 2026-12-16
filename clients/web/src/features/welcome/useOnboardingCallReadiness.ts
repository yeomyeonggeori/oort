import { useCallback, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  callReadiness,
  callReadinessStepProgress,
  signingDeviceState,
  type CallReadiness,
  type CallReadinessStepProgress,
  type HostToolLogin,
  type SigningDeviceState,
} from "@momo/core/features/auth/callReadiness";
import { listDeviceKeys, type DeviceKey } from "@momo/core/features/auth/deviceKeys";
import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import { PERSONAL_HARNESS_WIRE } from "@momo/core/features/ai/harnessCard";
import { resolveServerBaseUrl } from "@momo/core/features/settings/api";
import {
  workHostOwnership,
  type LocalWorkHostStatus,
  type WorkHostAccount,
} from "@momo/core/features/settings/thisMacHost";
import {
  DEVICE_KEY_LOCAL_QUERY_KEY,
  DEVICE_KEYS_QUERY_KEY,
  THIS_MAC_QUERY_KEY,
} from "@/features/settings/deviceKeysShared";
import { SIGNING_REQUIRED_KEY, useHumanControlSigning } from "@/features/work/signedWork";
import { useWorkHosts } from "@/features/work/useWorkSessions";
import { accountClaimOf, currentAccountClaim, getAccountLedger } from "@/lib/session";
import { desktopDeviceKey, desktopWorkHost, type DesktopDeviceKeyStatus } from "@/lib/tauri";

// =============================================================================
// 온보딩 O4 「부를 준비」 공용 판정 훅 (#7463, ADR-0193 증보 D24).
//
// - 판정은 공용 코어 함수(`callReadiness` · `callReadinessStepProgress`) 한 곳에서만 읽는다.
// - 이전 「연결됨」 상태를 저장해 유지하지 않고, 장을 열 때마다·앱이 다시 앞에 올 때(focus /
//   visibilitychange) 처음부터 다시 판정한다(MA9 로그인 만료 대응).
// - 질문용 폴더 신호를 기다리는 중(MA4)에는 짧은 주기로 목록을 다시 읽는다.
// =============================================================================

const FOLDER_WAIT_POLL_MS = 2_500;

export interface OnboardingCallReadinessState {
  /** 서버가 서명한 부름을 받는지 여부 (`false`면 연결 전에 미리 안내 — MA6). */
  readonly signatureRequired: boolean | null;
  readonly signingState: SigningDeviceState;
  readonly deviceLocal: DesktopDeviceKeyStatus | null;
  readonly deviceKeys: readonly DeviceKey[] | undefined;
  readonly localHost: LocalWorkHostStatus | null;
  /** 공용 판정(`callReadiness`)과 단계 진행(`callReadinessStepProgress`)을 돌려준다. */
  readonly readinessFor: (
    harness: LocalHarnessId,
    hostToolLogin?: HostToolLogin | null
  ) => { readiness: CallReadiness; progress: CallReadinessStepProgress };
  /** 모든 재료를 처음부터 다시 읽는다(등록 뒤 목록 재조회 · MA4/MA5 다시 확인 · MA9 재판정). */
  readonly recheckAll: () => Promise<void>;
  /** 실행 자리 등록 직후 캐시를 갱신하고 서버 호스트 목록을 즉시 다시 읽는다(MA3 → MA4). */
  readonly settleHost: (status: LocalWorkHostStatus) => Promise<void>;
}

export function useOnboardingCallReadiness(input: {
  workspaceId: string;
  selfId: string;
  desktop: boolean;
  enabled: boolean;
  /** MA4 질문용 폴더 신호 대기 중이면 목록을 짧은 주기로 다시 읽는다. */
  pollingHosts: boolean;
}): OnboardingCallReadinessState {
  const { workspaceId, selfId, desktop, enabled, pollingHosts } = input;
  const queryClient = useQueryClient();
  const active = enabled && desktop;

  const signing = useHumanControlSigning(workspaceId, active);
  const hosts = useWorkHosts(
    workspaceId,
    pollingHosts ? FOLDER_WAIT_POLL_MS : undefined,
    active
  );

  const deviceLocal = useQuery({
    queryKey: DEVICE_KEY_LOCAL_QUERY_KEY(workspaceId),
    queryFn: async () => {
      const status = await desktopDeviceKey.status(workspaceId);
      if (!status) throw "unsupported_platform";
      return status;
    },
    enabled: active,
    retry: false,
    staleTime: 0,
  });

  const deviceKeys = useQuery({
    queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId),
    queryFn: () => listDeviceKeys(workspaceId),
    enabled: active,
    retry: false,
    staleTime: 0,
  });

  const thisMac = useQuery({
    queryKey: THIS_MAC_QUERY_KEY,
    queryFn: async () => {
      const status = await desktopWorkHost.status();
      if (!status) throw "unsupported_platform";
      return status;
    },
    enabled: active,
    retry: false,
    staleTime: 0,
  });

  const recheckAll = useCallback(async () => {
    if (!active) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: SIGNING_REQUIRED_KEY(workspaceId) }),
      queryClient.invalidateQueries({ queryKey: DEVICE_KEY_LOCAL_QUERY_KEY(workspaceId) }),
      queryClient.invalidateQueries({ queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId) }),
      queryClient.invalidateQueries({ queryKey: THIS_MAC_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ["work-hosts", workspaceId] }),
    ]);
  }, [active, queryClient, workspaceId]);

  const settleHost = useCallback(
    async (status: LocalWorkHostStatus) => {
      queryClient.setQueryData(THIS_MAC_QUERY_KEY, status);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["settings", "work-hosts", workspaceId] }),
        queryClient.invalidateQueries({ queryKey: ["work-hosts", workspaceId] }),
      ]);
    },
    [queryClient, workspaceId]
  );

  // D24 · MA9: 앱이 다시 앞에 올 때마다 처음부터 다시 판정한다.
  useEffect(() => {
    if (!active) return;
    const onResume = () => {
      if (document.visibilityState === "hidden") return;
      void recheckAll();
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);
    return () => {
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [active, recheckAll]);

  const signingState: SigningDeviceState = deviceLocal.data
    ? signingDeviceState(deviceLocal.data, deviceKeys.data)
    : "unknown";

  const readinessFor = useCallback(
    (
      harness: LocalHarnessId,
      hostToolLogin: HostToolLogin | null = null
    ): { readiness: CallReadiness; progress: CallReadinessStepProgress } => {
      const signingDevice: Parameters<typeof callReadiness>[0]["signingDevice"] = !desktop
        ? { kind: "none" }
        : deviceLocal.data
          ? { kind: "value", value: { local: deviceLocal.data, keys: deviceKeys.data } }
          : { kind: "unknown" };

      let localHost: Parameters<typeof callReadiness>[0]["localHost"] = { kind: "none" };
      if (desktop) {
        const status = thisMac.data;
        if (status) {
          const accounts = (getAccountLedger()?.rows ?? [])
            .map((line) => accountClaimOf(line.slot))
            .filter((account): account is WorkHostAccount => account !== null);
          const ownership = workHostOwnership(status, currentAccountClaim(), accounts);
          localHost = {
            kind: "value",
            value: { status, ownership, allowedTools: status.allowedTools ?? null },
          };
        } else {
          localHost = { kind: "unknown" };
        }
      }

      const readiness = callReadiness({
        client: desktop ? "desktop" : "browser",
        signatureRequired: signing.signatureRequired,
        signingDevice,
        localHost,
        hosts: hosts.data,
        selfId,
        workspaceId,
        serverOrigin: resolveServerBaseUrl(),
        harness: PERSONAL_HARNESS_WIRE[harness],
        hostToolLogin,
      });
      return { readiness, progress: callReadinessStepProgress(readiness) };
    },
    [
      desktop,
      deviceLocal.data,
      deviceKeys.data,
      thisMac.data,
      signing.signatureRequired,
      hosts.data,
      selfId,
      workspaceId,
    ]
  );

  return {
    signatureRequired: signing.signatureRequired,
    signingState,
    deviceLocal: deviceLocal.data ?? null,
    deviceKeys: deviceKeys.data,
    localHost: thisMac.data ?? null,
    readinessFor,
    recheckAll,
    settleHost,
  };
}
