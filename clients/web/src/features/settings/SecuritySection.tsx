import { useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  HelpCircle,
  LockKeyhole,
  ShieldAlert,
  Users,
} from "lucide-react";
import { ApiError } from "@momo/core/lib/api";
import type { PlainMessageKey } from "@momo/core/i18n";
import { teamKeyCompany } from "@momo/core/features/ai/aiHubModel";
import {
  personalKeyErrorKey,
  personalKeyRevokeBody,
  personalKeyRevokeTitle,
  revokePersonalKey,
} from "@momo/core/features/ai/personalKeys";
import {
  STALE_CREDENTIAL_WARN_MS,
  canRevokePersonalAssignedKey,
  canRevokeTeamAssignedKey,
  evaluateSecurityAudit,
  fetchVaultStatus,
  filterActiveHumanMemberIds,
  isVaultStatusForbidden,
  isVaultStatusUnavailable,
  vaultStatusQueryKey,
  type AdminAuditItemId,
  type PersonalAuditItemId,
  type SecurityAuditContext,
  type SecurityAuditItem,
  type VaultStatusSnapshot,
  type VaultWorkspaceAssignedKeyItem,
} from "@momo/core/features/settings/vaultStatus";
import { Button } from "@/design/ui/button";
import { StatusChip } from "@/design/ui/status-chip";
import { cn } from "@/design/lib/cn";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { PersonalKeyRevokeDialog } from "@/features/aiHub/PersonalKeyRevokeDialog";
import { personalKeysQueryPrefix } from "@/features/aiHub/personalKeysShared";
import { formatMoment } from "@/features/settings/oauthGrant";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { TeamKeyLogo } from "./aiAccountsParts";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";

// =============================================================================
// 설정 › 보안 (ADR-0228 D4~D5 · ADR-0229 R35 · R42 · R46, #7475 · owner 확정 시안 W-7, #8102).
//
// 머리: 무엇을 맡기는 곳인지 한 줄과 수.
// ① 내가 맡긴 것: 본인 메모 · 마지막 사용 시각(발급일로 대신하지 않는다) · 기존 회수 길(`revokePersonalKey`).
// ② 팀이 함께 쓰는 것(소유자 · 관리자만): 팀 키 · 멤버의 개인 키(남의 메모 0건, 기존 회수 길) ·
//    멤버가 각자 맡긴 것의 수(무엇인지는 싣지 않는다).
// ③ 살펴볼 것(완전 읽기 전용 — 쓰기 요청 0회): 관리자 7종 + 개인 5종. 문제가 있는 것만 줄로 서고,
//    괜찮은 것과 아직 확인하지 못하는 것은 각각 한 줄로 접힌다. 근거가 없는 것을 「괜찮아요」에 넣지 않는다.
//    비공개 에이전트 줄과 수는 0개다.
//
// 줄 앞의 표식은 `TeamKeyLogo` 하나다: 주소의 호스트로만 회사를 고르고, 받아 둔 공식 표식이 없으면 열쇠다.
// =============================================================================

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

type FormatMessage = ReturnType<typeof useLocaleService>["formatMessage"];

/** 서버가 주소를 읽지 못했을 때 보내는 표지. 회사 이름 자리에 그대로 내지 않는다. */
const UNREADABLE_ENDPOINTS = new Set(["not configured", "invalid url"]);

function companyName(formatMessage: FormatMessage, endpointLabel: string): string {
  return teamKeyCompany(formatMessage, UNREADABLE_ENDPOINTS.has(endpointLabel) ? "" : endpointLabel).name;
}

const TILE_TONE = {
  info: "bg-agent-soft text-agent",
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
  muted: "bg-surface-muted text-ink-muted",
} as const;

