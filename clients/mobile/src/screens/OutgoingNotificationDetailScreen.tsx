import {serverSaysAbsent} from '@momo/core/features/capabilities/serverSurfaces';
import {
  externalWebhookErrorKey,
  filterVisibleOutgoingNotifications,
  isExternalWebhookNotFound,
  isExternalWebhookOperatorDenied,
  outgoingDeliveryOutcomeKey,
  outgoingDisabledReasonKey,
  outgoingEventKindKey,
  outgoingFailureClassKey,
  outgoingFormatKey,
  outgoingNotificationStatusKey,
  WEBHOOK_RECENT_HISTORY_LIMIT,
  type OutgoingDeliveryRecord,
  type OutgoingNotificationSummary,
} from '@momo/core/features/webhooks/readonlyStatus';
import React, {useEffect, useMemo, useRef} from 'react';
import {ScrollView, StyleSheet, useWindowDimensions, View} from 'react-native';

import {
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBlock,
  Screen,
  ScreenHeader,
  SectionLabel,
  Sentence,
  STACK_PILL_SCALE,
} from '../design/atoms';
import {useStyles} from '../design/theme';
import {font, line, radius, SAFE_GUTTER, space, type Palette} from '../design/tokens';
import {StatusChip} from '../features/hostedAgents/StatusChip';
import {useOnline} from '../features/inbox/useOnline';
import {
  useExternalWebhooksAccess,
  useObservedPrivateChannels,
  useOutgoingNotificationDeliveries,
  useOutgoingNotifications,
} from '../features/webhooks/queries';
import {useChannels} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useLocaleService} from '../i18n/useLocaleService';
import {useSession} from '../session/useSession';
import type {HistoryViewState} from './IncomingAddressDetailScreen';

// =============================================================================
// 한 「보내는 알림」의 읽기 전용 상세 + 최근 보내기 기록 최대 50건 (wh-U6 / #7473).
//
// 본문·비밀·비밀을 담은 주소는 화면에도 낭독에도 0건이며,
// 만들기·변경·시험·복사·다시 보내기 단추와 쓰기 요청은 0개다.
// =============================================================================

