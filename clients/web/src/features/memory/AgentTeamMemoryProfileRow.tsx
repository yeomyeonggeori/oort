import { useId, useState } from "react";
import { Brain } from "lucide-react";
import {
  agentTeamMemoryLoadErrorReasonKey,
  agentTeamMemoryWriteErrorReasonKey,
} from "@momo/core/features/memory/agentGrantsCopyKeys";
import {
  classifyAgentTeamMemoryGrantError,
  isAgentTeamMemoryGrantsAbsent,
  isTeamMemoryAdminRole,
  type AgentTeamMemoryGrant,
} from "@momo/core/features/memory/agentGrantsModel";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { ApiError, uuidEq, type MembershipRole, type RosterMember } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { Switch } from "@/design/ui/switch";
import { Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  useAgentTeamMemoryGrant,
  useOwnerAgentTeamMemoryOptOut,
} from "./useMemory";

// =============================================================================
// 에이전트 프로필의 「팀 기억 받기」 블록 (장면 G4, ADR-0196 증보 2026-12-02 ·
// ADR-0229 D2 · D3 R55 · R56, #7412).
//
// - 에이전트의 활성 비게스트 사람 주인 또는 워크스페이스 관리자만 단건 상태를
//   조회한다. 비주인·비관리자는 요청 0건으로 조용히 숨는다.
// - 주인: 관리자 허용이 없으면 꺼진 채 잠기고 까닭 한 줄, 허용이 있으면 스위치로
//   팀 기억 받기를 끄고 다시 켤 수 있다.
// - 주인이 아닌 사람(예: 다른 에이전트를 보는 관리자): 스위치가 현재 값만 보이고
//   누를 수 없다(`disabled`).
// - 허용 전이거나 꺼져 있으면 1:1 대화에서도 개인 기억이 실리지 않음을 문장으로 알린다.
// =============================================================================

export interface AgentTeamMemoryProfileAccess {
  readonly isAgentOwner: boolean;
  readonly isAdmin: boolean;
  readonly canRead: boolean;
}

function deriveAgentTeamMemoryProfileAccess(input: {
  teamMemoryProvided: boolean;
  viewerMemberId: string;
  viewerRole: MembershipRole | undefined;
  agent: Pick<RosterMember, "kind" | "ownerHumanId">;
}): AgentTeamMemoryProfileAccess {
  if (!input.teamMemoryProvided || input.agent.kind !== "agent") {
    return { isAgentOwner: false, isAdmin: false, canRead: false };
  }
  const isGuest = input.viewerRole === "guest";
  const isAgentOwner =
    !isGuest &&
    input.agent.ownerHumanId !== undefined &&
    uuidEq(input.agent.ownerHumanId, input.viewerMemberId);
  const isAdmin = isTeamMemoryAdminRole(input.viewerRole);
  return {
    isAgentOwner,
    isAdmin,
    canRead: isAgentOwner || isAdmin,
  };
}

function statusReasonKey(
  grant: Pick<AgentTeamMemoryGrant, "adminGranted" | "ownerOptedOut">,
  isAgentOwner: boolean
) {
  if (!isAgentOwner) {
    return "memoryGrantsAdmin.profile.lockedReadOnly" as const;
  }
  if (!grant.adminGranted) {
    return "memoryGrantsAdmin.profile.lockedNotGranted" as const;
  }
  if (grant.ownerOptedOut) {
    return "memoryGrantsAdmin.profile.optedOutSummary" as const;
  }
  return "memoryGrantsAdmin.profile.onSummary" as const;
}

