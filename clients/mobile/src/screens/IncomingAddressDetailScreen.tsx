import {serverSaysAbsent} from '@momo/core/features/capabilities/serverSurfaces';
import {
  externalWebhookErrorKey,
  filterVisibleIncomingAddresses,
  incomingAddressStatusKey,
  incomingReceiptOutcomeKey,
  incomingRejectionReasonKey,
  incomingWebhookModeKey,
  isExternalWebhookNotFound,
  isExternalWebhookOperatorDenied,
  WEBHOOK_RECENT_HISTORY_LIMIT,
  type IncomingAddressSummary,
  type IncomingReceiptRecord,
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
  useIncomingAddresses,
  useIncomingAddressReceipts,
  useObservedPrivateChannels,
} from '../features/webhooks/queries';
import {useChannels} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useLocaleService} from '../i18n/useLocaleService';
import {useSession} from '../session/useSession';

// =============================================================================
// 한 「받는 주소」의 읽기 전용 상세 + 최근 받기 기록 최대 50건 (wh-U6 / #7473).
//
// 본문·비밀·비밀을 담은 주소는 화면에도 낭독에도 0건이며,
// 만들기·변경·시험·복사·다시 보내기 단추와 쓰기 요청은 0개다.
// =============================================================================

export type HistoryViewState = 'loading' | 'unavailable' | 'error' | 'ready';

