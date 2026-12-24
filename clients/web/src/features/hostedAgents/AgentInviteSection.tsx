import { Plug } from "lucide-react";
import { agentInvitesQueryKey, listAgentInvites } from "@momo/core/features/hostedAgents/api";
import {
  AGENT_INVITE_KINDS,
  agentInviteChannelReasonKey,
  agentInviteMinutesLeft,
  agentInvitePhase,
  agentInviteRows,
  knownAgentInviteBlock,
  type AgentInvite,
  type AgentInviteKind,
} from "@momo/core/features/hostedAgents/agentInvite";
import type { LocaleService } from "@momo/core/i18n";
import { ApiError, uuidEq } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { ListGroup, StaticListRow } from "@/design/ui/list-row";
import { memberFor, useChannels, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { AgentBrandTile } from "./AgentBrandTile";
import { hostedListQuery } from "./hostedCredentialScope";

const REFRESH_MS = 30_000;

/**
 * 「다른 곳에서 쓰는 에이전트」 (시안 W1, ADR-0162 증보 18 IV-U3 · U6). 초대를 받는 서버에서만 선다.
 * 아직 안 들어온 초대와 두 번 쓰인 초대가 위에, 새로 초대할 종류가 아래에 선다.
 *
 * 이 채널에 초대할 수 없다는 것을 화면이 이미 알면(비공개 · 게스트) 단추를 잠그고 까닭과 다른 길을 곁에 세운다. 모르면 서버의 답을 따른다.
 */
export function AgentInviteSection({
  channelId,
  isAdmin,
  offline,
  query,
  directory,
  onInvite,
  onOpenInvite,
  onOtherWay,
}: {
  channelId: string;
  isAdmin: boolean;
  offline: boolean;
  query: string;
  directory: Directory;
  onInvite: (kind: AgentInviteKind) => void;
  onOpenInvite: (invite: AgentInvite) => void;
  /** 초대로 들일 수 없는 채널에서 지금의 연결 안내로 간다. */
  onOtherWay: () => void;
}) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const invites = useGuardedCachedQuery({
    queryKey: agentInvitesQueryKey(workspaceId, channelId),
    queryFn: async () => {
      const answer = await listAgentInvites(workspaceId, channelId);
      if (answer.kind === "refused" && answer.code === "forbidden") throw new ApiError(403, "forbidden");
      if (answer.kind !== "ok") throw new Error("invites not read");
      return answer.invites;
    },
    enabled: isAdmin,
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  const connections = useGuardedCachedQuery({ ...hostedListQuery(workspaceId), enabled: isAdmin });
  const { groups } = useChannels(workspaceId);
  const block = isAdmin ? knownAgentInviteBlock(groups.channels.find((row) => uuidEq(row.id, channelId)), directory.members) : null;

  const now = Date.now();
  const wanted = query.trim().toLowerCase();
  const matches = (...words: string[]) => wanted === "" || words.some((word) => word.toLowerCase().includes(wanted));
  const rows = agentInviteRows(invites.data ?? [], connections.data ?? null, now)
    .map((invite) => {
      const member = memberFor(directory, invite.agentMemberId);
      return { invite, name: member?.displayName ?? formatMessage("hostedAgents.wizard.defaultName"), handle: member?.handle ?? "" };
    })
    .filter((row) => matches(row.name, row.handle));
  const kinds = AGENT_INVITE_KINDS.map((kind) => ({
    kind,
    name:
      kind === "hermes"
        ? "Hermes"
        : formatMessage(kind === "grok" ? "hostedAgents.quickAdd.guideGrokName" : "hostedAgents.quickAdd.guideGenericName"),
  })).filter((row) => matches(row.name));
  if (rows.length === 0 && kinds.length === 0) return null;

  const locked = !isAdmin || block !== null || offline;
  const buttonClass = "shrink-0 bg-surface shadow-sm hover:bg-surface-hover";
  return (
    <div className="flex flex-col gap-2">
      <ListGroup label={formatMessage("hostedAgents.invite.outsideGroup")} surface="sheet" testId="agent-invite-section">
        {rows.map(({ invite, name }) => (
          <StaticListRow
            key={invite.id}
            data-testid="agent-invite-row"
            data-phase={agentInvitePhase(invite, now)}
            leading={<AgentBrandTile verifiedBrandBadge={null} size="sm" />}
            title={<span className="min-w-0 truncate font-semibold text-ink">{name}</span>}
            subtitle={inviteRowLine(formatMessage, invite, now)}
            trailing={
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={buttonClass}
                aria-label={formatMessage("hostedAgents.invite.title", { name })}
                onClick={() => onOpenInvite(invite)}
                data-testid="agent-invite-open"
              >
                {formatMessage("hostedAgents.invite.open")}
              </Button>
            }
          />
        ))}
        {kinds.map(({ kind, name }) => (
          <StaticListRow
            key={kind}
            data-testid={`agent-invite-kind-${kind}`}
            leading={
              kind === "generic" ? (
                <span aria-hidden="true" className="grid size-8 place-items-center rounded-md bg-agent-soft text-agent">
                  <Plug className="size-4" />
                </span>
              ) : (
                <AgentBrandTile verifiedBrandBadge={kind === "grok" ? "grokbot" : null} size="sm" />
              )
            }
            title={<span className="min-w-0 truncate font-semibold text-ink">{name}</span>}
            subtitle={kind === "generic" ? formatMessage("hostedAgents.invite.genericDetail") : undefined}
            trailing={
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={cn(buttonClass, locked && "opacity-50")}
                aria-label={formatMessage("hostedAgents.invite.title", { name })}
                aria-disabled={locked || undefined}
                aria-describedby={!isAdmin || block !== null ? "agent-invite-locked" : undefined}
                onClick={() => {
                  if (!locked) onInvite(kind);
                }}
                data-testid={`agent-invite-${kind}`}
              >
                {formatMessage("hostedAgents.invite.action")}
              </Button>
            }
          />
        ))}
      </ListGroup>
      {!isAdmin && (
        <p id="agent-invite-locked" className="break-keep text-meta text-ink-muted" data-testid="agent-invite-locked">
          {formatMessage("hostedAgents.invite.adminOnly")}
        </p>
      )}
      {block !== null && (
        <div className="flex flex-wrap items-center gap-2" data-testid="agent-invite-channel-locked">
          <p id="agent-invite-locked" className="min-w-0 flex-1 break-keep text-meta text-ink-muted">
            {formatMessage(agentInviteChannelReasonKey(block))}
          </p>
          <Button type="button" size="sm" variant="secondary" onClick={onOtherWay} data-testid="agent-invite-other-way">
            {formatMessage("hostedAgents.invite.otherWay")}
          </Button>
        </div>
      )}
    </div>
  );
}

function inviteRowLine(formatMessage: LocaleService["formatMessage"], invite: AgentInvite, now: number): string {
  switch (agentInvitePhase(invite, now)) {
    case "waiting":
      return formatMessage("hostedAgents.invite.waiting", { minutes: String(agentInviteMinutesLeft(invite, now)) });
    case "joining":
      return formatMessage("hostedAgents.invite.joining");
    case "reused":
      return formatMessage("hostedAgents.invite.reusedTitle");
    case "expired":
      return formatMessage("hostedAgents.invite.expiredTitle");
    default:
      return formatMessage("hostedAgents.invite.closedTitle");
  }
}
