import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {MessageService} from '@momo/core/i18n/types';
import type {MembershipRole} from '@momo/core/lib/api';
import type {TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';
import {
  AGENT_TEAM_MEMORY_CALLABLE_EXTRA_KEYS,
  AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS,
  AGENT_TEAM_MEMORY_GRANT_FIELD_KEYS,
  AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS,
  agentTeamMemoryCallableByKey,
  agentTeamMemoryClassificationKey,
  agentTeamMemoryExecutionPlaceSummaryKey,
  agentTeamMemoryGrantStateKey,
  agentTeamMemoryModelLicenseOwnerKey,
} from '@momo/core/features/memory/agentGrantsCopyKeys';
import {
  agentExecutionSide,
  isTeamMemoryAdminRole,
  type AgentTeamMemoryGrant,
} from '@momo/core/features/memory/agentGrantsModel';

// =============================================================================
// Pure presentation helpers for the phone team-memory grant page (#7411,
// ADR-0196 · ADR-0229 D2 · D3). Zero direct user-visible strings: every label
// resolves through `@momo/core` dictionary keys across all seven locales.
// =============================================================================

type FormatMessage = MessageService['formatMessage'];

/**
 * Gate deciding whether the phone inbox may surface the team-memory grant
 * entry notice. Non-admins (member, guest, unknown role), disabled surface,
 * and unready directory always close to `false`.
 */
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

/**
 * Filters server admin notices for the active phone inbox chip.
 * Visible only in `all` and `unread` (when unread) for workspace admins.
 */
export function filterVisibleTeamMemoryNotices(
  notices: readonly TeamMemoryAdminNotice[],
  tab: string,
  canShow: boolean,
): readonly TeamMemoryAdminNotice[] {
  if (!canShow || notices.length === 0) return [];
  if (tab === 'all') return notices;
  if (tab === 'unread') return notices.filter(notice => notice.readAtMs === null);
  return [];
}

/**
 * Compact second line for one agent row on the phone grant list (scene G6 ②):
 * classification · owner (when present) · execution place (3-way) · caller/opt-out fact.
 * Never fabricates fields omitted by the server.
 */
export function formatPhoneGrantRowDetail(
  grant: AgentTeamMemoryGrant,
  formatMessage: FormatMessage,
): string {
  const parts: string[] = [
    formatMessage(agentTeamMemoryClassificationKey(grant)),
  ];
  if (grant.owner !== undefined) {
    const ownerLabel = formatMessage(AGENT_TEAM_MEMORY_GRANT_FIELD_KEYS.owner);
    parts.push(`${ownerLabel} ${grant.owner.displayName}`);
  }
  parts.push(
    formatMessage(agentTeamMemoryExecutionPlaceSummaryKey(grant.executionPlace)),
  );
  if (
    grant.classification === 'team' &&
    grant.owner === undefined &&
    grant.callableBy === 'teammates'
  ) {
    parts.push(formatMessage(AGENT_TEAM_MEMORY_CALLABLE_EXTRA_KEYS.everyoneCalls));
  }
  if (grant.grantState === 'owner_opted_out') {
    parts.push(formatMessage(agentTeamMemoryGrantStateKey('owner_opted_out')));
  }
  return parts.join(' · ');
}

export interface ConfirmSummaryRow {
  key: 'destination' | 'model' | 'callableBy';
  labelKey: PlainMessageKey;
  value: string;
}

export interface AgentGrantConfirmView {
  isOutsideServer: boolean;
  summaryRows: ConfirmSummaryRow[];
  noticeKeys: PlainMessageKey[];
}

/**
 * Builds the confirmation bottom-sheet content (scene G6 ③) using the same
 * dictionary keys as the web confirmation dialog (scene G2).
 */
export function buildAgentGrantConfirmView(
  grant: AgentTeamMemoryGrant,
  formatMessage: FormatMessage,
): AgentGrantConfirmView {
  const isOutsideServer = agentExecutionSide(grant.executionPlace) === 'outside_server';
  const isPersonal = grant.classification === 'personal';

  const summaryRows: ConfirmSummaryRow[] = [];
  if (isOutsideServer) {
    const placeText = formatMessage(
      agentTeamMemoryExecutionPlaceSummaryKey(grant.executionPlace),
    );
    const destinationValue =
      grant.executionPlace === 'local_machine' && grant.owner !== undefined
        ? [grant.owner.displayName, placeText].join(' · ')
        : placeText;
    summaryRows.push({
      key: 'destination',
      labelKey: AGENT_TEAM_MEMORY_GRANT_FIELD_KEYS.destination,
      value: destinationValue,
    });
  }

  summaryRows.push({
    key: 'model',
    labelKey: AGENT_TEAM_MEMORY_GRANT_FIELD_KEYS.model,
    value: formatMessage(agentTeamMemoryModelLicenseOwnerKey(grant.modelLicenseOwner)),
  });

  const callableLabel = formatMessage(agentTeamMemoryCallableByKey(grant.callableBy));
  const callableValue =
    grant.callableBy === 'owner_only' && grant.owner !== undefined
      ? [grant.owner.displayName, callableLabel].join(' · ')
      : callableLabel;
  summaryRows.push({
    key: 'callableBy',
    labelKey: AGENT_TEAM_MEMORY_GRANT_FIELD_KEYS.callableBy,
    value: callableValue,
  });

  const noticeKeys: PlainMessageKey[] = [
    isOutsideServer
      ? AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.leadOutside
      : AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.leadInside,
  ];

  if (isOutsideServer) {
    noticeKeys.push(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.outsideOwnerOnly);
  } else if (isPersonal) {
    if (grant.callableBy === 'owner_only') {
      noticeKeys.push(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.personalOwnerOnlyNow);
    }
    noticeKeys.push(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.teammateCallNotice);
    noticeKeys.push(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.personalNoLeakToOwner);
    noticeKeys.push(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.personalAdminAlert);
  }

  noticeKeys.push(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.offNoMemory);

  return {
    isOutsideServer,
    summaryRows,
    noticeKeys,
  };
}
