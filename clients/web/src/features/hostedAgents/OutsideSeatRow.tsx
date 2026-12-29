import { Loader2, MessageSquare } from "lucide-react";
import { agentOwnerBadge } from "@momo/core/features/agents/agentOwner";
import type { Directory } from "@momo/core/features/workspace/directory";
import type { RosterMember } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Avatar } from "@/features/timeline/MessageRow";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { ChannelSeats, SeatLine } from "./useChannelSeats";

/** 연결이 끊겼다는 칸 머리의 한 줄. 잠긴 단추의 까닭이다. */
export const QUICK_ADD_OFFLINE_ID = "quick-add-offline";

/** 바깥 에이전트의 이름 아래 한 줄. 읽는 중에는 같은 높이의 막대가 서서, 글이 와도 목록이 움직이지 않는다. */
export function SeatLineText({ line, place, className }: {
  line: SeatLine;
  /** 어느 채널의 말인지 자리만으로는 모를 때 앞에 선다(「#배송 · 처음 부를 때 한 번 물어요」). */
  place?: string;
  className?: string;
}) {
  const formatMessage = useFormatMessage();
  if (line === null) return null;
  if (line === "loading") {
    return (
      <span aria-hidden="true" className={cn("block h-lh text-meta", className)} data-testid="seat-line-loading">
        <span className="inline-block h-2 w-pane-sm max-w-full rounded-sm bg-surface-hover align-middle" />
      </span>
    );
  }
  const seated = line.key === "hostedAgents.quickAdd.addedToChannel" || line.key === "hostedAgents.quickAdd.seatedAsks";
  return (
    <p
      className={cn(
        "break-keep text-meta [overflow-wrap:anywhere]",
        line.key === "hostedAgents.quickAdd.unknownScopeTitle" ? "text-warn" : "text-ink-muted",
        className
      )}
      role={seated ? "status" : undefined}
      data-testid={seated ? "seat-result" : "seat-reads"}
    >
      {place === undefined ? null : `${place} · `}
      {formatMessage(line.key, line.values as never)}
    </p>
  );
}

/**
 * 「팀 에이전트」 묶음의 바깥 에이전트 한 줄(시안 「다른 채널에」, #8092). 단추는 앉힌 뒤에도 같은 단추라 누른 자리의 초점이 남는다.
 */
export function OutsideSeatRow({ member, directory, seats, offline, onAdded, onGoToChannel }: {
  member: RosterMember;
  directory: Directory;
  seats: ChannelSeats;
  offline: boolean;
  onAdded?: (handle: string) => void;
  onGoToChannel: () => void;
}) {
  const { session } = useSession();
  const formatMessage = useFormatMessage();
  const seated = seats.seated(member.id);
  const pending = seats.pendingIds.has(member.id);
  const failure = seats.failures.get(member.id);
  const locked = offline && !seated;
  /** 두 사람이 같은 비서를 데려왔으면 이름만으로는 갈리지 않는다. 곁의 카드가 계정을 적는 그 줄이다. */
  const owner = agentOwnerBadge(member, directory, session.member.id, formatMessage("hostedAgents.invite.scopePersonal"));
  const add = async () => {
    if (!locked && (await seats.add(member.id))) onAdded?.(member.handle);
  };
  return (
    <div className="flex flex-wrap items-center gap-3 p-3" data-testid="outside-seat-row" data-member-id={member.id}>
      <Avatar member={member} className="size-control-lg" faceSize={40} />
      <div className="flex min-w-action flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-words font-semibold text-agent">{member.displayName}</span>
          <span className="inline-flex shrink-0 items-center rounded-full bg-surface-muted px-2 py-1 text-meta font-semibold text-ink-muted">
            {formatMessage("hostedAgents.quickAdd.chipTeam")}
          </span>
        </div>
        {owner !== null && (
          <p className="text-meta text-ink-muted [overflow-wrap:anywhere]" data-testid="outside-seat-owner">
            {`@${member.handle} · ${owner}`}
          </p>
        )}
        <SeatLineText line={seats.line(member)} />
        {failure !== undefined && (
          <p className="break-keep text-meta text-danger" role="alert" data-testid="outside-seat-error">
            {failure}
          </p>
        )}
      </div>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className={cn("ml-auto shrink-0", locked && "opacity-50 hover:opacity-50")}
        aria-disabled={locked || undefined}
        aria-describedby={locked ? QUICK_ADD_OFFLINE_ID : undefined}
        aria-busy={pending || undefined}
        aria-label={formatMessage(seated ? "hostedAgents.quickAdd.goToChannelAria" : "hostedAgents.quickAdd.addActionAria", {
          name: member.displayName,
          handle: member.handle,
        })}
        onClick={seated ? onGoToChannel : () => void add()}
        data-testid={seated ? "quick-add-go-channel" : "outside-seat-add"}
      >
        {seated ? (
          <MessageSquare className="size-4" aria-hidden="true" />
        ) : (
          pending && <Loader2 className="spinner-busy size-4" aria-hidden="true" />
        )}
        {formatMessage(
          seated ? "hostedAgents.quickAdd.goToChannel" : pending ? "hostedAgents.quickAdd.adding" : "hostedAgents.quickAdd.addAction"
        )}
      </Button>
    </div>
  );
}
