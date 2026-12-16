import {serverSaysAbsent} from '@momo/core/features/capabilities/serverSurfaces';
import {
  canViewExternalWebhooks,
  externalWebhookErrorKey,
  filterVisibleIncomingAddresses,
  incomingAddressStatusKey,
  incomingReceiptOutcomeKey,
  incomingRejectionReasonKey,
  incomingWebhookModeKey,
  isExternalWebhookOperatorDenied,
  WEBHOOK_RECENT_HISTORY_LIMIT,
  type IncomingAddressSummary,
  type IncomingReceiptRecord,
} from '@momo/core/features/webhooks/readonlyStatus';
import {memberFor} from '@momo/core/features/workspace/directory';
import React, {useMemo} from 'react';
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
  useIncomingAddresses,
  useIncomingAddressReceipts,
} from '../features/webhooks/queries';
import {useChannels, useDirectory} from '../features/workspace/queries';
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
  label,
  onBack,
}: {
  installationId: string;
  label: string;
  onBack: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const channelsQuery = useChannels(workspaceId);
  const online = useOnline();

  const viewerRole = memberFor(directoryQuery.directory, member.id)?.role;
  const allowed = canViewExternalWebhooks({
    rosterReady: !directoryQuery.isPending,
    memberKind: member.kind,
    role: viewerRole,
  });

  const listQuery = useIncomingAddresses(workspaceId, member.id, allowed);

  const visibleAddress = useMemo<IncomingAddressSummary | undefined>(() => {
    const channels = channelsQuery.data ?? [];
    const visible = filterVisibleIncomingAddresses(listQuery.data ?? [], channels);
    return visible.find(
      row => row.id.toLowerCase() === installationId.toLowerCase(),
    );
  }, [listQuery.data, channelsQuery.data, installationId]);

  // Only fetch receipts AFTER confirming allowed AND address is visible (never fetch for hidden private channels).
  const canFetchReceipts =
    allowed &&
    !channelsQuery.isPending &&
    !listQuery.isPending &&
    visibleAddress !== undefined;

  const receiptsQuery = useIncomingAddressReceipts(
    workspaceId,
    member.id,
    installationId,
    canFetchReceipts,
  );

  const channelDisplay = useMemo(() => {
    if (!visibleAddress) return undefined;
    const channels = channelsQuery.data ?? [];
    const matched = channels.find(
      channel => channel.id.toLowerCase() === visibleAddress.channelId.toLowerCase(),
    );
    const name = matched?.name ?? visibleAddress.channelName;
    return name
      ? `#${name}`
      : formatMessage('externalWebhooks.common.unknownChannel');
  }, [visibleAddress, channelsQuery.data, formatMessage]);

  const denied =
    (!directoryQuery.isPending && !allowed) ||
    isExternalWebhookOperatorDenied(listQuery.error) ||
    isExternalWebhookOperatorDenied(receiptsQuery.error);

  const historyState: HistoryViewState =
    directoryQuery.isPending || listQuery.isPending || channelsQuery.isPending
      ? 'loading'
      : visibleAddress === undefined
        ? 'unavailable'
        : receiptsQuery.isPending
          ? 'loading'
          : serverSaysAbsent(receiptsQuery.error)
            ? 'unavailable'
            : receiptsQuery.isError
              ? 'error'
              : 'ready';

  return (
    <IncomingAddressDetailView
      title={visibleAddress?.label || label}
      address={visibleAddress}
      channelDisplay={channelDisplay}
      denied={denied}
      historyState={historyState}
      receipts={receiptsQuery.data ?? []}
      historyErrorDetail={
        receiptsQuery.isError
          ? formatMessage(externalWebhookErrorKey(receiptsQuery.error))
          : undefined
      }
      offline={!online}
      staleAtMs={receiptsQuery.dataUpdatedAt}
      onBack={onBack}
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
  historyState,
  receipts,
  historyErrorDetail,
  offline,
  staleAtMs,
  onBack,
  onRetryHistory,
}: {
  title: string;
  address?: IncomingAddressSummary;
  channelDisplay?: string;
  denied?: boolean;
  historyState: HistoryViewState;
  receipts: readonly IncomingReceiptRecord[];
  historyErrorDetail?: string;
  offline: boolean;
  staleAtMs?: number;
  onBack: () => void;
  onRetryHistory: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const stackChips = fontScale >= STACK_PILL_SCALE;

  return (
    <Screen>
      <ScreenHeader
        title={title}
        subtitle={formatMessage('externalWebhooks.incoming.subtitle')}
        onBack={onBack}
        backLabel={formatMessage('externalWebhooks.incoming.backToList')}
        titleTestID="incoming-detail-title"
      />
      <ScrollView contentContainerStyle={styles.body} testID="incoming-detail-scroll">
        {offline ? (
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
        ) : (
          <>
            <View style={styles.lead}>
              <Sentence style={styles.readonlyText} testID="incoming-detail-readonly-note">
                {formatMessage('externalWebhooks.common.readonlyNote')}
              </Sentence>
            </View>

            {address ? (
              <>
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
              </>
            ) : null}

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
