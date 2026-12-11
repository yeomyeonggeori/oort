import { Link } from "react-router-dom";
import { Plus } from "lucide-react";
import type { MembershipRole, RosterMember } from "@momo/core/lib/api";
import {
  AI_CONNECT_HUB_PATH,
  LOCAL_AGENT_REENTRY_PATH,
} from "@momo/core/features/commands/registry";
import { StatusChip } from "@/design/ui/status-chip";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { myPersonalAgent } from "@/features/work/personalAgentCalling";

// =============================================================================
// 사이드바의 「에이전트」 줄 (#6840, 시안 O6).
//
// 내 개인 에이전트가 켜져 있으면 그 이름과 「나만」이 서고(누르면 내 도구 화면), 없으면 「에이전트
// 연결」 줄이 서서 누르면 에이전트 연결 장(재진입 `/ai-connect?from=agents` — 명령 팔레트의 「내 컴퓨터의
// 에이전트」와 같은 주소)이 열린다. 두 줄 모두 링크라 사이드바 행과 같은 꼴이다.
// - 게스트에게는 서지 않는다(ADR-0193 D24 · D26: 게스트에게는 내 에이전트의 길을 세우지 않는다).
// - 명부를 읽는 중이거나 못 읽었거나 역할을 모르면 서지 않는다(닫힌 쪽으로 틀린다).
// - 「연결됨」이라고 말하지 않는다(그 낱말은 D24의 「남은 걸음 0」에만 쓴다). 이 줄은 서버가 켜진
//   것으로 돌려준 내 개인 에이전트의 이름만 말한다.
// =============================================================================

const ROW_CLASS =
  "tap-target sidebar-row flex w-full items-center gap-2 text-left hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring";

/** 이 줄이 설 수 있는 역할(게스트 · 모름은 서지 않는다). */
function sidebarAgentRowAllowed(role: MembershipRole | undefined): boolean {
  return role === "owner" || role === "admin" || role === "member";
}

export function SidebarMyAgent({
  rosterReady,
  members,
  selfId,
  role,
}: {
  rosterReady: boolean;
  members: readonly RosterMember[];
  selfId: string;
  role: MembershipRole | undefined;
}) {
  const formatMessage = useFormatMessage();
  if (!rosterReady || !sidebarAgentRowAllowed(role)) return null;
  const mine = members
    .map((member) => myPersonalAgent(member, selfId))
    .find((agent) => agent !== null);
  return (
    <div className="flex flex-col gap-1 pt-2" data-testid="sidebar-my-agent">
      <h2 className="px-2 text-meta font-semibold text-ink-muted">
        {formatMessage("onboarding.startCards.sidebarAgents")}
      </h2>
      {mine ? (
        <Link
          to={AI_CONNECT_HUB_PATH}
          className={ROW_CLASS}
          data-testid="sidebar-my-agent-row"
        >
          <span className="min-w-0 flex-1 truncate">{mine.label}</span>
          <StatusChip tone="agent">{formatMessage("onboarding.startCards.sidebarOnlyMe")}</StatusChip>
        </Link>
      ) : (
        <Link
          to={LOCAL_AGENT_REENTRY_PATH}
          className={cn(ROW_CLASS, "text-ink-muted")}
          data-testid="sidebar-my-agent-connect"
        >
          <Plus className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            {formatMessage("onboarding.startCards.sidebarConnect")}
          </span>
        </Link>
      )}
    </div>
  );
}
