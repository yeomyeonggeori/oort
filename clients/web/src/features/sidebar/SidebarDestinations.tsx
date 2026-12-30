import { Clock, Inbox, ListChecks, Sparkles, Users } from "lucide-react";
import { Link } from "react-router-dom";
import type { NeedsMe } from "@momo/core/features/inbox/needsMe";
import { LOCAL_TERMINALS_PATH, WORK_PATH } from "@momo/core/features/workbench/workTab";
import { SCHEDULED_COPY } from "@momo/core/features/scheduled/copy";
import { scheduledNavEntry } from "@momo/core/features/scheduled/model";
import { DraftsNavItem } from "@/features/drafts/DraftsNavItem";
import { useScheduled } from "@/features/scheduled/useScheduled";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocalPaneAttention } from "@/features/workbench/local/paneAttentionFeed";
import { SidebarRow } from "./SidebarRow";
import { AI_HUB_NAV } from "./workspaceNav";
import { SessionStateChip } from "./SessionStateChip";
import { destinationMarks } from "./sidebarBadge";
import type { SidebarDestinationActive } from "./sidebarDestinationsModel";

// =============================================================================
// 목록 열의 머리(#3334, #8081): 「검색과 이동」 바로 아래의 목적지 한 묶음.
//
//   인박스 · 업무 · AI · 멤버     늘 이 차례다(owner 2026-12-26, ADR-0222 증보 K8 · #8126). 접힌 레일과 ⌘K의 바닥 차례도 같다.
//   초안 · 예약됨                있을 때만 그 뒤에 선다.
//
// 「에이전트」 줄은 없다: 명부는 AI 안에 있고 옛 주소(`/agents`)는 계속 열린다. 「대화」 줄도 없다(#3662: 채널·DM 목록이
// 바로 아래에 서 있다). 「메시지 검색」 줄도 없다(⌘K 「검색과 이동」이 메시지 본문까지 덮는다, owner 2026-10-02).
// 「업무」 아래에는 이 기기에서 도는 터미널 세션 줄이 선다(데스크탑, 최대 셋, ADR-0202 D6).
//
// 이 머리는 **모든 탭에서 같은 노드·같은 자리**다. 탭이 바뀌어도 바뀌는 것은 이 아래의 본문뿐이다: 「탭을 옮기면
// 왼쪽 크롬이 통째로 바뀐다」(#3275/#3280)는 불만의 재발 방지다. 그래서 이 컴포넌트는 라우트를 읽어 줄을
// 더하고 빼지 않는다 — 읽는 것은 선택 표시와 배지뿐이다.
//
// 레일은 펼친 동안 워크스페이스 전용이고, ⌘B로 이 열이 접히면 레일이 같은 목적지 아이콘을 이어 붙인다(`WorkspaceRail`).
// =============================================================================

export function SidebarDestinations({
  active,
  needsMe,
  workAsk,
  unreadChannels = 0,
}: {
  active: SidebarDestinationActive;
  needsMe: NeedsMe;
  /** 내가 답할 것이 있다: 「업무」 줄에 점이 선다. 수는 인박스 하나가 센다. 접힌 레일과 같은 값을 셸이 준다. */
  workAsk: boolean;
  /**
   * 안 읽은 채널 수. 펼친 목록에는 줄이 없다(아래 채널·DM 줄이 수를 말한다). 접힌 레일의 대화 점과
   * 같은 입력이라 여기서도 같은 `destinationMarks`로 한 번에 푼다.
   */
  unreadChannels?: number;
}) {
  const paneEntries = useLocalPaneAttention();
  // 웹에는 로컬 터미널 레인이 없어(ADR-0190 D1) 칸이 있어도 세지 않는다. needsMe가 이미
  // 데스크탑 판정을 거친 수(`panes`)를 준다.
  const waitingPanes = paneEntries.filter((e) => e.status === "waiting" && needsMe.panes > 0);
  // 아직 안 본 끝남(「끝남」은 칸을 보면 내려간다, `paneAttention`). 웹에는 칸이 없어 비어 있다.
  const donePanes = paneEntries.filter((e) => e.status === "done");
  // 「예약됨」 줄(ADR-0208): 보낼 예정 또는 보내지 못함이 있을 때만 선다. 알약은 보내지 못한 예약의 수다.
  const formatMessage = useFormatMessage();
  const scheduled = useScheduled();
  const scheduledNav = scheduledNavEntry(scheduled.surface === "absent" ? [] : scheduled.rows);
  const marks = destinationMarks({
    needsMe,
    unreadChannels,
    workAsk,
    scheduledFailed: scheduledNav.failedCount,
  });
  // 「업무」 아래의 이 기기 세션 줄: 응답 필요가 먼저, 안 본 끝남이 뒤. 최대 셋.
  const liveRows = [...waitingPanes, ...donePanes].slice(0, 3);
  return (
    <div data-testid="sidebar-destinations" className="flex min-w-0 flex-col">
      <nav aria-label={formatMessage("sidebar.destinations.navigationLabel")}>
        <ul className="sidebar-stack">
          <SidebarRow
            to="/inbox"
            icon={<Inbox className="size-4" />}
            label={formatMessage("sidebar.destinations.inbox")}
            testId="nav-inbox"
            isActive={active.inbox}
            mentionCount={marks.inbox.pill?.count ?? 0}
            badgeLabel={needsMe.total > 0 ? formatMessage("sidebar.destinations.needsMeCount", { count: needsMe.total }) : undefined}
          />
          <SidebarRow
            to={WORK_PATH}
            icon={<ListChecks className="size-4" />}
            label={formatMessage("workItems.nav.title")}
            testId="nav-work"
            isActive={active.work}
            dot={marks.work.dot}
            badgeLabel={marks.work.dot ? formatMessage("sidebar.destinations.workAsk") : undefined}
          />
          {liveRows.map((entry) => (
            <li key={entry.paneId}>
              <Link
                to={LOCAL_TERMINALS_PATH}
                data-testid="sidebar-live-pane"
                data-status={entry.status}
                className="sidebar-row flex w-full items-center gap-2 text-left hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring"
              >
                <SessionStateChip status={entry.mark} testId="sidebar-live-pane-chip" />
                <span
                  className={
                    entry.status === "waiting"
                      ? "min-w-0 truncate text-meta font-semibold text-ink"
                      : "min-w-0 truncate text-meta text-ink"
                  }
                >
                  {formatMessage("sidebar.destinations.localSession", { name: entry.name })}
                </span>
              </Link>
            </li>
          ))}
          <SidebarRow to={AI_HUB_NAV.to} icon={<Sparkles className="size-4" />} label={AI_HUB_NAV.label} testId="nav-ai" isActive={active.ai} />
          <SidebarRow to="/directory" icon={<Users className="size-4" />} label={formatMessage("sidebar.destinations.members")} testId="nav-directory" isActive={active.directory} />
          <DraftsNavItem />
          {scheduledNav.visible && (
            <SidebarRow
              to="/scheduled"
              icon={<Clock className="size-4" />}
              label={formatMessage(SCHEDULED_COPY.nav.label)}
              testId="nav-scheduled"
              mentionCount={marks.scheduled.pill?.count ?? 0}
              badgeLabel={
                scheduledNav.badgeLabel === null
                  ? undefined
                  : formatMessage(scheduledNav.badgeLabel.key, scheduledNav.badgeLabel.values as never)
              }
            />
          )}
        </ul>
      </nav>
    </div>
  );
}
