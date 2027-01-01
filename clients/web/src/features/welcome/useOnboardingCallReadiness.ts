import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import {
  callReadiness,
  callReadinessStepProgress,
  codexHostLogin,
  thisMacCodexHost,
  type CodexLoginAttempt,
  signingDeviceState,
  type CallReadiness,
  type CallReadinessStepProgress,
  type HostToolLogin,
  type SigningDeviceState,
} from "@momo/core/features/auth/callReadiness";
import {
  fetchHumanControlSignatureRequired,
  listDeviceKeys,
  type DeviceKey,
} from "@momo/core/features/auth/deviceKeys";
import { toolKeyForHarness } from "@momo/core/features/auth/personalAgentCall";
import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import { PERSONAL_HARNESS_WIRE } from "@momo/core/features/ai/harnessCard";
import {
  fetchWorkToolProfiles,
  resolveServerBaseUrl,
} from "@momo/core/features/settings/api";
import {
  workHostOwnership,
  type LocalWorkHostStatus,
  type WorkHostAccount,
} from "@momo/core/features/settings/thisMacHost";
import { fetchWorkHosts } from "@momo/core/lib/api";
import { isCurrentSession, sessionStamp } from "@momo/core/lib/sessionStamp";
import type { WorkHostCodexLogin } from "./harnessLogin/loginController";
import { useBrowserOffline } from "@/features/common/browserOffline";
import { useOffline } from "@/features/common/useOffline";
import {
  DEVICE_KEY_LOCAL_QUERY_KEY,
  DEVICE_KEYS_QUERY_KEY,
  THIS_MAC_QUERY_KEY,
} from "@/features/settings/deviceKeysShared";
import { SIGNING_REQUIRED_KEY } from "@/features/work/signedWork";
import { accountClaimOf, currentAccountClaim, getAccountLedger } from "@/lib/session";
import { desktopDeviceKey, desktopWorkHost, type DesktopDeviceKeyStatus } from "@/lib/tauri";

// =============================================================================
// 온보딩 O4 「부를 준비」 공용 판정 훅 (#7463, ADR-0193 증보 D24).
//
// - 판정은 공용 코어 함수(`callReadiness` · `callReadinessStepProgress`) 한 곳에서만 읽는다.
// - 이전 「연결됨」 상태나 오래된 캐시(5분/1분)를 재사용하지 않고, 장을 열 때마다·카드를
//   다시 열 때·앱이 다시 앞에 올 때(focus / visibilitychange) 처음부터 다시 판정한다(MA9).
// - 재조회 오류가 나면 직전 캐시 데이터를 재사용하지 않고 즉시 미확인(unknown)으로 내린다.
// - 질문용 폴더 신호를 기다리는 중(MA4)에는 짧은 주기로 목록을 다시 읽는다.
// =============================================================================

const FOLDER_WAIT_POLL_MS = 2_500;

const subscribeOnlineManager = (onChange: () => void) =>
  onlineManager.subscribe(() => onChange());
const getOnlineManagerOnline = () => onlineManager.isOnline();
const getServerOnline = () => true;

/**
 * 온보딩 MA9 판정이 참조하는 실시간 오프라인 상태.
 * 앱 연결 모델(`useOffline`) · 브라우저 `offline`/`navigator.onLine` · React Query `onlineManager`
 * 중 어느 하나라도 끊김이면 창 복귀 없이 즉시 오프라인으로 판정한다.
 */
export function useOnboardingOffline(): boolean {
  const connectionOffline = useOffline();
  const browserOffline = useBrowserOffline();
  const queryOnline = useSyncExternalStore(
    subscribeOnlineManager,
    getOnlineManagerOnline,
    getServerOnline
  );
  return connectionOffline || browserOffline || !queryOnline;
}

export const WORK_TOOL_PROFILES_QUERY_KEY = (workspaceId: string) =>
  ["settings", "work-tool-profiles", workspaceId] as const;

export interface OnboardingReadinessOptions {
  readonly hostToolLogin?: HostToolLogin | null;
  readonly localToolLogin?: HostToolLogin | null;
}

