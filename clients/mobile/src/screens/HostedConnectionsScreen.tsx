import {
  HOSTED_LIST_DENIED_DETAIL,
  HOSTED_LIST_DENIED_HEADLINE,
  HOSTED_LIST_EMPTY_DETAIL,
  HOSTED_LIST_EMPTY_HEADLINE,
  HOSTED_LIST_ERROR_HEADLINE,
  HOSTED_LIST_LEAD,
  HOSTED_OFFLINE_NOTE,
  HOSTED_READONLY_NOTE,
  HOSTED_STALE_LABEL,
  hostedListRow,
  type HostedListRow,
} from '@momo/core/features/hostedAgents/status';
import {hostedConnectionListRow} from '@momo/core/features/hostedAgents/listRow';
import {isHostedOperatorDenied} from '@momo/core/features/hostedAgents/model';
import {memberFor, memberNameParts} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useMemo, useReducer} from 'react';
import {FlatList, StyleSheet, Text, View} from 'react-native';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBlock,
  Screen,
  ScreenHeader,
  Sentence,
  TapRow,
} from '../design/atoms';
import {PULL_FILL, usePullRefresh, type PullScrollProps} from '../design/refresh';
import {font, line, SAFE_GUTTER, space, type Palette} from '../design/tokens';
import {useStyles} from '../design/theme';
import {StatusChip} from '../features/hostedAgents/StatusChip';
import {useHostedConnections} from '../features/hostedAgents/queries';
import {explicitTimeLabel} from '../features/work/model';
import {useDirectory} from '../features/workspace/queries';
import {useOnline} from '../features/inbox/useOnline';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useSession} from '../session/useSession';
import type {OpenHostedConnection} from '../nav/state';

// =============================================================================
// 호스티드 연결 목록 — 폰이 이 연결들을 처음 보는 자리 (goal HAP-UX3 / #1359).
//
// 관전 표면이다. 여기서 만들지도, 해제하지도, 정리를 확인하지도 않는다 — 그 일들은
// 데스크톱에서 하고, 이 화면은 그 말을 상단에 한 번 한다(`HOSTED_READONLY_NOTE`).
//
// ## 네 상태 + 권한 + 오프라인
//
// 로딩·오류·빈 목록·데이터는 다른 화면과 같은 어휘로 갈린다. 여기에 둘이 더 있다:
//   * 권한 — 목록은 owner/admin 만 볼 수 있어 일반 멤버에게는 403 이다. 그것은
//     장애가 아니라 답이라 붉은 오류가 아니라 `NoticeBlock` 으로 선다.
//   * 오프라인 — 끊긴 화면과 살아 있는 화면은 다르다. 캐시된 목록을 그릴 때 그것이
//     캐시임을 말하고, 마지막으로 확인한 시각을 붙인다.
// =============================================================================