/** 로고 칸과 같은 자리 · 같은 크기의 아이콘 칸. 뜻은 옆 글이 말하므로 낭독에는 서지 않는다. */
function IconTile({ tone, children }: { tone: keyof typeof TILE_TONE; children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "ai-logo-sm grid shrink-0 place-items-center rounded-md [&_svg]:size-4",
        TILE_TONE[tone]
      )}
    >
      {children}
    </span>
  );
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

  const auditRoster = useMemo(
    () =>
      auditContext?.roster ??
      (directory.isSuccess
        ? roster.map((member) => ({
            id: member.id,
            kind: member.kind,
            status: member.status,
          }))
        : undefined),
    [auditContext?.roster, directory.isSuccess, roster]
  );
  // 명부를 읽기 전에는 「주인 없음」을 말하지 않는다.
  const activeOwners = useMemo(
    () => (auditRoster ? filterActiveHumanMemberIds(auditRoster) : null),
    [auditRoster]
  );

  const auditReport = useMemo(() => {
    if (!snapshot) return null;
    const mergedContext: SecurityAuditContext = {
      roster: auditRoster,
      broadPermissions: auditContext?.broadPermissions,
      revocationFailures: auditContext?.revocationFailures,
      twoFactorAuth: auditContext?.twoFactorAuth,
      myTools: auditContext?.myTools,
      myDevices: auditContext?.myDevices,
    };
    return evaluateSecurityAudit(snapshot, mergedContext);
  }, [snapshot, auditContext, auditRoster]);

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

  const openRevoke = (target: RevokeTarget, opener: HTMLButtonElement) => {
    revokeOpener.current = opener;
    revokeMutation.reset();
    setRevoking(target);
  };

  const revokeTitleRef = revoking
    ? personalKeyRevokeTitle(revoking.holderName, revoking.endpointLabel)
    : null;
  const revokeBodyRef = revoking ? personalKeyRevokeBody(revoking.holderName) : null;

  return (
    <div className="flex min-w-0 flex-col gap-8" data-testid="security-page">
      <VaultHead snapshot={snapshot} showTeam={showTeamVault} />

      <PersonalVaultCard
        snapshot={snapshot}
        memberId={memberId}
        nameOf={nameOf}
        fmtTime={fmtTime}
        onRevoke={openRevoke}
      />

      {showTeamVault && (
        <TeamVaultCard
          snapshot={snapshot}
          activeOwners={activeOwners}
          nameOf={nameOf}
          onOpenModelsKeys={() => navigate("/ai/team-keys")}
          onRevoke={openRevoke}
        />
      )}

      {auditReport && (
        <ReviewCard
          items={[...auditReport.adminItems, ...auditReport.personalItems]}
          checkedAt={fmtTime(snapshot.observedAtMs)}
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

function isOldKey(issuedAtMs: number, snapshot: VaultStatusSnapshot): boolean {
  return snapshot.observedAtMs - issuedAtMs >= STALE_CREDENTIAL_WARN_MS;
}

/** 쓰는 키가 먼저, 회수한 키가 뒤. 같은 갈래 안에서는 서버 차례 그대로다. */
function activeFirst<T>(items: readonly T[], isActive: (item: T) => boolean): T[] {
  return [...items.filter(isActive), ...items.filter((item) => !isActive(item))];
}

/** 멤버의 개인 키. 내 키는 「내가 맡긴 것」에 이미 있으므로 팀 묶음에 또 세우지 않는다. */
function otherMembersKeys(snapshot: VaultStatusSnapshot): VaultWorkspaceAssignedKeyItem[] {
  const mine = new Set(snapshot.personal.assignedKeys.items.map((item) => item.keyRef));
  return snapshot.workspace.legacyAssignedKeys.items.filter((item) => !mine.has(item.keyRef));
}

function VaultHead({ snapshot, showTeam }: { snapshot: VaultStatusSnapshot; showTeam: boolean }) {
  const { formatMessage } = useLocaleService();
  const mine = snapshot.personal.assignedKeys;
  const team = snapshot.workspace.visibleTeamKeys;
  const teamCount =
    team.items.length +
    otherMembersKeys(snapshot).filter((item) => item.assignmentStatus === "active").length;
  // 읽지 못한 것을 0으로 세지 않는다.
  const counts =
    mine.meta.status === "no_data"
      ? null
      : showTeam && team.meta.status !== "no_data"
        ? formatMessage("settings.security.vaultCounts", { mine: mine.activeCount, team: teamCount })
        : formatMessage("settings.security.vaultCountMine", { mine: mine.activeCount });
  return (
    <header className="flex min-w-0 flex-wrap items-center gap-3 px-4" data-testid="security-vault-head">
      <IconTile tone="info">
        <LockKeyhole />
      </IconTile>
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <h2 className="break-keep text-body font-semibold text-ink">
          {formatMessage("settings.security.vaultTitle")}
        </h2>
        <p className="break-keep text-meta text-ink-muted">{formatMessage("settings.security.vaultLead")}</p>
      </div>
      {counts !== null && (
        <span className="shrink-0 text-meta text-ink-muted" data-numeric data-testid="security-vault-counts">
          {counts}
        </span>
      )}
    </header>
  );
}

/** 금고의 키 한 줄: 회사 표식 · 이름 · 종류 · 누가 쓰는지 한 줄. */
function KeyRow({
  endpointLabel,
  kind,
  chips,
  detail,
  onRevoke,
  testId,
  revokeTestId,
}: {
  endpointLabel: string;
  kind: string;
  chips?: ReactNode;
  detail: string;
  /** 없으면 회수 단추가 없는 줄이다. */
  onRevoke?: (opener: HTMLButtonElement) => void;
  testId: string;
  revokeTestId?: string;
}) {
  const { formatMessage } = useLocaleService();
  return (
    <SettingsRow
      testId={testId}
      keep
      leading={<TeamKeyLogo baseUrl={endpointLabel} />}
      label={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="break-keep [overflow-wrap:anywhere]">{companyName(formatMessage, endpointLabel)}</span>
          <StatusChip tone="neutral">{kind}</StatusChip>
          {chips}
        </span>
      }
      description={detail === "" ? undefined : <span className="[overflow-wrap:anywhere]">{detail}</span>}
    >
      {onRevoke ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-haspopup="dialog"
          className="tap-target text-danger"
          onClick={(event) => onRevoke(event.currentTarget)}
          data-testid={revokeTestId}
        >
          {formatMessage("settings.security.revoke")}
        </Button>
      ) : null}
    </SettingsRow>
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
        activeFirst(assignedKeys.items, (item) => item.status === "active").map((item) => {
          const active = item.status === "active";
          const detail = [
            item.alias,
            active ? formatMessage("settings.security.usePersonal") : null,
            item.lastUsedAtMs !== null
              ? formatMessage("settings.security.lastUsed", { time: fmtTime(item.lastUsedAtMs) })
              : null,
          ].filter((part): part is string => part !== null);
          return (
            <KeyRow
              key={item.keyRef}
              testId="security-personal-key-row"
              endpointLabel={item.endpointLabel}
              kind={formatMessage("settings.security.kindPersonalKey")}
              chips={<KeyChips active={active} old={isOldKey(item.issuedAtMs, snapshot)} />}
              detail={detail.join(" · ")}
              revokeTestId="security-personal-key-revoke"
              onRevoke={
                canRevokePersonalAssignedKey(item, snapshot)
                  ? (opener) =>
                      onRevoke(
                        {
                          keyRef: item.keyRef,
                          holderName: nameOf(memberId),
                          endpointLabel: item.endpointLabel,
                        },
                        opener
                      )
                  : undefined
              }
            />
          );
        })
      )}
    </SettingsSection>
  );
}

