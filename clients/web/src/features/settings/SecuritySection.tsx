import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  HelpCircle,
  ShieldAlert,
} from "lucide-react";
import { ApiError } from "@momo/core/lib/api";
import type { PlainMessageKey } from "@momo/core/i18n";
import {
  personalKeyErrorKey,
  personalKeyRevokeBody,
  personalKeyRevokeTitle,
  revokePersonalKey,
} from "@momo/core/features/ai/personalKeys";
import {
  canRevokePersonalAssignedKey,
  canRevokeTeamAssignedKey,
  evaluateSecurityAudit,
  fetchVaultStatus,
  isVaultStatusForbidden,
  isVaultStatusUnavailable,
  vaultStatusQueryKey,
  type AdminAuditItemId,
  type AuditSignal,
  type PersonalAuditItemId,
  type SecurityAuditContext,
  type SecurityAuditItem,
  type VaultStatusSnapshot,
} from "@momo/core/features/settings/vaultStatus";
import { Button } from "@/design/ui/button";
import { StatusChip, type StatusChipTone } from "@/design/ui/status-chip";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { PersonalKeyRevokeDialog } from "@/features/aiHub/PersonalKeyRevokeDialog";
import { personalKeysQueryPrefix } from "@/features/aiHub/personalKeysShared";
import { formatMoment } from "@/features/settings/oauthGrant";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";

// =============================================================================
// 설정 › 보안 (ADR-0228 D4~D5 · ADR-0229 R35 · R42 · R46 · 시안 12 L5 · L6, #7475).
//
// ① 내 금고(L5): 본인 별칭 · 마지막 사용 시각(발급일 대체 금지) · 마지막 확인 시각 ·
//    본인 활성 배정 키의 기존 회수 길(`revokePersonalKey`).
// ② 팀 금고(L5, 공간 주인·관리자만): 서버 설정 팀 키 출처 · 배정된 개인 키(남의 별칭
//    0건, 권한 있는 팀 활성 키의 기존 회수 길) · 개인 연결 있음 표시(유무/공간 중지까지만).
// ③ 보안 점검(L6, 완전 읽기 전용 — 쓰기 요청 0회): 관리자 7종 + 개인 5종.
//    세 신호(정상 · 확인 필요 · 조치 필요)에 모두 글자를 붙이고, 근거가 없으면
//    「확인할 자료 없음」으로 보여 준다. 비공개 에이전트 줄과 수는 0개다.
// =============================================================================

const SIGNAL_META: Record<
  AuditSignal,
  { tone: StatusChipTone; labelKey: PlainMessageKey }
> = {
  ok: { tone: "ok", labelKey: "settings.security.signalOk" },
  warn: { tone: "warn", labelKey: "settings.security.signalWarn" },
  danger: { tone: "danger", labelKey: "settings.security.signalDanger" },
  no_data: { tone: "neutral", labelKey: "settings.security.signalNoData" },
};

const ADMIN_ITEM_LABEL_KEYS: Record<AdminAuditItemId, PlainMessageKey> = {
  stale_credentials: "settings.security.adminStaleCredentials",
  broad_permissions: "settings.security.adminBroadPermissions",
  unowned_resources: "settings.security.adminUnownedResources",
  revocation_failures: "settings.security.adminRevocationFailures",
  two_factor_auth: "settings.security.adminTwoFactorAuth",
  key_generations: "settings.security.adminKeyGenerations",
  billing_owner: "settings.security.adminBillingOwner",
};

const PERSONAL_ITEM_LABEL_KEYS: Record<PersonalAuditItemId, PlainMessageKey> = {
  my_tools: "settings.security.personalMyTools",
  my_devices: "settings.security.personalMyDevices",
  my_entitlements: "settings.security.personalMyEntitlements",
  my_app_permissions: "settings.security.personalMyAppPermissions",
  recent_credential_use: "settings.security.personalRecentCredentialUse",
};

function signalIcon(signal: AuditSignal) {
  switch (signal) {
    case "ok":
      return <CheckCircle2 aria-hidden="true" />;
    case "warn":
      return <AlertTriangle aria-hidden="true" />;
    case "danger":
      return <ShieldAlert aria-hidden="true" />;
    case "no_data":
      return <HelpCircle aria-hidden="true" />;
  }
}

interface RevokeTarget {
  keyRef: string;
  holderName: string;
  endpointLabel: string;
}