export default function OutgoingNotificationDetailScreen({
  subscriptionId,
  onBack,
}: {
  subscriptionId: string;
  onBack: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const {
    directoryQuery,
    guard,
    rosterAuthDenied,
    operatorDenied,
    allowed,
  } = useExternalWebhooksAccess(workspaceId, member);
  const channelsQuery = useChannels(workspaceId);
  const online = useOnline();
  const knownPrivateChannelIds = useObservedPrivateChannels(
    workspaceId,
    member.id,
    channelsQuery.data,
  );

  const listQuery = useOutgoingNotifications(workspaceId, member.id, allowed);
  const refetchList = listQuery.refetch;

  // 채널 가입 상태가 바뀌면 서버 권한 목록을 다시 확인한다(실제 응답에 channelKind가 없어도 탈퇴를 즉시 반영).
  const sessionScopeKey = `${workspaceId}|${member.id}`;
  const channelSetKey = useMemo(
    () =>
      (channelsQuery.data ?? [])
        .filter(channel => channel.archivedAtMs === undefined)
        .map(channel => `${channel.id.toLowerCase()}:${channel.kind}`)
        .sort()
        .join(','),
    [channelsQuery.data],
  );
  const prevChannelSnapshotRef = useRef<{scope: string; channels: string} | null>(null);
  useEffect(() => {
    if (channelsQuery.isPending) return;
    const prev = prevChannelSnapshotRef.current;
    if (!prev || prev.scope !== sessionScopeKey) {
      prevChannelSnapshotRef.current = {scope: sessionScopeKey, channels: channelSetKey};
      return;
    }
    if (prev.channels !== channelSetKey) {
      prevChannelSnapshotRef.current = {scope: sessionScopeKey, channels: channelSetKey};
      if (allowed) {
        void refetchList();
      }
    }
  }, [allowed, channelSetKey, channelsQuery.isPending, refetchList, sessionScopeKey]);

  const itemHidden = guard.hiddenOutgoingIds.has(subscriptionId.toLowerCase());

  const visibleNotification = useMemo<OutgoingNotificationSummary | undefined>(() => {
    if (
      !allowed ||
      itemHidden ||
      directoryQuery.isPending ||
      channelsQuery.isPending ||
      listQuery.isPending ||
      channelsQuery.isError ||
      listQuery.isError
    ) {
      return undefined;
    }
    const channels = channelsQuery.data ?? [];
    const visible = filterVisibleOutgoingNotifications(
      listQuery.data ?? [],
      channels,
      knownPrivateChannelIds,
    );
    return visible.find(
      row => row.id.toLowerCase() === subscriptionId.toLowerCase(),
    );
  }, [
    allowed,
    itemHidden,
    directoryQuery.isPending,
    channelsQuery.isPending,
    channelsQuery.isError,
    channelsQuery.data,
    listQuery.isPending,
    listQuery.isError,
    listQuery.data,
    knownPrivateChannelIds,
    subscriptionId,
  ]);

  // Never fetch deliveries until allowed AND notification is confirmed visible (never for hidden/404 items).
  const canFetchDeliveries =
    allowed && !itemHidden && visibleNotification !== undefined;

  const deliveriesQuery = useOutgoingNotificationDeliveries(
    workspaceId,
    member.id,
    subscriptionId,
    canFetchDeliveries,
  );

  const denied =
    operatorDenied ||
    rosterAuthDenied ||
    (!directoryQuery.isPending && !allowed) ||
    isExternalWebhookOperatorDenied(listQuery.error) ||
    isExternalWebhookOperatorDenied(channelsQuery.error) ||
    isExternalWebhookOperatorDenied(deliveriesQuery.error);

  const listNotFound = isExternalWebhookNotFound(listQuery.error);
  const deliveriesNotFound = isExternalWebhookNotFound(deliveriesQuery.error);

  const loadError =
    !denied &&
    !itemHidden &&
    !listNotFound &&
    !deliveriesNotFound &&
    (listQuery.isError || channelsQuery.isError);

  const itemUnavailable =
    !denied &&
    !loadError &&
    (itemHidden ||
      listNotFound ||
      deliveriesNotFound ||
      (!directoryQuery.isPending &&
        !channelsQuery.isPending &&
        !listQuery.isPending &&
        visibleNotification === undefined));

  const confirmedNotification =
    !denied && !itemUnavailable && !loadError ? visibleNotification : undefined;

  const confirmedDeliveries =
    confirmedNotification !== undefined && !deliveriesQuery.isError
      ? (deliveriesQuery.data ?? [])
      : [];

  const scopeDisplay = useMemo(() => {
    if (!confirmedNotification) return undefined;
    if (confirmedNotification.scope === 'workspace') {
      return formatMessage('externalWebhooks.common.scopeWorkspace');
    }
    const channels = channelsQuery.data ?? [];
    const nameById = new Map(
      channels.map(channel => [channel.id.toLowerCase(), channel.name]),
    );
    const names = confirmedNotification.channelIds
      .map(id => nameById.get(id.toLowerCase()))
      .filter((name): name is string => Boolean(name))
      .map(name => `#${name}`);
    if (names.length > 0) return names.join(', ');
    if (confirmedNotification.channelName) return `#${confirmedNotification.channelName}`;
    return confirmedNotification.isPrivateChannel
      ? formatMessage('externalWebhooks.common.scopePrivateChannel')
      : formatMessage('externalWebhooks.common.scopeChannel');
  }, [confirmedNotification, channelsQuery.data, formatMessage]);

  const deliveriesEndpointAbsent =
    serverSaysAbsent(deliveriesQuery.error) && !deliveriesNotFound;

  const historyState: HistoryViewState =
    directoryQuery.isPending || listQuery.isPending || channelsQuery.isPending
      ? 'loading'
      : confirmedNotification === undefined
        ? 'unavailable'
        : deliveriesQuery.isPending
          ? 'loading'
          : deliveriesEndpointAbsent
            ? 'unavailable'
            : deliveriesQuery.isError
              ? 'error'
              : 'ready';

  const listLoadError = listQuery.isError ? listQuery.error : channelsQuery.error;

  return (
    <OutgoingNotificationDetailView
      title={confirmedNotification?.destinationLabel}
      notification={confirmedNotification}
      scopeDisplay={scopeDisplay}
      denied={denied}
      unavailable={itemUnavailable}
      loadError={loadError}
      loadErrorDetail={
        loadError ? formatMessage(externalWebhookErrorKey(listLoadError)) : undefined
      }
      historyState={historyState}
      deliveries={confirmedDeliveries}
      historyErrorDetail={
        deliveriesQuery.isError
          ? formatMessage(externalWebhookErrorKey(deliveriesQuery.error))
          : undefined
      }
      offline={!online}
      staleAtMs={confirmedNotification ? deliveriesQuery.dataUpdatedAt : undefined}
      onBack={onBack}
      onRetryList={() => {
        if (channelsQuery.isError) void channelsQuery.refetch();
        if (listQuery.isError) void listQuery.refetch();
      }}
      onRetryHistory={() => {
        void deliveriesQuery.refetch();
      }}
    />
  );
}

export function OutgoingNotificationDetailView({
  title,
  notification,
  scopeDisplay,
  denied = false,
  unavailable = false,
  loadError = false,
  loadErrorDetail,
  historyState,
  deliveries,
  historyErrorDetail,
  offline,
  staleAtMs,
  onBack,
  onRetryList,
  onRetryHistory,
}: {
  title?: string;
  notification?: OutgoingNotificationSummary;
  scopeDisplay?: string;
  denied?: boolean;
  unavailable?: boolean;
  loadError?: boolean;
  loadErrorDetail?: string;
  historyState: HistoryViewState;
  deliveries: readonly OutgoingDeliveryRecord[];
  historyErrorDetail?: string;
  offline: boolean;
  staleAtMs?: number;
  onBack: () => void;
  onRetryList?: () => void;
  onRetryHistory: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const stackChips = fontScale >= STACK_PILL_SCALE;

  const showContent =
    !denied && !unavailable && !loadError && notification !== undefined;
  const headerTitle =
    showContent && title
      ? title
      : formatMessage('externalWebhooks.outgoing.title');

  return (
    <Screen>
      <ScreenHeader
        title={headerTitle}
        subtitle={formatMessage('externalWebhooks.outgoing.subtitle')}
        onBack={onBack}
        backLabel={formatMessage('externalWebhooks.outgoing.backToList')}
        titleTestID="outgoing-detail-title"
      />
      <ScrollView contentContainerStyle={styles.body} testID="outgoing-detail-scroll">
        {offline && showContent ? (
          <NoticeBlock
            headline={formatMessage('externalWebhooks.common.offline')}
            detail={
              staleAtMs && staleAtMs > 0
                ? formatMessage('externalWebhooks.common.staleAt', {
                    time: `${locale.formatDate(staleAtMs)} ${locale.formatTime(staleAtMs)}`,
                  })
                : undefined
            }
            testID="outgoing-detail-offline"
          />
        ) : null}

        {denied ? (
          <NoticeBlock
            headline={formatMessage('externalWebhooks.common.permissionHeadline')}
            detail={formatMessage('externalWebhooks.common.permissionDetail')}
            testID="outgoing-detail-denied"
          />
        ) : unavailable ? (
          <NoticeBlock
            headline={formatMessage('externalWebhooks.error.notFound')}
            testID="outgoing-detail-unavailable"
          />
        ) : loadError ? (
          <ErrorState
            headline={formatMessage('externalWebhooks.outgoing.errorHeadline')}
            detail={loadErrorDetail}
            onRetry={onRetryList ?? onRetryHistory}
            retryLabel={formatMessage('common.action.retry')}
            testID="outgoing-detail-error"
          />
        ) : !notification ? (
          <LoadingState
            label={formatMessage('externalWebhooks.outgoing.loading')}
            testID="outgoing-detail-loading"
          />
        ) : (
          <>
            <View style={styles.lead}>
              <Sentence style={styles.readonlyText} testID="outgoing-detail-readonly-note">
                {formatMessage('externalWebhooks.common.readonlyNote')}
              </Sentence>
            </View>

            <SectionLabel
              label={formatMessage('externalWebhooks.common.summaryHeading')}
            />
            <OutgoingSummaryCard
              notification={notification}
              scopeDisplay={
                scopeDisplay ??
                formatMessage('externalWebhooks.common.scopeWorkspace')
              }
              stackChips={stackChips}
            />

            <SectionLabel
              label={formatMessage('externalWebhooks.outgoing.historyHeading', {
                limit: WEBHOOK_RECENT_HISTORY_LIMIT,
              })}
            />

            {historyState === 'loading' ? (
              <LoadingState
                label={formatMessage('externalWebhooks.outgoing.historyLoading')}
                testID="outgoing-deliveries-loading"
              />
            ) : historyState === 'unavailable' ? (
              <NoticeBlock
                headline={formatMessage(
                  'externalWebhooks.outgoing.historyUnavailableHeadline',
                )}
                detail={formatMessage(
                  'externalWebhooks.outgoing.historyUnavailableDetail',
                )}
                testID="outgoing-deliveries-unavailable"
              />
            ) : historyState === 'error' ? (
              <ErrorState
                headline={formatMessage(
                  'externalWebhooks.outgoing.historyErrorHeadline',
                )}
                detail={historyErrorDetail}
                onRetry={onRetryHistory}
                retryLabel={formatMessage('common.action.retry')}
                testID="outgoing-deliveries-error"
              />
            ) : deliveries.length === 0 ? (
              <EmptyState
                headline={formatMessage(
                  'externalWebhooks.outgoing.historyEmptyHeadline',
                )}
                detail={formatMessage(
                  'externalWebhooks.outgoing.historyEmptyDetail',
                )}
                testID="outgoing-deliveries-empty"
              />
            ) : (
              <View testID="outgoing-deliveries-list">
                {deliveries.slice(0, WEBHOOK_RECENT_HISTORY_LIMIT).map(delivery => (
                  <DeliveryRow
                    key={delivery.id}
                    delivery={delivery}
                    stackChips={stackChips}
                  />
                ))}
              </View>
            )}
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

function OutgoingSummaryCard({
  notification,
  scopeDisplay,
  stackChips,
}: {
  notification: OutgoingNotificationSummary;
  scopeDisplay: string;
  stackChips: boolean;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const status = outgoingNotificationStatusKey(notification.state);
  const statusLabel = formatMessage(status.labelKey);
  const disabledReasonKey = outgoingDisabledReasonKey(notification);
  const disabledReasonText = disabledReasonKey
    ? formatMessage(disabledReasonKey)
    : null;
  const formatLabel = formatMessage(outgoingFormatKey(notification.format));
  const eventsLabel = notification.eventKinds
    .map(kind => {
      const key = outgoingEventKindKey(kind);
      return key ? formatMessage(key) : kind;
    })
    .join(' · ');
  const failureLine =
    notification.deliveryFailureCount > 0
      ? formatMessage('externalWebhooks.common.failureStreak', {
          count: notification.deliveryFailureCount,
        })
      : null;

  return (
    <View style={styles.card} testID="outgoing-detail-summary">
      <View
        style={styles.field}
        accessible
        accessibilityLabel={[
          formatMessage('externalWebhooks.common.statusLabel'),
          statusLabel,
          failureLine,
        ]
          .filter((part): part is string => Boolean(part))
          .join(', ')}>
        <Sentence style={styles.fieldLabel}>
          {formatMessage('externalWebhooks.common.statusLabel')}
        </Sentence>
        <View style={[styles.chipLine, stackChips && styles.chipColumn]}>
          <StatusChip
            tone={status.tone}
            label={statusLabel}
            testID="outgoing-detail-status-chip"
          />
          {failureLine ? (
            <StatusChip
              tone="danger"
              label={failureLine}
              testID="outgoing-detail-failures-chip"
            />
          ) : null}
        </View>
      </View>

      {disabledReasonText ? (
        <SummaryField
          label={formatMessage('externalWebhooks.common.disabledReasonLabel')}
          value={disabledReasonText}
          testID="outgoing-detail-disabled-reason"
        />
      ) : null}
      <SummaryField
        label={formatMessage('externalWebhooks.common.destinationLabel')}
        value={notification.destinationLabel}
        testID="outgoing-detail-destination"
      />
      <SummaryField
        label={formatMessage('externalWebhooks.common.formatLabel')}
        value={formatLabel}
        testID="outgoing-detail-format"
      />
      <SummaryField
        label={formatMessage('externalWebhooks.common.scopeLabel')}
        value={scopeDisplay}
        testID="outgoing-detail-scope"
      />
      <SummaryField
        label={formatMessage('externalWebhooks.common.eventsLabel')}
        value={eventsLabel}
        testID="outgoing-detail-events"
      />
    </View>
  );
}

function DeliveryRow({
  delivery,
  stackChips,
}: {
  delivery: OutgoingDeliveryRecord;
  stackChips: boolean;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const styles = useStyles(buildStyles);
  const outcome = outgoingDeliveryOutcomeKey(delivery.outcome);
  const outcomeLabel = formatMessage(outcome.labelKey);
  const eventKey = outgoingEventKindKey(delivery.eventKind);
  const eventLabel = eventKey ? formatMessage(eventKey) : delivery.eventKind;
  const failureLabel = delivery.failureClass
    ? formatMessage(outgoingFailureClassKey(delivery.failureClass))
    : null;
  const timeLabel = `${locale.formatDate(delivery.createdAtMs)} ${locale.formatTime(
    delivery.createdAtMs,
  )}`;
  const metaParts: string[] = [
    timeLabel,
    formatMessage('externalWebhooks.common.attempts', {count: delivery.attempts}),
  ];
  if (delivery.httpStatus !== undefined) {
    metaParts.push(
      formatMessage('externalWebhooks.common.httpStatus', {
        status: delivery.httpStatus,
      }),
    );
  }
  if (delivery.durationMs !== undefined) {
    metaParts.push(
      formatMessage('externalWebhooks.common.durationMs', {
        ms: delivery.durationMs,
      }),
    );
  }

  const spoken = [
    outcomeLabel,
    delivery.test ? formatMessage('externalWebhooks.common.testBadge') : null,
    delivery.redelivery
      ? formatMessage('externalWebhooks.common.redeliveryBadge')
      : null,
    eventLabel,
    failureLabel,
    ...metaParts,
  ]
    .filter((part): part is string => Boolean(part))
    .join(', ');

  return (
    <View
      style={styles.recordRow}
      accessible
      accessibilityLabel={spoken}
      testID={`outgoing-delivery-row-${delivery.id}`}>
      <View style={[styles.chipLine, stackChips && styles.chipColumn]}>
        <StatusChip
          tone={outcome.tone}
          label={outcomeLabel}
          testID={`outgoing-delivery-outcome-${delivery.id}`}
        />
        {delivery.test ? (
          <StatusChip
            tone="muted"
            label={formatMessage('externalWebhooks.common.testBadge')}
          />
        ) : null}
        {delivery.redelivery ? (
          <StatusChip
            tone="neutral"
            label={formatMessage('externalWebhooks.common.redeliveryBadge')}
          />
        ) : null}
      </View>
      <Sentence style={styles.eventText}>{eventLabel}</Sentence>
      {failureLabel ? (
        <Sentence
          style={styles.reasonText}
          testID={`outgoing-delivery-reason-${delivery.id}`}>
          {failureLabel}
        </Sentence>
      ) : null}
      <Sentence style={styles.metaText}>{metaParts.join(' · ')}</Sentence>
    </View>
  );
}

function SummaryField({
  label,
  value,
  testID,
}: {
  label: string;
  value: string;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View
      style={styles.field}
      accessible
      accessibilityLabel={`${label}, ${value}`}
      testID={testID}>
      <Sentence style={styles.fieldLabel}>{label}</Sentence>
      <Sentence style={styles.fieldValue}>{value}</Sentence>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    body: {paddingBottom: space.xl},
    lead: {
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.md,
      paddingBottom: space.xs,
    },
    readonlyText: {
      fontSize: font.meta,
      color: color.textMuted,
      lineHeight: line.meta,
    },
    card: {
      marginHorizontal: SAFE_GUTTER,
      padding: space.md,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
      gap: space.sm,
    },
    field: {gap: space.xs},
    fieldLabel: {fontSize: font.meta, color: color.textMuted},
    fieldValue: {fontSize: font.label, color: color.text, lineHeight: line.label},
    chipLine: {flexDirection: 'row', flexWrap: 'wrap', gap: space.xs},
    chipColumn: {flexDirection: 'column', alignItems: 'flex-start'},
    recordRow: {
      marginHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: color.border,
      gap: space.xs,
    },
    eventText: {
      fontSize: font.label,
      color: color.text,
      fontWeight: '600',
      lineHeight: line.label,
    },
    reasonText: {
      fontSize: font.meta,
      color: color.dangerText,
      lineHeight: line.meta,
    },
    metaText: {
      fontSize: font.meta,
      color: color.textMuted,
      lineHeight: line.meta,
    },
  });
