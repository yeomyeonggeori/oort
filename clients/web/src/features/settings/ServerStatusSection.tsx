// =============================================================================
// 서버 상태 · 구성 요소 지표 · 시스템 경보 주소 화면 (ADR-0234 D1~D4 · Q5 · S12 · #7472).
//
// - 설치 운영자 세션이 승인된 경우에만 상태 조회와 경보 주소 설정을 연다.
//   공간 관리자 · 일반 멤버는 상세 상태 요청(`GET /v1/status`) 0건, 주소 변경 0건이다.
// - 운영자 상태 토큰(`X-Oort-Status-Token`)은 상세 상태 읽기에만 쓰며,
//   경보 주소 변경 · 삭제 · 시험 발송에는 절대 쓰지 않는다(설치 운영자 세션 전용).
// - 토큰과 비밀 경보 주소 원문은 localStorage · URL · queryKey · 로그 · 에러 문구에 남기지 않는다.
// =============================================================================

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Button } from "@/design/ui/button";
import { StatusChip, type StatusChipTone } from "@/design/ui/status-chip";
import { originOfBase } from "@momo/core/lib/accountSet";
import { ApiError } from "@momo/core/lib/api";
import { currentPin } from "@momo/core/lib/requestBinding";
import {
  ALERT_DELIVERY_FORMATS,
  INSTALLATION_COMPONENT_KEYS,
  buildInstallationStatusUrl,
  classifyAlertWriteFailure,
  classifyStatusReadFailure,
  deleteInstallationAlertConfig,
  saveInstallationAlertConfig,
  sendTestInstallationAlert,
  validateAlertTargetUrl,
  type AlertDeliveryFormat,
  type AlertUrlValidationError,
  type ComponentStatus,
  type DetailedInstallationStatus,
  type InstallationComponentKey,
  type OverallStatus,
  type StatusErrorCode,
  type WorkerComponentKey,
  type WorkerComponentStatus,
} from "@momo/core/features/settings/installationStatus";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { SecretInput } from "./SecretInput";
import {
  ChoiceRadios,
  ConfirmButton,
  CopyButton,
  Field,
  KeyValueRows,
  OperatorNotice,
  SectionShell,
  Subsection,
} from "./SettingsFields";
import {
  INSTALLATION_ALERT_CONFIG_QUERY_KEY,
  installationStatusQuery,
  useInstallationOperatorGate,
} from "./installationStatusScope";

interface ServerStatusSectionProps {
  offline: boolean;
}

const OVERALL_TONE: Record<OverallStatus, StatusChipTone> = {
  ok: "ok",
  degraded: "warn",
  down: "danger",
};

const OVERALL_KEY: Record<OverallStatus, PlainMessageKey> = {
  ok: "serverStatus.overall.ok",
  degraded: "serverStatus.overall.degraded",
  down: "serverStatus.overall.down",
};

const COMPONENT_TONE: Record<ComponentStatus, StatusChipTone> = {
  ok: "ok",
  degraded: "warn",
  down: "danger",
  inactive: "neutral",
};

const COMPONENT_STATUS_KEY: Record<ComponentStatus, PlainMessageKey> = {
  ok: "serverStatus.componentStatus.ok",
  degraded: "serverStatus.componentStatus.degraded",
  down: "serverStatus.componentStatus.down",
  inactive: "serverStatus.componentStatus.inactive",
};

const COMPONENT_NAME_KEY: Record<InstallationComponentKey, PlainMessageKey> = {
  database: "serverStatus.componentName.database",
  relay: "serverStatus.componentName.relay",
  "webhook-sender": "serverStatus.componentName.webhookSender",
  notifier: "serverStatus.componentName.notifier",
  "agent-worker": "serverStatus.componentName.agentWorker",
  scheduler: "serverStatus.componentName.scheduler",
  storage: "serverStatus.componentName.storage",
};

