import { Link } from "react-router-dom";
import type { RosterMember } from "@momo/core/lib/api";
import { MemberAvatar } from "@/features/common/MemberAvatar";

/**
 * 에이전트 이름 줄(#8108): 얼굴과 이름만 서고, 누르면 그 에이전트의 상세가 열린다. 팀 키인지 개인 연결인지는 상세가 말한다.
 * 개요의 「활동 중인 에이전트」와 Hermes 카드의 「다른 에이전트」가 함께 쓴다.
 */
export function AgentNameLinks({
  agents,
  labelledBy,
  testId,
}: {
  agents: readonly RosterMember[];
  labelledBy: string;
  testId: string;
}) {
  return (
    <ul
      aria-labelledby={labelledBy}
      className="-mx-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-label text-ink"
      data-testid={testId}
    >
      {agents.map((member) => (
        <li key={member.id} className="flex min-w-0">
          <Link
            to={`/agents?agent=${encodeURIComponent(member.id)}`}
            className="press tap-target inline-flex min-w-0 items-center gap-2 rounded-md px-1 py-1 font-medium hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring"
            data-testid={`agent-name-link-${member.handle}`}
          >
            <MemberAvatar member={member} size="sm" />
            <span className="truncate">{member.displayName}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
