import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Copy, RefreshCw, ShieldAlert } from "lucide-react";
import type {
  CallReadiness,
  CallReadinessStep,
  CallReadinessStepProgress,
  SigningDeviceState,
} from "@momo/core/features/auth/callReadiness";
import {
  DEVICE_KEY_REFUSAL,
  deviceKeyErrorKey,
  deviceKeyServerKey,
  fetchSigningContext,
  listDeviceKeys,
  rebindDeviceKey,
  registerRootDeviceKey,
  rootRowFor,
  type DeviceKey,
} from "@momo/core/features/auth/deviceKeys";
import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import { HARNESS_LABEL } from "@momo/core/features/onboarding/aiConnect";
import {
  ACP_ADAPTER_INSTALL_COMMAND,
  HOST_FOLDER_WAIT_MS,
  ONBOARDING_READINESS_KEYS,
  ONBOARDING_READINESS_STEP_TITLE,
} from "@momo/core/features/onboarding/localAgentStage";
import { resolveServerBaseUrl } from "@momo/core/features/settings/api";
import {
  thisMacErrorMessage,
  thisMacState,
  workHostOwnership,
  type LocalWorkHostStatus,
  type WorkHostAccount,
} from "@momo/core/features/settings/thisMacHost";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError, networkErrorMessage } from "@momo/core/lib/http";
import { assertOwnOrigin, bindCredential } from "@momo/core/lib/requestBinding";
import { isCurrentSession, sessionStamp } from "@momo/core/lib/sessionStamp";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { Card } from "@/design/ui/card";
import { Input } from "@/design/ui/input";
import { SecretInput } from "@/design/ui/secret-input";
import {
  DEVICE_KEY_LOCAL_QUERY_KEY,
  DEVICE_KEYS_QUERY_KEY,
  THIS_MAC_QUERY_KEY,
} from "@/features/settings/deviceKeysShared";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { accountClaimOf, currentAccountClaim, getAccountLedger } from "@/lib/session";
import {
  desktopDeviceKey,
  desktopWorkHost,
  type DesktopDeviceKeyStatus,
} from "@/lib/tauri";

// =============================================================================
// 온보딩 O4 「마」 걸음 카드 (MA1~MA7 · MA9, #7463, ADR-0193 증보 D24 1 · 8).
//
// - MA1: 공용 판정(`callReadinessStepProgress`) 한 곳에서 남은 수와 k / n을 읽는다.
//        지금 걸음만 크게, 마친 것은 체크, 다음은 목록. 주 단추는 1개(0걸음이면 「계속」).
// - MA2: 비밀번호 재확인 → 시스템 확인 → Touch ID 순으로 서명 기기 등록.
//        시작 시점 계정·세대·공간·서버를 고정하고 매 await 뒤 동일 세션을 검증한다.
//        비밀번호는 성공·실패·취소·전환·언마운트 모두 즉시 비운다(저장 0건, 자동 실행 0회).
// - MA3: 이 맥에서 실행 · 작업 폴더 한정 · 모든 기기에 알림 세 줄을 먼저 보인다.
//        기존 등록 길(`bindCredential` + `assertOwnOrigin` + `desktopWorkHost.register`)만 사용.
// - MA4: 등록 뒤 목록을 다시 읽고 질문용 폴더 신호를 기다린다.
//        `HOST_FOLDER_WAIT_MS` 직전에는 준비 중, 직후에는 다시 확인을 구분한다.
// - MA5: ACP 어댑터는 실측 명령만 복사하고 다시 확인(대신 설치 0회). Codex 로그인은 실행 자리 보고만.
// - MA6: 다른 계정이 쓰는 맥은 소유 확인을 등록보다 먼저 적용해 등록 단추 0개 · 정보 0글자.
//        소유 확인 중/읽기 실패는 다시 확인만, 서명 미수용 서버·관리자 도구 차단은 안내만.
// - MA7: 「나중에」로 접고 행의 「이어서 하기」로 다시 연다.
// - MA9: 0걸음이면 완료 표시 + 주 단추를 「계속」으로 옮긴다.
// =============================================================================

const MAC_DEVICE_NAME = "Mac";

function isNameConflictError(error: unknown): boolean {
  const raw = String(error).toLowerCase();
  return (
    raw.includes("already_exists") ||
    raw.includes("display_name_taken") ||
    raw.includes("name_taken") ||
    raw.includes("conflict")
  );
}

function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return a === b;
  }
}

function claimFor(hostId: string | undefined): WorkHostAccount | null {
  const claim = currentAccountClaim();
  if (!claim) return null;
  return hostId ? { ...claim, hostId } : claim;
}

type SigningGuardResult = "ok" | "session_changed" | "other_account" | "ownership_unknown";

function classifyMacOwnership(
  status: LocalWorkHostStatus | null,
  workspaceId: string,
  serverOrigin: string
): Exclude<SigningGuardResult, "session_changed"> {
  if (
    status === null ||
    status.registrationUnreadable === true ||
    status.registered?.ownerRecordUnreadable === true
  ) {
    return "ownership_unknown";
  }
  const accounts = (getAccountLedger()?.rows ?? [])
    .map((line) => accountClaimOf(line.slot))
    .filter((account): account is WorkHostAccount => account !== null);
  const ownership = workHostOwnership(status, currentAccountClaim(), accounts);
  if (ownership.kind === "unreadable") return "ownership_unknown";
  if (ownership.kind === "other" || ownership.kind === "orphan") return "other_account";
  if (
    status.registered !== null &&
    thisMacState(status, undefined, workspaceId, serverOrigin).kind === "elsewhere"
  ) {
    return "other_account";
  }
  return "ok";
}

