import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {MessageKey} from '@momo/core/i18n/generated/messages';
import type {MessageService} from '@momo/core/i18n/types';
import type {MembershipRole} from '@momo/core/lib/api';
import type {TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';
import {
  AGENT_TEAM_MEMORY_CALLABLE_EXTRA_KEYS,
  AGENT_TEAM_MEMORY_OUTSIDE_NOTICE_KEYS,
  agentTeamMemoryCallableByKey,
  agentTeamMemoryClassificationKey,
  agentTeamMemoryExecutionPlaceDisplayKey,
  agentTeamMemoryExecutionPlaceSummaryKey,
  agentTeamMemoryGrantStateKey,
  agentTeamMemoryModelLicenseOwnerKey,
  agentTeamMemoryOutsideNoticeKind,
} from '@momo/core/features/memory/agentGrantsCopyKeys';
import {
  agentExecutionSide,
  isTeamMemoryAdminRole,
  type AgentTeamMemoryGrant,
} from '@momo/core/features/memory/agentGrantsModel';
import type {MemoryOperatorSwitches} from '@momo/core/features/memory/model';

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
 * Visible in `all`, `unread` (unread only), and `needs-action` (`처리할 일`, #7512)
 * for workspace admins.
 */
export function filterVisibleTeamMemoryNotices(
  notices: readonly TeamMemoryAdminNotice[],
  tab: string,
  canShow: boolean,
): readonly TeamMemoryAdminNotice[] {
  if (!canShow || notices.length === 0) return [];
  if (tab === 'all' || tab === 'needs-action') return notices;
  if (tab === 'unread') return notices.filter(notice => notice.readAtMs === null);
  return [];
}

/**
 * Compact second line for one agent row on the phone grant list (scene G6 ②):
 * classification · owner (when present) · execution place (3-way) · model name (when the server knows it) ·
 * caller/opt-out fact.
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
    const ownerLabel = formatMessage('memoryGrantsAdmin.field.owner');
    const ownerName = formatMessage('memoryGrantsAdmin.value.personName', {
      name: grant.owner.displayName,
    });
    parts.push(`${ownerLabel} ${ownerName}`);
  }
  parts.push(
    formatMessage(agentTeamMemoryExecutionPlaceSummaryKey(grant.executionPlace)),
  );
  if (grant.modelName !== undefined) {
    parts.push(formatMessage('memoryGrantsAdmin.value.modelNamed', {name: grant.modelName}));
  }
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
  key: 'destination' | 'modelName' | 'model' | 'callableBy';
  labelKey: PlainMessageKey;
  value: string;
}

export interface AgentGrantConfirmView {
  isOutsideServer: boolean;
  summaryRows: ConfirmSummaryRow[];
  noticeKeys: MessageKey[];
  /** Values for the notice keys that take arguments (only the owner-computer lead takes `name`). */
  noticeValues: Partial<Record<MessageKey, {name: string}>>;
}

/**
 * Builds the confirmation bottom-sheet content (scene G6 ③) using the same
 * dictionary keys and the same judgement (`agentTeamMemoryOutsideNoticeKind`) as the web
 * confirmation dialog (scene G2, #7410), so the two surfaces cannot say different things.
 */
export function buildAgentGrantConfirmView(
  grant: AgentTeamMemoryGrant,
  formatMessage: FormatMessage,
  operatorSwitches?: MemoryOperatorSwitches,
): AgentGrantConfirmView {
  const isOutsideServer = agentExecutionSide(grant.executionPlace) === 'outside_server';
  const isPersonal = grant.classification === 'personal';
  const ownerName = grant.owner?.displayName;

  const summaryRows: ConfirmSummaryRow[] = [];
  if (isOutsideServer) {
    const destinationValue =
      grant.executionPlace === 'local_machine' && ownerName !== undefined
        ? formatMessage('memoryGrantsAdmin.value.ownerComputer', {name: ownerName})
        : formatMessage(agentTeamMemoryExecutionPlaceDisplayKey(grant.executionPlace));
    summaryRows.push({
      key: 'destination',
      labelKey: 'memoryGrantsAdmin.field.destination',
      value: destinationValue,
    });
  }

  if (grant.modelName !== undefined) {
    summaryRows.push({
      key: 'modelName',
      labelKey: 'memoryGrantsAdmin.field.modelName',
      value: grant.modelName,
    });
  }

  summaryRows.push({
    key: 'model',
    labelKey: 'memoryGrantsAdmin.field.model',
    value: formatMessage(agentTeamMemoryModelLicenseOwnerKey(grant.modelLicenseOwner)),
  });

  const callableValue =
    grant.callableBy === 'teammates'
      ? formatMessage('memoryGrantsAdmin.value.callableAnyone')
      : ownerName !== undefined
        ? formatMessage('memoryGrantsAdmin.value.callableOnlyPerson', {name: ownerName})
        : formatMessage(agentTeamMemoryCallableByKey(grant.callableBy));
  summaryRows.push({
    key: 'callableBy',
    labelKey: 'memoryGrantsAdmin.field.callableBy',
    value: callableValue,
  });

  const noticeKeys: MessageKey[] = [];
  const noticeValues: AgentGrantConfirmView['noticeValues'] = {};
  const withName = (key: MessageKey) => {
    noticeKeys.push(key);
    if (ownerName !== undefined) noticeValues[key] = {name: ownerName};
  };

  if (isOutsideServer) {
    const kind = agentTeamMemoryOutsideNoticeKind(grant);
    if (kind === 'personal_local') {
      withName('memoryGrantsAdmin.confirm.descOutsideLocal');
    } else if (kind !== 'unconfirmed_external') {
      // 분류가 아직 확인되지 않은 경우에는 「전달돼요」 첫 문장을 붙이지 않는다 — 아래 「보내지 않아요」 문장과 어긋난다(#7411 M2).
      noticeKeys.push('memoryGrantsAdmin.confirm.descOutside');
    }
    if (kind !== null) noticeKeys.push(AGENT_TEAM_MEMORY_OUTSIDE_NOTICE_KEYS[kind]);
    if (
      kind !== null &&
      kind !== 'personal_local' &&
      operatorSwitches?.offServerDeliveryEnabled === false
    ) {
      noticeKeys.push('memoryGrantsAdmin.confirm.outsideOperatorOff');
    }
  } else {
    noticeKeys.push('memoryGrantsAdmin.confirm.descInside');
    if (isPersonal) {
      // 웹 확인 창과 같은 가름: 이미 팀원도 부를 수 있으면 「지금은 팀원도 부를 수 있어요」, 아니면 주인 이름 유무.
      if (grant.callableBy === 'teammates') {
        noticeKeys.push('memoryGrantsAdmin.confirm.personalTeammates');
      } else if (ownerName !== undefined) {
        withName('memoryGrantsAdmin.confirm.personalOwnerOnlyBy');
      } else {
        noticeKeys.push('memoryGrantsAdmin.confirm.personalOwnerOnly');
      }
      noticeKeys.push('memoryGrantsAdmin.confirm.personalHiddenChannel');
      // 알림은 주인이 나중에 바꿀 때 가는 것이라 owner_only 에서만 말한다.
      if (grant.callableBy === 'owner_only') {
        noticeKeys.push('memoryGrantsAdmin.confirm.personalAdminAlert');
      }
    }
  }

  noticeKeys.push('memoryGrantsAdmin.confirm.offFooter');

  return {
    isOutsideServer,
    summaryRows,
    noticeKeys,
    noticeValues,
  };
}
