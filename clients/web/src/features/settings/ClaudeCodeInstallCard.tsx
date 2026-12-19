import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  createDevCredential,
  devAccessError,
  getDevAccessPolicy,
  revokeDevCredential,
} from "@momo/core/features/auth/devAccess";
import {
  DEV_EXPIRY_DEFAULT_DAYS,
  defaultDevCredentialName,
  devAccessErrorMessage,
  devAccessGate,
  validatePassword,
  type DevMessage,
} from "@momo/core/features/auth/devAccessModel";
import type { PlainMessageKey } from "@momo/core/i18n";
import { Terminal } from "lucide-react";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
} from "@/design/ui/dialog";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CLAUDE_MCP_ASSIST_BUILD_FLAG } from "@/lib/env";
import {
  agentPortRetireLegacy,
  devMcpInstallClearStaged,
  devMcpInstallDisconnect,
  devMcpInstallExecute,
  devMcpInstallPrepare,
  devMcpInstallPreview,
  devMcpInstallStageCredential,
  devMcpInstallStatus,
  isMacDesktop,
  type DevMcpInstallManualReason,
  type DevMcpInstallPreviewOutcome,
  type DevMcpInstallStatus,
} from "@/lib/tauri";
import { devCredentialsQueryPrefix } from "./devAccessQuery";
import { SecretInput } from "./SecretInput";
import {
  Field,
  SETTINGS_COLLAPSIBLE_CARD_CLASS,
  SETTINGS_COLLAPSIBLE_SUMMARY_CLASS,
} from "./SettingsFields";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";

// Reading this as: settings for internal team users on macOS desktop,
// density 6/10, motion 2/10.

// =============================================================================
// 맥 설정 › 연결 안내 바로 위 카드 (#7459, ADR-0190 D3-j · D3-k · ADR-0216 D30).
//
// - 실기기 도구 호출(401 재호출) + 서버(/v1/mcp/me) 왕복 검증 전에는
//   `CLAUDE_MCP_ASSIST_BUILD_FLAG`가 false라서 실행 단추가 0개이며 셸도 변경을 막는다.
// - 허락 화면(일곱 항목)을 열고 「연결」을 누를 때 발급 전 경로·허락 재확인
//   (`devMcpInstallPrepare`)을 통과한 뒤에만 발급하고 1회 실행한다.
// - 실행 입력은 도구 종류("claude_code") 1개뿐이며 연결 값은 화면·로그·명령 인자에
//   노출하지 않고 별도 저장 경로(`devMcpInstallStageCredential`)로만 건넨다.
// - 실패하면 재시도·덮어쓰기 없이 새 자격과 저장 항목을 정리하고 정리 실패도 알리며
//   접힌 「직접 하려면」으로 보낸다.
// =============================================================================

const PASSWORD_FIELD_ID = "claude-assist-password";
const PREVIEW_PLACEHOLDER = "<connection-id>";

type ReadyPreview = Extract<DevMcpInstallPreviewOutcome, { outcome: "ready" }>;

interface ManualFailureState {
  reasonKey: PlainMessageKey;
  cleanupServerFailed: boolean;
  cleanupStoreFailed: boolean;
}

type LayerResult = "removed" | "failed" | "skipped";

interface DisconnectReport {
  server: Exclude<LayerResult, "skipped">;
  store: LayerResult;
  cli: LayerResult;
}

function reasonToKey(reason: DevMcpInstallManualReason): PlainMessageKey {
  switch (reason) {
    case "assist_disabled":
      return "settings.claudeAssist.reasonAssistDisabled";
    case "cli_missing":
      return "settings.claudeAssist.reasonCliMissing";
    case "endpoint_not_allowed":
      return "settings.claudeAssist.reasonEndpointNotAllowed";
    case "helper_path_not_allowed":
      return "settings.claudeAssist.reasonHelperPathNotAllowed";
    case "legacy_not_retired":
      return "settings.claudeAssist.reasonLegacyNotRetired";
    case "preview_path_changed":
    case "preview_missing":
      return "settings.claudeAssist.reasonPreviewPathChanged";
    case "approval_missing":
      return "settings.claudeAssist.reasonApprovalMissing";
    case "user_cancelled":
      return "settings.claudeAssist.reasonUserCancelled";
    case "cli_timeout":
      return "settings.claudeAssist.reasonCliTimeout";
    case "store_failed":
      return "settings.claudeAssist.reasonStoreFailed";
    case "unsupported_platform":
    case "unsupported_tool":
      return "settings.claudeAssist.reasonUnsupported";
    case "cli_failed":
    default:
      return "settings.claudeAssist.reasonCliFailed";
  }
}

