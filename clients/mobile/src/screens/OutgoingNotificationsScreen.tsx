import {
  externalWebhookErrorKey,
  filterVisibleOutgoingNotifications,
  isExternalWebhookOperatorDenied,
  outgoingEventKindKey,
  outgoingFormatKey,
  outgoingNotificationStatusKey,
  type OutgoingNotificationSummary,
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
  useObservedPrivateChannels,
  useOutgoingNotifications,
} from '../features/webhooks/queries';
import {useChannels} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useLocaleService} from '../i18n/useLocaleService';
import {useSession} from '../session/useSession';

// =============================================================================
// 「보내는 알림」 읽기 전용 목록 (wh-U6 / #7473, ADR-0233 D4 · D8 · D9).
//
// 소유자·관리자 전용 읽기 화면이다. 비관리자(담당 사람 포함)에게는 조회 요청 0개,
// 채널 밖 관리자에게는 비공개 채널 알림 0개, 비밀을 담은 주소는 마스킹/호스트만 표시한다.
// =============================================================================

export type OutgoingNotificationsViewState =
  | 'loading'
  | 'denied'
  | 'error'
  | 'ready';

export interface OutgoingNotificationRowDisplay {
  item: OutgoingNotificationSummary;
  scopeDisplay: string;
}

export default function OutgoingNotificationsScreen({
  onBack,
  onOpenNotification,
  active = true,
}: {
  onBack: () => void;
  onOpenNotification: (subscriptionId: string) => void;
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

  const listQuery = useOutgoingNotifications(workspaceId, member.id, allowed);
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

  const visibleRows = useMemo<OutgoingNotificationRowDisplay[]>(() => {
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
    const filtered = filterVisibleOutgoingNotifications(
      raw,
      channels,
      knownPrivateChannelIds,
    ).filter(item => !guard.hiddenOutgoingIds.has(item.id.toLowerCase()));
    const nameById = new Map(
      channels.map(channel => [channel.id.toLowerCase(), channel.name]),
    );
    return filtered.map(item => {
      let scopeDisplay: string;
      if (item.scope === 'workspace') {
        scopeDisplay = formatMessage('externalWebhooks.common.scopeWorkspace');
      } else {
        const names = item.channelIds
          .map(id => nameById.get(id.toLowerCase()))
          .filter((name): name is string => Boolean(name))
          .map(name => `#${name}`);
        if (names.length > 0) {
          scopeDisplay = names.join(', ');
        } else if (item.channelName) {
          scopeDisplay = `#${item.channelName}`;
        } else {
          scopeDisplay = item.isPrivateChannel
            ? formatMessage('externalWebhooks.common.scopePrivateChannel')
            : formatMessage('externalWebhooks.common.scopeChannel');
        }
      }
      return {item, scopeDisplay};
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
    guard.hiddenOutgoingIds,
    formatMessage,
  ]);

  const {refreshControl, scrollProps, notice} = usePullRefresh(
    useCallback(() => refetch(), [refetch]),
    'outgoing-notifications-refresh',
    {active: active && allowed},
  );

  const state: OutgoingNotificationsViewState =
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
    <OutgoingNotificationsView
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
      onOpenNotification={onOpenNotification}
      refreshControl={refreshControl}
      scrollProps={scrollProps}
      notice={notice}
    />
  );
}

export function OutgoingNotificationsView({
  state,
  rows,
  errorDetail,
  offline,
  staleAtMs,
  onBack,
  onRetry,
  onOpenNotification,
  refreshControl,
  scrollProps,
  notice,
}: {
  state: OutgoingNotificationsViewState;
  rows: readonly OutgoingNotificationRowDisplay[];
  errorDetail?: string;
  offline: boolean;
  staleAtMs?: number;
  onBack: () => void;
  onRetry: () => void;
  onOpenNotification: (subscriptionId: string) => void;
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
        title={formatMessage('externalWebhooks.outgoing.title')}
        subtitle={formatMessage('externalWebhooks.outgoing.subtitle')}
        onBack={onBack}
        backLabel={formatMessage('externalWebhooks.outgoing.backToAi')}
        titleTestID="outgoing-notifications-title"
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
          testID="outgoing-notifications-offline"
        />
      ) : null}

      {notice}

      {state === 'loading' ? (
        <LoadingState
          label={formatMessage('externalWebhooks.outgoing.loading')}
          testID="outgoing-notifications-loading"
        />
      ) : state === 'denied' ? (
        <NoticeBlock
          headline={formatMessage('externalWebhooks.common.permissionHeadline')}
          detail={formatMessage('externalWebhooks.common.permissionDetail')}
          testID="outgoing-notifications-denied"
        />
      ) : state === 'error' ? (
        <ErrorState
          headline={formatMessage('externalWebhooks.outgoing.errorHeadline')}
          detail={errorDetail}
          onRetry={onRetry}
          retryLabel={formatMessage('common.action.retry')}
          testID="outgoing-notifications-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          headline={formatMessage('externalWebhooks.outgoing.emptyHeadline')}
          detail={formatMessage('externalWebhooks.outgoing.emptyDetail')}
          refreshControl={refreshControl}
          scrollProps={scrollProps}
          testID="outgoing-notifications-empty"
        />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={entry => entry.item.id}
          ListHeaderComponent={
            <View style={styles.lead}>
              <Sentence
                style={styles.readonlyText}
                testID="outgoing-notifications-readonly-note">
                {formatMessage('externalWebhooks.common.readonlyNote')}
              </Sentence>
            </View>
          }
          renderItem={({item: entry}) => (
            <OutgoingRow
              entry={entry}
              stackChips={stackChips}
              onPress={() => onOpenNotification(entry.item.id)}
            />
          )}
          contentContainerStyle={styles.listContent}
          refreshControl={refreshControl}
          {...scrollProps}
          testID="outgoing-notifications-list"
        />
      )}
    </Screen>
  );
}

