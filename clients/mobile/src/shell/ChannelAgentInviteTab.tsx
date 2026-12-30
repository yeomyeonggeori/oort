import {agentOwnerBadge} from '@momo/core/features/agents/agentOwner';
import {
  describeQuickAddAuthMode,
  describeQuickAddBrand,
  describeQuickAddChannel,
  describeQuickAddPermission,
  isQuickAddCandidateSafeToApprove,
  resolvePendingPersonalSeatRequestId,
  resolvePersonalAgentCardState,
  resolveQuickAddRestrictedState,
  type PersonalAgentInviteRow,
  type QuickAddCandidate,
  type QuickAddChannelInfo,
} from '@momo/core/features/hostedAgents/quickAdd';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {MembershipRole, RosterMember} from '@momo/core/lib/api';
import React, {useState} from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';

import {OutlineButton, QuietButton, Sentence} from '../design/atoms';
import {AI_CONNECT_ICONS, MENU_ICONS} from '../design/icons';
import {PageSheet} from '../design/PageSheet';
import {GroupCard, ListRow, RowIcon} from '../design/sheetParts';
import {useStyles} from '../design/theme';
import {
  font,
  line,
  radius,
  space,
  type Palette,
} from '../design/tokens';
import {Avatar} from '../features/conversation/Avatar';
import {AgentBrandTile} from '../features/hostedAgents/AgentBrandTile';
import {DesktopGuide} from '../features/hostedAgents/PhoneEntry';
import {
  useMobileChannelAgentQuickAdd,
  type MobilePersonalCardState,
  type MobileTeamCardState,
} from '../features/hostedAgents/useChannelAgentQuickAdd';
import type {ChannelSeats} from '../features/hostedAgents/useChannelSeats';
import {useFormatMessage} from '../i18n/useFormatMessage';

// =============================================================================
// 폰 멤버 추가 시트의 「에이전트」 칸 (시안 I1-a · I2-a/b/f · I3-a/b · I4-1~8 · I5-1/2/4/5, #7506).
//
// - 팀 에이전트 → 내 에이전트 순. 남의 개인 에이전트는 보이지 않는다.
// - 팀원에게는 팀 카드 대신 한 줄 안내만 둔다(I2-Q3 가).
// - 바로 넣기 후보가 아닌 팀의 바깥 에이전트(전 권한 연결)는 카드 다음에 한 줄로 선다(#8092).
// - 「다른 에이전트 연결하기」 / 빈 목록 「연결은 데스크탑에서 해요」는 기존 DesktopGuide 시트를 연다(I5-Q4 가).
// =============================================================================