export interface OnboardingCallReadinessState {
  /** 서버가 서명한 부름을 받는지 여부 (`false`면 연결 전에 미리 안내 — MA6). */
  readonly signatureRequired: boolean | null;
  readonly signingState: SigningDeviceState;
  readonly deviceLocal: DesktopDeviceKeyStatus | null;
  readonly deviceKeys: readonly DeviceKey[] | undefined;
  readonly localHost: LocalWorkHostStatus | null;
  readonly codexAttempt?: CodexLoginAttempt;
  readonly beginCodexLogin?: () => WorkHostCodexLogin | null;
  readonly recheckCard: () => Promise<void>;
  /** 오프라인이거나 오프라인에서 돌아온 직후 최신 재확인이 아직 끝나지 않았는지 여부. */
  readonly offlineOrRechecking: boolean;
  /** 재료를 다시 읽는 중인가. 그동안의 미확인은 「확인하지 못했다」가 아니라 「아직 모른다」다(#8091). */
  readonly reading: boolean;
  /** 공용 판정(`callReadiness`)과 단계 진행(`callReadinessStepProgress`)을 돌려준다. */
  readonly readinessFor: (
    harness: LocalHarnessId,
    options?: OnboardingReadinessOptions
  ) => { readiness: CallReadiness; progress: CallReadinessStepProgress };
  /** 모든 재료를 처음부터 다시 읽는다(등록 뒤 목록 재조회 · MA4/MA5 다시 확인 · 카드 재진입 · MA9 재판정). */
  readonly recheckAll: () => Promise<void>;
  /** 실행 자리 등록 직후 캐시를 갱신하고 서버 호스트 목록을 즉시 다시 읽는다(MA3 → MA4). */
  readonly settleHost: (status: LocalWorkHostStatus) => Promise<void>;
}

