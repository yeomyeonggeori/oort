import {
  externalWebhookErrorKey,
  filterVisibleIncomingAddresses,
  incomingAddressStatusKey,
  incomingWebhookModeKey,
  isExternalWebhookOperatorDenied,
  type IncomingAddressSummary,
} from '@momo/core/features/webhooks/readonlyStatus';
import React, {useCallback, useEffect, useMemo, useRef} from 'react';
import {FlatList, StyleSheet, Text, useWindowDimensions, View} from 'react-native';

import {
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBlock,
  Screen,
  ScreenHeader,
  Sentence,
  STACK_PILL_SCALE,
  TapRow,
} from '../design/atoms';
import {PULL_FILL, usePullRefresh, type PullScrollProps} from '../design/refresh';
import {useStyles} from '../design/theme';
import {font, line, SAFE_GUTTER, space, type Palette} from '../design/tokens';
import {StatusChip} from '../features/hostedAgents/StatusChip';
import {useOnline} from '../features/inbox/useOnline';
import {
  useExternalWebhooksAccess,
  useIncomingAddresses,
  useObservedPrivateChannels,
} from '../features/webhooks/queries';
import {useChannels} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useLocaleService} from '../i18n/useLocaleService';
import {useSession} from '../session/useSession';

// =============================================================================
// 「받는 주소」 읽기 전용 목록 (wh-U6 / #7473, ADR-0115 증보 1 · ADR-0235 D10).
//
// 소유자·관리자 전용 읽기 화면이다. 비관리자(담당 사람 포함)에게는 조회 요청을 보내지
// 않으며, 만들기·변경·시험·복사·다시 보내기 단추와 쓰기 요청은 0개다.
// =============================================================================

export type IncomingAddressesViewState =
  | 'loading'
  | 'denied'
  | 'error'
  | 'ready';

export interface IncomingAddressRowDisplay {
  item: IncomingAddressSummary;
  channelDisplay: string;
}

export default function IncomingAddressesScreen({
  onBack,
  onOpenAddress,
  active = true,
}: {
  onBack: () => void;
  onOpenAddress: (installationId: string) => void;
  active?: boolean;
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
  const refetch = listQuery.refetch;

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
        void refetch();
      }
    }
  }, [allowed, channelSetKey, channelsQuery.isPending, refetch, sessionScopeKey]);

  const visibleRows = useMemo<IncomingAddressRowDisplay[]>(() => {
    if (
      !allowed ||
      directoryQuery.isPending ||
      channelsQuery.isPending ||
      listQuery.isPending ||
      channelsQuery.isError ||
      listQuery.isError
    ) {
      return [];
    }
    const raw = listQuery.data ?? [];
    const channels = channelsQuery.data ?? [];
    const filtered = filterVisibleIncomingAddresses(
      raw,
      channels,
      knownPrivateChannelIds,
    ).filter(item => !guard.hiddenIncomingIds.has(item.id.toLowerCase()));
    const nameById = new Map(
      channels.map(channel => [channel.id.toLowerCase(), channel.name]),
    );
    return filtered.map(item => {
      const resolved = nameById.get(item.channelId.toLowerCase()) ?? item.channelName;
      const channelDisplay = resolved
        ? `#${resolved}`
        : formatMessage('externalWebhooks.common.unknownChannel');
      return {item, channelDisplay};
    });
  }, [
    allowed,
    directoryQuery.isPending,
    channelsQuery.isPending,
    channelsQuery.isError,
    channelsQuery.data,
    listQuery.isPending,
    listQuery.isError,
    listQuery.data,
    knownPrivateChannelIds,
    guard.hiddenIncomingIds,
    formatMessage,
  ]);

  const {refreshControl, scrollProps, notice} = usePullRefresh(
    useCallback(() => refetch(), [refetch]),
    'incoming-addresses-refresh',
    {active: active && allowed},
  );

  const state: IncomingAddressesViewState =
    operatorDenied || rosterAuthDenied
      ? 'denied'
      : directoryQuery.isPending
        ? 'loading'
        : !allowed ||
            isExternalWebhookOperatorDenied(listQuery.error) ||
            isExternalWebhookOperatorDenied(channelsQuery.error)
          ? 'denied'
          : listQuery.isPending || channelsQuery.isPending
            ? 'loading'
            : listQuery.isError || channelsQuery.isError
              ? 'error'
              : 'ready';

  const loadError = listQuery.isError ? listQuery.error : channelsQuery.error;

  return (
    <IncomingAddressesView
      state={state}
      rows={visibleRows}
      errorDetail={
        listQuery.isError || channelsQuery.isError
          ? formatMessage(externalWebhookErrorKey(loadError))
          : undefined
      }
      offline={!online}
      staleAtMs={listQuery.dataUpdatedAt}
      onBack={onBack}
      onRetry={() => {
        if (channelsQuery.isError) void channelsQuery.refetch();
        if (listQuery.isError) void listQuery.refetch();
      }}
      onOpenAddress={onOpenAddress}
      refreshControl={refreshControl}
      scrollProps={scrollProps}
      notice={notice}
    />
  );
}