function OutgoingRow({
  entry,
  stackChips,
  onPress,
}: {
  entry: OutgoingNotificationRowDisplay;
  stackChips: boolean;
  onPress: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const {item, scopeDisplay} = entry;
  const status = outgoingNotificationStatusKey(item.state);
  const statusLabel = formatMessage(status.labelKey);
  const formatLabel = formatMessage(outgoingFormatKey(item.format));
  const eventsLabel = item.eventKinds
    .map(kind => {
      const key = outgoingEventKindKey(kind);
      return key ? formatMessage(key) : kind;
    })
    .join(' · ');
  const failureLine =
    item.deliveryFailureCount > 0
      ? formatMessage('externalWebhooks.common.failureStreak', {
          count: item.deliveryFailureCount,
        })
      : null;

  const spoken = [
    item.destinationLabel,
    formatLabel,
    scopeDisplay,
    eventsLabel,
    statusLabel,
    failureLine,
  ]
    .filter((part): part is string => Boolean(part))
    .join(', ');

  return (
    <TapRow
      accessibilityLabel={spoken}
      onPress={onPress}
      testID={`outgoing-notification-row-${item.id}`}>
      <View style={styles.rowBody}>
        <Sentence style={styles.rowTitle}>{item.destinationLabel}</Sentence>
        <Sentence style={styles.rowMeta}>
          {`${formatLabel} · ${scopeDisplay}`}
        </Sentence>
        <Sentence style={styles.rowMeta}>{eventsLabel}</Sentence>
        <View style={[styles.chipLine, stackChips && styles.chipColumn]}>
          <StatusChip
            tone={status.tone}
            label={statusLabel}
            testID={`outgoing-notification-status-${item.id}`}
          />
          {failureLine ? (
            <StatusChip
              tone="danger"
              label={failureLine}
              testID={`outgoing-notification-failures-${item.id}`}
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