export function AgentTeamMemoryProfileRow({
  workspaceId,
  agent,
  viewerMemberId,
  viewerRole,
  offline,
  offlineReasonId,
}: {
  workspaceId: string;
  agent: RosterMember;
  viewerMemberId: string;
  viewerRole: MembershipRole | undefined;
  offline: boolean;
  offlineReasonId?: string;
}) {
  const formatMessage = useFormatMessage();
  const labelId = useId();
  const reasonId = useId();
  const noteId = useId();
  const teamMemoryProvided = isSurfaceProvided("teamMemory");
  const access = deriveAgentTeamMemoryProfileAccess({
    teamMemoryProvided,
    viewerMemberId,
    viewerRole,
    agent,
  });

  const grantQuery = useAgentTeamMemoryGrant(workspaceId, agent.id, access.canRead);
  const optOutMutation = useOwnerAgentTeamMemoryOptOut(workspaceId, agent.id);
  const [writeError, setWriteError] = useState<{
    action: "turn_off" | "resume";
    error: unknown;
  } | null>(null);

  if (!access.canRead) {
    return null;
  }

  if (grantQuery.isPending) {
    return (
      <section
        aria-label={formatMessage("memoryGrantsAdmin.profile.title")}
        data-testid="agent-team-memory-profile"
        className="flex min-w-0 flex-col gap-2 rounded-lg bg-sheet px-4 py-3"
      >
        <p
          role="status"
          className="text-meta text-ink-muted"
          data-testid="agent-team-memory-profile-loading"
        >
          {formatMessage("memoryGrantsAdmin.profile.loading")}
        </p>
        <Skeleton ready={false} rows={2} />
      </section>
    );
  }

  if (grantQuery.isError || !grantQuery.data) {
    const error = grantQuery.error;
    if (
      isAgentTeamMemoryGrantsAbsent(error) ||
      (error instanceof ApiError && error.status === 403)
    ) {
      return null;
    }
    const reason = formatMessage(
      agentTeamMemoryLoadErrorReasonKey(classifyAgentTeamMemoryGrantError(error))
    );
    return (
      <section
        aria-label={formatMessage("memoryGrantsAdmin.profile.title")}
        data-testid="agent-team-memory-profile"
        className="flex min-w-0 flex-col gap-2 rounded-lg bg-sheet px-4 py-3"
      >
        <p
          role="alert"
          className="break-keep text-meta text-danger"
          data-testid="agent-team-memory-profile-error"
        >
          {formatMessage("memoryGrantsAdmin.profile.loadError", { reason })}
        </p>
        <div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="agent-team-memory-profile-retry"
            onClick={() => void grantQuery.refetch()}
          >
            {formatMessage("memoryGrants.screen.retry")}
          </Button>
        </div>
      </section>
    );
  }

  const grant = grantQuery.data;
  const canToggle = access.isAgentOwner && grant.adminGranted;
  const switchDisabled = !canToggle || offline || optOutMutation.isPending;
  const checked = grant.canReadTeamMemory;
  const describedBy = [reasonId, noteId, offline && offlineReasonId ? offlineReasonId : null]
    .filter((id): id is string => id !== null)
    .join(" ");

  const writeErrorText =
    writeError === null
      ? null
      : formatMessage(
          writeError.action === "turn_off"
            ? "memoryGrantsAdmin.profile.turnOffFailed"
            : "memoryGrantsAdmin.profile.resumeFailed",
          {
            name: agent.displayName,
            reason: formatMessage(agentTeamMemoryWriteErrorReasonKey(writeError.error)),
          }
        );

  const handleToggle = (nextChecked: boolean) => {
    if (!canToggle || offline || optOutMutation.isPending) return;
    setWriteError(null);
    const optedOut = !nextChecked;
    optOutMutation.mutate(optedOut, {
      onError: (error) => {
        setWriteError({
          action: optedOut ? "turn_off" : "resume",
          error,
        });
      },
    });
  };

  return (
    <section
      aria-labelledby={labelId}
      data-testid="agent-team-memory-profile"
      data-grant-state={grant.grantState}
      data-owner-editable={canToggle ? "true" : "false"}
      className="flex min-w-0 flex-col gap-2 rounded-lg bg-sheet px-4 py-3"
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Brain aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
          <span id={labelId} className="break-keep text-body font-medium text-ink">
            {formatMessage("memoryGrantsAdmin.profile.title")}
          </span>
        </div>
        <Switch
          testId="agent-team-memory-profile-switch"
          checked={checked}
          disabled={switchDisabled}
          aria-label={formatMessage("memoryGrantsAdmin.profile.switchAria", {
            name: agent.displayName,
          })}
          describedBy={describedBy}
          onCheckedChange={handleToggle}
        />
      </div>

      <p
        id={reasonId}
        className="break-keep text-meta text-ink-muted"
        data-testid="agent-team-memory-profile-reason"
      >
        {formatMessage(statusReasonKey(grant, access.isAgentOwner))}
      </p>

      <p
        id={noteId}
        className="break-keep text-meta text-ink-muted"
        data-testid="agent-team-memory-profile-personal-note"
      >
        {formatMessage("memoryGrantsAdmin.profile.offPersonalNote")}
      </p>

      {writeErrorText !== null && (
        <p
          role="alert"
          className="break-keep text-meta text-danger"
          data-testid="agent-team-memory-profile-write-error"
        >
          {writeErrorText}
        </p>
      )}
    </section>
  );
}