export function IncomingAddressesView({
  state,
  rows,
  errorDetail,
  offline,
  staleAtMs,
  onBack,
  onRetry,
  onOpenAddress,
  refreshControl,
  scrollProps,
  notice,
}: {
  state: IncomingAddressesViewState;
  rows: readonly IncomingAddressRowDisplay[];
  errorDetail?: string;
  offline: boolean;
  staleAtMs?: number;
  onBack: () => void;
  onRetry: () => void;
  onOpenAddress: (installationId: string) => void;
  refreshControl?: React.ComponentProps<typeof EmptyState>['refreshControl'];
  scrollProps?: PullScrollProps;
  notice?: React.ReactNode;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const styles = useStyles(buildStyles);
  const {fontScale} = useWindowDimensions();
  const stackChips = fontScale >= STACK_PILL_SCALE;

  return (
    <Screen>
      <ScreenHeader
        title={formatMessage('externalWebhooks.incoming.title')}
        subtitle={formatMessage('externalWebhooks.incoming.subtitle')}
        onBack={onBack}
        backLabel={formatMessage('externalWebhooks.incoming.backToAi')}
        titleTestID="incoming-addresses-title"
      />
      {offline && (state === 'ready' || state === 'error') ? (
        <NoticeBlock
          headline={formatMessage('externalWebhooks.common.offline')}
          detail={
            staleAtMs && staleAtMs > 0
              ? formatMessage('externalWebhooks.common.staleAt', {
                  time: `${locale.formatDate(staleAtMs)} ${locale.formatTime(staleAtMs)}`,
                })
              : undefined
          }
          testID="incoming-addresses-offline"
        />
      ) : null}

      {notice}

      {state === 'loading' ? (
        <LoadingState
          label={formatMessage('externalWebhooks.incoming.loading')}
          testID="incoming-addresses-loading"
        />
      ) : state === 'denied' ? (
        <NoticeBlock
          headline={formatMessage('externalWebhooks.common.permissionHeadline')}
          detail={formatMessage('externalWebhooks.common.permissionDetail')}
          testID="incoming-addresses-denied"
        />
      ) : state === 'error' ? (
        <ErrorState
          headline={formatMessage('externalWebhooks.incoming.errorHeadline')}
          detail={errorDetail}
          onRetry={onRetry}
          retryLabel={formatMessage('common.action.retry')}
          testID="incoming-addresses-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          headline={formatMessage('externalWebhooks.incoming.emptyHeadline')}
          detail={formatMessage('externalWebhooks.incoming.emptyDetail')}
          refreshControl={refreshControl}
          scrollProps={scrollProps}
          testID="incoming-addresses-empty"
        />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={entry => entry.item.id}
          ListHeaderComponent={
            <View style={styles.lead}>
              <Sentence
                style={styles.readonlyText}
                testID="incoming-addresses-readonly-note">
                {formatMessage('externalWebhooks.common.readonlyNote')}
              </Sentence>
            </View>
          }
          renderItem={({item: entry}) => (
            <IncomingRow
              entry={entry}
              stackChips={stackChips}
              onPress={() => onOpenAddress(entry.item.id)}
            />
          )}
          contentContainerStyle={styles.listContent}
          refreshControl={refreshControl}
          {...scrollProps}
          testID="incoming-addresses-list"
        />
      )}
    </Screen>
  );
}

function IncomingRow({
  entry,
  stackChips,
  onPress,
}: {
  entry: IncomingAddressRowDisplay;
  stackChips: boolean;
  onPress: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const {item, channelDisplay} = entry;
  const status = incomingAddressStatusKey(item.ingressStatus);
  const statusLabel = formatMessage(status.labelKey);
  const modeLabel = formatMessage(incomingWebhookModeKey(item.mode));
  const automationPausedLabel =
    item.automationPaused && item.ingressStatus === 'active'
      ? formatMessage('externalWebhooks.incoming.automationPausedBadge')
      : null;

  const spoken = [
    item.label,
    channelDisplay,
    modeLabel,
    statusLabel,
    automationPausedLabel,
  ]
    .filter((part): part is string => Boolean(part))
    .join(', ');

  return (
    <TapRow
      accessibilityLabel={spoken}
      onPress={onPress}
      testID={`incoming-address-row-${item.id}`}>
      <View style={styles.rowBody}>
        <Sentence style={styles.rowTitle}>{item.label}</Sentence>
        <Sentence style={styles.rowMeta}>
          {`${channelDisplay} · ${modeLabel}`}
        </Sentence>
        <View style={[styles.chipLine, stackChips && styles.chipColumn]}>
          <StatusChip
            tone={status.tone}
            label={statusLabel}
            testID={`incoming-address-status-${item.id}`}
          />
          {automationPausedLabel ? (
            <StatusChip
              tone="warn"
              label={automationPausedLabel}
              testID={`incoming-address-automation-paused-${item.id}`}
            />
          ) : null}
        </View>
      </View>
      <Text style={styles.chevron} accessible={false}>
        ›
      </Text>
    </TapRow>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    listContent: {paddingBottom: space.lg, ...PULL_FILL},
    lead: {
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.md,
      paddingBottom: space.sm,
    },
    readonlyText: {
      fontSize: font.meta,
      color: color.textMuted,
      lineHeight: line.meta,
    },
    rowBody: {flex: 1, gap: space.xs},
    rowTitle: {
      fontSize: font.body,
      fontWeight: '600',
      color: color.text,
      lineHeight: line.body,
    },
    rowMeta: {
      fontSize: font.meta,
      color: color.textMuted,
      lineHeight: line.meta,
    },
    chipLine: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: space.xs,
      marginTop: space.xs,
    },
    chipColumn: {flexDirection: 'column', alignItems: 'flex-start'},
    chevron: {fontSize: font.title, color: color.textFaint, paddingLeft: space.xs},
  });