/** 회수한 키는 「회수됨」 하나만, 쓰는 키는 챙길 것만 말한다(멀쩡한 키에는 칩이 없다). */
function KeyChips({ active, old, unowned = false }: { active: boolean; old: boolean; unowned?: boolean }) {
  const { formatMessage } = useLocaleService();
  if (!active) {
    return <StatusChip tone="neutral">{formatMessage("settings.security.statusRevoked")}</StatusChip>;
  }
  return (
    <>
      {unowned && <StatusChip tone="danger">{formatMessage("settings.security.chipNoOwner")}</StatusChip>}
      {old && <StatusChip tone="warn">{formatMessage("settings.security.chipOld")}</StatusChip>}
    </>
  );
}

function TeamVaultCard({
  snapshot,
  activeOwners,
  nameOf,
  onOpenModelsKeys,
  onRevoke,
}: {
  snapshot: VaultStatusSnapshot;
  /** 활성 사람 멤버. 명부를 아직 못 읽었으면 null(주인 없음을 단정하지 않는다). */
  activeOwners: ReadonlySet<string> | null;
  nameOf: (id: string) => string;
  onOpenModelsKeys: () => void;
  onRevoke: (target: RevokeTarget, opener: HTMLButtonElement) => void;
}) {
  const { formatMessage } = useLocaleService();
  const { visibleTeamKeys, directPersonalPresence } = snapshot.workspace;
  const memberKeys = activeFirst(
    otherMembersKeys(snapshot),
    (item) => item.assignmentStatus === "active"
  );
  const presence = directPersonalPresence.items.filter((item) => item.hasPersonalConnection);
  const suspended = presence.filter((item) => item.workspaceSuspended).length;
  const isEmpty = visibleTeamKeys.items.length === 0 && memberKeys.length === 0 && presence.length === 0;

  return (
    <SettingsSection
      title={formatMessage("settings.security.teamVaultTitle")}
      description={formatMessage("settings.security.teamVaultNote")}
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
      {isEmpty ? (
        <SettingsRow
          plain
          label={formatMessage(
            visibleTeamKeys.meta.status === "no_data"
              ? "settings.security.myVaultNoData"
              : "settings.security.teamVaultEmpty"
          )}
          testId="security-team-vault-empty"
        />
      ) : (
        <>
          {visibleTeamKeys.items.map((key) => (
            <KeyRow
              key={key.keyRef}
              testId="security-team-key-row"
              endpointLabel={key.endpointLabel}
              kind={formatMessage("settings.security.kindTeamKey")}
              chips={
                key.role === "backup" ? (
                  <StatusChip tone="neutral">{formatMessage("settings.security.teamKeyRoleBackup")}</StatusChip>
                ) : null
              }
              detail={formatMessage(
                key.role === "backup" ? "settings.security.useBackup" : "settings.security.usePrimary"
              )}
            />
          ))}

          {memberKeys.map((key) => {
            const active = key.assignmentStatus === "active";
            const unowned = active && activeOwners !== null && !activeOwners.has(key.ownerMemberId);
            const holderName = nameOf(key.ownerMemberId);
            return (
              <KeyRow
                key={key.keyRef}
                testId="security-team-assigned-row"
                endpointLabel={key.endpointLabel}
                kind={formatMessage("settings.security.kindPersonalKey")}
                chips={
                  <KeyChips active={active} old={isOldKey(key.issuedAtMs, snapshot)} unowned={unowned} />
                }
                detail={
                  !active
                    ? holderName
                    : unowned
                      ? formatMessage("settings.security.useNoOwner")
                      : formatMessage("settings.security.useMember", { name: holderName })
                }
                revokeTestId="security-team-assigned-revoke"
                onRevoke={
                  canRevokeTeamAssignedKey(key, snapshot)
                    ? (opener) =>
                        onRevoke({ keyRef: key.keyRef, holderName, endpointLabel: key.endpointLabel }, opener)
                    : undefined
                }
              />
            );
          })}

          {presence.length > 0 && (
            <SettingsRow
              testId="security-team-presence-row"
              leading={
                <IconTile tone="muted">
                  <Users />
                </IconTile>
              }
              label={formatMessage("settings.security.presenceTitle")}
              description={[
                formatMessage("settings.security.presenceDetail", { count: presence.length }),
                suspended > 0 ? formatMessage("settings.security.presenceSuspended", { count: suspended }) : null,
              ]
                .filter((part) => part !== null)
                .join(" ")}
            />
          )}
        </>
      )}
    </SettingsSection>
  );
}