export function useOnboardingCallReadiness(input: {
  workspaceId: string;
  selfId: string;
  desktop: boolean;
  enabled: boolean;
  /** 관리자(owner · admin)이면 워크스페이스 도구 프로필 허용 여부(D24 7)를 직접 조회한다. */
  isAdmin: boolean;
  /** MA4 질문용 폴더 신호 대기 중이면 목록을 짧은 주기로 다시 읽는다. */
  pollingHosts: boolean;
  /** 실시간 오프라인 상태. 생략 시 `useOnboardingOffline()`을 읽는다. */
  offline?: boolean;
  /** 재판정 시 도구 스캔 · 개인 에이전트 목록도 함께 갱신하는 훅. */
  onRecheck?: () => void | Promise<void>;
}): OnboardingCallReadinessState {
  const { workspaceId, selfId, desktop, enabled, isAdmin, pollingHosts, onRecheck } = input;
  const detectedOffline = useOnboardingOffline();
  const offline = input.offline ?? detectedOffline;
  const queryClient = useQueryClient();
  const active = enabled && desktop;
  const [codexAttempt, setCodexAttempt] = useState<CodexLoginAttempt>();
  const [awaitingOnlineRecheck, setAwaitingOnlineRecheck] = useState(false);

  if (active && offline && !awaitingOnlineRecheck) {
    setAwaitingOnlineRecheck(true);
  } else if (!active && awaitingOnlineRecheck) {
    setAwaitingOnlineRecheck(false);
  }

  const signing = useGuardedCachedQuery({
    queryKey: SIGNING_REQUIRED_KEY(workspaceId),
    queryFn: () => fetchHumanControlSignatureRequired(workspaceId),
    enabled: active && workspaceId !== "",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    freshOnly: true,
  });

  const hosts = useGuardedCachedQuery({
    queryKey: ["work-hosts", workspaceId],
    queryFn: () => fetchWorkHosts(workspaceId),
    enabled: active && workspaceId !== "",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    freshOnly: true,
    refetchInterval: pollingHosts ? FOLDER_WAIT_POLL_MS : false,
  });

  const deviceLocal = useGuardedCachedQuery({
    queryKey: DEVICE_KEY_LOCAL_QUERY_KEY(workspaceId),
    queryFn: async () => {
      const status = await desktopDeviceKey.status(workspaceId);
      if (!status) throw "unsupported_platform";
      return status;
    },
    enabled: active,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    freshOnly: true,
  });

  const deviceKeys = useGuardedCachedQuery({
    queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId),
    queryFn: () => listDeviceKeys(workspaceId),
    enabled: active,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    freshOnly: true,
  });

  const thisMac = useGuardedCachedQuery({
    queryKey: THIS_MAC_QUERY_KEY,
    queryFn: async () => {
      const status = await desktopWorkHost.status();
      if (!status) throw "unsupported_platform";
      return status;
    },
    enabled: active,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    freshOnly: true,
  });

  // ADR-0193 D24 7: 관리자 도구 프로필 허용 여부.
  // 현재 서버(`routes/work_tool_profiles.rs`)는 관리자(owner · admin)와 서명된 호스트에게만
  // 조회를 허용하므로, 일반 멤버는 권한 오류 요청을 보내지 않고 미확인(unknown)으로 닫는다.
  const toolProfiles = useGuardedCachedQuery({
    queryKey: WORK_TOOL_PROFILES_QUERY_KEY(workspaceId),
    queryFn: () => fetchWorkToolProfiles(workspaceId),
    enabled: active && isAdmin && workspaceId !== "",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    freshOnly: true,
  });

  const cancelAndInvalidate = useCallback(
    (queryKey: readonly unknown[]) => {
      // data가 아직 없는 초기 조회·오류 직후에도 이전 회차 promise를 재사용하지 않도록 먼저 취소한다.
      void queryClient.cancelQueries({ queryKey }, { silent: true, revert: false });
      return queryClient.invalidateQueries({ queryKey });
    },
    [queryClient]
  );

  const recheckAll = useCallback(
    async () => {
      if (!active) return;
      const tasks: Array<Promise<unknown>> = [
        Promise.resolve(onRecheck?.()),
        cancelAndInvalidate(SIGNING_REQUIRED_KEY(workspaceId)),
        cancelAndInvalidate(DEVICE_KEY_LOCAL_QUERY_KEY(workspaceId)),
        cancelAndInvalidate(DEVICE_KEYS_QUERY_KEY(workspaceId)),
        cancelAndInvalidate(THIS_MAC_QUERY_KEY),
        cancelAndInvalidate(["work-hosts", workspaceId]),
      ];
      if (isAdmin) {
        tasks.push(cancelAndInvalidate(WORK_TOOL_PROFILES_QUERY_KEY(workspaceId)));
      }
      await Promise.all(tasks);
    },
    [active, cancelAndInvalidate, isAdmin, onRecheck, workspaceId]
  );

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

  // 오프라인에서 온라인으로 돌아오면 창 복귀 없이도 최신 회차 재조회를 마친 뒤에만 잠금을 푼다.
  useEffect(() => {
    if (!active || offline || !awaitingOnlineRecheck) return;
    let cancelled = false;
    void recheckAll().finally(() => {
      if (!cancelled) {
        setAwaitingOnlineRecheck(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [active, awaitingOnlineRecheck, offline, recheckAll]);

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

  // 오프라인·온라인 복귀 재확인 대기·재조회 중(`isFetching`)·보류(`isPaused`)·오류에서는
  // 직전 캐시 데이터를 재사용하지 않고 미확인(null / undefined)으로 닫아 완료 표시를 남기지 않는다.
  const offlineOrRechecking = offline || awaitingOnlineRecheck;
  const reading =
    active &&
    (signing.isFetching ||
      deviceLocal.isFetching ||
      deviceKeys.isFetching ||
      thisMac.isFetching ||
      (hosts.isFetching && !pollingHosts) ||
      (isAdmin && toolProfiles.isFetching));
  const signatureRequired =
    offlineOrRechecking || signing.isError || signing.isFetching || signing.isPaused
      ? null
      : (signing.data ?? null);
  const hostsValue =
    offlineOrRechecking || hosts.isError || hosts.isPaused || (hosts.isFetching && !pollingHosts)
      ? undefined
      : hosts.data;
  const deviceLocalValue =
    deviceLocal.isError || deviceLocal.isFetching || deviceLocal.isPaused
      ? null
      : (deviceLocal.data ?? null);
  const deviceKeysUnready =
    offlineOrRechecking || deviceKeys.isError || deviceKeys.isFetching || deviceKeys.isPaused;
  const deviceKeysValue = deviceKeysUnready ? undefined : deviceKeys.data;
  const thisMacValue =
    thisMac.isError || thisMac.isFetching || thisMac.isPaused ? null : (thisMac.data ?? null);
  const toolProfilesValue =
    isAdmin &&
    !offlineOrRechecking &&
    !toolProfiles.isError &&
    !toolProfiles.isFetching &&
    !toolProfiles.isPaused
      ? toolProfiles.data
      : undefined;

  const signingState: SigningDeviceState =
    deviceLocalValue && !deviceKeysUnready
      ? signingDeviceState(deviceLocalValue, deviceKeysValue)
      : "unknown";

  const readinessFor = useCallback(
    (
      harness: LocalHarnessId,
      options: OnboardingReadinessOptions = {}
    ): { readiness: CallReadiness; progress: CallReadinessStepProgress } => {
      const signingDevice: Parameters<typeof callReadiness>[0]["signingDevice"] = !desktop
        ? { kind: "none" }
        : deviceLocalValue && !deviceKeysUnready
          ? { kind: "value", value: { local: deviceLocalValue, keys: deviceKeysValue } }
          : { kind: "unknown" };

      let localHost: Parameters<typeof callReadiness>[0]["localHost"] = { kind: "none" };
      if (desktop) {
        const status = thisMacValue;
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

      const wireHarness = PERSONAL_HARNESS_WIRE[harness];
      const toolKey = toolKeyForHarness(wireHarness);
      let toolProfileEnabled: boolean | null = null;
      if (toolProfilesValue !== undefined) {
        const found = toolProfilesValue.find(
          (profile) => toolKeyForHarness(profile.toolKey) === toolKey
        );
        toolProfileEnabled = found ? found.enabled : false;
      }

      const readiness = callReadiness({
        client: desktop ? "desktop" : "browser",
        signatureRequired,
        signingDevice,
        localHost,
        hosts: hostsValue,
        selfId,
        workspaceId,
        serverOrigin: resolveServerBaseUrl(),
        harness: wireHarness,
        hostToolLogin: options.hostToolLogin ?? null,
        codexAttempt,
        localToolLogin: options.localToolLogin,
        toolProfileEnabled,
        verifyThisMacOwnership: true,
      });
      return { readiness, progress: callReadinessStepProgress(readiness) };
    },
    [
      desktop,
      deviceLocalValue,
      deviceKeysUnready,
      deviceKeysValue,
      thisMacValue,
      signatureRequired,
      hostsValue,
      codexAttempt,
      toolProfilesValue,
      selfId,
      workspaceId,
    ]
  );

  // Pin the actual row shown at the click. Focus, exit, retry and the last
  // onboarding page must all respect the same pre-login heartbeat.
  const registered = thisMacValue?.registered ?? null;
  const host = thisMacCodexHost(hostsValue, registered, selfId, workspaceId);
  const before = host?.lastSeenAtMs;
  const beginCodexLogin = (): WorkHostCodexLogin | null => {
    const claim = currentAccountClaim();
    if (!claim || !registered || !thisMacValue || typeof before !== "number" ||
        workHostOwnership(thisMacValue, claim, []).kind !== "mine") return null;
    const stamp = sessionStamp();
    const server = resolveServerBaseUrl();
    const hostId = registered.hostId;
    const attempt = { hostId, after: before, awaitingConfirmation: true };
    const answered = { ...attempt, awaitingConfirmation: false };
    const queryKey = ["work-hosts", workspaceId];
    let checking = false;
    setCodexAttempt(attempt);
    const live = () => isCurrentSession(stamp) && resolveServerBaseUrl() === server;
    return {
      owner: { ...claim, hostId },
      check: async () => {
        if (!live() || !onlineManager.isOnline()) return false;
        checking = true;
        try {
          const rows = await queryClient.fetchQuery({
            queryKey,
            queryFn: () => fetchWorkHosts(workspaceId),
            staleTime: 0,
            retry: false,
          });
          const row = thisMacCodexHost(rows, registered, selfId, workspaceId);
          return live() && codexHostLogin(row, answered) === "logged_in";
        } finally {
          checking = false;
        }
      },
      cancelPending: () => {
        // A hung request must not keep the retry card in its loading state
        // past the controller's deadline or cancel the next account's read.
        if (checking && live()) void queryClient.cancelQueries({ queryKey, exact: true });
      },
      stopWaiting: () => setCodexAttempt((current) => current === attempt ? answered : current),
    };
  };
  const recheckCard = async () => {
    await recheckAll();
    if (codexAttempt?.awaitingConfirmation) {
      setCodexAttempt((current) => current === codexAttempt
        ? { ...current, awaitingConfirmation: false } : current);
    }
  };

  return {
    signatureRequired,
    signingState,
    deviceLocal: deviceLocalValue,
    deviceKeys: deviceKeysValue,
    localHost: thisMacValue,
    codexAttempt,
    beginCodexLogin: !reading && signingState === "bound" && Number.isSafeInteger(before) &&
      codexHostLogin(host, codexAttempt) === "login_required" ? beginCodexLogin : undefined,
    recheckCard,
    offlineOrRechecking,
    reading,
    readinessFor,
    recheckAll,
    settleHost,
  };
}
