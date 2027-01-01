import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import {
  AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS,
  AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS,
} from '@momo/core/features/memory/agentGrantsCopyKeys';
import {
  deriveAdminTeamMemoryGrantsEntry,
  isTeamMemoryAdminRole,
  type AgentTeamMemoryGrant,
  type AgentTeamMemoryGrantQueryView,
} from '@momo/core/features/memory/agentGrantsModel';
import {AVATAR_SIZE} from '@momo/core/features/workspace/avatar';
import {memberFor} from '@momo/core/features/workspace/directory';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBlock,
  OutlineButton,
  Screen,
  Sentence,
} from '../design/atoms';
import {PULL_FILL, usePullRefresh} from '../design/refresh';
import {PageHeader} from '../design/SheetChrome';
import {GroupCard, ListRow} from '../design/sheetParts';
import {useStyles} from '../design/theme';
import {DISABLED_OPACITY, font, line, SAFE_GUTTER, space, type Palette} from '../design/tokens';
import {useOnline} from '../features/inbox/useOnline';
import {grantFailureKey, grantPage, type GrantChange, type GrantRow} from '@momo/core/features/memory/agentGrantPage';
import {useReduceMotion} from '../lib/useReduceMotion';
import {Avatar} from '../features/conversation/Avatar';
import {useAgentTeamMemoryGrants, useChangeAgentMemory} from '../features/memory/agentGrantsQueries';
import {useMemorySettings} from '../features/memory/queries';
import {useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {haptics} from '../lib/haptics';
import {useLayerClose} from '../nav/EdgeSwipeBack';
import {useSession} from '../session/useSession';

export default function TeamMemoryGrantsScreen({
  onClose,
  fromAsk = false,
}: {
  fromAsk?: boolean;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const {member, workspaceId} = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const online = useOnline();
  const closeLayer = useLayerClose();
  const handleClose = closeLayer ?? onClose;

  const teamMemoryProvided = isSurfaceProvided('teamMemory');
  const viewerRole = memberFor(directoryQuery.directory, member.id)?.role;
  const queryEnabled =
    teamMemoryProvided &&
    !directoryQuery.isPending &&
    isTeamMemoryAdminRole(viewerRole);

  const grantsQuery = useAgentTeamMemoryGrants(workspaceId, queryEnabled);
  const settingsQuery = useMemorySettings(workspaceId, queryEnabled);
  const write = useChangeAgentMemory(workspaceId);
  const reduceMotion = useReduceMotion();
  const [wave, setWave] = useState<ReadonlyMap<string, boolean> | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const stopWave = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  };
  useEffect(() => stopWave, []);

  const queryView = useMemo<AgentTeamMemoryGrantQueryView<AgentTeamMemoryGrant[]>>(() => {
    if (directoryQuery.isPending) return {status: 'pending'};
    if (grantsQuery.isPending) return {status: 'pending'};
    if (grantsQuery.isError) return {status: 'error', error: grantsQuery.error};
    if (grantsQuery.data !== undefined) return {status: 'success', data: grantsQuery.data.agents};
    return {status: 'idle'};
  }, [
    directoryQuery.isPending,
    grantsQuery.isPending,
    grantsQuery.isError,
    grantsQuery.error,
    grantsQuery.data,
  ]);

  const entry = useMemo(
    () =>
      deriveAdminTeamMemoryGrantsEntry({
        teamMemoryProvided,
        role: directoryQuery.isPending ? undefined : viewerRole,
        query: queryView,
      }),
    [teamMemoryProvided, directoryQuery.isPending, viewerRole, queryView],
  );

  const {refreshControl, scrollProps, notice} = usePullRefresh(
    async () => {
      await Promise.all([grantsQuery.refetch(), settingsQuery.refetch()]);
    },
    'team-memory-grants-refresh',
    {active: queryEnabled},
  );

  const page = grantsQuery.data && grantPage(grantsQuery.data, settingsQuery.data?.operatorSwitches,
    formatMessage, write.isPending ? write.variables : undefined);

  function toggle(change: GrantChange) {
    if (!page || write.isPending || wave || !online) return;
    if (change.kind === 'agent' || reduceMotion) {
      haptics.light();
    } else {
      if (!grantsQuery.data) return;
      const target = grantPage(grantsQuery.data, settingsQuery.data?.operatorSwitches, formatMessage, change);
      const next = new Map([...target.inside, ...target.outside].map(row => [row.id, row.checked]));
      const rows = [...page.inside, ...page.outside].filter(row => next.get(row.id) !== row.checked);
      const step = Math.min(140, 560 / Math.max(1, rows.length));
      const held = new Map(rows.map(row => [row.id, row.checked]));
      setWave(new Map(held));
      rows.forEach((row, index) => {
        timers.current.push(setTimeout(() => {
          held.delete(row.id);
          setWave(new Map(held));
        }, (index + 1) * step));
      });
      timers.current.push(setTimeout(() => {
        setWave(null);
        haptics.light();
      }, rows.length * step + 200));
    }
    write.mutate(change, {
      onError: () => {
        stopWave();
        setWave(null);
        timers.current.push(setTimeout(() => haptics.event('memoryChangeFailed'), 120));
      },
    });
  }

  const failed = write.isError ? write.variables : undefined;
  const failedId = failed?.kind === 'agent' ? failed.id : failed ? 'all' : null;
  function renderRow(item: GrantRow, seq?: number) {
    const error = failedId === item.id;
    const checked = wave?.get(item.id) ?? item.checked;
    const change = (on: boolean) => toggle(seq === undefined
      ? {kind: 'agent', id: item.id, on}
      : {kind: 'default', seq, on, place: fromAsk ? 'one_time_ask' : 'settings'});
    return (
      <View key={item.id} style={item.locked && styles.dim}>
        <ListRow
          title={item.title}
          detail={error ? formatMessage(grantFailureKey(write.error)) : item.detail}
          detailTone={error ? 'warn' : 'default'}
          leading={seq === undefined ? <Avatar directory={directoryQuery.directory} memberId={item.id} /> : undefined}
          leadingWidth={AVATAR_SIZE}
          accessory={item.locked ? 'none' : 'toggle'}
          toggle={item.locked ? undefined : {value: checked, onValueChange: change, rowPressOnly: true}}
          disabled={!online || write.isPending || !!wave}
          busy={write.isPending || !!wave}
          testID={'agent-grant-row-' + item.id}
        />
      </View>
    );
  }

  const title = formatMessage('memoryGrantsAdmin.page.title');

  return (
    <Screen>
      <View style={styles.root} testID="team-memory-grants-screen">
      <PageHeader
        title={title}
        back={{label: formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.phoneCloseLabel), onPress: handleClose, testID: 'team-memory-grants-close'}}
        titleTestID="team-memory-grants-title"
      />

      {!online ? (
        <NoticeBlock
          headline={formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.offline)}
          testID="team-memory-grants-offline"
        />
      ) : null}

      {notice}

      {directoryQuery.isPending || entry.kind === 'loading' ? online && (
        <LoadingState
          label={formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.loading)}
          testID="team-memory-grants-loading"
        />
      ) : entry.kind === 'not_provided' ? (
        <NoticeBlock
          headline={formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.notProvided)}
          testID="team-memory-grants-not-provided"
        />
      ) : entry.kind === 'hidden' ? (
        <NoticeBlock
          headline={formatMessage(AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS.unavailable_or_forbidden)}
          testID="team-memory-grants-forbidden"
        />
      ) : entry.kind === 'error' ? (
        <View style={styles.errorWrap}>
          <ErrorState
            headline={formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.loadError)}
            detail={formatMessage(AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS[entry.errorKind])}
            testID="team-memory-grants-error"
          />
          {online ? (
            <View style={styles.retryWrap}>
              <OutlineButton
                label={formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.retry)}
                onPress={() => void grantsQuery.refetch()}
                testID="team-memory-grants-retry"
              />
            </View>
          ) : null}
        </View>
      ) : entry.agents.length === 0 ? (
        <EmptyState
          headline={formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.empty)}
          detail={formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.emptyDetail)}
          refreshControl={refreshControl}
          scrollProps={scrollProps}
          testID="team-memory-grants-empty"
        />
      ) : (
        <ScrollView
          contentContainerStyle={[
            styles.body,
            {paddingBottom: Math.max(insets.bottom, space.lg) + space.lg},
          ]}
          refreshControl={refreshControl}
          {...scrollProps}
          testID="team-memory-grants-list">
          <Sentence style={styles.note} testID="team-memory-grants-lead">
            {formatMessage('memoryGrantsAdmin.page.lead')}
          </Sentence>

          {page?.confidential ? (
            <Sentence style={styles.note}>{formatMessage('memoryGrantsAdmin.page.confidential')}</Sentence>
          ) : null}
          {page?.all ? <GroupCard>{renderRow(page.all, page.all.seq)}</GroupCard> : null}
          {page?.inside.length ? (
            <GroupCard inset={AVATAR_SIZE} testID="team-memory-grants-card">
              {page.inside.map(item => renderRow(item))}
            </GroupCard>
          ) : null}
          {page?.outside.length ? (
            <GroupCard inset={AVATAR_SIZE} label={formatMessage('memoryGrantsAdmin.page.separate')}>
              {page.outside.map(item => renderRow(item))}
            </GroupCard>
          ) : null}
        </ScrollView>
      )}
      </View>
    </Screen>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {
      flex: 1,
    },
    body: {
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.md,
      gap: space.md,
      ...PULL_FILL,
    },
    dim: {opacity: DISABLED_OPACITY},
    note: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      paddingHorizontal: space.xs,
    },
    errorWrap: {
      gap: space.sm,
    },
    retryWrap: {
      paddingHorizontal: SAFE_GUTTER,
      alignItems: 'flex-start',
    },
  });
