import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { deriveAdminTeamMemoryGrantsEntry, isTeamMemoryAdminRole, type AgentTeamMemoryGrant } from "@momo/core/features/memory/agentGrantsModel";
import { grantFailureKey, grantPage, type GrantChange, type GrantRow } from "@momo/core/features/memory/agentGrantPage";
import type { MemoryOperatorSwitches } from "@momo/core/features/memory/model";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import type { MembershipRole, RosterMember } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { Card } from "@/design/ui/card";
import { Switch } from "@/design/ui/switch";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { queryView, useAgentTeamMemoryGrants, useChangeAgentMemory, useMemorySettings } from "./useMemory";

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

export const AGENT_MEMORY_PATH = "/ai/memory#agent-grants";

export function AgentTeamMemoryGrantsSection({
  workspaceId, role, directory, offline, offlineReasonId, operatorSwitches, fromAsk,
}: {
  workspaceId: string;
  role: MembershipRole | undefined;
  directory: Directory;
  offline: boolean;
  offlineReasonId?: string;
  operatorSwitches?: MemoryOperatorSwitches;
  fromAsk?: boolean;
}) {
  const t = useFormatMessage();
  const teamMemoryProvided = isSurfaceProvided("teamMemory");
  const enabled = teamMemoryProvided && isTeamMemoryAdminRole(role);
  const grants = useAgentTeamMemoryGrants(workspaceId, enabled);
  const settings = useMemorySettings(workspaceId, enabled && !operatorSwitches);
  const write = useChangeAgentMemory(workspaceId);
  const entry = deriveAdminTeamMemoryGrantsEntry({
    teamMemoryProvided, role, query: queryView({ ...grants, data: grants.data?.agents }),
  });
  if (!entry.showEntry) {
    return enabled && grants.isError
      ? <InlineBanner tone="neutral" message={t(entry.kind === "hidden" ? "memoryGrants.error.unavailableOrForbidden" : "memoryGrants.screen.notProvided")} />
      : null;
  }
  const page = grants.data && grantPage(grants.data, operatorSwitches ?? settings.data?.operatorSwitches,
    t, write.isPending ? write.variables : undefined);
  const failed = write.isError ? write.variables : undefined;
  const failedId = failed?.kind === "agent" ? failed.id : failed ? "all" : null;
  const byId = new Map(grants.data?.agents.map(g => [g.agentId, g]));

  function row(item: GrantRow, seq?: number) {
    const grant = byId.get(item.id);
    const detail = failedId === item.id ? t(grantFailureKey(write.error)) : item.detail;
    const id = "memory-agent-grant-switch-" + item.id;
    const onChange = (on: boolean) => {
      if (offline || write.isPending || item.locked) return;
      const change: GrantChange = seq === undefined
        ? { kind: "agent", on, id: item.id }
        : { kind: "default", on, seq, place: fromAsk ? "one_time_ask" : "settings" };
      write.mutate(change);
    };
    return (
      <li key={item.id} className="group flex min-w-0 items-center gap-3">
        {grant && <MemberAvatar member={memberFor(directory, item.id) ?? fallbackAgentMember(workspaceId, grant)} off={item.locked} />}
        <div className="flex min-h-control-lg min-w-0 flex-1 items-center gap-3 border-b border-line py-2 group-last:border-b-0">
          <label htmlFor={item.locked ? undefined : id} className={cn("min-w-0 flex-1 break-keep wrap-anywhere py-1 text-body",
            !grant && "font-semibold", item.locked && "text-ink-muted")}>
            <span id={id + "-title"}>{item.title}</span>
            {detail && (
              <span role={failedId === item.id ? "alert" : undefined} id={id + "-detail"}
                className={cn("block text-meta", failedId === item.id ? "text-danger" : "text-ink-muted")}>
                {detail}
              </span>
            )}
          </label>
          {!item.locked && (
            <Switch id={id} testId={"memory-agent-grant-switch-" + (grant?.handle ?? "all")}
              checked={item.checked} onCheckedChange={onChange} disabled={offline || write.isPending}
              labelledBy={id + "-title"} describedBy={offline ? offlineReasonId : detail ? id + "-detail" : undefined} />
          )}
        </div>
      </li>
    );
  }

  return (
    <section id={AGENT_TEAM_MEMORY_GRANTS_SECTION_ID} data-testid="memory-agent-grants"
      aria-labelledby="agent-memory-title" aria-busy={write.isPending}
      className="mx-auto flex w-full max-w-pane-md flex-col gap-4">
      <div className="flex flex-col gap-2 px-4">
        <h2 id="agent-memory-title" className="text-title font-semibold text-ink">{t("memoryGrantsAdmin.page.title")}</h2>
        <p className="text-body text-ink-muted">{t("memoryGrantsAdmin.page.lead")}</p>
      </div>
      {offline && !offlineReasonId && <InlineBanner tone="neutral" message={t("memoryGrants.screen.offline")} />}
      {entry.kind === "loading" && !offline && <Skeleton ready={false} rows={4} />}
      {entry.kind === "error" && !offline && (
        <InlineBanner tone="error" message={t("memoryGrants.screen.loadError")} actionLabel={t("common.action.retry")}
          onAction={() => void grants.refetch()} />
      )}
      {entry.kind === "ready" && entry.agents.length === 0 && (
        <EmptyInvite headline={t("memoryGrants.screen.empty")} detail={t("memoryGrants.screen.emptyDetail")} />
      )}
      {page && grants.data?.agents.length ? (
        <>
          {page.confidential && <p role="status" className="px-4 text-body text-ink-muted">{t("memoryGrantsAdmin.page.confidential")}</p>}
          {page.all && <Card className="px-4"><ul>{row(page.all, page.all.seq)}</ul></Card>}
          {page.inside.length > 0 && <Card className="px-4"><ul>{page.inside.map(item => row(item))}</ul></Card>}
          {page.outside.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="px-4 text-meta font-semibold text-ink-muted">{t("memoryGrantsAdmin.page.separate")}</h3>
              <Card className="px-4"><ul>{page.outside.map(item => row(item))}</ul></Card>
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