type ReviewItem = SecurityAuditItem<AdminAuditItemId | PersonalAuditItemId>;

const REVIEW_LABEL_KEYS: Record<AdminAuditItemId | PersonalAuditItemId, PlainMessageKey> = {
  ...ADMIN_ITEM_LABEL_KEYS,
  ...PERSONAL_ITEM_LABEL_KEYS,
};

/** 살펴볼 것 한 줄의 글: 무엇이 문제인지와 다음에 할 일. */
function flaggedCopy(item: ReviewItem, formatMessage: FormatMessage): { title: string; detail: string } {
  const count = item.count ?? 0;
  switch (item.id) {
    case "stale_credentials":
      return {
        title: formatMessage("settings.security.flagStale", { count }),
        detail: formatMessage("settings.security.flagStaleDetail"),
      };
    case "unowned_resources":
      return {
        title: formatMessage("settings.security.flagUnowned", { count }),
        detail: formatMessage("settings.security.flagUnownedDetail"),
      };
    case "key_generations":
      return {
        title: formatMessage(
          item.detailKind === "action_required"
            ? "settings.security.flagVaultKeyNow"
            : "settings.security.flagVaultKeySoon"
        ),
        detail: formatMessage("settings.security.flagVaultKeyDetail"),
      };
    case "billing_owner":
      return {
        title: formatMessage("settings.security.flagNoTeamKey"),
        detail: formatMessage("settings.security.flagNoTeamKeyDetail"),
      };
    case "my_app_permissions":
      return {
        title: formatMessage("settings.security.flagExpiredApps", { count }),
        detail: formatMessage("settings.security.flagCheck"),
      };
    case "recent_credential_use":
      return {
        title: formatMessage("settings.security.flagUnusedKey"),
        detail: formatMessage("settings.security.flagCheck"),
      };
    default:
      return {
        title: formatMessage(REVIEW_LABEL_KEYS[item.id]),
        detail:
          count > 0
            ? formatMessage("settings.security.flagCount", { count })
            : formatMessage("settings.security.flagCheck"),
      };
  }
}