const ERROR_CODE_KEY: Record<StatusErrorCode, PlainMessageKey> = {
  db_error: "serverStatus.errorCode.dbError",
  upstream_error: "serverStatus.errorCode.upstreamError",
  publish_failed: "serverStatus.errorCode.publishFailed",
  delivery_failed: "serverStatus.errorCode.deliveryFailed",
  push_failed: "serverStatus.errorCode.pushFailed",
  job_failed: "serverStatus.errorCode.jobFailed",
  queue_lagging: "serverStatus.errorCode.queueLagging",
  heartbeat_stale: "serverStatus.errorCode.heartbeatStale",
  heartbeat_missing: "serverStatus.errorCode.heartbeatMissing",
  drain_stalled: "serverStatus.errorCode.drainStalled",
  scheduler_blocked: "serverStatus.errorCode.schedulerBlocked",
  storage_unavailable: "serverStatus.errorCode.storageUnavailable",
};

const VALIDATION_KEY: Record<AlertUrlValidationError, PlainMessageKey> = {
  empty: "serverStatus.alertValidation.empty",
  invalid_url: "serverStatus.alertValidation.invalidUrl",
  https_required: "serverStatus.alertValidation.httpsRequired",
  credentials_forbidden: "serverStatus.alertValidation.credentialsForbidden",
  private_host_forbidden: "serverStatus.alertValidation.privateHostForbidden",
};