export function SecuritySection({
  workspaceId,
  memberId,
  offline,
  auditContext,
}: {
  workspaceId: string;
  memberId: string;
  offline: boolean;
  /** Optional read-only audit context override (used by tests or future ledgers). */
  auditContext?: SecurityAuditContext;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const localeService = useLocaleService();
  const { formatMessage } = localeService;
  const formatLocale = localeService.context.formatLocale;

  const [revoking, setRevoking] = useState<RevokeTarget | null>(null);
  const revokeOpener = useRef<HTMLButtonElement | null>(null);

  const statusQuery = useGuardedCachedQuery({
    queryKey: vaultStatusQueryKey(workspaceId),
    queryFn: () => fetchVaultStatus(workspaceId),
    retry: false,
    freshOnly: true,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    onDenied: () => setRevoking(null),
  });
  const directory = useDirectory(workspaceId);
  const roster = useMemo(() => directory.data ?? [], [directory.data]);

  const nameOf = (id: string) => {
    const normalized = id.toLowerCase();
    const found = roster.find((member) => member.id.toLowerCase() === normalized);
    return found?.displayName ?? formatMessage("settings.security.holderUnknown");
  };

  const revokeMutation = useMutation({
    mutationFn: (keyRef: string) => revokePersonalKey(workspaceId, keyRef),
    onSuccess: () => {
      setRevoking(null);
      void client.invalidateQueries({ queryKey: vaultStatusQueryKey(workspaceId) });
      void client.invalidateQueries({ queryKey: personalKeysQueryPrefix(workspaceId) });
    },
    onError: (error) => {
      if (!(error instanceof ApiError)) {
        void client.invalidateQueries({ queryKey: vaultStatusQueryKey(workspaceId) });
      }
    },
  });

  const snapshot = statusQuery.data;

  const auditReport = useMemo(() => {
    if (!snapshot) return null;
    const mergedContext: SecurityAuditContext = {
      roster:
        auditContext?.roster ??
        (directory.isSuccess
          ? roster.map((member) => ({
              id: member.id,
              kind: member.kind,
              status: member.status,
            }))
          : undefined),
      broadPermissions: auditContext?.broadPermissions,
      revocationFailures: auditContext?.revocationFailures,
      twoFactorAuth: auditContext?.twoFactorAuth,
      myTools: auditContext?.myTools,
      myDevices: auditContext?.myDevices,
    };
    return evaluateSecurityAudit(snapshot, mergedContext);
  }, [snapshot, auditContext, directory.isSuccess, roster]);

  if (statusQuery.isPending) {
    return (
      <div className="flex min-w-0 flex-col gap-6" data-testid="security-page">
        <Skeleton ready={false} rows={4} className="py-3" />
      </div>
    );
  }

  if (statusQuery.isError) {
    if (isVaultStatusForbidden(statusQuery.error)) {
      return (
        <div className="flex min-w-0 flex-col gap-6" data-testid="security-page">
          <SettingsSection testId="security-forbidden">
            <SettingsRow
              plain
              role="status"
              label={formatMessage("settings.security.forbidden")}
            />
          </SettingsSection>
        </div>
      );
    }
    if (isVaultStatusUnavailable(statusQuery.error)) {
      return (
        <div className="flex min-w-0 flex-col gap-6" data-testid="security-page">
          <SettingsSection testId="security-unavailable">
            <SettingsRow
              plain
              role="status"
              label={formatMessage("settings.security.unavailable")}
            />
          </SettingsSection>
        </div>
      );
    }
    return (
      <div className="flex min-w-0 flex-col gap-6" data-testid="security-page">
        <InlineBanner
          message={formatMessage("settings.security.loadFailed")}
          actionLabel={formatMessage("settings.security.retry")}
          onAction={() => void statusQuery.refetch()}
          testId="security-load-error"
        />
      </div>
    );
  }

  if (!snapshot) return null;

  const fmtTime = (ms: number) => formatMoment(ms, formatLocale);
  const showTeamVault =
    snapshot.viewer.isWorkspaceAdmin && snapshot.workspace.status === "ok";

  const revokeTitleRef = revoking
    ? personalKeyRevokeTitle(revoking.holderName, revoking.endpointLabel)
    : null;
  const revokeBodyRef = revoking ? personalKeyRevokeBody(revoking.holderName) : null;

  return (
    <div className="flex min-w-0 flex-col gap-8" data-testid="security-page">
      <p className="px-4 text-meta text-ink-muted" data-testid="security-observed-at">
        {formatMessage("settings.security.lastChecked", {
          time: fmtTime(snapshot.observedAtMs),
        })}
      </p>

      {/* ① 내 금고 (L5) */}
      <PersonalVaultCard
        snapshot={snapshot}
        memberId={memberId}
        nameOf={nameOf}
        fmtTime={fmtTime}
        onRevoke={(target, opener) => {
          revokeOpener.current = opener;
          revokeMutation.reset();
          setRevoking(target);
        }}
      />

      {/* ② 팀 금고 (L5 — 공간 주인·관리자만) */}
      {showTeamVault && (
        <TeamVaultCard
          snapshot={snapshot}
          nameOf={nameOf}
          fmtTime={fmtTime}
          onOpenModelsKeys={() => navigate("/ai/team-keys")}
          onRevoke={(target, opener) => {
            revokeOpener.current = opener;
            revokeMutation.reset();
            setRevoking(target);
          }}
        />
      )}

      {/* ③ 보안 점검 (L6 — 완전 읽기 전용) */}
      {auditReport && (
        <SecurityAuditCard
          adminItems={auditReport.adminItems}
          personalItems={auditReport.personalItems}
          fmtTime={fmtTime}
          onNavigate={(path) => navigate(path)}
        />
      )}

      <PersonalKeyRevokeDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        opener={revokeOpener}
        title={
          revokeTitleRef
            ? formatMessage(revokeTitleRef.key, revokeTitleRef.values)
            : ""
        }
        body={
          revokeBodyRef
            ? formatMessage(revokeBodyRef.key, revokeBodyRef.values)
            : ""
        }
        busy={revokeMutation.isPending}
        offline={offline}
        error={
          revokeMutation.isError
            ? formatMessage(personalKeyErrorKey(revokeMutation.error, "revoke"))
            : null
        }
        onConfirm={() => {
          if (!revoking || revokeMutation.isPending || offline) return;
          revokeMutation.mutate(revoking.keyRef);
        }}
      />
    </div>
  );
}

function PersonalVaultCard({
  snapshot,
  memberId,
  nameOf,
  fmtTime,
  onRevoke,
}: {
  snapshot: VaultStatusSnapshot;
  memberId: string;
  nameOf: (id: string) => string;
  fmtTime: (ms: number) => string;
  onRevoke: (target: RevokeTarget, opener: HTMLButtonElement) => void;
}) {
  const { formatMessage } = useLocaleService();
  const { assignedKeys } = snapshot.personal;

  return (
    <SettingsSection
      title={formatMessage("settings.security.myVaultTitle")}
      description={formatMessage("settings.security.myVaultDescription")}
      testId="security-personal-vault"
    >
      {assignedKeys.meta.status === "no_data" ? (
        <SettingsRow
          plain
          label={formatMessage("settings.security.myVaultNoData")}
          testId="security-personal-vault-nodata"
        />
      ) : assignedKeys.items.length === 0 ? (
        <SettingsRow
          plain
          label={formatMessage("settings.security.myVaultEmpty")}
          testId="security-personal-vault-empty"
        />
      ) : (
        assignedKeys.items.map((item) => {
          const canRevoke = canRevokePersonalAssignedKey(item, snapshot);
          const aliasText = item.alias
            ? formatMessage("settings.security.aliasLabel", { alias: item.alias })
            : formatMessage("settings.security.noAlias");
          const lastUsedText =
            item.lastUsedAtMs !== null
              ? formatMessage("settings.security.lastUsed", {
                  time: fmtTime(item.lastUsedAtMs),
                })
              : formatMessage("settings.security.lastUsedNoData");
          const checkedText = formatMessage("settings.security.checkedAt", {
            time: fmtTime(item.checkedAtMs),
          });
          return (
            <SettingsRow
              key={item.keyRef}
              testId="security-personal-key-row"
              label={
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="break-keep [overflow-wrap:anywhere]">
                    {item.endpointLabel}
                  </span>
                  <StatusChip
                    tone={item.status === "active" ? "ok" : "neutral"}
                    testId="security-personal-key-status"
                  >
                    {formatMessage(
                      item.status === "active"
                        ? "settings.security.statusActive"
                        : "settings.security.statusRevoked"
                    )}
                  </StatusChip>
                </span>
              }
              description={
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span
                    className="break-keep [overflow-wrap:anywhere]"
                    data-testid="security-personal-key-alias"
                  >
                    {aliasText}
                  </span>
                  <span data-testid="security-personal-key-last-used">
                    {lastUsedText}
                  </span>
                  <span data-testid="security-personal-key-checked-at">
                    {checkedText}
                  </span>
                </span>
              }
            >
              {canRevoke ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-haspopup="dialog"
                  className="tap-target text-danger"
                  onClick={(event) =>
                    onRevoke(
                      {
                        keyRef: item.keyRef,
                        holderName: nameOf(memberId),
                        endpointLabel: item.endpointLabel,
                      },
                      event.currentTarget
                    )
                  }
                  data-testid="security-personal-key-revoke"
                >
                  {formatMessage("settings.security.revoke")}
                </Button>
              ) : null}
            </SettingsRow>
          );
        })
      )}
    </SettingsSection>
  );
}

