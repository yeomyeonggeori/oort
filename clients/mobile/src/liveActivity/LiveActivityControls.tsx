import type {AgentRunPhase} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  NoticeBlock,
  OutlineButton,
  PrimaryButton,
  Sentence,
  STACK_PILL_SCALE,
} from '../design/atoms';
import {GroupCard, ListRow} from '../design/sheetParts';
import {useStyles} from '../design/theme';
import {font, line, SHEET, space, type Palette} from '../design/tokens';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useLiveActivity} from './LiveActivityProvider';
import {
  deriveRunLiveActivityView,
  isEligibleForLiveActivity,
  resolveIsMyRequest,
  type LiveActivityTarget,
  type RunLiveActivityView,
} from './model';

// =============================================================================
// 잠금 화면 따라보기 UI 부품 (#7525, LA-P3).
//
// 두 입구(작업 기록 시트 · 「일하는 에이전트」 시트)가 같은 상태 스토어를 읽고
// 같은 인라인 확인(첫 시작 안내 · 교체 확인)으로 시작·교체·종료를 처리한다.
//
// - iOS UIKit은 열린 Modal(`PageSheet`) 위에 둘째 Modal을 겹치지 못하므로
//   첫 시작 안내와 교체 확인을 열린 시트 안 제자리 카드로 세운다.
// - 앱 안에서 iOS 시스템 권한 질문 팝업을 흉내 내지 않는다.
// - 안내·확인 카드가 닫히면(취소·확정 모두) 낭독 초점을 원래 스위치/행으로 되돌린다.
// =============================================================================

type ConfirmationStep = 'idle' | 'disclosure' | 'replace';

interface EntryInput {
  readonly target: LiveActivityTarget;
  readonly requesterId?: string;
  readonly explicitIsMine?: boolean;
  readonly systemRun?: true;
}