function ReviewCard({
  items,
  checkedAt,
  onNavigate,
}: {
  items: ReviewItem[];
  checkedAt: string;
  onNavigate: (path: string) => void;
}) {
  const { formatMessage } = useLocaleService();
  const flagged = [
    ...items.filter((item) => item.signal === "danger"),
    ...items.filter((item) => item.signal === "warn"),
  ];
  const fine = items.filter((item) => item.signal === "ok");
  const unknown = items.filter((item) => item.signal === "no_data");

  return (
    <SettingsSection
      title={
        flagged.length > 0
          ? formatMessage("settings.security.reviewTitle", { count: flagged.length })
          : formatMessage("settings.security.reviewTitleNone")
      }
      description={
        <span data-testid="security-observed-at">
          {formatMessage("settings.security.lastChecked", { time: checkedAt })}
        </span>
      }
      testId="security-audit"
    >
      {flagged.map((item) => {
        const copy = flaggedCopy(item, formatMessage);
        const danger = item.signal === "danger";
        return (
          <SettingsRow
            key={item.id}
            testId={`security-audit-item-${item.id}`}
            keep
            leading={
              <IconTile tone={danger ? "danger" : "warn"}>
                {danger ? <ShieldAlert /> : item.id === "stale_credentials" ? <Clock /> : <AlertTriangle />}
              </IconTile>
            }
            label={copy.title}
            description={copy.detail}
          >
            {/* 주인 없는 키는 바로 위 목록에서 회수한다: 다른 화면으로 보내지 않는다. */}
            {item.id === "unowned_resources" ? null : (
              <SettingLink item={item} onNavigate={onNavigate} />
            )}
          </SettingsRow>
        );
      })}
      {fine.length > 0 && (
        <FoldedReviewRows
          items={fine}
          title={formatMessage("settings.security.reviewOk", { count: fine.length })}
          icon={
            <IconTile tone="ok">
              <CheckCircle2 />
            </IconTile>
          }
          testId="security-audit-ok"
          onNavigate={onNavigate}
        />
      )}
      {unknown.length > 0 && (
        <FoldedReviewRows
          items={unknown}
          title={formatMessage("settings.security.reviewUnknown", { count: unknown.length })}
          icon={
            <IconTile tone="muted">
              <HelpCircle />
            </IconTile>
          }
          testId="security-audit-unknown"
          onNavigate={onNavigate}
        />
      )}
    </SettingsSection>
  );
}

function SettingLink({ item, onNavigate }: { item: ReviewItem; onNavigate: (path: string) => void }) {
  const { formatMessage } = useLocaleService();
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="tap-target"
      aria-label={formatMessage("settings.security.goToSettingFor", {
        name: formatMessage(REVIEW_LABEL_KEYS[item.id]),
      })}
      onClick={() => onNavigate(item.actionPath)}
      data-testid={`security-audit-link-${item.id}`}
    >
      {formatMessage("settings.security.goToSetting")}
      <ArrowUpRight aria-hidden="true" />
    </Button>
  );
}

/** 한 줄로 접힌 묶음. 접힌 동안에는 이름만 나열하고, 펼치면 항목마다 설정으로 가는 길이 있다. */
function FoldedReviewRows({
  items,
  title,
  icon,
  testId,
  onNavigate,
}: {
  items: ReviewItem[];
  title: string;
  icon: ReactNode;
  testId: string;
  onNavigate: (path: string) => void;
}) {
  const { formatMessage } = useLocaleService();
  const names = items.map((item) => formatMessage(REVIEW_LABEL_KEYS[item.id]));
  return (
    <details className="group" data-testid={testId}>
      <summary
        className="settings-row cursor-pointer list-none hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring [&::-webkit-details-marker]:hidden"
        data-keep=""
        data-testid={`${testId}-toggle`}
      >
        <span className="flex min-w-0 items-center gap-3">
          {icon}
          <span className="flex min-w-0 flex-col gap-px">
            <span className="break-keep text-body font-semibold text-ink">{title}</span>
            <span className="break-keep text-meta text-ink-muted group-open:hidden">{names.join(" · ")}</span>
          </span>
        </span>
        <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-icon group-open:rotate-180" />
      </summary>
      <ul className="divide-y divide-line border-t border-line bg-surface-muted">
        {items.map((item, index) => (
          <li key={item.id}>
            <SettingsRow plain keep testId={`security-audit-item-${item.id}`} label={names[index]}>
              <SettingLink item={item} onNavigate={onNavigate} />
            </SettingsRow>
          </li>
        ))}
      </ul>
    </details>
  );
}