function formatCheckedAt(iso: string | null, localeTag: string, fallback: string): string {
  if (!iso) return fallback;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return fallback;
  try {
    return new Intl.DateTimeFormat(localeTag, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(parsed);
  } catch {
    return iso;
  }
}

function formatDuration(
  formatMessage: ReturnType<typeof useFormatMessage>,
  seconds: number,
  asAgo: boolean
): string {
  if (seconds < 60) {
    return formatMessage(
      asAgo ? "serverStatus.duration.agoSeconds" : "serverStatus.duration.seconds",
      { count: seconds }
    );
  }
  if (seconds < 3600) {
    return formatMessage(
      asAgo ? "serverStatus.duration.agoMinutes" : "serverStatus.duration.minutes",
      { count: Math.floor(seconds / 60) }
    );
  }
  return formatMessage(
    asAgo ? "serverStatus.duration.agoHours" : "serverStatus.duration.hours",
    { count: Math.floor(seconds / 3600) }
  );
}

function errorReasonText(
  formatMessage: ReturnType<typeof useFormatMessage>,
  code: StatusErrorCode | null,
  unknownCode: boolean
): string | null {
  if (code) return formatMessage(ERROR_CODE_KEY[code]);
  if (unknownCode) return formatMessage("serverStatus.errorCode.unknown");
  return null;
}

function isWorkerKey(key: InstallationComponentKey): key is WorkerComponentKey {
  return key !== "database" && key !== "storage";
}

function ComponentCard({
  componentKey,
  detailed,
}: {
  componentKey: InstallationComponentKey;
  detailed: DetailedInstallationStatus;
}) {
  const formatMessage = useFormatMessage();
  const easyName = formatMessage(COMPONENT_NAME_KEY[componentKey]);

  let status: ComponentStatus;
  let reason: string | null = null;
  const rows: Array<{ key: string; label: string; value: string; mono?: boolean }> = [];

  if (componentKey === "database") {
    const db = detailed.components.database;
    status = db.status;
    reason = errorReasonText(formatMessage, db.lastErrorCode, db.unknownErrorCode);
    if (db.migrationsApplied !== null) {
      rows.push({
        key: "migrations",
        label: formatMessage("serverStatus.metric.migrations"),
        value: formatMessage("serverStatus.metric.count", { count: db.migrationsApplied }),
        mono: true,
      });
    }
  } else if (componentKey === "storage") {
    const storage = detailed.components.storage;
    status = storage.status;
    reason = errorReasonText(formatMessage, storage.lastErrorCode, storage.unknownErrorCode);
    rows.push({
      key: "backend",
      label: formatMessage("serverStatus.metric.backend"),
      value: storage.backend ?? formatMessage("serverStatus.metric.none"),
      mono: true,
    });
  } else if (isWorkerKey(componentKey)) {
    const worker: WorkerComponentStatus = detailed.components[componentKey];
    status = worker.status;
    reason = errorReasonText(formatMessage, worker.lastErrorCode, worker.unknownErrorCode);
    rows.push(
      {
        key: "pending",
        label: formatMessage("serverStatus.metric.pending"),
        value: formatMessage("serverStatus.metric.count", { count: worker.pending }),
        mono: true,
      },
      {
        key: "oldest",
        label: formatMessage("serverStatus.metric.oldestPending"),
        value: formatDuration(formatMessage, worker.oldestPendingSeconds, false),
        mono: true,
      },
      {
        key: "failures",
        label: formatMessage("serverStatus.metric.recentFailures"),
        value: formatMessage("serverStatus.metric.count", { count: worker.recentFailures }),
        mono: true,
      },
      {
        key: "lastSeen",
        label: formatMessage("serverStatus.metric.lastSeen"),
        value:
          worker.lastSeenSeconds !== null
            ? formatDuration(formatMessage, worker.lastSeenSeconds, true)
            : formatMessage("serverStatus.metric.noHeartbeat"),
        mono: true,
      }
    );
  } else {
    status = "inactive";
  }

  if (reason) {
    rows.push({
      key: "reason",
      label: formatMessage("serverStatus.metric.reason"),
      value: reason,
    });
  }

  return (
    <li
      className="flex min-w-0 flex-col gap-2 rounded-md border border-line bg-surface p-3"
      data-testid={`server-status-component-${componentKey}`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
          <h4 className="break-keep text-body font-semibold text-ink">{easyName}</h4>
          <span
            className="font-mono text-meta text-ink-muted"
            data-testid={`server-status-component-en-${componentKey}`}
          >
            {componentKey}
          </span>
        </div>
        <StatusChip
          tone={COMPONENT_TONE[status]}
          testId={`server-status-component-chip-${componentKey}`}
        >
          {formatMessage(COMPONENT_STATUS_KEY[status])}
        </StatusChip>
      </div>
      <KeyValueRows rows={rows} />
    </li>
  );
}

export function ServerStatusSection({ offline }: ServerStatusSectionProps) {
  const formatMessage = useFormatMessage();
  const localeService = useLocaleService();
  const locale = localeService.context.formatLocale;
  const queryClient = useQueryClient();

  const tokenInputId = useId();
  const alertUrlInputId = useId();
  const saveMutationKey = useMemo(
    () => ["server-status-alert", "save", alertUrlInputId] as const,
    [alertUrlInputId]
  );

  // Keep status token, its bound origin, and the pending alert URL in refs so
  // secrets never enter React Query keys, mutation variables, localStorage, or URLs.
  const tokenRef = useRef("");
  const tokenOriginRef = useRef<string | null>(null);
  const pendingAlertUrlRef = useRef("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [hasAppliedToken, setHasAppliedToken] = useState(false);
  const [statusRevision, setStatusRevision] = useState(0);

  // Alert destination form state
  const [alertFormat, setAlertFormat] = useState<AlertDeliveryFormat>("oort");
  const [alertUrl, setAlertUrl] = useState("");
  const [alertValidationError, setAlertValidationError] = useState<AlertUrlValidationError | null>(
    null
  );
  const [alertFeedback, setAlertFeedback] = useState<{
    tone: "ok" | "error";
    text: string;
  } | null>(null);

  const syncedFormatRef = useRef(false);

  const clearSecrets = useCallback(() => {
    tokenRef.current = "";
    tokenOriginRef.current = null;
    pendingAlertUrlRef.current = "";
    setTokenDraft("");
    setHasAppliedToken(false);
    setAlertUrl("");
    setAlertValidationError(null);
    setAlertFeedback(null);
    syncedFormatRef.current = false;
    queryClient.removeQueries({ queryKey: ["settings", "installation-status"] });
    const cache = queryClient.getMutationCache();
    for (const mutation of cache.findAll({ mutationKey: saveMutationKey, exact: true })) {
      cache.remove(mutation);
    }
  }, [queryClient, saveMutationKey]);

  const gate = useInstallationOperatorGate(true, { onDenied: clearSecrets });
  const isApprovedOperator = gate.state === "allowed";

  useEffect(() => {
    if (gate.state === "denied" || gate.state === "unavailable") {
      clearSecrets();
    }
  }, [gate.state, clearSecrets]);

  // Clear in-memory secrets and pending mutation entries on unmount.
  useEffect(() => {
    return () => {
      tokenRef.current = "";
      tokenOriginRef.current = null;
      pendingAlertUrlRef.current = "";
      const cache = queryClient.getMutationCache();
      for (const mutation of cache.findAll({ mutationKey: saveMutationKey, exact: true })) {
        cache.remove(mutation);
      }
    };
  }, [queryClient, saveMutationKey]);

  const statusQuery = useGuardedCachedQuery(
    installationStatusQuery(
      isApprovedOperator,
      hasAppliedToken,
      statusRevision,
      () => tokenRef.current,
      () => tokenOriginRef.current
    )
  );

  useEffect(() => {
    if (gate.state === "allowed" && gate.config.format && !syncedFormatRef.current) {
      syncedFormatRef.current = true;
      setAlertFormat(gate.config.format);
    }
  }, [gate]);

  const handleOperatorAuthDenial = (err: unknown): boolean => {
    if (
      err instanceof ApiError &&
      (err.status === 401 || err.status === 403) &&
      err.code !== "status_token_read_only"
    ) {
      clearSecrets();
      queryClient
        .getQueryCache()
        .find({ queryKey: INSTALLATION_ALERT_CONFIG_QUERY_KEY })
        ?.setState({ data: undefined, dataUpdatedAt: 0, isInvalidated: true });
      gate.deny(err, err.status);
      return true;
    }
    return false;
  };

  const saveMutation = useMutation({
    mutationKey: saveMutationKey,
    networkMode: "always",
    mutationFn: async (input: { format: AlertDeliveryFormat }) => {
      const url = pendingAlertUrlRef.current;
      pendingAlertUrlRef.current = "";
      return saveInstallationAlertConfig(
        { format: input.format, url },
        {
          hasOperatorSession: isApprovedOperator,
          usingStatusTokenOnly: false,
        }
      );
    },
    onSuccess: (updated) => {
      // Immediately clear raw webhook URL from memory after save.
      pendingAlertUrlRef.current = "";
      setAlertUrl("");
      setAlertValidationError(null);
      setAlertFeedback({
        tone: "ok",
        text: formatMessage("serverStatus.alert.saveSuccess"),
      });
      queryClient.setQueryData(INSTALLATION_ALERT_CONFIG_QUERY_KEY, updated);
    },
    onError: (err) => {
      pendingAlertUrlRef.current = "";
      if (handleOperatorAuthDenial(err)) return;
      const kind = classifyAlertWriteFailure(err);
      const msgKey: PlainMessageKey =
        kind === "status_token_read_only"
          ? "serverStatus.alertWriteError.statusTokenReadOnly"
          : kind === "forbidden"
            ? "serverStatus.alertWriteError.forbidden"
            : kind === "invalid_url"
              ? "serverStatus.alertWriteError.invalidUrl"
              : kind === "network"
                ? "serverStatus.alertWriteError.network"
                : "serverStatus.alertWriteError.unavailable";
      setAlertFeedback({ tone: "error", text: formatMessage(msgKey) });
    },
  });

  const deleteMutation = useMutation({
    networkMode: "always",
    mutationFn: async () =>
      deleteInstallationAlertConfig({
        hasOperatorSession: isApprovedOperator,
        usingStatusTokenOnly: false,
      }),
    onSuccess: () => {
      pendingAlertUrlRef.current = "";
      setAlertUrl("");
      setAlertValidationError(null);
      setAlertFeedback({
        tone: "ok",
        text: formatMessage("serverStatus.alert.removeSuccess"),
      });
      void queryClient.invalidateQueries({ queryKey: INSTALLATION_ALERT_CONFIG_QUERY_KEY });
    },
    onError: (err) => {
      if (handleOperatorAuthDenial(err)) return;
      const kind = classifyAlertWriteFailure(err);
      const msgKey: PlainMessageKey =
        kind === "forbidden"
          ? "serverStatus.alertWriteError.forbidden"
          : kind === "network"
            ? "serverStatus.alertWriteError.network"
            : "serverStatus.alertWriteError.unavailable";
      setAlertFeedback({ tone: "error", text: formatMessage(msgKey) });
    },
  });

  const testMutation = useMutation({
    networkMode: "always",
    mutationFn: async () =>
      sendTestInstallationAlert({
        hasOperatorSession: isApprovedOperator,
        usingStatusTokenOnly: false,
      }),
    onSuccess: (res) => {
      setAlertFeedback({
        tone: res.sent ? "ok" : "error",
        text: formatMessage(
          res.sent ? "serverStatus.alert.testSuccess" : "serverStatus.alert.testFailed"
        ),
      });
    },
    onError: (err) => {
      if (handleOperatorAuthDenial(err)) return;
      setAlertFeedback({
        tone: "error",
        text: formatMessage("serverStatus.alert.testFailed"),
      });
    },
  });

  const title = formatMessage("serverStatus.entry.title");
  const lead = formatMessage("serverStatus.entry.detailLead");

  if (gate.state === "loading") {
    return (
      <SectionShell title={title} lines={[lead]}>
        <p className="text-body text-ink-muted" data-testid="server-status-checking">
          {formatMessage("serverStatus.permission.checking")}
        </p>
      </SectionShell>
    );
  }

  if (gate.state === "unavailable") {
    return (
      <SectionShell title={title} lines={[lead]}>
        <p className="break-keep text-body text-ink-muted" data-testid="server-status-unavailable">
          {formatMessage("serverStatus.permission.unavailable")}
        </p>
      </SectionShell>
    );
  }

  if (gate.state !== "allowed") {
    return (
      <SectionShell title={title} lines={[lead]}>
        <div data-testid="server-status-denied">
          <OperatorNotice
            who={formatMessage("serverStatus.permission.deniedHeadline")}
            contact={formatMessage("serverStatus.permission.deniedDetail")}
          />
        </div>
      </SectionShell>
    );
  }

  const statusUrl = buildInstallationStatusUrl();
  const approvedOrigin = originOfBase(statusUrl) ?? currentPin().origin;
  const snapshot = statusQuery.data;
  const readFailed = statusQuery.isError;
  const readFailureKind = readFailed ? classifyStatusReadFailure(statusQuery.error) : null;

  const readErrorMessageKey: PlainMessageKey | null =
    readFailureKind === "invalid_token"
      ? "serverStatus.readError.invalidToken"
      : readFailureKind === "rate_limited"
        ? "serverStatus.readError.rateLimited"
        : readFailureKind === "disabled"
          ? "serverStatus.readError.disabled"
          : readFailureKind === "network"
            ? "serverStatus.readError.network"
            : readFailureKind === "unavailable"
              ? "serverStatus.readError.unavailable"
              : null;

  const overallTone: StatusChipTone = readFailed
    ? "danger"
    : snapshot
      ? OVERALL_TONE[snapshot.status]
      : "neutral";

  const overallLabel = readFailed
    ? formatMessage("serverStatus.overall.readFailed")
    : snapshot
      ? formatMessage(OVERALL_KEY[snapshot.status])
      : formatMessage("serverStatus.endpoint.loading");

  const checkedAtDisplay =
    !readFailed && snapshot
      ? formatCheckedAt(
          snapshot.checkedAt,
          locale,
          formatMessage("serverStatus.endpoint.notChecked")
        )
      : formatMessage("serverStatus.endpoint.notChecked");

  const handleApplyToken = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = tokenDraft.trim();
    if (!trimmed) return;
    tokenRef.current = trimmed;
    tokenOriginRef.current = approvedOrigin;
    setTokenDraft("");
    setHasAppliedToken(true);
    setStatusRevision((n) => n + 1);
  };

  const handleClearToken = () => {
    tokenRef.current = "";
    tokenOriginRef.current = null;
    setTokenDraft("");
    setHasAppliedToken(false);
    setStatusRevision((n) => n + 1);
  };

  const handleRefreshStatus = () => {
    setStatusRevision((n) => n + 1);
  };

  const handleSaveAlert = (event: FormEvent) => {
    event.preventDefault();
    setAlertFeedback(null);
    const check = validateAlertTargetUrl(alertUrl);
    if (!check.ok) {
      setAlertValidationError(check.error);
      return;
    }
    setAlertValidationError(null);
    pendingAlertUrlRef.current = check.normalizedUrl;
    saveMutation.mutate({ format: alertFormat });
  };

  const alertBusy = saveMutation.isPending || deleteMutation.isPending || testMutation.isPending;

  const formatChoices = ALERT_DELIVERY_FORMATS.map((fmt) => ({
    id: fmt,
    label: formatMessage(
      fmt === "oort"
        ? "serverStatus.alertFormat.oort"
        : fmt === "slack"
          ? "serverStatus.alertFormat.slack"
          : "serverStatus.alertFormat.discord"
    ),
    detail: formatMessage(
      fmt === "oort"
        ? "serverStatus.alertFormat.oortDesc"
        : fmt === "slack"
          ? "serverStatus.alertFormat.slackDesc"
          : "serverStatus.alertFormat.discordDesc"
    ),
  }));

  const currentAlertRows: Array<{ key: string; label: string; value: string; mono?: boolean }> = [
    {
      key: "configured",
      label: formatMessage("serverStatus.alert.currentLabel"),
      value: formatMessage(
        gate.config.configured
          ? "serverStatus.alert.configured"
          : "serverStatus.alert.notConfigured"
      ),
    },
  ];
  if (gate.config.configured && gate.config.maskedTarget) {
    currentAlertRows.push({
      key: "target",
      label: formatMessage("serverStatus.alert.targetLabel"),
      value: gate.config.maskedTarget,
      mono: true,
    });
  }
  if (gate.config.configured && gate.config.updatedAt) {
    currentAlertRows.push({
      key: "updatedAt",
      label: formatMessage("serverStatus.alert.updatedAtLabel"),
      value: formatCheckedAt(
        gate.config.updatedAt,
        locale,
        formatMessage("serverStatus.endpoint.notChecked")
      ),
    });
  }

  return (
    <SectionShell title={title} lines={[lead]} wide>
      <div className="flex min-w-0 flex-col gap-6" data-testid="server-status-section">
        {/* 1. 상태 주소 · 전체 상태 · 마지막 확인 시각 */}
        <Subsection
          title={formatMessage("serverStatus.endpoint.heading")}
          lines={[formatMessage("serverStatus.endpoint.description")]}
        >
          <div className="flex min-w-0 flex-col gap-3 rounded-md border border-line bg-surface-muted p-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <StatusChip tone={overallTone} testId="server-status-overall-chip">
                  {overallLabel}
                </StatusChip>
                <span
                  className="text-meta text-ink-muted"
                  data-testid="server-status-last-checked"
                >
                  {formatMessage("serverStatus.endpoint.lastCheckedLabel")}: {checkedAtDisplay}
                </span>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="tap-target shrink-0"
                disabled={offline || statusQuery.isFetching}
                onClick={handleRefreshStatus}
                data-testid="server-status-refresh"
              >
                <RefreshCw
                  aria-hidden="true"
                  className={statusQuery.isFetching ? "size-3.5 animate-spin" : "size-3.5"}
                />
                {statusQuery.isFetching
                  ? formatMessage("serverStatus.endpoint.refreshing")
                  : formatMessage("serverStatus.endpoint.refresh")}
              </Button>
            </div>

            <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-line bg-surface px-3 py-2">
              <code
                className="min-w-0 flex-1 break-all font-mono text-meta text-ink"
                data-testid="server-status-endpoint-url"
              >
                {statusUrl}
              </code>
              <CopyButton
                value={statusUrl}
                label={formatMessage("serverStatus.endpoint.copyLabel")}
                subject={formatMessage("serverStatus.endpoint.urlLabel")}
                testId="server-status-copy-url"
              />
            </div>

            {!readFailed && snapshot?.kind === "detailed" && snapshot.version && (
              <p className="text-meta text-ink-muted" data-testid="server-status-version">
                {formatMessage("serverStatus.endpoint.versionLabel")}:{" "}
                <span className="font-mono text-ink">{snapshot.version}</span>
              </p>
            )}

            {readFailed && readErrorMessageKey && (
              <div
                role="alert"
                className="rounded-md bg-danger-soft px-3 py-2 text-meta text-danger"
                data-testid="server-status-read-error"
              >
                {formatMessage(readErrorMessageKey)}
              </div>
            )}
          </div>
        </Subsection>

        {/* 2. 상세 상태 읽기 토큰 (읽기 전용) */}
        <Subsection
          title={formatMessage("serverStatus.token.heading")}
          lines={[formatMessage("serverStatus.token.description")]}
        >
          <form
            onSubmit={handleApplyToken}
            className="flex min-w-0 flex-col gap-3"
            data-testid="server-status-token-form"
          >
            <Field htmlFor={tokenInputId} label={formatMessage("serverStatus.token.label")}>
              <SecretInput
                id={tokenInputId}
                value={tokenDraft}
                onChange={(e) => setTokenDraft(e.target.value)}
                placeholder={formatMessage("serverStatus.token.placeholder")}
                autoComplete="off"
                spellCheck={false}
                disabled={offline}
                revealTestId="server-status-token-reveal"
                data-testid="server-status-token-input"
              />
            </Field>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                className="tap-target"
                disabled={offline || tokenDraft.trim().length === 0 || statusQuery.isFetching}
                data-testid="server-status-token-apply"
              >
                {formatMessage("serverStatus.token.apply")}
              </Button>
              {(hasAppliedToken || tokenDraft.length > 0) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="tap-target"
                  disabled={offline || statusQuery.isFetching}
                  onClick={handleClearToken}
                  data-testid="server-status-token-clear"
                >
                  {formatMessage("serverStatus.token.clear")}
                </Button>
              )}
            </div>
          </form>
        </Subsection>

        {/* 3. 구성 요소 상태 */}
        <Subsection
          title={formatMessage("serverStatus.components.heading")}
          lines={[formatMessage("serverStatus.components.description")]}
        >
          {!readFailed && snapshot?.kind === "detailed" ? (
            <ul
              className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2"
              data-testid="server-status-components"
            >
              {INSTALLATION_COMPONENT_KEYS.map((key) => (
                <ComponentCard key={key} componentKey={key} detailed={snapshot} />
              ))}
            </ul>
          ) : (
            <p
              className="break-keep rounded-md border border-line bg-surface-muted px-3 py-2.5 text-meta text-ink-muted"
              data-testid="server-status-components-prompt"
            >
              {formatMessage("serverStatus.token.prompt")}
            </p>
          )}
        </Subsection>

        {/* 4. 시스템 경보 주소 (설치 운영자 로그인 세션 전용) */}
        <Subsection
          title={formatMessage("serverStatus.alert.heading")}
          lines={[formatMessage("serverStatus.alert.description")]}
        >
          <div className="flex min-w-0 flex-col gap-4">
            <div
              role="note"
              className="flex min-w-0 items-start gap-2 rounded-md bg-warn-soft px-3 py-2.5 text-meta text-warn"
              data-testid="server-status-sender-warning"
            >
              <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <p className="min-w-0 break-keep">
                {formatMessage("serverStatus.alert.senderWarning")}
              </p>
            </div>

            <div className="rounded-md border border-line bg-surface-muted px-3 py-2">
              <KeyValueRows rows={currentAlertRows} />
            </div>

            <form
              onSubmit={handleSaveAlert}
              className="flex min-w-0 flex-col gap-3"
              data-testid="server-status-alert-form"
            >
              <ChoiceRadios
                name="installation-alert-format"
                legend={formatMessage("serverStatus.alert.formatLegend")}
                choices={formatChoices}
                value={alertFormat}
                onChange={(next) => {
                  if (next === "oort" || next === "slack" || next === "discord") {
                    setAlertFormat(next);
                  }
                }}
                disabled={offline}
                busy={alertBusy}
                testId="server-status-alert-format"
              />

              <Field
                htmlFor={alertUrlInputId}
                label={formatMessage("serverStatus.alert.urlLabel")}
                hint={formatMessage("serverStatus.alert.urlHint")}
                error={
                  alertValidationError ? formatMessage(VALIDATION_KEY[alertValidationError]) : null
                }
              >
                <SecretInput
                  id={alertUrlInputId}
                  value={alertUrl}
                  onChange={(e) => {
                    setAlertUrl(e.target.value);
                    if (alertValidationError) setAlertValidationError(null);
                  }}
                  placeholder={formatMessage("serverStatus.alert.urlPlaceholder")}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={offline || alertBusy}
                  revealTestId="server-status-alert-url-reveal"
                  data-testid="server-status-alert-url-input"
                />
              </Field>

              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  size="sm"
                  className="tap-target"
                  disabled={offline || alertBusy}
                  data-testid="server-status-alert-save"
                >
                  {saveMutation.isPending
                    ? formatMessage("serverStatus.alert.saving")
                    : formatMessage("serverStatus.alert.save")}
                </Button>

                {gate.config.configured && (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="tap-target"
                      disabled={offline || alertBusy}
                      onClick={() => {
                        setAlertFeedback(null);
                        testMutation.mutate();
                      }}
                      data-testid="server-status-alert-test"
                    >
                      {testMutation.isPending
                        ? formatMessage("serverStatus.alert.testing")
                        : formatMessage("serverStatus.alert.test")}
                    </Button>

                    <ConfirmButton
                      label={formatMessage("serverStatus.alert.remove")}
                      ariaLabel={formatMessage("serverStatus.alert.remove")}
                      question={formatMessage("serverStatus.alert.removeQuestion")}
                      confirmLabel={formatMessage("serverStatus.alert.removeConfirm")}
                      busy={deleteMutation.isPending}
                      busyLabel={formatMessage("serverStatus.alert.removing")}
                      disabled={offline || alertBusy}
                      onConfirm={() => {
                        setAlertFeedback(null);
                        deleteMutation.mutate();
                      }}
                      testId="server-status-alert-remove"
                    />
                  </>
                )}
              </div>

              {alertFeedback && (
                <div
                  role={alertFeedback.tone === "error" ? "alert" : "status"}
                  className={
                    alertFeedback.tone === "error"
                      ? "rounded-md bg-danger-soft px-3 py-2 text-meta text-danger"
                      : "rounded-md bg-ok-soft px-3 py-2 text-meta text-ok"
                  }
                  data-testid={
                    alertFeedback.tone === "error"
                      ? "server-status-alert-error"
                      : "server-status-alert-success"
                  }
                >
                  {alertFeedback.text}
                </div>
              )}
            </form>
          </div>
        </Subsection>
      </div>
    </SectionShell>
  );
}