export default function HostedConnectionsScreen({
  onBack,
  onOpenConnection,
  active = true,
}: {
  onBack: () => void;
  onOpenConnection: (connection: OpenHostedConnection) => void;
  /**
   * 지금 이 목록이 맨 위에 보이는가 (#3992). 목록은 상세가 열려 있는 동안에도 마운트된 채 밑에 남으므로, 당겨서
   * 새로고침의 실패 안내(「화면을 떠날 때까지」 남는다)는 이 값이 거짓이 될 때 거둔다. 기본 `true`.
   */
  active?: boolean;
}): React.JSX.Element {
  const {workspaceId} = useSession();
  const connectionsQuery = useHostedConnections(workspaceId);
  const directoryQuery = useDirectory(workspaceId);
  const online = useOnline();

  const [, refreshClock] = useReducer((tick: number) => tick + 1, 0);
  const nowMs = Date.now();
  const rows = useMemo<HostedRowItem[]>(() => {
    const connections = connectionsQuery.data ?? [];
    return connections.map(connection => {
      const parts = memberNameParts(
        directoryQuery.directory,
        connection.agentMemberId,
        UNKNOWN_AGENT_LABEL,
      );
      const member = memberFor(directoryQuery.directory, connection.agentMemberId);
      return {
        row: hostedListRow(connection, parts.name),
        chips: hostedConnectionListRow(connection, nowMs),
        handle: member?.handle ?? null,
      };
    });
  }, [connectionsQuery.data, directoryQuery.directory, nowMs]);

  // 상세 아래에 남아 있는 목록은 타이머를 쉬고, 돌아온 순간의 시각으로 다시 그린다.
  const nextExpiry = rows.reduce((next, {chips}) => {
    const expiry = chips.deadline?.expiresAtMs;
    return expiry !== undefined && expiry > nowMs ? Math.min(next, expiry) : next;
  }, Infinity);
  useEffect(() => {
    if (!active || !Number.isFinite(nextExpiry)) return;
    const delay = Math.max(0, nextExpiry - Date.now());
    const timer = setTimeout(refreshClock, Math.min(delay, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [active, nextExpiry, nowMs]);

  const refetch = connectionsQuery.refetch;
  const {refreshControl, scrollProps, notice} = usePullRefresh(
    // 결과를 버리지 않는다: 오류 상태로 끝났는지를 당겨서 새로고침이 읽는다(#3962).
    useCallback(() => refetch(), [refetch]),
    'hosted-connections-refresh',
    {active},
  );

  const denied = isHostedOperatorDenied(connectionsQuery.error);

  return (
    <HostedConnectionsView
      state={
        connectionsQuery.isPending
          ? 'loading'
          : denied
            ? 'denied'
            : connectionsQuery.isError
              ? 'error'
              : 'ready'
      }
      rows={rows}
      offline={!online}
      staleAtMs={connectionsQuery.dataUpdatedAt}
      onBack={onBack}
      onRetry={() => {
        void connectionsQuery.refetch();
      }}
      onOpenConnection={onOpenConnection}
      refreshControl={refreshControl}
      scrollProps={scrollProps}
      notice={notice}
    />
  );
}

export const UNKNOWN_AGENT_LABEL = '이름 확인 안 됨';

export interface HostedRowItem {
  row: HostedListRow;
  chips: ReturnType<typeof hostedConnectionListRow>;
  handle: string | null;
}

/**
 * 순수 표현부. 훅 없이 props 로만 그린다 — 테스트가 상태·오프라인·비밀 노출을
 * 프로바이더 없이 직접 검사할 수 있게 한다.
 */
export function HostedConnectionsView({
  state,
  rows,
  offline,
  staleAtMs,
  onBack,
  onRetry,
  onOpenConnection,
  refreshControl,
  scrollProps,
  notice,
}: {
  state: 'loading' | 'denied' | 'error' | 'ready';
  rows: HostedRowItem[];
  offline: boolean;
  staleAtMs?: number;
  onBack: () => void;
  onRetry: () => void;
  onOpenConnection: (connection: OpenHostedConnection) => void;
  refreshControl?: React.ComponentProps<typeof EmptyState>['refreshControl'];
  scrollProps?: PullScrollProps;
  /** 당겨서 새로고침의 실패 안내 한 줄(`usePullRefresh().notice`, #3992). 목록 바로 위에 선다. */
  notice?: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Screen>
      <ScreenHeader
        title="호스티드 연결"
        subtitle="다른 인프라의 에이전트"
        onBack={onBack}
        backLabel="에이전트로"
        titleTestID="hosted-list-title"
      />
      {offline && (state === 'ready' || state === 'error') ? (
        <NoticeBlock
          headline={HOSTED_OFFLINE_NOTE}
          detail={
            staleAtMs && staleAtMs > 0
              ? `${HOSTED_STALE_LABEL}: ${explicitTimeLabel(staleAtMs)}`
              : undefined
          }
          testID="hosted-list-offline"
        />
      ) : null}

      {notice}

      {state === 'loading' ? (
        <LoadingState
          label="호스티드 연결을 불러오는 중이에요."
          testID="hosted-list-loading"
        />
      ) : state === 'denied' ? (
        <NoticeBlock
          headline={HOSTED_LIST_DENIED_HEADLINE}
          detail={HOSTED_LIST_DENIED_DETAIL}
          testID="hosted-list-denied"
        />
      ) : state === 'error' ? (
        <ErrorState
          headline={HOSTED_LIST_ERROR_HEADLINE}
          detail="지금 어떤 연결이 있는지 알 수 없어요."
          onRetry={onRetry}
          testID="hosted-list-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          headline={HOSTED_LIST_EMPTY_HEADLINE}
          detail={HOSTED_LIST_EMPTY_DETAIL}
          refreshControl={refreshControl}
          scrollProps={scrollProps}
          testID="hosted-list-empty"
        />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={item => item.row.connectionId}
          ListHeaderComponent={
            <View style={styles.lead}>
              <Sentence style={styles.leadText}>{HOSTED_LIST_LEAD}</Sentence>
              <Sentence style={styles.readonlyText}>{HOSTED_READONLY_NOTE}</Sentence>
            </View>
          }
          renderItem={({item}) => (
            <Row item={item} onPress={() => onOpenConnection(toOpen(item))} />
          )}
          contentContainerStyle={styles.listContent}
          refreshControl={refreshControl}
          {...scrollProps}
          testID="hosted-list"
        />
      )}
    </Screen>
  );
}

function toOpen(item: HostedRowItem): OpenHostedConnection {
  return {
    connectionId: item.row.connectionId,
    agentMemberId: item.row.agentMemberId,
    title: item.row.title,
  };
}

function Row({
  item,
  onPress,
}: {
  item: HostedRowItem;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {row, handle, chips} = item;
  const formatMessage = useFormatMessage();
  const method = formatMessage(chips.methodKey);
  const status = formatMessage(chips.statusKey);
  const detail = chips.metaKey && chips.status === 'expired'
    ? formatMessage(chips.metaKey)
    : chips.metaDetail ?? row.statusDetail;
  // Keep the full words in the row announcement even when the chips truncate.
  const label = `${row.title}${handle ? `, @${handle}` : ''}, ${method}, ${status}. ${detail}`;
  return (
    <TapRow
      accessibilityLabel={label}
      onPress={onPress}
      testID={`hosted-row-${row.connectionId}`}>
      <View style={styles.rowText}>
        <View style={styles.rowTitleLine}>
          <Text style={styles.rowTitle} numberOfLines={1} ellipsizeMode="tail">
            {row.title}
          </Text>
          {handle ? (
            <Text style={styles.rowHandle} numberOfLines={1}>
              @{handle}
            </Text>
          ) : null}
        </View>
        <Sentence style={styles.rowDetail} numberOfLines={2}>
          {detail}
        </Sentence>
      </View>
      <View style={styles.chips} testID={`hosted-row-chips-${row.connectionId}`}>
        <StatusChip
          singleLine
          tone={chips.methodTone}
          label={method}
          testID={`hosted-row-method-${row.connectionId}`}
        />
        <StatusChip
          singleLine
          tone={chips.statusTone}
          label={status}
          testID={`hosted-row-chip-${row.connectionId}`}
        />
      </View>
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
      gap: space.xs,
    },
    leadText: {fontSize: font.label, color: color.textMuted, lineHeight: line.label},
    readonlyText: {fontSize: font.meta, color: color.textFaint, lineHeight: line.meta},
    rowText: {flexGrow: 1, flexShrink: 1, flexBasis: '50%', gap: space.xs},
    chips: {flexDirection: 'row', flexShrink: 1, gap: space.xs},
    rowTitleLine: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    rowTitle: {fontSize: font.body, color: color.agent, flexShrink: 1},
    rowHandle: {fontSize: font.meta, color: color.textFaint, flexShrink: 1},
    rowDetail: {fontSize: font.meta, color: color.textMuted, lineHeight: line.meta},
  });