function TeamAgentCard({
  candidate,
  channelInfo,
  channelName,
  offline,
  pending,
  liveInList,
  serverUnsupported,
  state,
  isFirst,
  onAdd,
  onRecheck,
  onGoToChannel,
}: {
  candidate: QuickAddCandidate;
  channelInfo: QuickAddChannelInfo | null;
  channelName: string;
  offline: boolean;
  pending: boolean;
  liveInList: boolean;
  serverUnsupported: boolean;
  state: MobileTeamCardState | undefined;
  isFirst: boolean;
  onAdd: () => void;
  onRecheck: () => void;
  onGoToChannel: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const perm = describeQuickAddPermission(candidate, channelName);
  const authModeRef = describeQuickAddAuthMode(candidate.authMode);
  const brandLabel = describeQuickAddBrand(candidate.verifiedBrandBadge)
    .map((key) => t(key))
    .join(' · ');
  const channelSummary = channelInfo ? describeQuickAddChannel(channelInfo) : null;
  const safeToApprove = isQuickAddCandidateSafeToApprove(candidate);
  // 채널 멤버라는 사실(alreadyChannelMember)과 연결 승인 완료를 혼동하지 않는다.
  const alreadyIn = state?.kind === 'already_seated';
  const added = state?.kind === 'added';
  const memberNeedsApproval = candidate.alreadyChannelMember && !added && !alreadyIn;
  const unconfirmed = state?.kind === 'unconfirmed' || state?.kind === 'rechecking';
  const rechecking = state?.kind === 'rechecking';
  const disconnected = state?.kind === 'disconnected';
  const locked =
    state?.kind === 'locked' ||
    serverUnsupported ||
    !perm.explainable ||
    !safeToApprove ||
    authModeRef === null;
  const lockedReasonKey =
    state?.kind === 'locked'
      ? state.messageKey
      : serverUnsupported
        ? 'hostedAgents.quickAdd.serverUnsupportedPhone'
        : 'hostedAgents.quickAdd.unknownScopeReason';

  const accountLine = candidate.accountLabel
    ? t('hostedAgents.quickAdd.accountTeamNamed', {
        brand: brandLabel,
        account: candidate.accountLabel,
        handle: candidate.handle,
      })
    : t('hostedAgents.quickAdd.accountTeamBrand', {
        brand: brandLabel,
        handle: candidate.handle,
      });

  return (
    <View
      style={[styles.cardRow, !isFirst && styles.cardDivider]}
      testID={`quick-add-team-card-${candidate.handle}`}>
      <AgentBrandTile
        verifiedBrandBadge={candidate.verifiedBrandBadge}
        testID={`quick-add-logo-${candidate.handle}`}
      />
      <View style={styles.cardBody}>
        <View style={styles.titleRow}>
          <Text style={styles.cardName}>{candidate.agentDisplayName}</Text>
          <View style={styles.teamChip}>
            <Text style={styles.teamChipText}>{t('hostedAgents.quickAdd.chipTeam')}</Text>
          </View>
        </View>
        <Text style={styles.accountLine} testID={`quick-add-account-line-${candidate.handle}`}>
          {accountLine}
        </Text>
        {perm.explainable && safeToApprove && authModeRef ? (
          <>
            <Sentence style={styles.permLine} testID={`quick-add-perm-${candidate.handle}`}>
              {t(perm.read.key, perm.read.values as never)}
            </Sentence>
            <Sentence style={styles.metaLine} testID={`quick-add-perm-cap-${candidate.handle}`}>
              {t(perm.receive.key)} · {t(perm.write.key)} · {t(perm.propose.key)}
            </Sentence>
          </>
        ) : (
          <Sentence style={styles.warnLine} testID={`quick-add-perm-${candidate.handle}`}>
            {t('hostedAgents.quickAdd.unknownScopeTitle')}
          </Sentence>
        )}
        {memberNeedsApproval ? (
          <Sentence
            style={styles.metaLine}
            testID={`quick-add-member-needs-approval-${candidate.handle}`}>
            {t('hostedAgents.quickAdd.memberNeedsApproval')}
          </Sentence>
        ) : null}

        <View style={styles.detailsToggleRow}>
          <QuietButton
            size="small"
            flush="start"
            expanded={detailsOpen}
            label={t(
              detailsOpen
                ? 'hostedAgents.quickAdd.detailsHide'
                : 'hostedAgents.quickAdd.detailsShow',
            )}
            onPress={() => setDetailsOpen(prev => !prev)}
            testID={`quick-add-details-toggle-${candidate.handle}`}
          />
        </View>

        {detailsOpen ? (
          <View style={styles.detailsBox} testID={`quick-add-details-${candidate.handle}`}>
            {authModeRef ? (
              <Sentence
                style={styles.metaLine}
                testID={`quick-add-account-meta-${candidate.handle}`}>
                {t(authModeRef.key)} ·{' '}
                {t('hostedAgents.quickAdd.approvedChannelCount', {
                  before: candidate.approvedChannelCountBefore,
                  after: candidate.approvedChannelCountAfter,
                  max: candidate.maxApprovedChannels,
                })}
              </Sentence>
            ) : null}
            {channelSummary && channelInfo ? (
              <Sentence
                style={styles.metaLine}
                testID={`quick-add-channel-meta-${candidate.handle}`}>
                {t(channelSummary.key, channelSummary.values)} ·{' '}
                {t('hostedAgents.quickAdd.channelIdLabel', {
                  channelId: channelInfo.channelId,
                })}
              </Sentence>
            ) : null}
            {perm.explainable && safeToApprove && authModeRef ? (
              <Sentence
                style={styles.metaLine}
                testID={`quick-add-zero-grants-${candidate.handle}`}>
                {t('hostedAgents.quickAdd.permZeroExtraGrants')}
              </Sentence>
            ) : null}
            {perm.explainable && safeToApprove && authModeRef && perm.readGrantId !== null ? (
              <Text
                style={styles.metaLine}
                testID={`quick-add-read-grant-id-${candidate.handle}`}>
                {t('hostedAgents.quickAdd.permReadGrantId', {grantId: perm.readGrantId})}
              </Text>
            ) : null}
            <Sentence
              style={styles.metaLine}
              testID={`quick-add-team-memory-${candidate.handle}`}>
              {t(
                candidate.existingTeamMemoryGrant
                  ? 'hostedAgents.quickAdd.permTeamMemory'
                  : 'hostedAgents.quickAdd.permTeamMemoryNone',
              )}
            </Sentence>
            <Text
              style={styles.metaLine}
              testID={`quick-add-visible-ids-${candidate.handle}`}>
              {t('hostedAgents.quickAdd.visibleIds', {
                agentId: candidate.agentMemberId,
                connectionId: candidate.connectionId,
              })}
            </Text>
          </View>
        ) : null}

        {added ? (
          <Sentence style={styles.okLine} testID={`quick-add-done-${candidate.handle}`}>
            {t('hostedAgents.quickAdd.addedToChannel', {channel: channelName})}
          </Sentence>
        ) : null}
        {!added && alreadyIn ? (
          <Sentence style={styles.metaLine} testID={`quick-add-already-${candidate.handle}`}>
            {t('hostedAgents.quickAdd.alreadyInChannel')}
          </Sentence>
        ) : null}
        {unconfirmed ? (
          <Sentence
            style={styles.warnLine}
            accessibilityRole="alert"
            testID={`quick-add-unconfirmed-${candidate.handle}`}>
            {t('hostedAgents.quickAdd.unconfirmed')}
          </Sentence>
        ) : null}
        {disconnected ? (
          <Sentence style={styles.warnLine} testID={`quick-add-disconnected-${candidate.handle}`}>
            {t(state.messageKey)}
          </Sentence>
        ) : null}
        {state?.kind === 'permission_changed' ? (
          <Sentence style={styles.warnLine} testID={`quick-add-changed-${candidate.handle}`}>
            {t(state.messageKey)}
          </Sentence>
        ) : null}
        {locked ? (
          <Sentence style={styles.warnLine} testID={`quick-add-locked-${candidate.handle}`}>
            {t(lockedReasonKey)}
          </Sentence>
        ) : null}
        {state?.kind === 'error' ? (
          <Sentence
            style={styles.warnLine}
            accessibilityRole="alert"
            testID={`quick-add-error-${candidate.handle}`}>
            {t(state.messageKey)}
          </Sentence>
        ) : null}

        <View style={styles.actionsRow}>
          {added || alreadyIn ? (
            <OutlineButton
              onCard
              size="small"
              label={t('hostedAgents.quickAdd.goToChannel')}
              accessibilityLabel={t('hostedAgents.quickAdd.goToChannelAria', {
                name: candidate.agentDisplayName,
                handle: candidate.handle,
              })}
              onPress={onGoToChannel}
              testID={`quick-add-go-${candidate.handle}`}
            />
          ) : unconfirmed ? (
            <OutlineButton
              onCard
              size="small"
              label={t(
                rechecking ? 'hostedAgents.quickAdd.rechecking' : 'hostedAgents.quickAdd.recheck',
              )}
              accessibilityLabel={t('hostedAgents.quickAdd.recheckAria', {
                name: candidate.agentDisplayName,
                handle: candidate.handle,
              })}
              disabled={offline || rechecking}
              onPress={onRecheck}
              testID={`quick-add-recheck-${candidate.handle}`}
            />
          ) : disconnected ? null : locked || !liveInList ? (
            <OutlineButton
              onCard
              size="small"
              label={t('hostedAgents.quickAdd.addAction')}
              accessibilityLabel={t('hostedAgents.quickAdd.addActionAria', {
                name: candidate.agentDisplayName,
                handle: candidate.handle,
              })}
              disabled
              onPress={() => undefined}
              testID={`quick-add-locked-btn-${candidate.handle}`}
            />
          ) : (
            <OutlineButton
              onCard
              size="small"
              label={t(
                pending ? 'hostedAgents.quickAdd.adding' : 'hostedAgents.quickAdd.addAction',
              )}
              accessibilityLabel={t('hostedAgents.quickAdd.addActionAria', {
                name: candidate.agentDisplayName,
                handle: candidate.handle,
              })}
              disabled={offline || pending}
              onPress={onAdd}
              testID={`quick-add-team-btn-${candidate.handle}`}
            />
          )}
        </View>
      </View>
    </View>
  );
}

function PersonalAgentCard({
  row,
  channelName,
  offline,
  canRequestPersonal,
  pending,
  withdrawing,
  state,
  otherAdminPresent,
  channelHasGuests,
  channelIsConfidential,
  isFirst,
  onRequest,
  onWithdraw,
  onRecheck,
  onGoToChannel,
}: {
  row: PersonalAgentInviteRow;
  channelName: string;
  offline: boolean;
  canRequestPersonal: boolean;
  pending: boolean;
  withdrawing: boolean;
  state: MobilePersonalCardState | undefined;
  otherAdminPresent: boolean;
  channelHasGuests: boolean;
  channelIsConfidential: boolean;
  isFirst: boolean;
  onRequest: () => void;
  onWithdraw: () => void;
  onRecheck: () => void;
  onGoToChannel: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {
    alreadySeated,
    isWaiting,
    isDeclined,
    isUnconfirmed,
    isRechecking,
    isDisconnected,
    withdrawErrorKey,
  } = resolvePersonalAgentCardState(row, state);
  const canWithdraw =
    resolvePendingPersonalSeatRequestId(row, state) !== null && row.connection !== null;

  return (
    <View
      style={[styles.cardRow, !isFirst && styles.cardDivider]}
      testID={`quick-add-personal-card-${row.agent.handle}`}>
      <AgentBrandTile
        verifiedBrandBadge={row.agent.product}
        testID={`quick-add-logo-${row.agent.handle}`}
      />
      <View style={styles.cardBody}>
        <View style={styles.titleRow}>
          <Text style={styles.cardName}>{row.agent.displayName}</Text>
          <View style={styles.personalChip}>
            <Text style={styles.personalChipText}>{t('hostedAgents.quickAdd.chipPersonal')}</Text>
          </View>
        </View>
        <Text style={styles.accountLine}>
          {t('hostedAgents.quickAdd.accountPersonal', {handle: row.agent.handle})}
        </Text>
        <Sentence style={styles.permLine}>{t('hostedAgents.quickAdd.permPersonal')}</Sentence>

        {channelHasGuests && !alreadySeated ? (
          <Sentence style={styles.metaLine} testID={`quick-add-guests-${row.agent.handle}`}>
            {t('hostedAgents.entry.guests')}
          </Sentence>
        ) : null}
        {channelIsConfidential && !alreadySeated ? (
          <Sentence style={styles.metaLine} testID={`quick-add-confidential-${row.agent.handle}`}>
            {t('hostedAgents.quickAdd.confidentialPersonalNotice')}
          </Sentence>
        ) : null}

        {alreadySeated ? (
          <Sentence style={styles.metaLine} testID={`quick-add-personal-already-${row.agent.handle}`}>
            {t('hostedAgents.quickAdd.alreadyInChannel')}
          </Sentence>
        ) : null}

        {isWaiting ? (
          <>
            <Sentence
              style={otherAdminPresent ? styles.metaLine : styles.warnLine}
              testID={
                otherAdminPresent
                  ? `quick-add-waiting-${row.agent.handle}`
                  : `quick-add-no-approver-${row.agent.handle}`
              }>
              {otherAdminPresent
                ? t('hostedAgents.quickAdd.waitingForOtherAdmin', {channel: channelName})
                : t('hostedAgents.quickAdd.noApproverInChannel', {channel: channelName})}
            </Sentence>
            <Sentence style={styles.metaLine}>{t('hostedAgents.entry.selfApproval')}</Sentence>
            {withdrawErrorKey ? (
              <Sentence
                style={styles.warnLine}
                accessibilityRole="alert"
                testID={`quick-add-personal-withdraw-error-${row.agent.handle}`}>
                {t(withdrawErrorKey)}
              </Sentence>
            ) : null}
          </>
        ) : null}

        {isDeclined ? (
          <Sentence style={styles.metaLine} testID={`quick-add-declined-${row.agent.handle}`}>
            {t('hostedAgents.entry.statusDeclined')}
          </Sentence>
        ) : null}

        {isDisconnected ? (
          <Sentence style={styles.warnLine} testID={`quick-add-personal-disconnected-${row.agent.handle}`}>
            {t('hostedAgents.quickAdd.disconnected')}
          </Sentence>
        ) : null}

        {isUnconfirmed ? (
          <Sentence
            style={styles.warnLine}
            accessibilityRole="alert"
            testID={`quick-add-personal-unconfirmed-${row.agent.handle}`}>
            {t('hostedAgents.quickAdd.requestUnconfirmed')}
          </Sentence>
        ) : null}

        {state?.kind === 'error' ? (
          <Sentence
            style={styles.warnLine}
            accessibilityRole="alert"
            testID={`quick-add-personal-error-${row.agent.handle}`}>
            {t(state.messageKey)}
          </Sentence>
        ) : null}

        <View style={styles.actionsRow}>
          {isUnconfirmed ? (
            <OutlineButton
              onCard
              size="small"
              label={t(
                isRechecking ? 'hostedAgents.quickAdd.rechecking' : 'hostedAgents.quickAdd.recheck',
              )}
              accessibilityLabel={t('hostedAgents.quickAdd.recheckAria', {
                name: row.agent.displayName,
                handle: row.agent.handle,
              })}
              disabled={offline || isRechecking}
              onPress={onRecheck}
              testID={`quick-add-personal-recheck-${row.agent.handle}`}
            />
          ) : alreadySeated ? (
            <OutlineButton
              onCard
              size="small"
              label={t('hostedAgents.quickAdd.goToChannel')}
              accessibilityLabel={t('hostedAgents.quickAdd.goToChannelAria', {
                name: row.agent.displayName,
                handle: row.agent.handle,
              })}
              onPress={onGoToChannel}
              testID={`quick-add-personal-go-${row.agent.handle}`}
            />
          ) : isWaiting ? (
            <OutlineButton
              onCard
              size="small"
              label={t(
                withdrawing
                  ? 'hostedAgents.quickAdd.withdrawing'
                  : 'hostedAgents.quickAdd.withdrawAction',
              )}
              accessibilityLabel={t('hostedAgents.quickAdd.withdrawAria', {
                name: row.agent.displayName,
                handle: row.agent.handle,
              })}
              disabled={offline || withdrawing || !canRequestPersonal || !canWithdraw}
              onPress={onWithdraw}
              testID={`quick-add-personal-withdraw-${row.agent.handle}`}
            />
          ) : isDisconnected ? null : (
            <OutlineButton
              onCard
              size="small"
              label={t(
                pending
                  ? 'hostedAgents.quickAdd.requesting'
                  : isDeclined
                    ? 'hostedAgents.quickAdd.requestAgain'
                    : 'hostedAgents.quickAdd.requestAction',
              )}
              accessibilityLabel={t(
                isDeclined
                  ? 'hostedAgents.quickAdd.requestAgainAria'
                  : 'hostedAgents.quickAdd.requestActionAria',
                {
                  name: row.agent.displayName,
                  handle: row.agent.handle,
                },
              )}
              disabled={offline || pending || !canRequestPersonal}
              onPress={onRequest}
              testID={`quick-add-personal-btn-${row.agent.handle}`}
            />
          )}
        </View>
      </View>
    </View>
  );
}

/** 바깥 에이전트 한 줄(시안 「다른 채널에」, #8092). 누르는 것이 이 채널의 허락이라, 무엇을 읽게 되는지가 이름 아래에 선다. */
function OutsideSeatCard({
  member,
  directory,
  viewerId,
  seats,
  offline,
  isFirst,
  onGoToChannel,
}: {
  member: RosterMember;
  directory: Directory;
  viewerId: string;
  seats: ChannelSeats;
  offline: boolean;
  isFirst: boolean;
  onGoToChannel: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const named = {name: member.displayName, handle: member.handle};
  const seated = seats.seated(member.id);
  const pending = seats.pendingIds.has(member.id);
  const seatLine = seats.line(member);
  // 두 사람이 같은 비서를 데려왔으면 이름만으로는 갈리지 않는다. 곁의 카드가 계정을 적는 그 줄이다.
  const owner = agentOwnerBadge(member, directory, viewerId, t('hostedAgents.invite.scopePersonal'));
  return (
    <View
      style={[styles.cardRow, !isFirst && styles.cardDivider]}
      testID={`outside-seat-card-${member.handle}`}>
      <Avatar directory={directory} memberId={member.id} size={44} squareRadius={radius.row} />
      <View style={styles.cardBody}>
        <View style={styles.titleRow}>
          <Text style={[styles.cardName, styles.agentName]}>{member.displayName}</Text>
          <View style={styles.teamChip}>
            <Text style={styles.teamChipText}>{t('hostedAgents.quickAdd.chipTeam')}</Text>
          </View>
        </View>
        {owner !== null ? (
          <Text style={styles.accountLine} testID={`outside-seat-owner-${member.handle}`}>
            {`@${member.handle} · ${owner}`}
          </Text>
        ) : null}
        {seatLine !== null && seatLine !== 'loading' ? (
          <Sentence
            style={
              seatLine.key === 'hostedAgents.quickAdd.unknownScopeTitle' ? styles.warnLine : styles.metaLine
            }
            testID={`outside-seat-line-${member.handle}`}>
            {t(seatLine.key, seatLine.values as never)}
          </Sentence>
        ) : null}
        {seats.failure?.memberId === member.id ? (
          <Sentence
            style={styles.warnLine}
            accessibilityRole="alert"
            testID={`outside-seat-error-${member.handle}`}>
            {seats.failure.message}
          </Sentence>
        ) : null}
        <View style={styles.actionsRow}>
          <OutlineButton
            onCard
            size="small"
            label={t(
              seated
                ? 'hostedAgents.quickAdd.goToChannel'
                : pending
                  ? 'hostedAgents.quickAdd.adding'
                  : 'hostedAgents.quickAdd.addAction',
            )}
            accessibilityLabel={t(
              seated ? 'hostedAgents.quickAdd.goToChannelAria' : 'hostedAgents.quickAdd.addActionAria',
              named,
            )}
            disabled={!seated && (offline || pending)}
            onPress={seated ? onGoToChannel : () => void seats.add(member.id)}
            testID={`outside-seat-${seated ? 'go' : 'add'}-${member.handle}`}
          />
        </View>
      </View>
    </View>
  );
}

export function ChannelAgentInviteTab({
  workspaceId,
  channelId,
  channelName,
  viewerId,
  viewerRole,
  directory,
  offline,
  query,
  seats,
  onClose,
}: {
  workspaceId: string;
  channelId: string;
  channelName: string;
  viewerId: string;
  viewerRole: MembershipRole | undefined;
  directory: Directory;
  offline: boolean;
  query: string;
  /** 채널에 앉히는 일. 「사람」 칸과 나눠 쓴다. */
  seats: ChannelSeats;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const [guideOpen, setGuideOpen] = useState(false);

  const ctrl = useMobileChannelAgentQuickAdd({
    workspaceId,
    channelId,
    viewerId,
    viewerRole,
    directory,
    offline,
    query,
  });

  const restrictedState = resolveQuickAddRestrictedState(ctrl.teamData, channelName);
  const restrictedBanner = restrictedState?.banner ?? null;

  // 안내가 「여기서는 바로 넣을 수 없어요」라고 말하는 동안에는 그 아래에 넣는 단추를 세우지 않는다.
  const outsideRows =
    ctrl.isAdmin && !ctrl.teamFailed && !ctrl.teamUnsupported && restrictedState === null
      ? seats.outside([...(ctrl.teamData?.candidates ?? []), ...ctrl.filteredTeamCandidates], query)
      : [];
  const teamCount = ctrl.isAdmin ? ctrl.filteredTeamCandidates.length + outsideRows.length : 0;
  const hasPersonalCards = ctrl.personalRows.length > 0;
  const loading = ctrl.loading || (ctrl.isAdmin && seats.loading);
  const isEmpty =
    !loading && teamCount === 0 && !hasPersonalCards && !(ctrl.isAdmin && ctrl.teamFailed);

  return (
    <View style={styles.container} testID="channel-agent-invite-tab">
      {offline ? (
        <View style={styles.noticeRow} testID="quick-add-offline">
          <Sentence style={styles.warnLine}>{t('hostedAgents.quickAdd.offline')}</Sentence>
        </View>
      ) : null}

      {ctrl.isAdmin && ctrl.teamUnsupported ? (
        <View style={styles.noticeRow} testID="quick-add-server-unsupported">
          <Sentence style={styles.metaLine}>
            {t('hostedAgents.quickAdd.serverUnsupportedPhone')}
          </Sentence>
        </View>
      ) : null}

      {ctrl.isAdmin && restrictedBanner ? (
        <View style={styles.noticeRow} testID="quick-add-restricted-banner">
          <Sentence style={styles.metaLine}>
            {t(restrictedBanner.key, restrictedBanner.values as never)}
          </Sentence>
        </View>
      ) : null}

      {ctrl.isAdmin && ctrl.teamFailed ? (
        <View style={styles.noticeRow} testID="quick-add-team-failed">
          <Sentence style={styles.warnLine} accessibilityRole="alert">
            {t('hostedAgents.quickAdd.teamLoadFailed')}
          </Sentence>
          <View style={styles.actionsRow}>
            <OutlineButton
              size="small"
              label={t('hostedAgents.quickAdd.retry')}
              disabled={offline}
              busy={ctrl.teamFetching}
              onPress={() => void ctrl.retryTeamList()}
              testID="quick-add-team-retry"
            />
          </View>
        </View>
      ) : null}

      {!ctrl.isAdmin ? (
        <View style={styles.noticeRow} testID="quick-add-member-team-notice">
          <Sentence style={styles.metaLine}>{t('hostedAgents.quickAdd.teamAdminOnly')}</Sentence>
        </View>
      ) : null}

      {loading ? (
        <Sentence style={styles.loadingText} testID="quick-add-loading">
          {t('mobile.addMember.loading')}
        </Sentence>
      ) : isEmpty ? (
        <View style={styles.emptyBox} testID="quick-add-empty">
          <View style={styles.emptyTile} accessibilityElementsHidden>
            <Image source={MENU_ICONS.agent} style={styles.emptyIcon} />
          </View>
          <Text style={styles.emptyTitle}>{t('hostedAgents.quickAdd.emptyHeadline')}</Text>
          <Sentence style={styles.emptyDetail}>
            {t('hostedAgents.quickAdd.emptyDetailPhone')}
          </Sentence>
          <View style={styles.guideCardWrap}>
            <GroupCard>
              <ListRow
                leading={<RowIcon source={AI_CONNECT_ICONS.laptop} />}
                title={t('hostedAgents.entry.guideTitle')}
                accessory="chevron"
                onPress={() => setGuideOpen(true)}
                testID="quick-add-desktop-guide-row"
              />
            </GroupCard>
          </View>
        </View>
      ) : (
        <>
          {teamCount > 0 ? (
            <View style={styles.section} testID="quick-add-team-section">
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle} accessibilityRole="header">
                  {t('hostedAgents.quickAdd.teamGroup')} {teamCount}
                </Text>
                <Text style={styles.sectionNote}>{t('hostedAgents.quickAdd.teamGroupNote')}</Text>
              </View>
              <View style={styles.well}>
                {ctrl.filteredTeamCandidates.map((candidate, index) => (
                  <TeamAgentCard
                    key={candidate.connectionId}
                    candidate={candidate}
                    channelInfo={ctrl.teamData?.channel ?? null}
                    channelName={channelName}
                    offline={offline}
                    pending={ctrl.pendingTeamIds.has(candidate.connectionId)}
                    liveInList={ctrl.liveTeamConnectionIds.has(candidate.connectionId)}
                    serverUnsupported={ctrl.teamUnsupported}
                    state={ctrl.teamStates.get(candidate.connectionId)}
                    isFirst={index === 0}
                    onAdd={() => void ctrl.approveTeam(candidate)}
                    onRecheck={() => void ctrl.recheckTeam(candidate)}
                    onGoToChannel={onClose}
                  />
                ))}
                {outsideRows.map((member, index) => (
                  <OutsideSeatCard
                    key={member.id}
                    member={member}
                    directory={directory}
                    viewerId={viewerId}
                    seats={seats}
                    offline={offline}
                    isFirst={ctrl.filteredTeamCandidates.length + index === 0}
                    onGoToChannel={onClose}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {hasPersonalCards ? (
            <View style={styles.section} testID="quick-add-personal-section">
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle} accessibilityRole="header">
                  {t('hostedAgents.quickAdd.myGroup')} {ctrl.personalRows.length}
                </Text>
                <Text style={styles.sectionNote}>{t('hostedAgents.quickAdd.myGroupNote')}</Text>
              </View>
              <View style={styles.well}>
                {ctrl.personalRows.map((row, index) => (
                  <PersonalAgentCard
                    key={row.agent.id}
                    row={row}
                    channelName={channelName}
                    offline={offline}
                    canRequestPersonal={ctrl.canRequestPersonal}
                    pending={ctrl.pendingPersonalIds.has(row.agent.id)}
                    withdrawing={ctrl.withdrawingPersonalIds.has(row.agent.id)}
                    state={ctrl.personalStates.get(row.agent.id)}
                    otherAdminPresent={ctrl.otherAdminPresent}
                    channelHasGuests={ctrl.channelHasGuests}
                    channelIsConfidential={ctrl.channelIsConfidential}
                    isFirst={index === 0}
                    onRequest={() => void ctrl.requestPersonal(row)}
                    onWithdraw={() => void ctrl.withdrawPersonal(row)}
                    onRecheck={() => void ctrl.recheckPersonal(row)}
                    onGoToChannel={onClose}
                  />
                ))}
              </View>
            </View>
          ) : null}

          <GroupCard>
            <ListRow
              leading={<RowIcon source={AI_CONNECT_ICONS.plug} />}
              title={t('hostedAgents.quickAdd.connectOther')}
              accessory="chevron"
              onPress={() => setGuideOpen(true)}
              testID="quick-add-connect-other"
            />
          </GroupCard>
        </>
      )}

      {guideOpen ? (
        <PageSheet
          height="fit"
          onClose={() => setGuideOpen(false)}
          accessibilityLabel={t('hostedAgents.entry.guideTitle')}
          scrimLabel={t('common.action.close')}
          testID="quick-add-desktop-guide-sheet">
          <DesktopGuide source="mention" />
        </PageSheet>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    container: {gap: space.md},
    noticeRow: {
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
    },
    loadingText: {
      paddingVertical: space.lg,
      fontSize: font.body,
      color: color.textMuted,
    },
    section: {gap: space.xs},
    sectionHeader: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'baseline',
      gap: space.xs,
      paddingHorizontal: space.xs,
    },
    sectionTitle: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.textMuted,
    },
    sectionNote: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    well: {
      backgroundColor: color.surface,
      borderRadius: radius.card,
      overflow: 'hidden',
    },
    cardRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: space.md,
      padding: space.md,
    },
    cardDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: color.border,
    },
    cardBody: {
      flex: 1,
      minWidth: 0,
      gap: space.xs,
    },
    titleRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: space.xs,
    },
    cardName: {
      fontSize: font.body,
      lineHeight: line.body,
      fontWeight: '600',
      color: color.text,
      flexShrink: 1,
    },
    agentName: {color: color.agent},
    teamChip: {
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
      borderRadius: radius.badge,
      backgroundColor: color.surfacePressed,
    },
    teamChipText: {
      fontSize: font.caption,
      fontWeight: '600',
      color: color.textMuted,
    },
    personalChip: {
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
      borderRadius: radius.badge,
      backgroundColor: color.agentSurface,
    },
    personalChipText: {
      fontSize: font.caption,
      fontWeight: '600',
      color: color.agent,
    },
    detailsToggleRow: {
      alignSelf: 'flex-start',
    },
    detailsBox: {
      gap: space.xs,
      paddingTop: space.xs,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: color.border,
    },
    accountLine: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    permLine: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.text,
    },
    metaLine: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    warnLine: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.warn,
    },
    okLine: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.ok,
    },
    actionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: space.sm,
      marginTop: space.xs,
    },
    emptyBox: {
      alignItems: 'center',
      gap: space.sm,
      paddingVertical: space.lg,
      paddingHorizontal: space.md,
    },
    emptyTile: {
      width: 56,
      height: 56,
      borderRadius: radius.card,
      backgroundColor: color.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emptyIcon: {
      width: 24,
      height: 24,
      tintColor: color.textMuted,
    },
    emptyTitle: {
      fontSize: font.body,
      lineHeight: line.body,
      fontWeight: '600',
      color: color.text,
      textAlign: 'center',
    },
    emptyDetail: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      textAlign: 'center',
    },
    guideCardWrap: {
      alignSelf: 'stretch',
    },
  });