export default function IncomingAddressDetailScreen({
  installationId,
  onBack,
}: {
  installationId: string;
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

  const listQuery = useIncomingAddresses(workspaceId, member.id, allowed);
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

  const itemHidden = guard.hiddenIncomingIds.has(installationId.toLowerCase());

  const visibleAddress = useMemo<IncomingAddressSummary | undefined>(() => {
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
    const visible = filterVisibleIncomingAddresses(
      listQuery.data ?? [],
      channels,
      knownPrivateChannelIds,
    );
    return visible.find(
      row => row.id.toLowerCase() === installationId.toLowerCase(),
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
    installationId,
  ]);

  // Only fetch receipts AFTER confirming allowed AND address is visible (never fetch for hidden/404 items).
  const canFetchReceipts = allowed && !itemHidden && visibleAddress !== undefined;

  const receiptsQuery = useIncomingAddressReceipts(
    workspaceId,
    member.id,
    installationId,
    canFetchReceipts,
  );

  const denied =
    operatorDenied ||
    rosterAuthDenied ||
    (!directoryQuery.isPending && !allowed) ||
    isExternalWebhookOperatorDenied(listQuery.error) ||
    isExternalWebhookOperatorDenied(channelsQuery.error) ||
    isExternalWebhookOperatorDenied(receiptsQuery.error);

  const listNotFound = isExternalWebhookNotFound(listQuery.error);
  const receiptsNotFound = isExternalWebhookNotFound(receiptsQuery.error);

  const loadError =
    !denied &&
    !itemHidden &&
    !listNotFound &&
    !receiptsNotFound &&
    (listQuery.isError || channelsQuery.isError);

  const itemUnavailable =
    !denied &&
    !loadError &&
    (itemHidden ||
      listNotFound ||
      receiptsNotFound ||
      (!directoryQuery.isPending &&
        !channelsQuery.isPending &&
        !listQuery.isPending &&
        visibleAddress === undefined));

  const confirmedAddress =
    !denied && !itemUnavailable && !loadError ? visibleAddress : undefined;

  const confirmedReceipts =
    confirmedAddress !== undefined && !receiptsQuery.isError
      ? (receiptsQuery.data ?? [])
      : [];

  const channelDisplay = useMemo(() => {
    if (!confirmedAddress) return undefined;
    const channels = channelsQuery.data ?? [];
    const matched = channels.find(
      channel => channel.id.toLowerCase() === confirmedAddress.channelId.toLowerCase(),
    );
    const name = matched?.name ?? confirmedAddress.channelName;
    return name
      ? `#${name}`
      : formatMessage('externalWebhooks.common.unknownChannel');
  }, [confirmedAddress, channelsQuery.data, formatMessage]);

  const receiptsEndpointAbsent =
    serverSaysAbsent(receiptsQuery.error) && !receiptsNotFound;

  const historyState: HistoryViewState =
    directoryQuery.isPending || listQuery.isPending || channelsQuery.isPending
      ? 'loading'
      : confirmedAddress === undefined
        ? 'unavailable'
        : receiptsQuery.isPending
          ? 'loading'
          : receiptsEndpointAbsent
            ? 'unavailable'
            : receiptsQuery.isError
              ? 'error'
              : 'ready';

  const listLoadError = listQuery.isError ? listQuery.error : channelsQuery.error;

  return (
    <IncomingAddressDetailView
      title={confirmedAddress?.label}
      address={confirmedAddress}
      channelDisplay={channelDisplay}
      denied={denied}
      unavailable={itemUnavailable}
      loadError={loadError}
      loadErrorDetail={
        loadError ? formatMessage(externalWebhookErrorKey(listLoadError)) : undefined
      }
      historyState={historyState}
      receipts={confirmedReceipts}
      historyErrorDetail={
        receiptsQuery.isError
          ? formatMessage(externalWebhookErrorKey(receiptsQuery.error))
          : undefined
      }
      offline={!online}
      staleAtMs={confirmedAddress ? receiptsQuery.dataUpdatedAt : undefined}
      onBack={onBack}
      onRetryList={() => {
        if (channelsQuery.isError) void channelsQuery.refetch();
        if (listQuery.isError) void listQuery.refetch();
      }}
      onRetryHistory={() => {
        void receiptsQuery.refetch();
      }}
    />
  );
}

export function IncomingAddressDetailView({
  title,
  address,
  channelDisplay,
  denied = false,
  unavailable = false,
  loadError = false,
  loadErrorDetail,
  historyState,
  receipts,
  historyErrorDetail,
  offline,
  staleAtMs,
  onBack,
  onRetryList,
  onRetryHistory,
}: {
  title?: string;
  address?: IncomingAddressSummary;
  channelDisplay?: string;
  denied?: boolean;
  unavailable?: boolean;
  loadError?: boolean;
  loadErrorDetail?: string;
  historyState: HistoryViewState;
  receipts: readonly IncomingReceiptRecord[];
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

  const showContent = !denied && !unavailable && !loadError && address !== undefined;
  const headerTitle =
    showContent && title
      ? title
      : formatMessage('externalWebhooks.incoming.title');

  return (
    <Screen>
      <ScreenHeader
        title={headerTitle}
        subtitle={formatMessage('externalWebhooks.incoming.subtitle')}
        onBack={onBack}
        backLabel={formatMessage('externalWebhooks.incoming.backToList')}
        titleTestID="incoming-detail-title"
      />
      <ScrollView contentContainerStyle={styles.body} testID="incoming-detail-scroll">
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
            testID="incoming-detail-offline"
          />
        ) : null}

        {denied ? (
          <NoticeBlock
            headline={formatMessage('externalWebhooks.common.permissionHeadline')}
            detail={formatMessage('externalWebhooks.common.permissionDetail')}
            testID="incoming-detail-denied"
          />
        ) : unavailable ? (
          <NoticeBlock
            headline={formatMessage('externalWebhooks.error.notFound')}
            testID="incoming-detail-unavailable"
          />
        ) : loadError ? (
          <ErrorState
            headline={formatMessage('externalWebhooks.incoming.errorHeadline')}
            detail={loadErrorDetail}
            onRetry={onRetryList ?? onRetryHistory}
            retryLabel={formatMessage('common.action.retry')}
            testID="incoming-detail-error"
          />
        ) : !address ? (
          <LoadingState
            label={formatMessage('externalWebhooks.incoming.loading')}
            testID="incoming-detail-loading"
          />
        ) : (
          <>
            <View style={styles.lead}>
              <Sentence style={styles.readonlyText} testID="incoming-detail-readonly-note">
                {formatMessage('externalWebhooks.common.readonlyNote')}
              </Sentence>
            </View>

            <SectionLabel
              label={formatMessage('externalWebhooks.common.summaryHeading')}
            />
            <IncomingSummaryCard
              address={address}
              channelDisplay={
                channelDisplay ??
                formatMessage('externalWebhooks.common.unknownChannel')
              }
              stackChips={stackChips}
            />

            <SectionLabel
              label={formatMessage('externalWebhooks.incoming.historyHeading', {
                limit: WEBHOOK_RECENT_HISTORY_LIMIT,
              })}
            />

            {historyState === 'loading' ? (
              <LoadingState
                label={formatMessage('externalWebhooks.incoming.historyLoading')}
                testID="incoming-receipts-loading"
              />
            ) : historyState === 'unavailable' ? (
              <NoticeBlock
                headline={formatMessage(
                  'externalWebhooks.incoming.historyUnavailableHeadline',
                )}
                detail={formatMessage(
                  'externalWebhooks.incoming.historyUnavailableDetail',
                )}
                testID="incoming-receipts-unavailable"
              />
            ) : historyState === 'error' ? (
              <ErrorState
                headline={formatMessage(
                  'externalWebhooks.incoming.historyErrorHeadline',
                )}
                detail={historyErrorDetail}
                onRetry={onRetryHistory}
                retryLabel={formatMessage('common.action.retry')}
                testID="incoming-receipts-error"
              />
            ) : receipts.length === 0 ? (
              <EmptyState
                headline={formatMessage(
                  'externalWebhooks.incoming.historyEmptyHeadline',
                )}
                detail={formatMessage(
                  'externalWebhooks.incoming.historyEmptyDetail',
                )}
                testID="incoming-receipts-empty"
              />
            ) : (
              <View testID="incoming-receipts-list">
                {receipts.slice(0, WEBHOOK_RECENT_HISTORY_LIMIT).map(receipt => (
                  <ReceiptRow
                    key={receipt.id}
                    receipt={receipt}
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

function IncomingSummaryCard({
  address,
  channelDisplay,
  stackChips,
}: {
  address: IncomingAddressSummary;
  channelDisplay: string;
  stackChips: boolean;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const status = incomingAddressStatusKey(address.ingressStatus);
  const statusLabel = formatMessage(status.labelKey);
  const modeLabel = formatMessage(incomingWebhookModeKey(address.mode));
  const automationPaused =
    address.automationPaused && address.ingressStatus === 'active';

  return (
    <View style={styles.card} testID="incoming-detail-summary">
      <View
        style={styles.field}
        accessible
        accessibilityLabel={[
          formatMessage('externalWebhooks.common.statusLabel'),
          statusLabel,
          automationPaused
            ? formatMessage('externalWebhooks.incoming.automationPausedBadge')
            : null,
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
            testID="incoming-detail-status-chip"
          />
          {automationPaused ? (
            <StatusChip
              tone="warn"
              label={formatMessage('externalWebhooks.incoming.automationPausedBadge')}
              testID="incoming-detail-automation-paused-chip"
            />
          ) : null}
        </View>
        {automationPaused ? (
          <Sentence style={styles.fieldNote}>
            {formatMessage('externalWebhooks.incoming.automationPausedNote')}
          </Sentence>
        ) : null}
      </View>

      <SummaryField
        label={formatMessage('externalWebhooks.common.channelLabel')}
        value={channelDisplay}
        testID="incoming-detail-channel"
      />
      <SummaryField
        label={formatMessage('externalWebhooks.common.modeLabel')}
        value={modeLabel}
        testID="incoming-detail-mode"
      />
    </View>
  );
}

function ReceiptRow({
  receipt,
  stackChips,
}: {
  receipt: IncomingReceiptRecord;
  stackChips: boolean;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const styles = useStyles(buildStyles);
  const outcome = incomingReceiptOutcomeKey(receipt.outcome);
  const outcomeLabel = formatMessage(outcome.labelKey);
  const reasonLabel =
    receipt.outcome === 'rejected'
      ? formatMessage(incomingRejectionReasonKey(receipt.rejectionCode))
      : null;
  const timeLabel = `${locale.formatDate(receipt.receivedAtMs)} ${locale.formatTime(
    receipt.receivedAtMs,
  )}`;
  const metaParts: string[] = [timeLabel];
  if (receipt.httpStatus !== undefined) {
    metaParts.push(
      formatMessage('externalWebhooks.common.httpStatus', {
        status: receipt.httpStatus,
      }),
    );
  }
  if (receipt.payloadBytes !== undefined) {
    metaParts.push(
      formatMessage('externalWebhooks.common.payloadBytes', {
        bytes: receipt.payloadBytes,
      }),
    );
  }
  if (receipt.redactedCount !== undefined && receipt.redactedCount > 0) {
    metaParts.push(
      formatMessage('externalWebhooks.common.redactedCount', {
        count: receipt.redactedCount,
      }),
    );
  }
  if (receipt.signalLinked) {
    metaParts.push(formatMessage('externalWebhooks.common.signalLinked'));
  }

  const spoken = [
    outcomeLabel,
    receipt.test ? formatMessage('externalWebhooks.common.testBadge') : null,
    reasonLabel,
    ...metaParts,
  ]
    .filter((part): part is string => Boolean(part))
    .join(', ');

  return (
    <View
      style={styles.recordRow}
      accessible
      accessibilityLabel={spoken}
      testID={`incoming-receipt-row-${receipt.id}`}>
      <View style={[styles.chipLine, stackChips && styles.chipColumn]}>
        <StatusChip
          tone={outcome.tone}
          label={outcomeLabel}
          testID={`incoming-receipt-outcome-${receipt.id}`}
        />
        {receipt.test ? (
          <StatusChip
            tone="muted"
            label={formatMessage('externalWebhooks.common.testBadge')}
          />
        ) : null}
      </View>
      {reasonLabel ? (
        <Sentence
          style={styles.reasonText}
          testID={`incoming-receipt-reason-${receipt.id}`}>
          {reasonLabel}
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
    fieldNote: {fontSize: font.meta, color: color.textMuted, lineHeight: line.meta},
    chipLine: {flexDirection: 'row', flexWrap: 'wrap', gap: space.xs},
    chipColumn: {flexDirection: 'column', alignItems: 'flex-start'},
    recordRow: {
      marginHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: color.border,
      gap: space.xs,
    },
    reasonText: {
      fontSize: font.label,
      color: color.text,
      fontWeight: '600',
      lineHeight: line.label,
    },
    metaText: {
      fontSize: font.meta,
      color: color.textMuted,
      lineHeight: line.meta,
    },
  });