export interface OnboardingReadinessCardProps {
  harness: LocalHarnessId;
  handle: string;
  workspaceId: string;
  memberId: string;
  offline: boolean;
  readiness: CallReadiness;
  progress: CallReadinessStepProgress;
  signingState: SigningDeviceState;
  deviceLocal: DesktopDeviceKeyStatus | null;
  deviceKeys: readonly DeviceKey[] | undefined;
  localHost: LocalWorkHostStatus | null;
  /** MA4 질문용 폴더 대기 시작 시각(ms). null이면 카드가 대기 단계에 들어온 시각을 쓴다. */
  folderWaitStartedAt: number | null;
  onHostRegistered: () => void;
  onSettleHost: (status: LocalWorkHostStatus) => Promise<void>;
  onRecheck: () => Promise<void>;
  onLater: () => void;
  /** 관리자(owner · admin) 권한으로 도구 프로필 허용 여부를 직접 조회할 수 있는지. 일반 멤버는 false. */
  canCheckToolProfile?: boolean;
  /** Claude Code 등 로컬 로그인 만료 시 공식 로그인 창을 여는 손. */
  onOpenToolLogin?: () => void;
  /** 카드 안에 주 단추(`variant="default"`)가 서 있는지 부모(및 온보딩 틀)에 알린다. */
  onPrimaryActionChange?: (hasPrimary: boolean) => void;
}