function useLiveActivityEntry({
  target,
  requesterId,
  explicitIsMine,
  systemRun,
}: EntryInput) {
  const formatMessage = useFormatMessage();
  const {snapshot, system, myMemberId, myActiveRunIds, now, start, stop, openSettings} =
    useLiveActivity();

  const [step, setStep] = useState<ConfirmationStep>('idle');
  const triggerRef = useRef<View>(null);
  const panelHeadingRef = useRef<React.ElementRef<typeof Text>>(null);
  const shouldRestoreFocusRef = useRef(false);

  const isMyRequest = resolveIsMyRequest({
    runId: target.runId,
    requesterId,
    myMemberId,
    myActiveRunIds,
    explicitIsMine,
  });
  const eligible = isEligibleForLiveActivity({
    phase: target.phase,
    system: systemRun,
    isMyRequest,
  });

  const view = deriveRunLiveActivityView({
    runId: target.runId,
    eligible,
    active: snapshot.active,
    expiredRunIds: snapshot.expiredRunIds,
    busyRunId: snapshot.busyRunId,
    busyAction: snapshot.busyAction,
    error: snapshot.error,
    system,
    nowMs: now(),
  });

  // 단계가 열리면 안내·확인 제목으로, 닫히면 원래 스위치/행으로 VoiceOver 초점을 옮긴다.
  useEffect(() => {
    if (step !== 'idle') {
      shouldRestoreFocusRef.current = true;
      const frame = requestAnimationFrame(() => {
        const handle = panelHeadingRef.current
          ? findNodeHandle(panelHeadingRef.current)
          : null;
        if (handle !== null) {
          AccessibilityInfo.setAccessibilityFocus(handle);
        }
      });
      return () => cancelAnimationFrame(frame);
    }
    if (!shouldRestoreFocusRef.current) return undefined;
    shouldRestoreFocusRef.current = false;
    const frame = requestAnimationFrame(() => {
      const handle = triggerRef.current
        ? findNodeHandle(triggerRef.current)
        : null;
      if (handle !== null) {
        AccessibilityInfo.setAccessibilityFocus(handle);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [step]);

  // iOS 실시간 현황이 꺼지거나 자격이 사라지면 열려 있던 안내·확인 카드를 접는다.
  useEffect(() => {
    if (!view.visible || view.mode === 'settings_required') {
      setStep('idle');
    }
  }, [view.visible, view.mode]);

  const executeStart = useCallback(async () => {
    const result = await start(target);
    if (result.ok) {
      setStep('idle');
      AccessibilityInfo.announceForAccessibility(
        formatMessage(
          result.replaced
            ? 'notifications.liveActivity.announceReplaced'
            : 'notifications.liveActivity.announceStarted',
        ),
      );
      return;
    }
    if (result.reason === 'failed') {
      setStep('idle');
      AccessibilityInfo.announceForAccessibility(
        formatMessage('notifications.liveActivity.errorStart'),
      );
    }
  }, [formatMessage, start, target]);

  const executeStop = useCallback(async () => {
    const result = await stop(target.runId);
    if (result.ok) {
      AccessibilityInfo.announceForAccessibility(
        formatMessage('notifications.liveActivity.announceStopped'),
      );
      return;
    }
    if (result.reason === 'failed') {
      AccessibilityInfo.announceForAccessibility(
        formatMessage('notifications.liveActivity.errorStop'),
      );
    }
  }, [formatMessage, stop, target.runId]);

  const onToggle = useCallback(
    (next: boolean) => {
      if (view.busy) return;
      if (view.mode === 'settings_required') {
        openSettings();
        return;
      }
      if (!next || view.mode === 'on') {
        setStep('idle');
        void executeStop();
        return;
      }
      if (!system.serverSupported) {
        setStep('idle');
        return;
      }
      if (!snapshot.disclosureSeen) {
        setStep('disclosure');
        return;
      }
      if (view.mode === 'other_active') {
        setStep('replace');
        return;
      }
      void executeStart();
    },
    [
      executeStart,
      executeStop,
      openSettings,
      snapshot.disclosureSeen,
      system.serverSupported,
      view.busy,
      view.mode,
    ],
  );

  const onConfirmDisclosure = useCallback(() => {
    if (view.busy || !system.serverSupported) return;
    if (view.mode === 'other_active') {
      setStep('replace');
      return;
    }
    void executeStart();
  }, [executeStart, system.serverSupported, view.busy, view.mode]);

  const onConfirmReplace = useCallback(() => {
    if (view.busy || !system.serverSupported) return;
    void executeStart();
  }, [executeStart, system.serverSupported, view.busy]);

  const onCancelStep = useCallback(() => {
    setStep('idle');
  }, []);

  return {
    view,
    step,
    triggerRef,
    panelHeadingRef,
    openSettings,
    onToggle,
    onConfirmDisclosure,
    onConfirmReplace,
    onCancelStep,
  };
}

function detailForView(
  view: RunLiveActivityView,
  formatMessage: ReturnType<typeof useFormatMessage>,
): string {
  if (view.busy) {
    return formatMessage(
      view.busyAction === 'stopping'
        ? 'notifications.liveActivity.detailStopping'
        : 'notifications.liveActivity.detailStarting',
    );
  }
  switch (view.mode) {
    case 'on':
      return formatMessage('notifications.liveActivity.detailOn');
    case 'other_active':
      return formatMessage('notifications.liveActivity.detailOtherActive');
    case 'expired':
      return formatMessage('notifications.liveActivity.detailExpired');
    case 'settings_required':
      return formatMessage('notifications.liveActivity.disabledDetail');
    default:
      return formatMessage('notifications.liveActivity.detailOff');
  }
}

function hintForView(
  view: RunLiveActivityView,
  formatMessage: ReturnType<typeof useFormatMessage>,
): string {
  switch (view.mode) {
    case 'on':
      return formatMessage('notifications.liveActivity.a11yStopHint');
    case 'other_active':
      return formatMessage('notifications.liveActivity.a11yReplaceHint');
    case 'settings_required':
      return formatMessage('notifications.liveActivity.a11yOpenSettingsHint');
    default:
      return formatMessage('notifications.liveActivity.a11yFollowHint');
  }
}

function LiveActivityDisclosureCard({
  headingRef,
  busy,
  onConfirm,
  onCancel,
  testIDPrefix,
}: {
  headingRef: React.RefObject<React.ElementRef<typeof Text> | null>;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  testIDPrefix: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const stackButtons = fontScale >= STACK_PILL_SCALE;

  const items = [
    {
      key: 'visible',
      label: formatMessage('notifications.liveActivity.disclosureVisibleLabel'),
      detail: formatMessage('notifications.liveActivity.disclosureVisibleDetail'),
    },
    {
      key: 'hidden',
      label: formatMessage('notifications.liveActivity.disclosureHiddenLabel'),
      detail: formatMessage('notifications.liveActivity.disclosureHiddenDetail'),
    },
    {
      key: 'duration',
      label: formatMessage('notifications.liveActivity.disclosureDurationLabel'),
      detail: formatMessage('notifications.liveActivity.disclosureDurationDetail'),
    },
    {
      key: 'approval',
      label: formatMessage('notifications.liveActivity.disclosureApprovalLabel'),
      detail: formatMessage('notifications.liveActivity.disclosureApprovalDetail'),
    },
  ];

  return (
    <GroupCard testID={`${testIDPrefix}-disclosure`}>
      <View style={styles.panelBody}>
        <Sentence
          ref={headingRef}
          accessibilityRole="header"
          style={styles.panelTitle}
          testID={`${testIDPrefix}-disclosure-title`}>
          {formatMessage('notifications.liveActivity.disclosureTitle')}
        </Sentence>
        <Sentence style={styles.panelHeadline}>
          {formatMessage('notifications.liveActivity.disclosureHeadline')}
        </Sentence>
        <View style={styles.disclosureList}>
          {items.map(item => (
            <View
              key={item.key}
              style={styles.disclosureItem}
              testID={`${testIDPrefix}-disclosure-${item.key}`}>
              <Sentence style={styles.disclosureLabel}>{item.label}</Sentence>
              <Sentence style={styles.disclosureDetail}>{item.detail}</Sentence>
            </View>
          ))}
        </View>
        <View
          style={[
            styles.panelActions,
            stackButtons && styles.panelActionsStacked,
          ]}
          testID={`${testIDPrefix}-disclosure-actions`}>
          <View style={stackButtons ? styles.actionFull : styles.actionHalf}>
            <OutlineButton
              onCard
              label={formatMessage('notifications.liveActivity.disclosureCancel')}
              onPress={onCancel}
              disabled={busy}
              testID={`${testIDPrefix}-disclosure-cancel`}
            />
          </View>
          <View style={stackButtons ? styles.actionFull : styles.actionHalf}>
            <PrimaryButton
              label={formatMessage('notifications.liveActivity.disclosureConfirm')}
              onPress={onConfirm}
              busy={busy}
              disabled={busy}
              testID={`${testIDPrefix}-disclosure-confirm`}
            />
          </View>
        </View>
      </View>
    </GroupCard>
  );
}

function LiveActivityReplaceCard({
  headingRef,
  currentAgentName,
  nextAgentName,
  busy,
  onConfirm,
  onCancel,
  testIDPrefix,
}: {
  headingRef: React.RefObject<React.ElementRef<typeof Text> | null>;
  currentAgentName?: string;
  nextAgentName?: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  testIDPrefix: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const stackButtons = fontScale >= STACK_PILL_SCALE;

  const detail =
    currentAgentName && nextAgentName
      ? formatMessage('notifications.liveActivity.replaceDetailNamed', {
          current: currentAgentName,
          next: nextAgentName,
        })
      : formatMessage('notifications.liveActivity.replaceDetail');

  return (
    <GroupCard testID={`${testIDPrefix}-replace`}>
      <View style={styles.panelBody}>
        <Sentence
          ref={headingRef}
          accessibilityRole="header"
          style={styles.panelTitle}
          testID={`${testIDPrefix}-replace-title`}>
          {formatMessage('notifications.liveActivity.replaceTitle')}
        </Sentence>
        <Sentence style={styles.panelHeadline}>
          {formatMessage('notifications.liveActivity.replaceHeadline')}
        </Sentence>
        <Sentence
          style={styles.disclosureDetail}
          testID={`${testIDPrefix}-replace-detail`}>
          {detail}
        </Sentence>
        <View
          style={[
            styles.panelActions,
            stackButtons && styles.panelActionsStacked,
          ]}
          testID={`${testIDPrefix}-replace-actions`}>
          <View style={stackButtons ? styles.actionFull : styles.actionHalf}>
            <OutlineButton
              onCard
              label={formatMessage('notifications.liveActivity.replaceCancel')}
              onPress={onCancel}
              disabled={busy}
              testID={`${testIDPrefix}-replace-cancel`}
            />
          </View>
          <View style={stackButtons ? styles.actionFull : styles.actionHalf}>
            <PrimaryButton
              label={formatMessage('notifications.liveActivity.replaceConfirm')}
              onPress={onConfirm}
              busy={busy}
              disabled={busy}
              testID={`${testIDPrefix}-replace-confirm`}
            />
          </View>
        </View>
      </View>
    </GroupCard>
  );
}

/**
 * 입구 1: 작업 기록(`RunLedgerSheet`)의 따라보기 스위치 1개.
 * 내가 요청한 비종결 작업에서만 나타나며, 다른 사람이 요청한 작업에는 시작 단추 0개다.
 */
export function RunLedgerLiveActivitySection({
  workspaceId,
  channelId,
  runId,
  agentMemberId,
  agentName,
  phase,
  requesterId,
  isMine,
  systemRun,
}: {
  workspaceId: string;
  channelId: string;
  runId: string;
  agentMemberId: string;
  agentName: string;
  phase: AgentRunPhase;
  requesterId?: string;
  isMine?: boolean;
  systemRun?: true;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const entry = useLiveActivityEntry({
    target: {
      workspaceId,
      channelId,
      runId,
      agentMemberId,
      agentName,
      phase,
    },
    requesterId,
    explicitIsMine: isMine,
    systemRun,
  });

  if (!entry.view.visible) {
    return null;
  }

  const title =
    entry.view.mode === 'expired'
      ? formatMessage('notifications.liveActivity.actionFollowAgain')
      : formatMessage('notifications.liveActivity.title');

  const errorMessage =
    entry.view.errorKind === 'stop_failed'
      ? formatMessage('notifications.liveActivity.errorStop')
      : entry.view.errorKind === 'start_failed'
        ? formatMessage('notifications.liveActivity.errorStart')
        : null;

  return (
    <View style={styles.section} testID="run-ledger-live-activity">
      <View ref={entry.triggerRef} collapsable={false}>
        <GroupCard>
          {entry.view.mode === 'settings_required' ? (
            <ListRow
              title={formatMessage(
                'notifications.liveActivity.actionOpenSettings',
              )}
              detail={formatMessage(
                'notifications.liveActivity.disabledDetail',
              )}
              accessory="chevron"
              onPress={entry.openSettings}
              accessibilityHint={hintForView(entry.view, formatMessage)}
              testID="run-ledger-live-activity-settings"
            />
          ) : (
            <ListRow
              title={title}
              detail={detailForView(entry.view, formatMessage)}
              accessory="toggle"
              toggle={{
                value: entry.view.checked,
                onValueChange: entry.onToggle,
              }}
              busy={entry.view.busy}
              disabled={entry.view.busy}
              accessibilityHint={hintForView(entry.view, formatMessage)}
              testID="run-ledger-live-activity-switch"
            />
          )}
        </GroupCard>
      </View>

      {entry.step === 'disclosure' ? (
        <LiveActivityDisclosureCard
          headingRef={entry.panelHeadingRef}
          busy={entry.view.busy}
          onConfirm={entry.onConfirmDisclosure}
          onCancel={entry.onCancelStep}
          testIDPrefix="run-ledger-live-activity"
        />
      ) : null}

      {entry.step === 'replace' ? (
        <LiveActivityReplaceCard
          headingRef={entry.panelHeadingRef}
          currentAgentName={entry.view.activeOtherAgentName}
          nextAgentName={agentName}
          busy={entry.view.busy}
          onConfirm={entry.onConfirmReplace}
          onCancel={entry.onCancelStep}
          testIDPrefix="run-ledger-live-activity"
        />
      ) : null}

      {entry.view.showGeneralAlertOffNotice ? (
        <NoticeBlock
          flush
          headline={formatMessage(
            'notifications.liveActivity.generalAlertOffTitle',
          )}
          detail={formatMessage(
            'notifications.liveActivity.generalAlertOffDetail',
          )}
          testID="run-ledger-live-activity-alert-off"
        />
      ) : null}

      {errorMessage !== null ? (
        <Sentence
          accessibilityRole="alert"
          style={styles.errorText}
          testID="run-ledger-live-activity-error">
          {errorMessage}
        </Sentence>
      ) : null}
    </View>
  );
}

/**
 * 입구 2: 「일하는 에이전트」 시트(`ActivityRail`) 안 에이전트 행의 「따라보기」 입구.
 * 내가 요청한 비종결 작업에서만 나타나며, 작업 기록 스위치와 같은 상태·안내·교체 확인을 공유한다.
 */
export function AgentRailLiveActivityControl({
  workspaceId,
  channelId,
  runId,
  agentMemberId,
  agentName,
  phase,
  requesterId,
  isMine,
  systemRun,
}: {
  workspaceId: string;
  channelId: string;
  runId: string;
  agentMemberId: string;
  agentName: string;
  phase: AgentRunPhase;
  requesterId?: string;
  isMine?: boolean;
  systemRun?: true;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const entry = useLiveActivityEntry({
    target: {
      workspaceId,
      channelId,
      runId,
      agentMemberId,
      agentName,
      phase,
    },
    requesterId,
    explicitIsMine: isMine,
    systemRun,
  });

  if (!entry.view.visible) {
    return null;
  }

  const normalizedId = runId.toLowerCase();
  const title =
    entry.view.mode === 'expired'
      ? formatMessage('notifications.liveActivity.actionFollowAgain')
      : formatMessage('notifications.liveActivity.actionFollow');

  const spokenLabel =
    entry.view.mode === 'expired'
      ? `${agentName}, ${title}`
      : formatMessage('notifications.liveActivity.railControlLabel', {
          agent: agentName,
        });

  const errorMessage =
    entry.view.errorKind === 'stop_failed'
      ? formatMessage('notifications.liveActivity.errorStop')
      : entry.view.errorKind === 'start_failed'
        ? formatMessage('notifications.liveActivity.errorStart')
        : null;

  return (
    <View
      style={styles.railWrap}
      testID={`composer-working-live-activity-${normalizedId}`}>
      <View ref={entry.triggerRef} collapsable={false}>
        {entry.view.mode === 'settings_required' ? (
          <ListRow
            title={formatMessage(
              'notifications.liveActivity.actionOpenSettings',
            )}
            detail={formatMessage('notifications.liveActivity.disabledDetail')}
            accessory="chevron"
            onPress={entry.openSettings}
            accessibilityHint={hintForView(entry.view, formatMessage)}
            testID={`composer-working-live-activity-settings-${normalizedId}`}
          />
        ) : (
          <ListRow
            title={title}
            value={
              entry.view.checked
                ? formatMessage('notifications.liveActivity.actionFollowing')
                : undefined
            }
            detail={detailForView(entry.view, formatMessage)}
            accessory="toggle"
            toggle={{
              value: entry.view.checked,
              onValueChange: entry.onToggle,
            }}
            busy={entry.view.busy}
            disabled={entry.view.busy}
            accessibilityLabel={spokenLabel}
            accessibilityHint={hintForView(entry.view, formatMessage)}
            testID={`composer-working-live-activity-toggle-${normalizedId}`}
          />
        )}
      </View>

      {entry.step === 'disclosure' ? (
        <View style={styles.railInset}>
          <LiveActivityDisclosureCard
            headingRef={entry.panelHeadingRef}
            busy={entry.view.busy}
            onConfirm={entry.onConfirmDisclosure}
            onCancel={entry.onCancelStep}
            testIDPrefix={`composer-working-live-activity-${normalizedId}`}
          />
        </View>
      ) : null}

      {entry.step === 'replace' ? (
        <View style={styles.railInset}>
          <LiveActivityReplaceCard
            headingRef={entry.panelHeadingRef}
            currentAgentName={entry.view.activeOtherAgentName}
            nextAgentName={agentName}
            busy={entry.view.busy}
            onConfirm={entry.onConfirmReplace}
            onCancel={entry.onCancelStep}
            testIDPrefix={`composer-working-live-activity-${normalizedId}`}
          />
        </View>
      ) : null}

      {entry.view.showGeneralAlertOffNotice ? (
        <View style={styles.railInset}>
          <NoticeBlock
            flush
            headline={formatMessage(
              'notifications.liveActivity.generalAlertOffTitle',
            )}
            detail={formatMessage(
              'notifications.liveActivity.generalAlertOffDetail',
            )}
            testID={`composer-working-live-activity-alert-off-${normalizedId}`}
          />
        </View>
      ) : null}

      {errorMessage !== null ? (
        <View style={styles.railInset}>
          <Sentence
            accessibilityRole="alert"
            style={styles.errorText}
            testID={`composer-working-live-activity-error-${normalizedId}`}>
            {errorMessage}
          </Sentence>
        </View>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    section: {gap: space.sm},
    railWrap: {gap: space.xs},
    railInset: {
      paddingHorizontal: SHEET.cardInset,
      paddingBottom: space.sm,
    },
    panelBody: {
      paddingHorizontal: SHEET.cardInset,
      paddingVertical: space.md,
      gap: space.sm,
    },
    panelTitle: {
      fontSize: font.meta,
      lineHeight: line.meta,
      fontWeight: '600',
      color: color.textMuted,
    },
    panelHeadline: {
      fontSize: font.body,
      lineHeight: line.body,
      fontWeight: '600',
      color: color.text,
    },
    disclosureList: {gap: space.sm},
    disclosureItem: {gap: space.xs},
    disclosureLabel: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.text,
    },
    disclosureDetail: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    panelActions: {
      flexDirection: 'row',
      gap: space.sm,
      paddingTop: space.xs,
    },
    panelActionsStacked: {
      flexDirection: 'column',
    },
    actionHalf: {flex: 1},
    actionFull: {width: '100%'},
    errorText: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.danger,
      paddingHorizontal: space.xs,
    },
  });