function TeamVaultCard({
  snapshot,
  nameOf,
  fmtTime,
  onOpenModelsKeys,
  onRevoke,
}: {
  snapshot: VaultStatusSnapshot;
  nameOf: (id: string) => string;
  fmtTime: (ms: number) => string;
  onOpenModelsKeys: () => void;
  onRevoke: (target: RevokeTarget, opener: HTMLButtonElement) => void;
}) {
  const { formatMessage } = useLocaleService();
  const { visibleTeamKeys, legacyAssignedKeys, directPersonalPresence } =
    snapshot.workspace;

  const hasAnyTeamItems =
    visibleTeamKeys.items.length > 0 ||
    legacyAssignedKeys.items.length > 0 ||
    directPersonalPresence.items.length > 0;

  return (
    <SettingsSection
      title={formatMessage("settings.security.teamVaultTitle")}
      description={formatMessage("settings.security.teamVaultDescription")}
      action={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="tap-target"
          onClick={onOpenModelsKeys}
          data-testid="security-team-open-models-keys"
        >
          {formatMessage("settings.security.openModelsKeys")}
          <ArrowUpRight aria-hidden="true" />
        </Button>
      }
      testId="security-team-vault"
    >
      {!hasAnyTeamItems ? (
        <SettingsRow
          plain
          label={formatMessage("settings.security.teamVaultEmpty")}
          testId="security-team-vault-empty"
        />
      ) : (
        <>
          {visibleTeamKeys.items.map((key) => (
            <SettingsRow
              key={key.keyRef}
              testId="security-team-key-row"
              label={
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="break-keep [overflow-wrap:anywhere]">
                    {key.endpointLabel}
                  </span>
                  <StatusChip tone="neutral">
                    {formatMessage(
                      key.role === "primary"
                        ? "settings.security.teamKeyRolePrimary"
                        : "settings.security.teamKeyRoleBackup"
                    )}
                  </StatusChip>
                </span>
              }
              description={
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span>
                    {formatMessage(
                      key.origin === "server_config"
                        ? "settings.security.teamKeyOriginServer"
                        : "settings.security.teamKeyOriginWorkspace"
                    )}
                  </span>
                  {visibleTeamKeys.meta.checkedAtMs !== null ? (
                    <span>
                      {formatMessage("settings.security.checkedAt", {
                        time: fmtTime(visibleTeamKeys.meta.checkedAtMs),
                      })}
                    </span>
                  ) : null}
                </span>
              }
            />
          ))}

          {legacyAssignedKeys.items.map((key) => {
            const holderName = nameOf(key.ownerMemberId);
            const canRevoke = canRevokeTeamAssignedKey(key, snapshot);
            return (
              <SettingsRow
                key={key.keyRef}
                testId="security-team-assigned-row"
                label={
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="break-keep [overflow-wrap:anywhere]">
                      {holderName}
                    </span>
                    <StatusChip
                      tone={key.assignmentStatus === "active" ? "ok" : "neutral"}
                    >
                      {formatMessage(
                        key.assignmentStatus === "active"
                          ? "settings.security.statusActive"
                          : "settings.security.statusRevoked"
                      )}
                    </StatusChip>
                  </span>
                }
                description={
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span>
                      {formatMessage("settings.security.teamAssignedTitle")} ·{" "}
                      {key.endpointLabel}
                    </span>
                    {legacyAssignedKeys.meta.checkedAtMs !== null ? (
                      <span>
                        {formatMessage("settings.security.checkedAt", {
                          time: fmtTime(legacyAssignedKeys.meta.checkedAtMs),
                        })}
                      </span>
                    ) : null}
                  </span>
                }
              >
                {canRevoke ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-haspopup="dialog"
                    className="tap-target text-danger"
                    onClick={(event) =>
                      onRevoke(
                        {
                          keyRef: key.keyRef,
                          holderName,
                          endpointLabel: key.endpointLabel,
                        },
                        event.currentTarget
                      )
                    }
                    data-testid="security-team-assigned-revoke"
                  >
                    {formatMessage("settings.security.revoke")}
                  </Button>
                ) : null}
              </SettingsRow>
            );
          })}

          {directPersonalPresence.items.map((item) => (
            <SettingsRow
              key={item.ownerMemberId}
              testId="security-team-presence-row"
              label={
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="break-keep [overflow-wrap:anywhere]">
                    {nameOf(item.ownerMemberId)}
                  </span>
                  <StatusChip
                    tone={item.workspaceSuspended ? "warn" : "neutral"}
                    testId="security-team-presence-chip"
                  >
                    {formatMessage(
                      item.workspaceSuspended
                        ? "settings.security.teamPresenceSuspended"
                        : item.hasPersonalConnection
                          ? "settings.security.teamPresenceConnected"
                          : "settings.security.teamPresenceNone"
                    )}
                  </StatusChip>
                </span>
              }
              description={formatMessage("settings.security.teamPresenceTitle")}
            />
          ))}
        </>
      )}
    </SettingsSection>
  );
}

