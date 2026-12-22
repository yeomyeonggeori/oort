import { useState } from "react";
import { Brain, Info, Server, UserRound } from "lucide-react";
import {
  AGENT_TEAM_MEMORY_GRANT_WRITE_ERROR_LEAD_KEYS,
  AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS,
  agentTeamMemoryClassificationKey,
  agentTeamMemoryExecutionPlaceDisplayKey,
  agentTeamMemoryLoadErrorReasonKey,
  agentTeamMemoryWriteErrorReasonKey,
  agentTeamMemoryOperatorNoticeKey,
} from "@momo/core/features/memory/agentGrantsCopyKeys";
import {
  deriveAdminTeamMemoryGrantsEntry,
  isTeamMemoryAdminRole,
  type AgentTeamMemoryGrant,
} from "@momo/core/features/memory/agentGrantsModel";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import type { MemoryOperatorSwitches } from "@momo/core/features/memory/model";
import type { MembershipRole, RosterMember } from "@momo/core/lib/api";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { StatusChip } from "@/design/ui/status-chip";
import { Switch } from "@/design/ui/switch";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { SettingsSection } from "@/features/settings/shell/SettingsSection";
import { CardBody } from "@/features/settings/workTierPolicy";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AgentTeamMemoryGrantDialog } from "./AgentTeamMemoryGrantDialog";
import {
  queryView,
  useAgentTeamMemoryGrants,
  useGrantAgentTeamMemory,
  useRevokeAgentTeamMemory,
} from "./useMemory";

// =============================================================================
// 에이전트별 팀 기억 허용 구획 (장면 G1, ADR-0196 증보 2026-12-02 · ADR-0229 R55, #7410).
//
// 기억 설정(`/memory/settings`)의 「워크스페이스 기억」 아래에 선다.
// 워크스페이스 소유자 · 관리자에게만 보이고 요청을 보내며, 멤버 · 게스트 · 옛 서버
// (404/405/501) · 서버 403에서는 구획 자체가 조용히 숨는다(내용 0건).
// =============================================================================

export const AGENT_TEAM_MEMORY_GRANTS_SECTION_ID = "agent-grants";

function toRosterStatus(status: string): RosterMember["status"] {
  if (
    status === "active" ||
    status === "invited" ||
    status === "suspended" ||
    status === "deleted"
  ) {
    return status;
  }
  return "active";
}

