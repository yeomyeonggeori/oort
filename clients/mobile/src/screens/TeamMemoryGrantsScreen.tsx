import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import {
  AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS,
  AGENT_TEAM_MEMORY_GRANT_WRITE_ERROR_LEAD_KEYS,
  AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS,
  agentTeamMemoryGrantStateKey,
  agentTeamMemoryOperatorNoticeKey,
  agentTeamMemoryWriteErrorReasonKey,
} from '@momo/core/features/memory/agentGrantsCopyKeys';
import {
  deriveAdminTeamMemoryGrantsEntry,
  type AgentTeamMemoryGrant,
  type AgentTeamMemoryGrantQueryView,
} from '@momo/core/features/memory/agentGrantsModel';
import {memberFor} from '@momo/core/features/workspace/directory';
import React, {useCallback, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  Pressable,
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
import {GroupCard} from '../design/sheetParts';
import {useStyles} from '../design/theme';
import {font, line, SAFE_GUTTER, space, type Palette} from '../design/tokens';
import {useOnline} from '../features/inbox/useOnline';
import {AgentGrantConfirmSheet} from '../features/memory/AgentGrantConfirmSheet';
import {formatPhoneGrantRowDetail} from '../features/memory/agentGrantsPhoneModel';
import {
  useAgentTeamMemoryGrants,
  useGrantAgentTeamMemory,
  useRevokeAgentTeamMemory,
} from '../features/memory/agentGrantsQueries';
import {useMemorySettings} from '../features/memory/queries';
import {SettingsNote, SwitchRow} from '../features/profile/settingsRows';
import {useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {haptics} from '../lib/haptics';
import {useLayerClose} from '../nav/EdgeSwipeBack';
import {useSession} from '../session/useSession';

// =============================================================================
// Phone team-memory admin grant list page (scene G6 ②, #7411, ADR-0196 ·
// ADR-0229 D2 · D3). Reached only from the inbox admin notice row.
//
// Turning ON always passes through `AgentGrantConfirmSheet` (scene G6 ③);
// turning OFF revokes immediately. Owner opt-out and re-grant stay on web and
// desktop (out of scope).
// =============================================================================

export default function TeamMemoryGrantsScreen({
  onClose,
}: {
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
    (viewerRole === 'owner' || viewerRole === 'admin');

  const grantsQuery = useAgentTeamMemoryGrants(workspaceId, queryEnabled);
  const settingsQuery = useMemorySettings(workspaceId, queryEnabled);
  const grantMutation = useGrantAgentTeamMemory(workspaceId);
  const revokeMutation = useRevokeAgentTeamMemory(workspaceId);
  const operatorSwitches = settingsQuery.data?.operatorSwitches;
  const operatorNoticeKey = agentTeamMemoryOperatorNoticeKey(operatorSwitches);

  const [pendingConfirmAgentId, setPendingConfirmAgentId] = useState<string | null>(null);
  const [confirmErrorKey, setConfirmErrorKey] = useState<PlainMessageKey | null>(null);
  // 거두기 실패는 목록 맨 위·아래가 아니라 **누른 줄 바로 밑**에 선다(긴 목록의 아래쪽 줄에서도 보이게).
  const [actionError, setActionError] = useState<{agentId: string; key: PlainMessageKey} | null>(null);
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);

  const rowRefs = useRef(new Map<string, React.ElementRef<typeof Pressable> | null>());

  const restoreFocusToRow = useCallback((agentId: string | null) => {
    if (agentId === null) return;
    const node = findNodeHandle(rowRefs.current.get(agentId) ?? null);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus?.(node);
  }, []);

  const queryView = useMemo<AgentTeamMemoryGrantQueryView<AgentTeamMemoryGrant[]>>(() => {
    if (directoryQuery.isPending) return {status: 'pending'};
    if (grantsQuery.isPending) return {status: 'pending'};
    if (grantsQuery.isError) return {status: 'error', error: grantsQuery.error};
    if (grantsQuery.data !== undefined) return {status: 'success', data: grantsQuery.data};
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
    {active: true},
  );

  const pendingConfirmGrant = useMemo(() => {
    if (pendingConfirmAgentId === null || entry.kind !== 'ready') return null;
    return entry.agents.find(item => item.agentId === pendingConfirmAgentId) ?? null;
  }, [pendingConfirmAgentId, entry]);

  const handleCloseConfirm = useCallback(() => {
    const returnId = pendingConfirmAgentId;
    setPendingConfirmAgentId(null);
    setConfirmErrorKey(null);
    restoreFocusToRow(returnId);
  }, [pendingConfirmAgentId, restoreFocusToRow]);

  const handleToggle = useCallback(
    (grant: AgentTeamMemoryGrant, next: boolean) => {
      if (!online || busyAgentId !== null) return;
      setActionError(null);
      if (next) {
        haptics.selection();
        setConfirmErrorKey(null);
        setPendingConfirmAgentId(grant.agentId);
        return;
      }
      haptics.selection();
      setBusyAgentId(grant.agentId);
      revokeMutation.mutate(grant.agentId, {
        onSuccess: result => {
          AccessibilityInfo.announceForAccessibility?.(
            formatMessage(agentTeamMemoryGrantStateKey(result.grant.grantState)),
          );
        },
        onError: error => {
          const key = agentTeamMemoryWriteErrorReasonKey(error);
          setActionError({agentId: grant.agentId, key});
          AccessibilityInfo.announceForAccessibility?.(
            formatMessage(AGENT_TEAM_MEMORY_GRANT_WRITE_ERROR_LEAD_KEYS.revoke, {
              name: grant.displayName,
              reason: formatMessage(key),
            }),
          );
        },
        onSettled: () => {
          setBusyAgentId(null);
        },
      });
    },
    [online, busyAgentId, revokeMutation, formatMessage],
  );

  const handleConfirmGrant = useCallback(() => {
    if (pendingConfirmGrant === null || !online || busyAgentId !== null) return;
    const targetId = pendingConfirmGrant.agentId;
    setConfirmErrorKey(null);
    setActionError(null);
    setBusyAgentId(targetId);
    grantMutation.mutate(targetId, {
      onSuccess: result => {
        setPendingConfirmAgentId(null);
        setConfirmErrorKey(null);
        AccessibilityInfo.announceForAccessibility?.(
          formatMessage(agentTeamMemoryGrantStateKey(result.grant.grantState)),
        );
        restoreFocusToRow(targetId);
      },
      onError: error => {
        setConfirmErrorKey(agentTeamMemoryWriteErrorReasonKey(error));
      },
      onSettled: () => {
        setBusyAgentId(null);
      },
    });
  }, [pendingConfirmGrant, online, busyAgentId, grantMutation, formatMessage, restoreFocusToRow]);

  const closeLabel = formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.phoneCloseLabel);
  const title = formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.title);

  return (
    <Screen>
      <View style={styles.root} testID="team-memory-grants-screen">
      <PageHeader
        title={title}
        closeLabel={closeLabel}
        onClose={handleClose}
        closeTestID="team-memory-grants-close"
        titleTestID="team-memory-grants-title"
      />

      {!online ? (
        <NoticeBlock
          headline={formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.offline)}
          testID="team-memory-grants-offline"
        />
      ) : null}

      {notice}

      {directoryQuery.isPending || entry.kind === 'loading' ? (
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
            {formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.lead)}
          </Sentence>

          {operatorNoticeKey !== null ? (
            <NoticeBlock
              flush
              headline={formatMessage(operatorNoticeKey)}
              testID="team-memory-grants-operator-notice"
            />
          ) : null}

          <GroupCard testID="team-memory-grants-card">
            {entry.agents.map(grant => {
              const rowError = actionError?.agentId === grant.agentId ? actionError.key : null;
              const rowDetail = formatPhoneGrantRowDetail(grant, formatMessage);
              const isRowBusy = busyAgentId === grant.agentId;
              const locked = !online || busyAgentId !== null;
              const row = (
                <SwitchRow
                  rowRef={node => {
                    if (node) rowRefs.current.set(grant.agentId, node);
                    else rowRefs.current.delete(grant.agentId);
                  }}
                  title={grant.displayName}
                  detail={rowDetail}
                  checked={grant.adminGranted}
                  a11yDisabled={locked}
                  accessibilityHint={rowDetail}
                  onPress={() => handleToggle(grant, !grant.adminGranted)}
                  control={
                    isRowBusy
                      ? {kind: 'loading', testID: `agent-grant-loading-${grant.agentId}`}
                      : {
                          kind: 'switch',
                          value: grant.adminGranted,
                          onValueChange: next => handleToggle(grant, next),
                          disabled: locked,
                          testID: `agent-grant-switch-${grant.agentId}`,
                        }
                  }
                  testID={`agent-grant-row-${grant.agentId}`}
                />
              );
              if (rowError === null) return <React.Fragment key={grant.agentId}>{row}</React.Fragment>;
              return (
                <View key={grant.agentId} testID={`agent-grant-row-group-${grant.agentId}`}>
                  {row}
                  {/* 어느 에이전트의 무엇을 못 했는지 + 까닭 — 웹과 같은 한 문장, 줄 바로 밑. */}
                  <View style={styles.rowError} testID={`agent-grant-row-error-${grant.agentId}`}>
                    <SettingsNote tone="danger">
                      {formatMessage(AGENT_TEAM_MEMORY_GRANT_WRITE_ERROR_LEAD_KEYS.revoke, {
                        name: grant.displayName,
                        reason: formatMessage(rowError),
                      })}
                    </SettingsNote>
                  </View>
                </View>
              );
            })}
          </GroupCard>

          <View style={styles.footNotes}>
            <Sentence style={styles.note} testID="team-memory-grants-off-note">
              {formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.offNoMemory)}
            </Sentence>
            <Sentence style={styles.note} testID="team-memory-grants-on-note">
              {formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.onReadsSummary)}
            </Sentence>
            <Sentence style={styles.note} testID="team-memory-grants-desktop-note">
              {formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.phoneDesktopOnlyNote)}
            </Sentence>
          </View>
        </ScrollView>
      )}

      {pendingConfirmGrant !== null ? (
        <AgentGrantConfirmSheet
          grant={pendingConfirmGrant}
          online={online}
          busy={busyAgentId === pendingConfirmGrant.agentId && grantMutation.isPending}
          errorKey={confirmErrorKey}
          operatorSwitches={operatorSwitches}
          onConfirm={handleConfirmGrant}
          onClose={handleCloseConfirm}
        />
      ) : null}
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
    footNotes: {
      gap: space.sm,
      paddingHorizontal: space.xs,
    },
    note: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      paddingHorizontal: space.xs,
    },
    errorWrap: {
      gap: space.sm,
    },
    rowError: {
      paddingHorizontal: space.xs,
      paddingBottom: space.sm,
    },
    retryWrap: {
      paddingHorizontal: SAFE_GUTTER,
      alignItems: 'flex-start',
    },
  });
