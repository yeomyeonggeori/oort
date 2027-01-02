import { useEffect, type ReactNode } from "react";
import { Plug } from "lucide-react";
import { agentInvitesQueryKey, listAgentInvites } from "@momo/core/features/hostedAgents/api";
import {
  AGENT_INVITE_KINDS,
  agentInviteChannelReasonKey,
  agentInviteKindName,
  agentInviteMinutesLeft,
  agentInviteOwnerBadge,
  agentInvitePhase,
  agentInviteRows,
  knownAgentInviteBlock,
  type AgentInvite,
  type AgentInviteKind,
} from "@momo/core/features/hostedAgents/agentInvite";
import { ASSISTANT_NOT_IN, myAssistant, type AssistantStage, type MyAssistant } from "@momo/core/features/hostedAgents/myAssistant";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";
import { ApiError, uuidEq } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { ListGroup, StaticListRow } from "@/design/ui/list-row";
import { memberFor, useChannels, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { AgentBrandTile } from "./AgentBrandTile";
import type { AgentInviteChannel } from "./AgentInviteDialog";
import { hostedListQuery, hostedOauthAvailableQuery } from "./hostedCredentialScope";
import { OauthConnectDialog } from "./LazyOauthConnectDialog";
import { useInviteReader } from "./useMuseInvite";

const REFRESH_MS = 30_000;

/**
 * 「다른 곳에서 쓰는 에이전트」 (시안 W1, ADR-0162 증보 18 IV-U3 · U6). 초대를 받는 서버에서만 선다.
 * 아직 안 들어온 초대와 두 번 쓰인 초대가 위에, 새로 초대할 종류가 아래에 선다.
 *
 * 이 채널에 초대할 수 없다는 것을 화면이 이미 알면(비공개 · 게스트) 단추를 잠그고 까닭과 다른 길을 곁에 세운다. 모르면 서버의 답을 따른다.
 *
 * 차례는 부르면 깨어나는 닷츠 · 그록봇이 먼저이고, 열어 둔 동안에만 답하는 뮤즈가 끝이다(#8092). 닷츠는 초대가 아니라 로그인으로 붙는다: 서버가 문을 열었을 때만 서고, 채널은 승인 화면에서 고르므로 이 채널의 까닭으로
 * 잠기지 않는다. 내 것이 이미 들어와 있으면 여기에 또 서지 않는다: 이 채널에 앉히는 줄은 위의 「팀 에이전트」와 「사람」 칸에 있다.
 */
export function AgentInviteSection({
  channelId,
  isAdmin,
  offline,
  query,
  directory,
  onInvite,
  onOpenInvite,
  onBringDots,
  onOtherWay,
}: {
  channelId: string;
  isAdmin: boolean;
  offline: boolean;
  query: string;
  directory: Directory;
  /** `again`은 끊겼거나 안 들어온 그 에이전트다. 이름을 이어 쓴다. */
  onInvite: (kind: AgentInviteKind, again?: { displayName: string; handle: string }) => void;
  /** `channel`은 이 채널이 아닌 곳의 초대일 때만 온다. */
  onOpenInvite: (invite: AgentInvite, channel?: AgentInviteChannel) => void;
  /** 닷츠의 주소 연결 창. */
  onBringDots: (bring: { resume: HostedAgentConnection | null; again: boolean }) => void;
  /** 초대로 들일 수 없는 채널에서 지금의 연결 안내로 간다. */
  onOtherWay: () => void;
}) {
  const { workspaceId, session } = useSession();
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
  const connections = useGuardedCachedQuery({ ...hostedListQuery(workspaceId), enabled: isAdmin, refetchInterval: REFRESH_MS });
  // 목록과 같은 읽기의 다른 칸이다(요청 0). 문이 닫혔거나 모르면 닷츠 줄은 서지 않는다.
  const dotsOpen = useGuardedCachedQuery({ ...hostedOauthAvailableQuery(workspaceId), enabled: isAdmin }).data === true;
  const reader = useInviteReader();
  // 누르면 바로 그 창이 서게, 줄이 서는 동안 받아 둔다.
  useEffect(() => {
    if (dotsOpen) void OauthConnectDialog.preload();
  }, [dotsOpen]);
  const { groups } = useChannels(workspaceId);
  const block = isAdmin ? knownAgentInviteBlock(groups.channels.find((row) => uuidEq(row.id, channelId)), directory.members) : null;

  const now = Date.now();
  const wanted = query.trim().toLowerCase();
  const matches = (...words: string[]) => wanted === "" || words.some((word) => word.toLowerCase().includes(wanted));
  const standing = agentInviteRows(invites.data ?? [], connections.data ?? null, now);
  const rows = standing
    .map((invite) => {
      const member = memberFor(directory, invite.agentMemberId);
      return { invite, name: member?.displayName ?? formatMessage("hostedAgents.wizard.defaultName"), handle: member?.handle ?? "", product: member?.product };
    })
    .filter((row) => matches(row.name, row.handle));

  const inviteLocked = !isAdmin || block !== null || offline;
  const inviteOf = (kind: AgentInviteKind, again?: MyAssistant["member"]): KindRow => ({
    kind,
    label: formatMessage("hostedAgents.invite.action"),
    locked: inviteLocked,
    because: !isAdmin || block !== null,
    go: () => onInvite(kind, again),
  });
  const mine = (id: "muse" | "dots") =>
    myAssistant(id, { members: directory.members, connections: connections.data ?? null, viewerId: session.member.id, formatMessage, nowMs: now });
  /** 아직 안 들어온 비서의 줄. 이 채널에 매이지 않아서 이 채널의 까닭으로 잠기지 않는다. */
  const notInRow = (kind: AgentInviteKind, stage: Exclude<AssistantStage, "in">, go: () => void): KindRow => ({
    kind,
    says: formatMessage(ASSISTANT_NOT_IN[stage].says),
    label: formatMessage(ASSISTANT_NOT_IN[stage].label),
    locked: offline,
    go,
  });
  const museRows = (): KindRow[] => {
    const muse = mine("muse");
    if (muse === null) return [inviteOf("muse")];
    // 아직 모르거나, 들어와 있거나, 위에 그 초대의 줄이 이미 서 있다.
    if (muse === "unknown" || muse.stage === "in" || standing.some((row) => uuidEq(row.agentMemberId, muse.member.id))) return [];
    if (muse.stage !== "waiting") return [inviteOf("muse", muse.member)];
    // 다른 채널의 초대가 기다리고 있다. 하나 더 만들지 않고 그 초대를 연다. 이 채널의 목록을 못 읽었으면 어느 쪽인지 모른다.
    const inviteId = muse.connection.inviteId;
    if (invites.data === undefined || inviteId === undefined) return [];
    const row = notInRow("muse", muse.stage, () => {
      void reader.read(inviteId).then((found) => found && onOpenInvite(found.invite, found.channel));
    });
    return [{ ...row, busy: reader.busy, ...(reader.failed && { says: formatMessage("hostedAgents.invite.checkFailed") }) }];
  };
  const dotsRows = (): KindRow[] => {
    const dots = dotsOpen ? mine("dots") : "unknown";
    if (dots === "unknown" || dots?.stage === "in") return [];
    if (dots === null) return [{ ...inviteOf("dots"), locked: offline, because: false, go: () => onBringDots({ resume: null, again: false }) }];
    const waiting = dots.stage === "waiting";
    return [notInRow("dots", dots.stage, () => onBringDots({ resume: waiting ? dots.connection : null, again: !waiting }))];
  };
  const kinds = [...dotsRows(), ...AGENT_INVITE_KINDS.flatMap((kind) => (kind === "muse" ? museRows() : [inviteOf(kind)]))]
    .map((row) => ({ ...row, name: agentInviteKindName(formatMessage, row.kind) }))
    .filter((row) => matches(row.name));
  if (rows.length === 0 && kinds.length === 0) return null;

  return (
    <div className="flex flex-col gap-2">
      <ListGroup label={formatMessage("hostedAgents.invite.outsideGroup")} surface="sheet" testId="agent-invite-section">
        {rows.map(({ invite, name, product }) => {
          const scopeBadge = agentInviteOwnerBadge(
            invite,
            directory,
            session.member.id,
            formatMessage("hostedAgents.invite.scopePersonal")
          );
          const subtitle = [scopeBadge, inviteRowLine(formatMessage, invite, now)].filter(Boolean).join(" · ");
          return (
          <StaticListRow
            key={invite.id}
            data-testid="agent-invite-row"
            data-phase={agentInvitePhase(invite, now)}
            leading={<AgentBrandTile verifiedBrandBadge={product} size="sm" />}
            title={<span className="min-w-0 truncate font-semibold text-ink">{name}</span>}
            subtitle={subtitle}
            trailing={
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="tap-target shrink-0"
                aria-label={formatMessage("hostedAgents.invite.title", { name })}
                onClick={() => onOpenInvite(invite)}
                data-testid="agent-invite-open"
              >
                {formatMessage("hostedAgents.invite.open")}
              </Button>
            }
          />
          );
        })}
        {kinds.map(({ kind, name, says, label, locked, because, busy, go }) => (
          <StaticListRow
            key={kind}
            data-testid={`agent-invite-kind-${kind}`}
            leading={KIND_MARK[kind]}
            title={<span className="min-w-0 truncate font-semibold text-ink">{name}</span>}
            subtitle={says ?? (KIND_DETAIL[kind] && formatMessage(KIND_DETAIL[kind]))}
            trailing={
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className={cn("tap-target shrink-0", locked && "opacity-50")}
                busy={busy}
                aria-label={says === undefined ? formatMessage("hostedAgents.invite.title", { name }) : `${name} ${label}`}
                aria-disabled={locked || undefined}
                aria-describedby={because ? "agent-invite-locked" : undefined}
                onClick={() => {
                  if (!locked) go();
                }}
                data-testid={`agent-invite-${kind}`}
              >
                {label}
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

/** 새로 데려올 종류 한 줄. */
interface KindRow {
  kind: AgentInviteKind;
  /** 이름 아래에 서는 지금 상태. 처음 데려오는 줄에는 없다. */
  says?: string;
  label: string;
  locked: boolean;
  /** 잠긴 까닭이 묶음 아래에 서 있다. */
  because?: boolean;
  busy?: boolean;
  go: () => void;
}

/** 이름만으로는 모르는 것 한 줄. */
const KIND_DETAIL: Partial<Record<AgentInviteKind, PlainMessageKey>> = {
  generic: "hostedAgents.invite.genericDetail",
  muse: "hostedAgents.picker.museOpenOnly",
};

/** 우리가 가진 제품 안내용 그림. 그림이 없는 종류는 기본 얼굴이다. */
const KIND_MARK: Partial<Record<AgentInviteKind, ReactNode>> = {
  muse: <AgentBrandTile verifiedBrandBadge="muse" size="sm" />,
  dots: <AgentBrandTile verifiedBrandBadge="dots" size="sm" />,
  hermes: <AgentBrandTile verifiedBrandBadge="hermes" size="sm" />,
  grok: <AgentBrandTile verifiedBrandBadge="grokbot" size="sm" />,
  generic: (
    <span aria-hidden="true" className="grid size-8 place-items-center rounded-md bg-agent-soft text-agent">
      <Plug className="size-4" />
    </span>
  ),
};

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
