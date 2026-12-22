import type { Channel, RosterMember } from "@momo/core/lib/api";
import { idKey } from "@momo/core/features/workspace/directory";
import { cn } from "@/design/lib/cn";
import { dmPeer, memberFor, memberNameParts, type Directory } from "@/features/workspace/useWorkspace";
import { myPersonalAgent } from "@/features/work/personalAgentCalling";
import { DmAvatar, DmStatusText } from "./DmAvatar";
import { SIDEBAR_ROW_REST_CLASS } from "./SidebarRow";

// =============================================================================
// 아직 대화가 없는 내 개인 에이전트의 줄 (#8124, 시안 1-1 owner 확정 2026-12-22).
//
// 「에이전트」 묶음은 없다. 켜 둔 내 개인 에이전트도 사람과 똑같이 다이렉트 메시지에 서고, 누르면 그 자리에서
// 대화가 열린다(서버가 없으면 만들고 있으면 돌려준다, `useOpenDm`). 대화가 생기면 이 줄 대신 보통의 DM 줄이 선다.
//
// 「대화가 없다」는 **보이는** DM이 아니라 내 DM 전부로 판정한다: 목록에서 숨긴 대화의 에이전트가 이 줄로
// 되살아나면 숨기기가 무반응이 된다. 폰 홈의 `agentsWithoutDm`과 같은 규칙이다.
// 「나만」 표시는 달지 않는다. 나만 부를 수 있다는 것은 연 대화가 말한다(`emptyChannelCopy`의 `onlyMe`).
// =============================================================================

export function myAgentsWithoutDm(
  members: readonly RosterMember[],
  dms: readonly Channel[],
  directory: Directory,
  selfId: string
): RosterMember[] {
  // 게스트와 역할을 아직 모르는 사람에게는 내 에이전트의 길을 세우지 않는다(ADR-0193 D24 · D26).
  const role = memberFor(directory, selfId)?.role;
  if (role !== "owner" && role !== "admin" && role !== "member") return [];
  const mine = members.filter((member) => myPersonalAgent(member, selfId) !== null);
  if (mine.length === 0) return mine;
  const paired = new Set(
    dms.flatMap((channel) => {
      const peer = dmPeer(channel, directory, selfId);
      return peer ? [idKey(peer.id)] : [];
    })
  );
  return mine.filter((member) => !paired.has(idKey(member.id)));
}

export function SidebarAgentDmRow({
  member,
  directory,
  dim,
  opening,
  nowMs,
  viewerMayAct,
  onOpen,
}: {
  member: RosterMember;
  directory: Directory;
  dim: boolean;
  opening: boolean;
  nowMs: number;
  viewerMayAct: boolean;
  onOpen: (member: RosterMember) => void;
}) {
  const name = memberNameParts(directory, member.id, member.displayName);
  return (
    <li>
      <button
        type="button"
        data-sidebar-row=""
        data-testid="agent-dm-row"
        data-agent-id={idKey(member.id)}
        data-dim={dim ? "" : undefined}
        aria-busy={opening || undefined}
        className={SIDEBAR_ROW_REST_CLASS}
        onClick={() => {
          if (!opening) onOpen(member);
        }}
      >
        <span data-row-icon="" data-icon-kind="avatar" aria-hidden="true">
          <DmAvatar member={member} nowMs={nowMs} viewerMayAct={viewerMayAct} />
        </span>
        <span className="flex min-w-0 flex-1 items-baseline gap-1">
          <span className={cn("min-w-0 truncate", !dim && "text-agent")}>{name.name}</span>
          {name.handle ? (
            <span className="min-w-0 truncate text-meta text-ink-muted" data-row-handle="">
              {name.handle}
            </span>
          ) : null}
        </span>
        <DmStatusText member={member} mayAct={viewerMayAct} nowMs={nowMs} />
      </button>
    </li>
  );
}
