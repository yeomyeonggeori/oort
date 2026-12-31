import {visibleMemoryNotices} from '@momo/core/features/inbox/needsMe';
import {isTeamMemoryAdminRole} from '@momo/core/features/memory/agentGrantsModel';
import type {MembershipRole} from '@momo/core/lib/api';

export function canShowTeamMemoryNoticeEntry(input: {
  teamMemoryProvided: boolean;
  directoryReady: boolean;
  role: MembershipRole | undefined;
  hasHandler: boolean;
}): boolean {
  return (
    input.teamMemoryProvided &&
    input.directoryReady &&
    isTeamMemoryAdminRole(input.role) &&
    input.hasHandler
  );
}

export const filterVisibleTeamMemoryNotices = visibleMemoryNotices;
