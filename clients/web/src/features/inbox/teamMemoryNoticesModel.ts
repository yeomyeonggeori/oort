import { isTeamMemoryAdminRole } from "@momo/core/features/memory/agentGrantsModel";
import type { TeamMemoryAdminNotice } from "@momo/core/features/inbox/serverInbox";
import type { MembershipRole } from "@momo/core/lib/api";

// =============================================================================
// 웹 인박스 팀 기억 관리자 알림(G3 · G5) 표시·필터 순수 판정 (#7412).
// =============================================================================

export function canShowWebTeamMemoryNotices(input: {
  teamMemoryProvided: boolean;
  directoryReady: boolean;
  role: MembershipRole | undefined;
}): boolean {
  return (
    input.teamMemoryProvided &&
    input.directoryReady &&
    isTeamMemoryAdminRole(input.role)
  );
}

export function filterWebTeamMemoryNotices(
  notices: readonly TeamMemoryAdminNotice[],
  filter: string,
  canShow: boolean
): readonly TeamMemoryAdminNotice[] {
  if (!canShow || notices.length === 0) return [];
  if (filter === "all" || filter === "task") return notices;
  if (filter === "unread") return notices.filter((notice) => notice.readAtMs === null);
  return [];
}
