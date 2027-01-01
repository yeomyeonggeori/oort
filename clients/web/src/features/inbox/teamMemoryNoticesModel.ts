import { isTeamMemoryAdminRole } from "@momo/core/features/memory/agentGrantsModel";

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

export { visibleMemoryNotices as filterWebTeamMemoryNotices } from "@momo/core/features/inbox/needsMe";
