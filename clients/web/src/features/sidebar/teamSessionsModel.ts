import type { SharedWorkSession } from "@momo/core/lib/api";
import { isFinishedState, ownedBy } from "@momo/core/features/workbench/teamBoard";
import type { PlainMessageKey } from "@momo/core/i18n";

export type TeamFilter = "all" | "mine" | "waiting";

export const TEAM_FILTER_LABEL: Readonly<Record<TeamFilter, PlainMessageKey>> = {
  all: "sidebar.teamFilter.all",
  mine: "sidebar.teamFilter.mine",
  waiting: "sidebar.teamFilter.waiting",
};

export function filterTeamSessions(
  items: readonly SharedWorkSession[],
  filter: TeamFilter,
  selfMemberId: string
): SharedWorkSession[] {
  const live = items.filter((i) => !isFinishedState(i.state));
  if (filter === "mine") return ownedBy(live, selfMemberId);
  if (filter === "waiting") return live.filter((i) => i.state === "waiting");
  return live;
}
