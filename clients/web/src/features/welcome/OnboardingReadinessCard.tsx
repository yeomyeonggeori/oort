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
  type LocalWorkHostStatus,
  type WorkHostAccount,
} from "@momo/core/features/settings/thisMacHost";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError, networkErrorMessage } from "@momo/core/lib/http";
import { assertOwnOrigin, bindCredential } from "@momo/core/lib/requestBinding";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { Input } from "@/design/ui/input";
import {
  DEVICE_KEY_LOCAL_QUERY_KEY,
  DEVICE_KEYS_QUERY_KEY,
} from "@/features/settings/deviceKeysShared";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { currentAccountClaim } from "@/lib/session";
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
//        비밀번호 저장 0건, 자동 실행 0회, 두 번 눌러도 요청 1회.
// - MA3: 이 맥에서 실행 · 작업 폴더 한정 · 모든 기기에 알림 세 줄을 먼저 보인다.
//        기존 등록 길(`bindCredential` + `assertOwnOrigin` + `desktopWorkHost.register`)만 사용.
// - MA4: 등록 뒤 목록을 다시 읽고 질문용 폴더 신호를 기다린다.
//        `HOST_FOLDER_WAIT_MS` 직전에는 준비 중, 직후에는 다시 확인을 구분한다.
// - MA5: ACP 어댑터는 실측 명령만 복사하고 다시 확인(대신 설치 0회). Codex 로그인은 실행 자리 보고만.
// - MA6: 다른 계정이 쓰는 맥은 등록 단추 0개 · 그 계정/워크스페이스/서버 정보 0글자.
//        서명 요청을 받지 않는 서버는 안내만(등록 단추 0개).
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