function serverDisconnectKey(state: Exclude<LayerResult, "skipped">): PlainMessageKey {
  return state === "removed"
    ? "settings.claudeAssist.disconnectServerRemoved"
    : "settings.claudeAssist.disconnectServerFailed";
}

function storeDisconnectKey(state: LayerResult): PlainMessageKey {
  if (state === "removed") return "settings.claudeAssist.disconnectStoreRemoved";
  if (state === "skipped") return "settings.claudeAssist.disconnectStoreSkipped";
  return "settings.claudeAssist.disconnectStoreFailed";
}

function cliDisconnectKey(state: LayerResult): PlainMessageKey {
  if (state === "removed") return "settings.claudeAssist.disconnectCliRemoved";
  if (state === "skipped") return "settings.claudeAssist.disconnectCliSkipped";
  return "settings.claudeAssist.disconnectCliFailed";
}

export function ClaudeCodeInstallCard({
  workspaceId,
  memberId,
  canCreate,
  offline,
  onAnnounce,
}: {
  workspaceId: string;
  memberId: string;
  canCreate: boolean;
  offline: boolean;
  onAnnounce: (message: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const queryClient = useQueryClient();
  const openButtonRef = useRef<HTMLButtonElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);

  const mac = isMacDesktop();
  const verified = CLAUDE_MCP_ASSIST_BUILD_FLAG;

  const [status, setStatus] = useState<DevMcpInstallStatus>({
    installed: false,
    connectionId: null,
    origin: null,
  });
  const [opening, setOpening] = useState(false);
  const [preview, setPreview] = useState<ReadyPreview | null>(null);
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<DevMessage | null>(null);
  const [dialogError, setDialogError] = useState<DevMessage | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [manualFailure, setManualFailure] = useState<ManualFailureState | null>(null);
  const [disconnectReport, setDisconnectReport] = useState<DisconnectReport | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const scopeRef = useRef({ workspaceId, memberId });
  scopeRef.current = { workspaceId, memberId };

  const refreshStatus = useCallback(async () => {
    if (!mac) return;
    const requested = { workspaceId, memberId };
    const next = await devMcpInstallStatus({
      tool: "claude_code",
      workspaceId: requested.workspaceId,
      memberId: requested.memberId,
    });
    if (
      scopeRef.current.workspaceId === requested.workspaceId &&
      scopeRef.current.memberId === requested.memberId
    ) {
      setStatus(next);
    }
  }, [mac, workspaceId, memberId]);

  useEffect(() => {
    setStatus({ installed: false, connectionId: null, origin: null });
    setPreview(null);
    setPassword("");
    setPasswordError(null);
    setDialogError(null);
    setManualFailure(null);
    setDisconnectReport(null);
    setNotice(null);
    void refreshStatus();
    return () => {
      if (mac) {
        void devMcpInstallClearStaged();
      }
    };
  }, [mac, workspaceId, memberId, refreshStatus]);

  if (!mac) return null;

  async function handleOpenConsent() {
    if (!verified || !canCreate || offline || opening) return;
    setOpening(true);
    setManualFailure(null);
    setDisconnectReport(null);
    setNotice(null);
    setPassword("");
    setPasswordError(null);
    setDialogError(null);
    try {
      // ADR-0190 D3-j: ensure one-time legacy cleanup marker exists before preview.
      await agentPortRetireLegacy();
      const result = await devMcpInstallPreview("claude_code");
      if (result.outcome === "ready") {
        setPreview(result);
      } else {
        setPreview(null);
        setManualFailure({
          reasonKey: reasonToKey(result.reason),
          cleanupServerFailed: false,
          cleanupStoreFailed: false,
        });
      }
    } finally {
      setOpening(false);
    }
  }

  function handleCancel() {
    if (submitting) return;
    setPreview(null);
    setPassword("");
    setPasswordError(null);
    setDialogError(null);
    void devMcpInstallClearStaged();
  }

  async function handleConfirmConnect(event: React.FormEvent) {
    event.preventDefault();
    if (!verified || !preview || offline || submitting) return;

    const pwCheck = validatePassword(password);
    if (!pwCheck.ok) {
      setPasswordError(pwCheck.message);
      passwordRef.current?.focus();
      return;
    }

    // Clear password from React state immediately before any async work.
    const currentPassword = pwCheck.value;
    setPassword("");
    setPasswordError(null);
    setDialogError(null);
    setDisconnectReport(null);
    setSubmitting(true);

    let preparedApproved = false;
    let createdId: string | null = null;
    try {
      // 1. Re-check policy (role, switch, ceiling) on the server before issuing.
      const freshPolicy = await getDevAccessPolicy(workspaceId);
      const freshGate = devAccessGate(freshPolicy);
      if (freshGate.state !== "open") {
        setDialogError(freshGate.message);
        return;
      }

      // 2. Pre-issuance shell gate (#7459, mcp-E9 §6.3): re-verify pinned executable/helper
      //    paths and origin + obtain native confirmation BEFORE issuing any server credential.
      const prepared = await devMcpInstallPrepare("claude_code");
      if (prepared.outcome !== "approved") {
        setPreview(null);
        setManualFailure({
          reasonKey: reasonToKey(prepared.reason),
          cleanupServerFailed: false,
          cleanupStoreFailed: !prepared.storeCleaned,
        });
        return;
      }
      preparedApproved = true;

      // 3. Issue a one-time read-only card credential on the server.
      const created = await createDevCredential(workspaceId, {
        name: defaultDevCredentialName(formatMessage, "claude_code"),
        tool: "claude_code",
        preset: "read",
        expiresInDays: DEV_EXPIRY_DEFAULT_DAYS,
        currentPassword,
      });
      createdId = created.id;

      // 4. Separate isolated store path (secret never enters CLI argv or UI state).
      const staged = await devMcpInstallStageCredential({
        connectionId: created.id,
        credential: created.token,
        workspaceId,
        memberId,
      });
      if (staged.outcome !== "staged") {
        let serverCleanupFailed = false;
        try {
          await revokeDevCredential(workspaceId, created.id);
        } catch {
          serverCleanupFailed = true;
        }
        setPreview(null);
        setManualFailure({
          reasonKey: reasonToKey(staged.reason),
          cleanupServerFailed: serverCleanupFailed,
          cleanupStoreFailed: !staged.storeCleaned,
        });
        void queryClient.invalidateQueries({
          queryKey: devCredentialsQueryPrefix(workspaceId),
        });
        return;
      }

      // 5. Execute D3-j Row 1: input is strictly the tool enum ("claude_code").
      //    Shell re-verifies pinned paths a second time right before running the CLI.
      const outcome = await devMcpInstallExecute("claude_code");
      if (outcome.outcome === "connected") {
        setPreview(null);
        setManualFailure(null);
        const msg = formatMessage("settings.claudeAssist.connectedAnnounce");
        setNotice(msg);
        onAnnounce(msg);
        await refreshStatus();
        void queryClient.invalidateQueries({
          queryKey: devCredentialsQueryPrefix(workspaceId),
        });
        return;
      }

      // Closed failure: revoke newly created server credential and report exact cleanup state.
      let serverCleanupFailed = false;
      try {
        await revokeDevCredential(workspaceId, created.id);
      } catch {
        serverCleanupFailed = true;
      }
      setPreview(null);
      setManualFailure({
        reasonKey: reasonToKey(outcome.reason),
        cleanupServerFailed: serverCleanupFailed,
        cleanupStoreFailed: !outcome.storeCleaned,
      });
      void queryClient.invalidateQueries({
        queryKey: devCredentialsQueryPrefix(workspaceId),
      });
    } catch (error) {
      const parsed = devAccessError(error);
      const errMsg = devAccessErrorMessage(parsed, "create");
      if (createdId !== null) {
        const storeCleaned = await devMcpInstallClearStaged();
        let serverCleanupFailed = false;
        try {
          await revokeDevCredential(workspaceId, createdId);
        } catch {
          serverCleanupFailed = true;
        }
        setPreview(null);
        setManualFailure({
          reasonKey: reasonToKey("cli_failed"),
          cleanupServerFailed: serverCleanupFailed,
          cleanupStoreFailed: !storeCleaned,
        });
        void queryClient.invalidateQueries({
          queryKey: devCredentialsQueryPrefix(workspaceId),
        });
      } else if (preparedApproved) {
        // Burn the single-use shell approval so it cannot linger after a failed issuance.
        await devMcpInstallClearStaged();
        setPreview(null);
        setNotice(formatMessage(errMsg.key, errMsg.values as never));
      } else if (parsed.kind === "password_incorrect") {
        setPasswordError(errMsg);
        passwordRef.current?.focus();
      } else {
        setDialogError(errMsg);
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDisconnect() {
    if (!verified || disconnecting || !status.installed || !status.connectionId) return;
    const targetId = status.connectionId;
    setDisconnecting(true);
    setManualFailure(null);
    setDisconnectReport(null);
    setNotice(null);
    try {
      // 1. Revoke on the server FIRST so another workspace/account (404/403) cannot
      //    destroy the local store or Claude Code entry before ownership is confirmed.
      let serverState: Exclude<LayerResult, "skipped"> = "removed";
      let serverOwnershipRejected = false;
      try {
        await revokeDevCredential(workspaceId, targetId);
      } catch (error) {
        serverState = "failed";
        const kind = devAccessError(error).kind;
        if (kind === "not_found" || kind === "forbidden") {
          serverOwnershipRejected = true;
        }
      }

      let storeState: LayerResult;
      let cliState: LayerResult;
      let allClean = false;

      if (serverOwnershipRejected) {
        storeState = "skipped";
        cliState = "skipped";
      } else {
        const localResult = await devMcpInstallDisconnect({
          tool: "claude_code",
          workspaceId,
          memberId,
        });
        if (localResult.blockedReason !== null) {
          storeState = "skipped";
          cliState = "skipped";
        } else {
          storeState = localResult.removedStore ? "removed" : "failed";
          cliState = localResult.cliRequired
            ? localResult.removedCli
              ? "removed"
              : "failed"
            : "skipped";
        }
        allClean =
          serverState === "removed" &&
          localResult.blockedReason === null &&
          localResult.removedStore &&
          (!localResult.cliRequired || localResult.removedCli);
      }

      await refreshStatus();
      void queryClient.invalidateQueries({
        queryKey: devCredentialsQueryPrefix(workspaceId),
      });

      if (allClean) {
        const msg = formatMessage("settings.claudeAssist.disconnectedNotice");
        setNotice(msg);
        onAnnounce(msg);
      } else {
        const msg = formatMessage("settings.claudeAssist.disconnectPartialNotice");
        setNotice(msg);
        setDisconnectReport({
          server: serverState,
          store: storeState,
          cli: cliState,
        });
        onAnnounce(msg);
      }
    } finally {
      setDisconnecting(false);
    }
  }

  return (
    <SettingsSection
      title={formatMessage("settings.claudeAssist.cardTitle")}
      description={formatMessage("settings.claudeAssist.cardDesc")}
      testId="claude-assist-card"
    >
      <CardBody>
        <div className="flex min-w-0 flex-col gap-3">
          {!verified ? (
            <p
              className="break-keep text-body text-ink-muted"
              data-testid="claude-assist-unverified"
            >
              {formatMessage("settings.claudeAssist.unverifiedNote")}
            </p>
          ) : status.installed ? (
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <p
                className="min-w-0 flex-1 break-keep text-body text-ink"
                data-testid="claude-assist-connected-summary"
              >
                {formatMessage("settings.claudeAssist.connectedSummary")}
              </p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void handleDisconnect()}
                aria-busy={disconnecting}
                data-testid="claude-assist-disconnect"
              >
                {disconnecting
                  ? formatMessage("settings.claudeAssist.disconnecting")
                  : formatMessage("settings.claudeAssist.disconnectAction")}
              </Button>
            </div>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <Button
                ref={openButtonRef}
                type="button"
                variant="secondary"
                size="sm"
                disabled={!canCreate || offline || opening}
                aria-busy={opening}
                onClick={() => void handleOpenConsent()}
                data-testid="claude-assist-open"
              >
                {opening
                  ? formatMessage("settings.claudeAssist.checking")
                  : formatMessage("settings.claudeAssist.openAction")}
              </Button>
            </div>
          )}

          {notice !== null && (
            <p
              className="break-keep text-meta text-ink-muted"
              role="status"
              data-testid="claude-assist-notice"
            >
              {notice}
            </p>
          )}

          {disconnectReport !== null && (
            <ul
              className="flex list-outside list-disc flex-col gap-1 ps-4 text-meta"
              role="alert"
              data-testid="claude-assist-disconnect-report"
            >
              <li
                className={
                  disconnectReport.server === "failed"
                    ? "break-keep text-danger"
                    : "break-keep text-ink-muted"
                }
                data-testid="claude-assist-disconnect-server"
                data-outcome={disconnectReport.server}
              >
                {formatMessage(serverDisconnectKey(disconnectReport.server))}
              </li>
              <li
                className={
                  disconnectReport.store === "failed"
                    ? "break-keep text-danger"
                    : "break-keep text-ink-muted"
                }
                data-testid="claude-assist-disconnect-store"
                data-outcome={disconnectReport.store}
              >
                {formatMessage(storeDisconnectKey(disconnectReport.store))}
              </li>
              <li
                className={
                  disconnectReport.cli === "failed"
                    ? "break-keep text-danger"
                    : "break-keep text-ink-muted"
                }
                data-testid="claude-assist-disconnect-cli"
                data-outcome={disconnectReport.cli}
              >
                {formatMessage(cliDisconnectKey(disconnectReport.cli))}
              </li>
            </ul>
          )}

          {manualFailure !== null && (
            <div
              className="flex min-w-0 flex-col gap-2"
              data-testid="claude-assist-manual-fallback"
            >
              <InlineBanner
                message={formatMessage("settings.claudeAssist.manualFailedTitle", {
                  reason: formatMessage(manualFailure.reasonKey),
                })}
                className="px-0"
                separator={false}
                testId="claude-assist-manual-banner"
              />
              {manualFailure.cleanupServerFailed && (
                <p
                  className="break-keep text-meta text-danger"
                  role="alert"
                  data-testid="claude-assist-cleanup-server-failed"
                >
                  {formatMessage("settings.claudeAssist.cleanupServerFailed")}
                </p>
              )}
              {manualFailure.cleanupStoreFailed && (
                <p
                  className="break-keep text-meta text-danger"
                  role="alert"
                  data-testid="claude-assist-cleanup-store-failed"
                >
                  {formatMessage("settings.claudeAssist.cleanupStoreFailed")}
                </p>
              )}
              <details
                className={SETTINGS_COLLAPSIBLE_CARD_CLASS}
                data-testid="claude-assist-manual-details"
              >
                <summary className={SETTINGS_COLLAPSIBLE_SUMMARY_CLASS}>
                  {formatMessage("settings.claudeAssist.manualToggle")}
                </summary>
                <p className="border-t border-line px-3 py-2 break-keep text-meta text-ink-muted">
                  {formatMessage("settings.claudeAssist.manualGuidance")}
                </p>
              </details>
            </div>
          )}
        </div>
      </CardBody>

      {verified && preview !== null && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) handleCancel();
          }}
        >
          <DialogContent
            opener={openButtonRef.current}
            data-testid="claude-assist-consent-dialog"
            className="max-w-lg"
          >
            <DialogHeader
              icon={<Terminal aria-hidden="true" />}
              title={formatMessage("settings.claudeAssist.dialogTitle")}
              description={formatMessage("settings.claudeAssist.dialogDesc")}
            />

            <DialogBody>
              <form
                onSubmit={(event) => void handleConfirmConnect(event)}
                className="flex min-w-0 flex-col gap-4"
                data-testid="claude-assist-consent-form"
              >
                {/* 1. 도구와 절대 경로 */}
                <div className="flex min-w-0 flex-col gap-1" data-testid="claude-assist-item-tool">
                  <span className="text-meta font-semibold text-ink">
                    {formatMessage("settings.claudeAssist.itemToolLabel")}
                  </span>
                  <span className="text-body text-ink">
                    {formatMessage("settings.claudeAssist.itemToolValue")}
                  </span>
                  <code className="break-all rounded bg-surface-subtle px-2 py-1 font-mono text-code text-ink-muted">
                    {preview.executablePath}
                  </code>
                </div>

                {/* 2. JSON 포함 실제 명령과 생성 예정 id */}
                <div
                  className="flex min-w-0 flex-col gap-1"
                  data-testid="claude-assist-item-command"
                >
                  <span className="text-meta font-semibold text-ink">
                    {formatMessage("settings.claudeAssist.itemCommandLabel")}
                  </span>
                  <code className="break-all rounded bg-surface-subtle px-2 py-1.5 font-mono text-code text-ink">
                    {preview.commandPreview}
                  </code>
                  <p className="break-keep text-meta text-ink-muted">
                    {formatMessage("settings.claudeAssist.itemCommandNote", {
                      placeholder: PREVIEW_PLACEHOLDER,
                    })}
                  </p>
                </div>

                {/* 3. 읽기 전용 범위와 제한 및 만료 */}
                <div className="flex min-w-0 flex-col gap-1" data-testid="claude-assist-item-scope">
                  <span className="text-meta font-semibold text-ink">
                    {formatMessage("settings.claudeAssist.itemScopeLabel")}
                  </span>
                  <p className="break-keep text-body text-ink-muted">
                    {formatMessage("settings.claudeAssist.itemScopeValue", {
                      days: String(DEV_EXPIRY_DEFAULT_DAYS),
                    })}
                  </p>
                </div>

                {/* 4. 저장 위치와 같은 계정의 접근 가능성 */}
                <div
                  className="flex min-w-0 flex-col gap-1"
                  data-testid="claude-assist-item-storage"
                >
                  <span className="text-meta font-semibold text-ink">
                    {formatMessage("settings.claudeAssist.itemStorageLabel")}
                  </span>
                  <p className="break-keep text-body text-ink-muted">
                    {formatMessage("settings.claudeAssist.itemStorageValue")}
                  </p>
                </div>

                {/* 5. 끊는 법 */}
                <div
                  className="flex min-w-0 flex-col gap-1"
                  data-testid="claude-assist-item-revoke"
                >
                  <span className="text-meta font-semibold text-ink">
                    {formatMessage("settings.claudeAssist.itemRevokeLabel")}
                  </span>
                  <p className="break-keep text-body text-ink-muted">
                    {formatMessage("settings.claudeAssist.itemRevokeValue")}
                  </p>
                </div>

                {/* 6. 비밀번호 재확인 */}
                <div data-testid="claude-assist-item-password">
                  <Field
                    htmlFor={PASSWORD_FIELD_ID}
                    label={formatMessage("settings.claudeAssist.itemPasswordLabel")}
                    error={
                      passwordError === null
                        ? undefined
                        : formatMessage(passwordError.key, passwordError.values as never)
                    }
                  >
                    <SecretInput
                      ref={passwordRef}
                      id={PASSWORD_FIELD_ID}
                      value={password}
                      autoComplete="current-password"
                      onChange={(event) => {
                        setPassword(event.target.value);
                        if (passwordError !== null) setPasswordError(null);
                      }}
                      data-testid="claude-assist-password-input"
                    />
                  </Field>
                </div>

                {dialogError !== null && (
                  <InlineBanner
                    message={formatMessage(dialogError.key, dialogError.values as never)}
                    className="px-0"
                    separator={false}
                    testId="claude-assist-dialog-error"
                  />
                )}

                {/* 7. 연결과 취소 두 단추 */}
                <div
                  className="flex min-w-0 flex-wrap justify-end gap-2 pt-2"
                  data-testid="claude-assist-item-actions"
                >
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={handleCancel}
                    disabled={submitting}
                    data-testid="claude-assist-cancel"
                  >
                    {formatMessage("settings.claudeAssist.cancelAction")}
                  </Button>
                  <Button
                    type="submit"
                    aria-busy={submitting}
                    disabled={offline || submitting}
                    data-testid="claude-assist-confirm"
                  >
                    {submitting
                      ? formatMessage("settings.claudeAssist.connecting")
                      : formatMessage("settings.claudeAssist.connectAction")}
                  </Button>
                </div>
              </form>
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
    </SettingsSection>
  );
}