function fallbackAgentMember(workspaceId: string, grant: AgentTeamMemoryGrant): RosterMember {
  return {
    id: grant.agentId,
    workspaceId,
    kind: "agent",
    status: toRosterStatus(grant.status),
    displayName: grant.displayName,
    handle: grant.handle,
    role: "member",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function formatGrantStatus(
  grant: AgentTeamMemoryGrant,
  directory: Directory,
  formatMessage: ReturnType<typeof useFormatMessage>
): string {
  switch (grant.grantState) {
    case "granted": {
      const actor = grant.grantedByMemberId
        ? memberFor(directory, grant.grantedByMemberId)?.displayName
        : undefined;
      return actor
        ? formatMessage("memoryGrantsAdmin.status.grantedBy", { name: actor })
        : formatMessage("memoryGrants.state.granted");
    }
    case "not_granted":
      return formatMessage("memoryGrantsAdmin.status.notGranted");
    case "revoked": {
      const actor = grant.revokedByMemberId
        ? memberFor(directory, grant.revokedByMemberId)?.displayName
        : undefined;
      return actor
        ? formatMessage("memoryGrantsAdmin.status.revokedBy", { name: actor })
        : formatMessage("memoryGrantsAdmin.status.revoked");
    }
    case "owner_opted_out":
      return formatMessage("memoryGrantsAdmin.status.ownerOptedOut");
  }
}

function formatCallableBy(
  grant: AgentTeamMemoryGrant,
  formatMessage: ReturnType<typeof useFormatMessage>
): string {
  if (grant.callableBy === "teammates") {
    return formatMessage("memoryGrantsAdmin.value.callableAnyone");
  }
  if (grant.owner) {
    return formatMessage("memoryGrantsAdmin.value.callableOnlyPerson", {
      name: grant.owner.displayName,
    });
  }
  return formatMessage("memoryGrants.callable.ownerOnly");
}

function AgentGrantRow({
  workspaceId,
  grant,
  directory,
  offline,
  offlineReasonId,
  busy,
  errorText,
  onRequestGrant,
  onRevoke,
}: {
  workspaceId: string;
  grant: AgentTeamMemoryGrant;
  directory: Directory;
  offline: boolean;
  offlineReasonId: string;
  busy: boolean;
  /** 이 줄의 거두기가 실패했을 때의 문장: 누른 줄 곁에서 말한다(목록 맨 위 띠에 기대지 않는다). */
  errorText: string | null;
  onRequestGrant: (grant: AgentTeamMemoryGrant, opener: DialogFocusTarget | null) => void;
  onRevoke: (grant: AgentTeamMemoryGrant) => void;
}) {
  const formatMessage = useFormatMessage();
  const rosterMember =
    memberFor(directory, grant.agentId) ?? fallbackAgentMember(workspaceId, grant);
  const statusId = `memory-agent-grant-status-${grant.agentId}`;
  const switchId = `memory-agent-grant-switch-${grant.agentId}`;
  const isTeam = grant.classification === "team";
  const ownerLabel = isTeam
    ? formatMessage("memoryGrantsAdmin.field.managedBy")
    : formatMessage("memoryGrantsAdmin.field.owner");
  const ownerValue = grant.owner
    ? formatMessage("memoryGrantsAdmin.value.personName", { name: grant.owner.displayName })
    : formatMessage("memoryGrantsAdmin.value.noOwner");
  const placeValue = formatMessage(agentTeamMemoryExecutionPlaceDisplayKey(grant.executionPlace));
  const modelValue = formatMessage(
    AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS[grant.modelLicenseOwner]
  );
  const callableValue = formatCallableBy(grant, formatMessage);
  const statusText = formatGrantStatus(grant, directory, formatMessage);
  const describedBy = offline ? `${statusId} ${offlineReasonId}` : statusId;

  return (
    <li
      className="flex min-w-0 items-center gap-3 px-4 py-3"
      data-testid={`memory-agent-grant-row-${grant.handle}`}
      data-grant-state={grant.grantState}
    >
      <MemberAvatar member={rosterMember} size="md" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="break-keep wrap-break-word text-label font-semibold text-ink">
            {grant.displayName}
          </span>
          <span className="text-meta text-ink-muted [overflow-wrap:anywhere]">
            @{grant.handle}
          </span>
          <StatusChip
            tone="neutral"
            testId={`memory-agent-grant-kind-${grant.handle}`}
          >
            {formatMessage(agentTeamMemoryClassificationKey(grant))}
          </StatusChip>
          {grant.grantState === "owner_opted_out" && (
            <StatusChip
              tone="neutral"
              testId={`memory-agent-grant-opted-out-${grant.handle}`}
            >
              {formatMessage("memoryGrantsAdmin.chip.ownerOptedOut")}
            </StatusChip>
          )}
        </div>

        <dl
          className="flex flex-wrap gap-x-3 gap-y-1 text-meta text-ink"
          data-testid={`memory-agent-grant-meta-${grant.handle}`}
        >
          <div className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1">
            <dt className="break-keep text-ink-muted">{ownerLabel}</dt>
            <dd className="min-w-0 break-keep wrap-break-word">{ownerValue}</dd>
          </div>
          <div className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1">
            <dt className="break-keep text-ink-muted">
              {formatMessage("memoryGrantsAdmin.field.executionPlace")}
            </dt>
            <dd className="min-w-0 break-keep wrap-break-word">{placeValue}</dd>
          </div>
          {grant.modelName !== undefined && (
            <div className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1">
              <dt className="break-keep text-ink-muted">{formatMessage("memoryGrantsAdmin.field.modelName")}</dt>
              <dd
                className="min-w-0 [overflow-wrap:anywhere]"
                data-testid={`memory-agent-grant-model-${grant.handle}`}
              >
                {grant.modelName}
              </dd>
            </div>
          )}
          <div className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1">
            <dt className="break-keep text-ink-muted">{formatMessage("memoryGrantsAdmin.field.model")}</dt>
            <dd className="min-w-0 break-keep wrap-break-word">{modelValue}</dd>
          </div>
          <div className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1">
            <dt className="break-keep text-ink-muted">
              {formatMessage("memoryGrantsAdmin.field.callableBy")}
            </dt>
            <dd className="min-w-0 break-keep wrap-break-word">{callableValue}</dd>
          </div>
        </dl>

        <p
          id={statusId}
          className="break-keep text-meta text-ink-muted"
          data-testid={`memory-agent-grant-status-${grant.handle}`}
        >
          {statusText}
        </p>
        {errorText !== null && (
          <p
            role="alert"
            className="break-keep text-meta text-danger"
            data-testid="memory-agent-grants-write-error"
          >
            {errorText}
          </p>
        )}
      </div>

      <Switch
        id={switchId}
        testId={`memory-agent-grant-switch-${grant.handle}`}
        checked={grant.adminGranted}
        disabled={offline}
        aria-label={formatMessage("memoryGrantsAdmin.switch.ariaLabel", {
          name: grant.displayName,
        })}
        describedBy={describedBy}
        onCheckedChange={(next) => {
          if (busy || offline) return;
          if (next) {
            onRequestGrant(grant, document.getElementById(switchId));
            return;
          }
          onRevoke(grant);
        }}
      />
    </li>
  );
}

export function AgentTeamMemoryGrantsSection({
  workspaceId,
  role,
  directory,
  offline,
  offlineReasonId,
  operatorSwitches,
  workspaceEnabled = true,
}: {
  workspaceId: string;
  role: MembershipRole | undefined;
  directory: Directory;
  offline: boolean;
  offlineReasonId: string;
  operatorSwitches?: MemoryOperatorSwitches;
  /** 워크스페이스의 「팀 기억 켜기」. 꺼져 있으면 이 구획도 이웃 카드와 같은 한 줄로 말한다(#7410 M3). */
  workspaceEnabled?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const teamMemoryProvided = isSurfaceProvided("teamMemory");
  const isAdmin = isTeamMemoryAdminRole(role);

  const grantsQuery = useAgentTeamMemoryGrants(workspaceId, teamMemoryProvided && isAdmin);
  const grantMutation = useGrantAgentTeamMemory(workspaceId);
  const revokeMutation = useRevokeAgentTeamMemory(workspaceId);

  const [pendingConfirm, setPendingConfirm] = useState<{
    grant: AgentTeamMemoryGrant;
    opener: DialogFocusTarget | null;
  } | null>(null);
  const [writeError, setWriteError] = useState<{
    action: "grant" | "revoke";
    agentId: string;
    name: string;
    error: unknown;
  } | null>(null);

  const entry = deriveAdminTeamMemoryGrantsEntry({
    teamMemoryProvided,
    role,
    query: queryView(grantsQuery),
  });

  if (!entry.showEntry) {
    return null;
  }

  const busy = grantMutation.isPending || revokeMutation.isPending;
  const operatorNoticeKey = agentTeamMemoryOperatorNoticeKey(operatorSwitches);

  const handleRequestGrant = (grant: AgentTeamMemoryGrant, opener: DialogFocusTarget | null) => {
    setWriteError(null);
    setPendingConfirm({ grant, opener });
  };

  // 실패는 누른 자리에서 말한다: 켜기는 확인 창 안(창은 닫히지 않는다), 거두기는 그 에이전트의 줄 곁.
  // 문장은 어느 에이전트의 무엇을 못 했는지 + 까닭이다. 스위치는 서버 값(`adminGranted`)이라 원래대로 남는다.
  const writeErrorText = (failure: NonNullable<typeof writeError>): string =>
    formatMessage(AGENT_TEAM_MEMORY_GRANT_WRITE_ERROR_LEAD_KEYS[failure.action], {
      name: failure.name,
      reason: formatMessage(agentTeamMemoryWriteErrorReasonKey(failure.error)),
    });

  const handleConfirmGrant = (grant: AgentTeamMemoryGrant) => {
    setWriteError(null);
    grantMutation.mutate(grant.agentId, {
      onSuccess: () => {
        setPendingConfirm(null);
      },
      onError: (error) => {
        setWriteError({ action: "grant", agentId: grant.agentId, name: grant.displayName, error });
      },
    });
  };

  const handleRevoke = (grant: AgentTeamMemoryGrant) => {
    setWriteError(null);
    revokeMutation.mutate(grant.agentId, {
      onError: (error) => {
        setWriteError({ action: "revoke", agentId: grant.agentId, name: grant.displayName, error });
      },
    });
  };

  return (
    <>
      <SettingsSection
        id={AGENT_TEAM_MEMORY_GRANTS_SECTION_ID}
        title={formatMessage("memoryGrantsAdmin.section.title")}
        description={formatMessage("memoryGrantsAdmin.section.description")}
        testId="memory-agent-grants"
      >
        {!workspaceEnabled && (
          <CardBody>
            <p
              className="break-keep text-meta text-ink-muted"
              data-testid="memory-agent-grants-workspace-off"
            >
              {formatMessage("memory.settings.disabled")}
            </p>
          </CardBody>
        )}

        <CardBody>
          <div className="flex min-w-0 flex-col gap-2" data-testid="memory-agent-grants-facts">
            <p className="flex items-start gap-2 break-keep text-meta text-ink-muted">
              <Info aria-hidden="true" className="mt-px size-4 shrink-0 text-icon" />
              <span>
                <strong className="font-semibold text-ink">
                  {formatMessage("memoryGrantsAdmin.fact.offLead")}
                </strong>{" "}
                {formatMessage("memoryGrantsAdmin.fact.offPersonal")}
              </span>
            </p>
            <p className="flex items-start gap-2 break-keep text-meta text-ink-muted">
              <Brain aria-hidden="true" className="mt-px size-4 shrink-0 text-icon" />
              <span>{formatMessage("memoryGrantsAdmin.fact.onScope")}</span>
            </p>
            <p className="flex items-start gap-2 break-keep text-meta text-ink-muted">
              <UserRound aria-hidden="true" className="mt-px size-4 shrink-0 text-icon" />
              <span>{formatMessage("memoryGrantsAdmin.fact.ownerControl")}</span>
            </p>
          </div>
        </CardBody>

        {operatorNoticeKey !== null && (
          <div
            role="status"
            className="flex min-w-0 items-start gap-2 bg-surface-muted px-4 py-3 break-keep text-meta text-ink"
            data-testid="memory-agent-grants-operator-band"
          >
            <Server aria-hidden="true" className="mt-px size-4 shrink-0 text-icon" />
            <span>{formatMessage(operatorNoticeKey)}</span>
          </div>
        )}

        {entry.kind === "loading" ? (
          <CardBody>
            <Skeleton ready={false} rows={3} />
          </CardBody>
        ) : entry.kind === "error" ? (
          <CardBody>
            <InlineBanner
              tone="error"
              message={formatMessage("memoryGrantsAdmin.error.loadFailed", {
                reason: formatMessage(agentTeamMemoryLoadErrorReasonKey(entry.errorKind)),
              })}
              {...(offline
                ? {}
                : {
                    actionLabel: formatMessage("common.action.retry"),
                    onAction: () => void grantsQuery.refetch(),
                  })}
              separator={false}
              className="px-0"
              testId="memory-agent-grants-load-error"
            />
          </CardBody>
        ) : entry.agents.length === 0 ? (
          <EmptyInvite
            headline={formatMessage("memoryGrants.screen.empty")}
            detail={formatMessage("memoryGrantsAdmin.empty.detail")}
            testId="memory-agent-grants-empty"
          />
        ) : (
          <ul
            className="divide-y divide-line"
            data-testid="memory-agent-grants-list"
          >
            {entry.agents.map((grant) => (
              <AgentGrantRow
                key={grant.agentId}
                workspaceId={workspaceId}
                grant={grant}
                directory={directory}
                offline={offline}
                offlineReasonId={offlineReasonId}
                busy={busy}
                errorText={
                  writeError !== null &&
                  writeError.action === "revoke" &&
                  writeError.agentId === grant.agentId
                    ? writeErrorText(writeError)
                    : null
                }
                onRequestGrant={handleRequestGrant}
                onRevoke={handleRevoke}
              />
            ))}
          </ul>
        )}
      </SettingsSection>

      <AgentTeamMemoryGrantDialog
        grant={pendingConfirm?.grant ?? null}
        open={pendingConfirm !== null}
        busy={grantMutation.isPending}
        offline={offline}
        operatorSwitches={operatorSwitches}
        opener={pendingConfirm?.opener ?? null}
        error={
          writeError !== null &&
          writeError.action === "grant" &&
          writeError.agentId === pendingConfirm?.grant.agentId
            ? writeErrorText(writeError)
            : null
        }
        onCancel={() => {
          setWriteError(null);
          setPendingConfirm(null);
        }}
        onConfirm={() => {
          if (pendingConfirm !== null) handleConfirmGrant(pendingConfirm.grant);
        }}
      />
    </>
  );
}