function auditDetailText(
  item: SecurityAuditItem,
  formatMessage: ReturnType<typeof useLocaleService>["formatMessage"]
): string {
  switch (item.detailKind) {
    case "no_data":
      return formatMessage("settings.security.detailNoData");
    case "verified_zero":
      return formatMessage("settings.security.detailVerifiedZero");
    case "verified_ok":
      return formatMessage("settings.security.detailVerifiedOk");
    case "count_found":
      return formatMessage("settings.security.detailCount", {
        count: String(item.count ?? 0),
      });
    case "server_config_origin":
      return formatMessage("settings.security.detailServerOrigin", {
        count: String(item.count ?? 0),
      });
    case "rotation_recommended":
      return formatMessage("settings.security.detailRotationRecommended");
    case "action_required":
      return formatMessage("settings.security.detailActionRequired");
  }
}

function SecurityAuditCard({
  adminItems,
  personalItems,
  fmtTime,
  onNavigate,
}: {
  adminItems: SecurityAuditItem<AdminAuditItemId>[];
  personalItems: SecurityAuditItem<PersonalAuditItemId>[];
  fmtTime: (ms: number) => string;
  onNavigate: (path: string) => void;
}) {
  const { formatMessage } = useLocaleService();

  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="security-audit">
      {adminItems.length > 0 && (
        <SettingsSection
          title={`${formatMessage("settings.security.auditTitle")} · ${formatMessage("settings.security.auditAdminHeading")}`}
          description={formatMessage("settings.security.auditReadOnlyNote")}
          testId="security-audit-admin"
        >
          {adminItems.map((item) => (
            <AuditItemRow
              key={item.id}
              item={item}
              label={formatMessage(ADMIN_ITEM_LABEL_KEYS[item.id])}
              fmtTime={fmtTime}
              onNavigate={onNavigate}
            />
          ))}
        </SettingsSection>
      )}

      <SettingsSection
        title={`${formatMessage("settings.security.auditTitle")} · ${formatMessage("settings.security.auditPersonalHeading")}`}
        description={
          adminItems.length === 0
            ? formatMessage("settings.security.auditReadOnlyNote")
            : undefined
        }
        testId="security-audit-personal"
      >
        {personalItems.map((item) => (
          <AuditItemRow
            key={item.id}
            item={item}
            label={formatMessage(PERSONAL_ITEM_LABEL_KEYS[item.id])}
            fmtTime={fmtTime}
            onNavigate={onNavigate}
          />
        ))}
      </SettingsSection>
    </div>
  );
}