function claimFor(hostId: string | undefined): WorkHostAccount | null {
  const claim = currentAccountClaim();
  if (!claim) return null;
  return hostId ? { ...claim, hostId } : claim;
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
}: OnboardingReadinessCardProps) {
  const formatMessage = useFormatMessage();
  const queryClient = useQueryClient();
  const passwordId = useId();
  const hostNameId = useId();

  // MA2: 비밀번호는 컴포넌트 state에만 일시 보관하고 완료/취소/언마운트 시 즉시 비운다.
  const [password, setPassword] = useState("");
  const [signingBusy, setSigningBusy] = useState(false);
  const [signingError, setSigningError] = useState<string | null>(null);
  const signingInFlightRef = useRef(false);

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

  useEffect(() => {
    return () => {
      setPassword("");
    };
  }, []);

  useEffect(() => {
    if (localHost?.displayNameSuggestion && !showHostNameInput) {
      setHostName(localHost.displayNameSuggestion);
    }
  }, [localHost?.displayNameSuggestion, showHostNameInput]);

  const currentStep = progress.currentStep;
  const isWaitingFolder =
    !progress.ready &&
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

  const foundRootRow =
    deviceLocal?.publicKey && deviceKeys
      ? rootRowFor(deviceKeys, deviceLocal.publicKey)?.row
      : undefined;
  const needsPassword = signingState !== "rebind" && foundRootRow === undefined;

  // MA2: 서명 기기 등록/다시 연결 (자동 실행 0회, 두 번 눌러도 요청 1회).
  const handleRegisterSigning = async () => {
    if (signingInFlightRef.current || signingBusy || offline) return;
    if (needsPassword && password.length === 0) return;
    signingInFlightRef.current = true;
    setSigningBusy(true);
    setSigningError(null);
    const currentPassword = password;
    try {
      const created =
        deviceLocal?.publicKey ? deviceLocal : await desktopDeviceKey.create();
      const publicKey = created.publicKey;
      if (!publicKey) throw created.detail ?? "device_key_absent";

      const rebindWithShell = async (row: DeviceKey) => {
        const context = await fetchSigningContext(workspaceId);
        if (!context.sessionId) throw "device_key_no_session";
        const letter = await desktopDeviceKey.signRebind({
          workspaceId,
          memberId,
          keyId: row.id,
          sessionId: context.sessionId,
        });
        const moved = await rebindDeviceKey(workspaceId, {
          publicKey: letter.publicKey,
          platform: "macos",
          label: row.label.trim() || MAC_DEVICE_NAME,
          rebind: { signedAtMs: letter.signedAtMs, signature: letter.signature },
        });
        if (created.root?.keyId !== moved.id) {
          await desktopDeviceKey.bindRoot({
            workspaceId,
            memberId,
            keyId: moved.id,
            publicKey: letter.publicKey,
          });
        }
      };

      const keys = await listDeviceKeys(workspaceId);
      const existing = rootRowFor(keys, publicKey);
      if (existing && !existing.lineageLive) {
        await rebindWithShell(existing.row);
      } else {
        let row = existing?.row;
        if (!row) {
          try {
            row = await registerRootDeviceKey(workspaceId, {
              publicKey,
              label: MAC_DEVICE_NAME,
              currentPassword,
            });
          } catch (error) {
            if (error instanceof ApiError && error.code === DEVICE_KEY_REFUSAL.rebindRequired) {
              const refreshed = rootRowFor(await listDeviceKeys(workspaceId), publicKey);
              if (refreshed && !refreshed.lineageLive) {
                await rebindWithShell(refreshed.row);
                setPassword("");
                await Promise.all([
                  queryClient.invalidateQueries({ queryKey: DEVICE_KEY_LOCAL_QUERY_KEY(workspaceId) }),
                  queryClient.invalidateQueries({ queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId) }),
                ]);
                return;
              }
            }
            throw error;
          }
        }
        await desktopDeviceKey.bindRoot({
          workspaceId,
          memberId,
          keyId: row.id,
          publicKey,
        });
      }
      setPassword("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: DEVICE_KEY_LOCAL_QUERY_KEY(workspaceId) }),
        queryClient.invalidateQueries({ queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId) }),
      ]);
    } catch (error) {
      if (error instanceof NetworkError) {
        setSigningError(networkErrorMessage(formatMessage, error));
      } else if (error instanceof ApiError) {
        const key = deviceKeyServerKey(error.code);
        setSigningError(
          formatMessage(key ?? "settings.deviceKeys.registerFailed")
        );
      } else {
        setSigningError(formatMessage(deviceKeyErrorKey(error)));
      }
    } finally {
      signingInFlightRef.current = false;
      setSigningBusy(false);
    }
  };

  // MA3: 실행 자리 등록 (기존 등록 길만, 서버 다른 토큰 전송 0회, 두 번 눌러도 요청 1회).
  const handleRegisterHost = async () => {
    if (hostInFlightRef.current || hostBusy || offline) return;
    const displayName = (hostName.trim() || localHost?.displayNameSuggestion || MAC_DEVICE_NAME).trim();
    if (displayName.length === 0) return;
    hostInFlightRef.current = true;
    setHostBusy(true);
    setHostError(null);
    try {
      const bound = bindCredential();
      const serverUrl = resolveServerBaseUrl();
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
        currentAccountClaim()
      );
      await onSettleHost(next);
      onHostRegistered();
      setWaitEpoch((n) => n + 1);
    } catch (error) {
      if (isNameConflictError(error)) {
        setShowHostNameInput(true);
        setHostError(formatMessage(ONBOARDING_READINESS_KEYS.hostNameConflictHint));
      } else {
        setHostError(thisMacErrorMessage(String(error), formatMessage));
      }
    } finally {
      hostInFlightRef.current = false;
      setHostBusy(false);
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
      setHostError(thisMacErrorMessage(String(error), formatMessage));
    } finally {
      hostInFlightRef.current = false;
      setHostBusy(false);
    }
  };

  // MA4 / MA5: 다시 확인.
  const handleRecheck = async () => {
    if (rechecking) return;
    setRechecking(true);
    try {
      setFolderTimedOut(false);
      setWaitEpoch((n) => n + 1);
      await onRecheck();
    } finally {
      setRechecking(false);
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

  const stepStatus = (step: CallReadinessStep) =>
    readiness.checks.find((check) => check.step === step)?.status ?? "unknown";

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
              <Check className="size-3.5" aria-hidden="true" />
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
                  <Check className="size-3.5 shrink-0 text-ok" aria-hidden="true" />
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
        <span
          className="onboarding-readiness-counter"
          data-testid="readiness-step-counter"
        >
          {formatMessage("onboarding.readiness.progressCount", {
            current: progress.currentIndex,
            total: progress.totalSteps,
          })}
        </span>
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
              <Check className="size-3.5 shrink-0 text-ok" aria-hidden="true" />
              <span>{formatMessage(ONBOARDING_READINESS_STEP_TITLE[step])}</span>
            </li>
          ))}
        </ul>
      )}

      {/* 지금 걸음(크게) */}
      {currentStep !== null && (
        <div
          className="onboarding-readiness-current"
          data-testid="readiness-current-step"
          data-step={currentStep}
        >
          <p className="onboarding-readiness-current-title">
            {formatMessage(ONBOARDING_READINESS_STEP_TITLE[currentStep])}
          </p>

          {currentStep === "not_signing_device" && (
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
                <div className="flex min-w-0 flex-col gap-1.5">
                  <label htmlFor={passwordId} className="text-meta font-medium text-ink">
                    {formatMessage(ONBOARDING_READINESS_KEYS.signingPasswordLabel)}
                  </label>
                  <Input
                    id={passwordId}
                    type="password"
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
              <div className="onboarding-readiness-actions">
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
                  onClick={onLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </div>
            </form>
          )}

          {currentStep === "host_not_registered" && (
            <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma3">
              <ul className="onboarding-readiness-notices" data-testid="readiness-host-notices">
                <li>{formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeRunHere)}</li>
                <li>{formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeWorkFolder)}</li>
                <li>{formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeAllDevices)}</li>
              </ul>
              {showHostNameInput && (
                <div className="flex min-w-0 flex-col gap-1.5">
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
              <div className="onboarding-readiness-actions">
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
                  onClick={onLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </div>
            </div>
          )}

          {(currentStep === "host_offline" || currentStep === "no_question_folder") && (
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
              <div className="onboarding-readiness-actions">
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
                    <RefreshCw className="size-3.5 shrink-0" aria-hidden="true" />
                    {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="tap-target"
                  onClick={onLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </div>
            </div>
          )}

          {currentStep === "no_helper" && (
            <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma5-adapter">
              <p className="onboarding-readiness-detail">
                {formatMessage(ONBOARDING_READINESS_KEYS.adapterDetail)}
              </p>
              <code className="onboarding-readiness-code" data-testid="readiness-adapter-command">
                {ACP_ADAPTER_INSTALL_COMMAND[harness]}
              </code>
              <div className="onboarding-readiness-actions">
                <Button
                  type="button"
                  size="sm"
                  className="tap-target"
                  onClick={() => void handleCopyCommand()}
                  data-testid="readiness-copy-command"
                >
                  <Copy className="size-3.5 shrink-0" aria-hidden="true" />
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
                  <RefreshCw className="size-3.5 shrink-0" aria-hidden="true" />
                  {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="tap-target"
                  onClick={onLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </div>
            </div>
          )}

          {currentStep === "tool_not_allowed" && (
            <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma5-allowlist">
              <p className="onboarding-readiness-detail">
                {formatMessage(ONBOARDING_READINESS_KEYS.allowlistDetail)}
              </p>
              <div className="onboarding-readiness-actions">
                <Button
                  type="button"
                  size="sm"
                  className="tap-target"
                  busy={rechecking}
                  onClick={() => void handleRecheck()}
                  data-testid="readiness-recheck"
                >
                  <RefreshCw className="size-3.5 shrink-0" aria-hidden="true" />
                  {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="tap-target"
                  onClick={onLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </div>
            </div>
          )}

          {currentStep === "tool_login" && (
            <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma5-login">
              <p className="onboarding-readiness-detail">
                {formatMessage(
                  stepStatus("tool_login") === "missing"
                    ? ONBOARDING_READINESS_KEYS.toolLoginRequired
                    : ONBOARDING_READINESS_KEYS.toolLoginUnknown
                )}
              </p>
              <div className="onboarding-readiness-actions">
                <Button
                  type="button"
                  size="sm"
                  className="tap-target"
                  busy={rechecking}
                  onClick={() => void handleRecheck()}
                  data-testid="readiness-recheck"
                >
                  <RefreshCw className="size-3.5 shrink-0" aria-hidden="true" />
                  {formatMessage(ONBOARDING_READINESS_KEYS.recheckAction)}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="tap-target"
                  onClick={onLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </div>
            </div>
          )}

          {currentStep === "registered_elsewhere" && (
            // MA6: 다른 계정이 쓰는 맥은 등록 단추 0개 · 그 계정/워크스페이스/서버 정보 0글자.
            <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma6-other">
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden="true" />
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
                  onClick={onLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </div>
            </div>
          )}

          {currentStep === "server_not_accepting" && (
            <div className="flex min-w-0 flex-col gap-3" data-testid="readiness-step-ma6-server">
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden="true" />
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
                  onClick={onLater}
                  data-testid="readiness-later"
                >
                  {formatMessage(ONBOARDING_READINESS_KEYS.later)}
                </Button>
              </div>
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