export function OnboardingReadinessCard({
  harness,
  handle,
  workspaceId,
  memberId,
  offline,
  readiness,
  progress,
  signingState,
  deviceLocal,
  deviceKeys,
  localHost,
  folderWaitStartedAt,
  onHostRegistered,
  onSettleHost,
  onRecheck,
  onLater,
  canCheckToolProfile = true,
  onOpenToolLogin,
  onPrimaryActionChange,
}: OnboardingReadinessCardProps) {
  const formatMessage = useFormatMessage();
  const queryClient = useQueryClient();
  const passwordId = useId();
  const hostNameId = useId();

  // MA2: 비밀번호는 컴포넌트 state에만 일시 보관하고 성공/실패/취소/전환/언마운트 시 즉시 비운다.
  const [password, setPassword] = useState("");
  const [signingBusy, setSigningBusy] = useState(false);
  const [signingError, setSigningError] = useState<string | null>(null);
  const signingInFlightRef = useRef(false);
  const otherAccountSeenRef = useRef(false);
  const mountedRef = useRef(true);
  const latestReadinessRef = useRef(readiness);
  latestReadinessRef.current = readiness;
  const latestLocalHostRef = useRef(localHost);
  latestLocalHostRef.current = localHost;

  // MA3: 기본 이름 규칙으로 보내고, 이름 겹침 거절 시에만 입력 칸을 연다.
  const [hostBusy, setHostBusy] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [showHostNameInput, setShowHostNameInput] = useState(false);
  const [hostName, setHostName] = useState(() => localHost?.displayNameSuggestion || MAC_DEVICE_NAME);
  const hostInFlightRef = useRef(false);

  // MA4: 시간 상수(`HOST_FOLDER_WAIT_MS`) 직전/직후 구분.
  const [folderTimedOut, setFolderTimedOut] = useState(false);
  const [waitEpoch, setWaitEpoch] = useState(0);

  // MA5: 명령 복사 상태.
  const [copied, setCopied] = useState(false);
  const [rechecking, setRechecking] = useState(false);

  const currentStep = progress.currentStep;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setPassword("");
    };
  }, []);

  useEffect(() => {
    setPassword("");
  }, [workspaceId, memberId, currentStep]);

  useEffect(() => {
    if (localHost?.displayNameSuggestion && !showHostNameInput) {
      setHostName(localHost.displayNameSuggestion);
    }
  }, [localHost?.displayNameSuggestion, showHostNameInput]);

  const stepStatus = (step: CallReadinessStep) =>
    readiness.checks.find((check) => check.step === step)?.status ?? "unknown";

  if (
    signingInFlightRef.current &&
    (stepStatus("registered_elsewhere") === "missing" ||
      classifyMacOwnership(localHost, workspaceId, resolveServerBaseUrl()) === "other_account")
  ) {
    otherAccountSeenRef.current = true;
  }

  const currentStatus = currentStep === null ? "done" : stepStatus(currentStep);

  const isWaitingFolder =
    !progress.ready &&
    currentStatus !== "unknown" &&
    (currentStep === "no_question_folder" ||
      (currentStep === "host_offline" && localHost?.running !== false));

  useEffect(() => {
    if (!isWaitingFolder) {
      setFolderTimedOut(false);
      return;
    }
    const started = folderWaitStartedAt ?? Date.now();
    const elapsed = Math.max(0, Date.now() - started);
    const remaining = HOST_FOLDER_WAIT_MS - elapsed;
    if (remaining <= 0) {
      setFolderTimedOut(true);
      return;
    }
    setFolderTimedOut(false);
    const timer = window.setTimeout(() => {
      setFolderTimedOut(true);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [isWaitingFolder, folderWaitStartedAt, waitEpoch]);

  // 카드가 실제로 주 행동 단추(`variant="default"`)를 렌더링하는지 정확히 계산해 틀에 알린다(Medium 2).
  const cardHasPrimaryAction = (() => {
    if (progress.ready) return false;
    if (currentStep === null) return true; // 서버 별칭 재확인 중/보류: 「다시 확인」 주 단추를 둔다.
    if (currentStep === "not_desktop_app") return false;
    if (currentStep === "tool_profile_disabled" && currentStatus === "unknown" && !canCheckToolProfile) {
      return false;
    }
    if (currentStatus === "unknown") return true; // 조회 가능한 미확인 상태는 「다시 확인」 주 단추를 둔다.
    if (
      currentStep === "registered_elsewhere" ||
      currentStep === "server_not_accepting" ||
      currentStep === "tool_profile_disabled"
    ) {
      return false;
    }
    if (currentStep === "host_offline" || currentStep === "no_question_folder") {
      return (currentStep === "host_offline" && localHost?.running === false) || folderTimedOut;
    }
    return true;
  })();

  useEffect(() => {
    onPrimaryActionChange?.(cardHasPrimaryAction);
  }, [cardHasPrimaryAction, onPrimaryActionChange]);

  useEffect(() => {
    return () => {
      onPrimaryActionChange?.(false);
    };
  }, [onPrimaryActionChange]);

  const foundRootRow =
    deviceLocal?.publicKey && deviceKeys
      ? rootRowFor(deviceKeys, deviceLocal.publicKey)?.row
      : undefined;
  const needsPassword = signingState !== "rebind" && foundRootRow === undefined;

  const handleLater = () => {
    setPassword("");
    onLater();
  };

  // MA2: 서명 기기 등록/다시 연결 (자동 실행 0회, 두 번 눌러도 요청 1회, 세션·소유 전환 시 즉시 중단).
  const handleRegisterSigning = async () => {
    if (signingInFlightRef.current || signingBusy || offline) return;
    if (
      stepStatus("registered_elsewhere") !== "done" ||
      stepStatus("server_not_accepting") !== "done" ||
      classifyMacOwnership(localHost, workspaceId, resolveServerBaseUrl()) !== "ok"
    ) {
      return;
    }
    if (needsPassword && password.length === 0) return;

    const startStamp = sessionStamp();
    const startClaim = currentAccountClaim();
    const startServer = resolveServerBaseUrl();
    const startWorkspaceId = workspaceId;
    const startMemberId = memberId;

    const isSameSession = (): boolean => {
      if (!mountedRef.current) return false;
      if (!isCurrentSession(startStamp)) return false;
      if (!sameOrigin(resolveServerBaseUrl(), startServer)) return false;
      const nowClaim = currentAccountClaim();
      if (startClaim === null) {
        if (nowClaim !== null) return false;
      } else {
        if (nowClaim === null) return false;
        if (
          nowClaim.slot !== startClaim.slot ||
          nowClaim.generation !== startClaim.generation ||
          !sameId(nowClaim.workspaceId, startWorkspaceId) ||
          !sameId(nowClaim.memberId, startMemberId) ||
          !sameOrigin(nowClaim.origin, startClaim.origin) ||
          !sameOrigin(nowClaim.origin, startServer)
        ) {
          return false;
        }
      }
      const bound = bindCredential();
      if (bound.token) {
        try {
          assertOwnOrigin(`${startServer}/`, bound.pin);
        } catch {
          return false;
        }
      }
      return true;
    };

    const checkGuardFromProps = (): SigningGuardResult => {
      if (!isSameSession()) return "session_changed";
      if (otherAccountSeenRef.current) return "other_account";
      const latestChecks = latestReadinessRef.current.checks;
      const elsewhere =
        latestChecks.find((check) => check.step === "registered_elsewhere")?.status ?? "unknown";
      const serverAccepting =
        latestChecks.find((check) => check.step === "server_not_accepting")?.status ?? "unknown";
      if (elsewhere === "missing") return "other_account";
      if (elsewhere !== "done" || serverAccepting !== "done") return "ownership_unknown";
      return classifyMacOwnership(latestLocalHostRef.current, startWorkspaceId, startServer);
    };

    const verifyLatestOwnership = async (): Promise<SigningGuardResult> => {
      const fromProps = checkGuardFromProps();
      if (fromProps !== "ok") return fromProps;
      let fresh: LocalWorkHostStatus | null;
      try {
        fresh = await desktopWorkHost.status();
      } catch {
        void queryClient.invalidateQueries({ queryKey: THIS_MAC_QUERY_KEY });
        return "ownership_unknown";
      }
      const afterProps = checkGuardFromProps();
      if (afterProps !== "ok") return afterProps;
      const live = classifyMacOwnership(fresh, startWorkspaceId, startServer);
      if (live !== "ok") {
        void queryClient.invalidateQueries({ queryKey: THIS_MAC_QUERY_KEY });
      }
      return live;
    };

    const currentPassword = password;
    otherAccountSeenRef.current = false;
    const initialGuard = checkGuardFromProps();
    if (initialGuard !== "ok") {
      setPassword("");
      const key =
        initialGuard === "session_changed"
          ? ONBOARDING_READINESS_KEYS.sessionChanged
          : initialGuard === "other_account"
            ? ONBOARDING_READINESS_KEYS.otherAccountDetail
            : ONBOARDING_READINESS_KEYS.ownershipUnknownDetail;
      setSigningError(formatMessage(key));
      return;
    }

    signingInFlightRef.current = true;
    setSigningBusy(true);
    setSigningError(null);
    const abortGuard = (reason: Exclude<SigningGuardResult, "ok">) => {
      if (!mountedRef.current) return;
      const key =
        reason === "session_changed"
          ? ONBOARDING_READINESS_KEYS.sessionChanged
          : reason === "other_account"
            ? ONBOARDING_READINESS_KEYS.otherAccountDetail
            : ONBOARDING_READINESS_KEYS.ownershipUnknownDetail;
      setSigningError(formatMessage(key));
    };

    try {
      let created: DesktopDeviceKeyStatus;
      if (deviceLocal?.publicKey) {
        created = deviceLocal;
      } else {
        const beforeCreate = await verifyLatestOwnership();
        if (beforeCreate !== "ok") {
          abortGuard(beforeCreate);
          return;
        }
        created = await desktopDeviceKey.create();
      }
      const afterCreate = checkGuardFromProps();
      if (afterCreate !== "ok") {
        abortGuard(afterCreate);
        return;
      }
      const publicKey = created.publicKey;
      if (!publicKey) throw created.detail ?? "device_key_absent";

      const rebindWithShell = async (row: DeviceKey): Promise<boolean> => {
        const beforeContext = checkGuardFromProps();
        if (beforeContext !== "ok") {
          abortGuard(beforeContext);
          return false;
        }
        const context = await fetchSigningContext(startWorkspaceId);
        const beforeSign = await verifyLatestOwnership();
        if (beforeSign !== "ok") {
          abortGuard(beforeSign);
          return false;
        }
        if (!context.sessionId) throw "device_key_no_session";
        const letter = await desktopDeviceKey.signRebind({
          workspaceId: startWorkspaceId,
          memberId: startMemberId,
          keyId: row.id,
          sessionId: context.sessionId,
        });
        const beforeRebind = await verifyLatestOwnership();
        if (beforeRebind !== "ok") {
          abortGuard(beforeRebind);
          return false;
        }
        const moved = await rebindDeviceKey(startWorkspaceId, {
          publicKey: letter.publicKey,
          platform: "macos",
          label: row.label.trim() || MAC_DEVICE_NAME,
          rebind: { signedAtMs: letter.signedAtMs, signature: letter.signature },
        });
        const beforeBind = await verifyLatestOwnership();
        if (beforeBind !== "ok") {
          abortGuard(beforeBind);
          return false;
        }
        if (created.root?.keyId !== moved.id) {
          await desktopDeviceKey.bindRoot({
            workspaceId: startWorkspaceId,
            memberId: startMemberId,
            keyId: moved.id,
            publicKey: letter.publicKey,
          });
        }
        return true;
      };

      const keys = await listDeviceKeys(startWorkspaceId);
      const afterKeys = await verifyLatestOwnership();
      if (afterKeys !== "ok") {
        abortGuard(afterKeys);
        return;
      }
      const existing = rootRowFor(keys, publicKey);
      if (existing && !existing.lineageLive) {
        const completed = await rebindWithShell(existing.row);
        if (!completed) return;
      } else {
        let row = existing?.row;
        let registeredNow = false;
        if (!row) {
          try {
            row = await registerRootDeviceKey(startWorkspaceId, {
              publicKey,
              label: MAC_DEVICE_NAME,
              currentPassword,
            });
            registeredNow = true;
          } catch (error) {
            if (error instanceof ApiError && error.code === DEVICE_KEY_REFUSAL.rebindRequired) {
              const beforeRefresh = checkGuardFromProps();
              if (beforeRefresh !== "ok") {
                abortGuard(beforeRefresh);
                return;
              }
              const refreshed = rootRowFor(await listDeviceKeys(startWorkspaceId), publicKey);
              const afterRefresh = await verifyLatestOwnership();
              if (afterRefresh !== "ok") {
                abortGuard(afterRefresh);
                return;
              }
              if (refreshed && !refreshed.lineageLive) {
                const completed = await rebindWithShell(refreshed.row);
                if (!completed) return;
                if (checkGuardFromProps() !== "ok") return;
                await Promise.all([
                  queryClient.invalidateQueries({
                    queryKey: DEVICE_KEY_LOCAL_QUERY_KEY(startWorkspaceId),
                  }),
                  queryClient.invalidateQueries({
                    queryKey: DEVICE_KEYS_QUERY_KEY(startWorkspaceId),
                  }),
                ]);
                return;
              }
            }
            throw error;
          }
        }
        if (registeredNow) {
          const beforeBind = await verifyLatestOwnership();
          if (beforeBind !== "ok") {
            abortGuard(beforeBind);
            return;
          }
        } else {
          const beforeBind = checkGuardFromProps();
          if (beforeBind !== "ok") {
            abortGuard(beforeBind);
            return;
          }
        }
        await desktopDeviceKey.bindRoot({
          workspaceId: startWorkspaceId,
          memberId: startMemberId,
          keyId: row.id,
          publicKey,
        });
      }
      if (checkGuardFromProps() !== "ok") return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: DEVICE_KEY_LOCAL_QUERY_KEY(startWorkspaceId) }),
        queryClient.invalidateQueries({ queryKey: DEVICE_KEYS_QUERY_KEY(startWorkspaceId) }),
      ]);
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof NetworkError) {
        setSigningError(networkErrorMessage(formatMessage, error));
      } else if (error instanceof ApiError) {
        const key = deviceKeyServerKey(error.code);
        setSigningError(formatMessage(key ?? "settings.deviceKeys.registerFailed"));
      } else {
        setSigningError(formatMessage(deviceKeyErrorKey(error)));
      }
    } finally {
      // 성공·실패·취소·전환 어느 경로에서도 비밀번호를 state/DOM에 남기지 않는다.
      setPassword("");
      signingInFlightRef.current = false;
      otherAccountSeenRef.current = false;
      if (mountedRef.current) {
        setSigningBusy(false);
      }
    }
  };

  // MA3: 실행 자리 등록 (기존 등록 길만, 서버 다른 토큰 전송 0회, 두 번 눌러도 요청 1회).
  const handleRegisterHost = async () => {
    if (hostInFlightRef.current || hostBusy || offline) return;
    if (
      stepStatus("registered_elsewhere") !== "done" ||
      stepStatus("server_not_accepting") !== "done" ||
      stepStatus("not_signing_device") !== "done" ||
      classifyMacOwnership(localHost, workspaceId, resolveServerBaseUrl()) !== "ok"
    ) {
      return;
    }
    const displayName = (hostName.trim() || localHost?.displayNameSuggestion || MAC_DEVICE_NAME).trim();
    if (displayName.length === 0) return;

    const startStamp = sessionStamp();
    const startClaim = currentAccountClaim();
    const startServer = resolveServerBaseUrl();

    hostInFlightRef.current = true;
    setHostBusy(true);
    setHostError(null);
    try {
      const bound = bindCredential();
      const serverUrl = startServer;
      if (bound.token) {
        try {
          assertOwnOrigin(`${serverUrl}/`, bound.pin);
        } catch {
          setHostError(formatMessage(ONBOARDING_READINESS_KEYS.wrongServerToken));
          return;
        }
      }
      const next = await desktopWorkHost.register(
        {
          serverUrl,
          workspaceId,
          displayName,
          accessToken: bound.token ?? "",
        },
        startClaim
      );
      if (!mountedRef.current || !isCurrentSession(startStamp)) return;
      await onSettleHost(next);
      onHostRegistered();
      setWaitEpoch((n) => n + 1);
    } catch (error) {
      if (!mountedRef.current) return;
      if (isNameConflictError(error)) {
        setShowHostNameInput(true);
        setHostError(formatMessage(ONBOARDING_READINESS_KEYS.hostNameConflictHint));
      } else {
        setHostError(thisMacErrorMessage(String(error), formatMessage));
      }
    } finally {
      hostInFlightRef.current = false;
      if (mountedRef.current) {
        setHostBusy(false);
      }
    }
  };

  // MA4: 꺼진 실행 자리 켜기.
  const handleStartHost = async () => {
    if (hostInFlightRef.current || hostBusy || offline) return;
    hostInFlightRef.current = true;
    setHostBusy(true);
    setHostError(null);
    try {
      const next = await desktopWorkHost.start(claimFor(localHost?.registered?.hostId));
      await onSettleHost(next);
      onHostRegistered();
      setWaitEpoch((n) => n + 1);
    } catch (error) {
      if (!mountedRef.current) return;
      setHostError(thisMacErrorMessage(String(error), formatMessage));
    } finally {
      hostInFlightRef.current = false;
      if (mountedRef.current) {
        setHostBusy(false);
      }
    }
  };

  // MA4 / MA5 / MA6(unknown): 다시 확인.
  const handleRecheck = async () => {
    if (rechecking) return;
    setRechecking(true);
    try {
      setFolderTimedOut(false);
      setWaitEpoch((n) => n + 1);
      await onRecheck();
    } finally {
      if (mountedRef.current) {
        setRechecking(false);
      }
    }
  };

  // MA5: 실측된 ACP 어댑터 설치 명령 복사(대신 설치 0회).
  const handleCopyCommand = async () => {
    const command = ACP_ADAPTER_INSTALL_COMMAND[harness];
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const renderRecheckOnly = (testId: string, detailKey: (typeof ONBOARDING_READINESS_KEYS)[keyof typeof ONBOARDING_READINESS_KEYS]) => (
    <div className="flex min-w-0 flex-col gap-3" data-testid={testId}>
      <p className="onboarding-readiness-detail">{formatMessage(detailKey)}</p>
      <ButtonRow className="onboarding-readiness-actions">
        <Button
          type="button"
          size="sm"
          className="tap-target"
          busy={rechecking}
          onClick={() => void handleRecheck()}
          data-testid="readiness-recheck"
        >
          <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
          {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="tap-target"
          onClick={handleLater}
          data-testid="readiness-later"
        >
          {formatMessage(ONBOARDING_READINESS_KEYS.later)}
        </Button>
      </ButtonRow>
    </div>
  );

  if (progress.ready) {
    return (
      <Card
        className="onboarding-readiness-card"
        data-testid="onboarding-readiness-card"
        data-readiness-state="ready"
      >
        <div className="onboarding-readiness-done" data-testid="readiness-done-card">
          <div className="onboarding-readiness-head">
            <span className="onboarding-readiness-check-badge" aria-hidden="true">
              <Check className="size-3" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="onboarding-readiness-title">
                {formatMessage(ONBOARDING_READINESS_KEYS.doneHeading)}
              </p>
              <p className="onboarding-readiness-detail">
                {formatMessage("onboarding.readiness.doneDetail", { handle })}
              </p>
            </div>
            <span
              className="onboarding-readiness-counter"
              data-testid="readiness-step-counter"
            >
              {formatMessage("onboarding.readiness.progressCount", {
                current: progress.totalSteps,
                total: progress.totalSteps,
              })}
            </span>
          </div>
          {progress.doneSteps.length > 0 && (
            <ul
              className="onboarding-readiness-list"
              aria-label={formatMessage(ONBOARDING_READINESS_KEYS.doneListLabel)}
              data-testid="readiness-done-list"
            >
              {progress.doneSteps.map((step) => (
                <li
                  key={step}
                  className="onboarding-readiness-item onboarding-readiness-item-done"
                  data-step={step}
                >
                  <Check className="size-3 shrink-0 text-ok" aria-hidden="true" />
                  <span>{formatMessage(ONBOARDING_READINESS_STEP_TITLE[step])}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>
    );
  }

  return (
    <Card
      className="onboarding-readiness-card"
      data-testid="onboarding-readiness-card"
      data-readiness-state="pending"
      data-current-step={currentStep ?? ""}
    >
      <div className="onboarding-readiness-head">
        <div className="min-w-0 flex-1">
          <p className="onboarding-readiness-title">
            {HARNESS_LABEL[harness]} · @{handle}
          </p>
          <p className="onboarding-readiness-detail" data-testid="readiness-remaining-summary">
            {formatMessage("onboarding.readiness.remainingSummary", {
              count: progress.remainingCount,
            })}
          </p>
        </div>
        {currentStep !== null && (
          <span
            className="onboarding-readiness-counter"
            data-testid="readiness-step-counter"
          >
            {formatMessage("onboarding.readiness.progressCount", {
              current: progress.currentIndex,
              total: progress.totalSteps,
            })}
          </span>
        )}
      </div>

      {/* 마친 걸음(체크) */}
      {progress.doneSteps.length > 0 && (
        <ul
          className="onboarding-readiness-list"
          aria-label={formatMessage(ONBOARDING_READINESS_KEYS.doneListLabel)}
          data-testid="readiness-done-list"
        >
          {progress.doneSteps.map((step) => (
            <li
              key={step}
              className="onboarding-readiness-item onboarding-readiness-item-done"
              data-step={step}
            >
              <Check className="size-3 shrink-0 text-ok" aria-hidden="true" />
              <span>{formatMessage(ONBOARDING_READINESS_STEP_TITLE[step])}</span>
            </li>
          ))}
        </ul>
      )}

      {/* 지금 걸음(크게) */}
      {currentStep === null && (
        <div
          className="onboarding-readiness-current"
          data-testid="readiness-current-step"
          data-step=""
          data-step-status="unknown"
        >
          {renderRecheckOnly(
            "readiness-step-unknown",
            ONBOARDING_READINESS_KEYS.stepUnknownDetail
          )}
        </div>
      )}
      {currentStep !== null && (
        <div
          className="onboarding-readiness-current"
          data-testid="readiness-current-step"
          data-step={currentStep}
          data-step-status={currentStatus}
        >
          <p className="onboarding-readiness-current-title">
            {formatMessage(ONBOARDING_READINESS_STEP_TITLE[currentStep])}
          </p>

          {currentStep === "registered_elsewhere" &&
            (currentStatus === "unknown" ? (
              renderRecheckOnly(
                "readiness-step-ma6-unknown",
                ONBOARDING_READINESS_KEYS.ownershipUnknownDetail
              )
            ) : (
              // MA6: 다른 계정이 쓰는 맥은 등록 단추 0개 · 그 계정/워크스페이스/서버 정보 0글자.
              <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma6-other">
                <div className="flex items-start gap-2">
                  <ShieldAlert className="mt-px size-4 shrink-0 text-warn" aria-hidden="true" />
                  <p className="onboarding-readiness-detail">
                    {formatMessage(ONBOARDING_READINESS_KEYS.otherAccountDetail)}
                  </p>
                </div>
                <div className="onboarding-readiness-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tap-target"
                    onClick={handleLater}
                    data-testid="readiness-later"
                  >
                    {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                  </Button>
                </div>
              </div>
            ))}

          {currentStep === "server_not_accepting" &&
            (currentStatus === "unknown" ? (
              renderRecheckOnly(
                "readiness-step-ma6-unknown",
                ONBOARDING_READINESS_KEYS.stepUnknownDetail
              )
            ) : (
              <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma6-server">
                <div className="flex items-start gap-2">
                  <ShieldAlert className="mt-px size-4 shrink-0 text-warn" aria-hidden="true" />
                  <p className="onboarding-readiness-detail">
                    {formatMessage(ONBOARDING_READINESS_KEYS.serverNotAcceptingDetail)}
                  </p>
                </div>
                <div className="onboarding-readiness-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tap-target"
                    onClick={handleLater}
                    data-testid="readiness-later"
                  >
                    {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                  </Button>
                </div>
              </div>
            ))}

          {currentStep === "tool_profile_disabled" &&
            (currentStatus === "unknown" ? (
              !canCheckToolProfile ? (
                <div
                  className="flex min-w-0 flex-col gap-3"
                  data-testid="readiness-step-ma6-tool-profile-member"
                >
                  <div className="flex items-start gap-2">
                    <ShieldAlert className="mt-px size-4 shrink-0 text-warn" aria-hidden="true" />
                    <p className="onboarding-readiness-detail">
                      {formatMessage(ONBOARDING_READINESS_KEYS.toolProfileMemberLimitDetail)}
                    </p>
                  </div>
                  <div className="onboarding-readiness-actions">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="tap-target"
                      onClick={handleLater}
                      data-testid="readiness-later"
                    >
                      {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                    </Button>
                  </div>
                </div>
              ) : (
                renderRecheckOnly(
                  "readiness-step-ma6-tool-profile-unknown",
                  ONBOARDING_READINESS_KEYS.toolProfileUnknownDetail
                )
              )
            ) : (
              <div
                className="flex min-w-0 flex-col gap-3"
                data-testid="readiness-step-ma6-tool-profile"
              >
                <div className="flex items-start gap-2">
                  <ShieldAlert className="mt-px size-4 shrink-0 text-warn" aria-hidden="true" />
                  <p className="onboarding-readiness-detail">
                    {formatMessage(ONBOARDING_READINESS_KEYS.toolProfileDisabledDetail)}
                  </p>
                </div>
                <div className="onboarding-readiness-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tap-target"
                    onClick={handleLater}
                    data-testid="readiness-later"
                  >
                    {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                  </Button>
                </div>
              </div>
            ))}

          {currentStep === "not_signing_device" &&
            (currentStatus === "unknown" ? (
              renderRecheckOnly(
                "readiness-step-unknown",
                ONBOARDING_READINESS_KEYS.stepUnknownDetail
              )
            ) : (
              <form
                className="flex min-w-0 flex-col gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleRegisterSigning();
                }}
                data-testid="readiness-step-ma2"
              >
                <p className="onboarding-readiness-detail">
                  {formatMessage(ONBOARDING_READINESS_KEYS.signingDetail)}
                </p>
                {needsPassword && (
                  <div className="flex min-w-0 flex-col gap-1">
                    <label htmlFor={passwordId} className="text-meta font-medium text-ink">
                      {formatMessage(ONBOARDING_READINESS_KEYS.signingPasswordLabel)}
                    </label>
                    <SecretInput
                      id={passwordId}
                      revealable={false}
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      disabled={signingBusy}
                      data-testid="readiness-signing-password"
                    />
                  </div>
                )}
                {signingError && (
                  <p
                    className="break-keep text-meta text-danger"
                    role="alert"
                    data-testid="readiness-signing-error"
                  >
                    {signingError}
                  </p>
                )}
                <ButtonRow className="onboarding-readiness-actions">
                  <Button
                    type="submit"
                    size="sm"
                    className="tap-target"
                    busy={signingBusy}
                    disabled={offline || signingBusy || (needsPassword && password.length === 0)}
                    data-testid="readiness-signing-submit"
                  >
                    {signingBusy
                      ? formatMessage(ONBOARDING_READINESS_KEYS.signingBusy)
                      : formatMessage(
                          signingState === "rebind"
                            ? ONBOARDING_READINESS_KEYS.signingRelinkAction
                            : ONBOARDING_READINESS_KEYS.signingAction
                        )}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tap-target"
                    onClick={handleLater}
                    data-testid="readiness-later"
                  >
                    {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                  </Button>
                </ButtonRow>
              </form>
            ))}

          {currentStep === "host_not_registered" &&
            (currentStatus === "unknown" ? (
              renderRecheckOnly(
                "readiness-step-unknown",
                ONBOARDING_READINESS_KEYS.stepUnknownDetail
              )
            ) : (
              <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma3">
                <ul className="onboarding-readiness-notices" data-testid="readiness-host-notices">
                  <li>{formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeRunHere)}</li>
                  <li>{formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeWorkFolder)}</li>
                  <li>{formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeAllDevices)}</li>
                </ul>
                {showHostNameInput && (
                  <div className="flex min-w-0 flex-col gap-1">
                    <label htmlFor={hostNameId} className="text-meta font-medium text-ink">
                      {formatMessage(ONBOARDING_READINESS_KEYS.hostNameLabel)}
                    </label>
                    <Input
                      id={hostNameId}
                      value={hostName}
                      maxLength={80}
                      onChange={(event) => setHostName(event.target.value)}
                      disabled={hostBusy}
                      data-testid="readiness-host-name"
                    />
                  </div>
                )}
                {hostError && (
                  <p
                    className="break-keep text-meta text-danger"
                    role="alert"
                    data-testid="readiness-host-error"
                  >
                    {hostError}
                  </p>
                )}
                <ButtonRow className="onboarding-readiness-actions">
                  <Button
                    type="button"
                    size="sm"
                    className="tap-target"
                    busy={hostBusy}
                    disabled={offline || hostBusy}
                    onClick={() => void handleRegisterHost()}
                    data-testid="readiness-host-register"
                  >
                    {hostBusy
                      ? formatMessage(ONBOARDING_READINESS_KEYS.hostRegistering)
                      : formatMessage(ONBOARDING_READINESS_KEYS.hostRegisterAction)}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tap-target"
                    onClick={handleLater}
                    data-testid="readiness-later"
                  >
                    {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                  </Button>
                </ButtonRow>
              </div>
            ))}

          {(currentStep === "host_offline" || currentStep === "no_question_folder") &&
            (currentStatus === "unknown" ? (
              renderRecheckOnly(
                "readiness-step-unknown",
                ONBOARDING_READINESS_KEYS.stepUnknownDetail
              )
            ) : (
              <div
                className="flex min-w-0 flex-col gap-3"
                data-testid="readiness-step-ma4"
                data-wait-state={
                  currentStep === "host_offline" && localHost?.running === false
                    ? "stopped"
                    : folderTimedOut
                      ? "timed-out"
                      : "waiting"
                }
              >
                <p className="onboarding-readiness-detail" data-testid="readiness-folder-status">
                  {folderTimedOut
                    ? formatMessage(ONBOARDING_READINESS_KEYS.folderTimedOut)
                    : formatMessage(ONBOARDING_READINESS_KEYS.folderWaiting)}
                </p>
                {hostError && (
                  <p className="break-keep text-meta text-danger" role="alert">
                    {hostError}
                  </p>
                )}
                <ButtonRow className="onboarding-readiness-actions">
                  {currentStep === "host_offline" && localHost?.running === false ? (
                    <Button
                      type="button"
                      size="sm"
                      className="tap-target"
                      busy={hostBusy}
                      disabled={offline || hostBusy}
                      onClick={() => void handleStartHost()}
                      data-testid="readiness-host-start"
                    >
                      {formatMessage(ONBOARDING_READINESS_KEYS.hostStartAction)}
                    </Button>
                  ) : folderTimedOut ? (
                    <Button
                      type="button"
                      size="sm"
                      className="tap-target"
                      busy={rechecking}
                      onClick={() => void handleRecheck()}
                      data-testid="readiness-recheck"
                    >
                      <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
                      {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tap-target"
                    onClick={handleLater}
                    data-testid="readiness-later"
                  >
                    {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                  </Button>
                </ButtonRow>
              </div>
            ))}

          {currentStep === "no_helper" &&
            (currentStatus === "unknown" ? (
              renderRecheckOnly(
                "readiness-step-unknown",
                ONBOARDING_READINESS_KEYS.stepUnknownDetail
              )
            ) : (
              <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma5-adapter">
                <p className="onboarding-readiness-detail">
                  {formatMessage(ONBOARDING_READINESS_KEYS.adapterDetail)}
                </p>
                <code className="onboarding-readiness-code" data-testid="readiness-adapter-command">
                  {ACP_ADAPTER_INSTALL_COMMAND[harness]}
                </code>
                <ButtonRow className="onboarding-readiness-actions">
                  <Button
                    type="button"
                    size="sm"
                    className="tap-target"
                    onClick={() => void handleCopyCommand()}
                    data-testid="readiness-copy-command"
                  >
                    <Copy className="size-3 shrink-0" aria-hidden="true" />
                    {formatMessage(
                      copied
                        ? ONBOARDING_READINESS_KEYS.copiedCommand
                        : ONBOARDING_READINESS_KEYS.copyCommand
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="tap-target"
                    busy={rechecking}
                    onClick={() => void handleRecheck()}
                    data-testid="readiness-recheck"
                  >
                    <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
                    {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tap-target"
                    onClick={handleLater}
                    data-testid="readiness-later"
                  >
                    {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                  </Button>
                </ButtonRow>
              </div>
            ))}

          {currentStep === "tool_not_allowed" &&
            (currentStatus === "unknown" ? (
              renderRecheckOnly(
                "readiness-step-unknown",
                ONBOARDING_READINESS_KEYS.stepUnknownDetail
              )
            ) : (
              <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma5-allowlist">
                <p className="onboarding-readiness-detail">
                  {formatMessage(ONBOARDING_READINESS_KEYS.allowlistDetail)}
                </p>
                <ButtonRow className="onboarding-readiness-actions">
                  <Button
                    type="button"
                    size="sm"
                    className="tap-target"
                    busy={rechecking}
                    onClick={() => void handleRecheck()}
                    data-testid="readiness-recheck"
                  >
                    <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
                    {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="tap-target"
                    onClick={handleLater}
                    data-testid="readiness-later"
                  >
                    {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                  </Button>
                </ButtonRow>
              </div>
            ))}

          {currentStep === "tool_login" && (
            <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma5-login">
              <p className="onboarding-readiness-detail">
                {formatMessage(
                  currentStatus === "missing"
                    ? harness === "claude"
                      ? ONBOARDING_READINESS_KEYS.localToolLoginRequired
                      : ONBOARDING_READINESS_KEYS.toolLoginRequired
                    : ONBOARDING_READINESS_KEYS.toolLoginUnknown
                )}
              </p>
              <ButtonRow className="onboarding-readiness-actions">
                {harness === "claude" && currentStatus === "missing" && onOpenToolLogin ? (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      className="tap-target"
                      onClick={onOpenToolLogin}
                      data-testid="readiness-tool-login-open"
                    >
                      {formatMessage(ONBOARDING_READINESS_KEYS.openLoginAction)}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="tap-target"
                      busy={rechecking}
                      onClick={() => void handleRecheck()}
                      data-testid="readiness-recheck"
                    >
                      <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
                      {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    className="tap-target"
                    busy={rechecking}
                    onClick={() => void handleRecheck()}
                    data-testid="readiness-recheck"
                  >
                    <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
                    {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="tap-target"
                  onClick={handleLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </ButtonRow>
            </div>
          )}
        </div>
      )}

      {/* 다음 걸음 목록 */}
      {progress.upcomingSteps.length > 0 && (
        <ul
          className="onboarding-readiness-list"
          aria-label={formatMessage(ONBOARDING_READINESS_KEYS.upcomingListLabel)}
          data-testid="readiness-upcoming-list"
        >
          {progress.upcomingSteps.map((step) => (
            <li
              key={step}
              className="onboarding-readiness-item onboarding-readiness-item-upcoming"
              data-step={step}
            >
              <span className="onboarding-readiness-bullet" aria-hidden="true" />
              <span>{formatMessage(ONBOARDING_READINESS_STEP_TITLE[step])}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