function AuditItemRow({
  item,
  label,
  fmtTime,
  onNavigate,
}: {
  item: SecurityAuditItem;
  label: string;
  fmtTime: (ms: number) => string;
  onNavigate: (path: string) => void;
}) {
  const { formatMessage } = useLocaleService();
  const signalMeta = SIGNAL_META[item.signal];
  const detail = auditDetailText(item, formatMessage);

  return (
    <SettingsRow
      testId={`security-audit-item-${item.id}`}
      label={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="break-keep [overflow-wrap:anywhere]">{label}</span>
          <StatusChip
            tone={signalMeta.tone}
            icon={signalIcon(item.signal)}
            testId={`security-audit-signal-${item.id}`}
            data-signal={item.signal}
          >
            {formatMessage(signalMeta.labelKey)}
          </StatusChip>
        </span>
      }
      description={
        <span className="flex min-w-0 flex-col gap-0.5">
          <span>{detail}</span>
          {item.checkedAtMs !== null ? (
            <span>
              {formatMessage("settings.security.checkedAt", {
                time: fmtTime(item.checkedAtMs),
              })}
            </span>
          ) : null}
        </span>
      }
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="tap-target"
        onClick={() => onNavigate(item.actionPath)}
        data-testid={`security-audit-link-${item.id}`}
      >
        {formatMessage("settings.security.goToSetting")}
        <ArrowUpRight aria-hidden="true" />
      </Button>
    </SettingsRow>
  );
}
