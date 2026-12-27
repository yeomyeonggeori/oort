import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {
  killWorkSession,
  type WorkKillResult,
  type WorkSession,
} from '@momo/core/lib/api';
import {
  canStopSession,
  STOP_DETAIL_KEY,
  STOP_STOPPED_KEY,
  stopFailureKey,
  stopRequestedKey,
} from '@momo/core/features/work/stopWork';
import {useQueryClient} from '@tanstack/react-query';
import React, {useEffect, useState} from 'react';
import {AccessibilityInfo, StyleSheet, Text, View} from 'react-native';

import {DangerButton, OutlineButton, SectionLabel, Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {
  ds2Radius,
  font,
  line,
  SAFE_GUTTER,
  space,
  type Palette,
} from '../../design/tokens';
import {haptics} from '../../lib/haptics';
import {agentKeys} from '../agents/queries';

// =============================================================================
// 작업 그만하기 (N4 #3596, ADR-0198 「N4 확정」). 단추의 말은 「내 업무」와 같은 「그만하기」다(#8126 26번).
//
// 서명이 없다: `kill`은 일을 거두는 쪽이라 기기를 잃어도 멈출 수 있어야 한다. 그래서
// 서명 플래그·기기 키와 무관하게 소유자의 running/idle 세션에서 항상 보인다.
// 파괴적이라 한 번 확인한다(실수 방지). 햅틱은 확인을 누른 그 탭에 한 번(`warning`).
// `PATCH ended`가 아니다: 그건 원장만 닫고 맥 프로세스를 멈추지 않는다.
// 「멈춤」은 서버가 세션을 ended로 돌려줄 때(N2의 `work.session.ended` 갱신) 보인다.
// =============================================================================

export type StopStage = 'idle' | 'confirm' | 'busy' | 'requested' | 'stopped';

/** 문장은 열쇠로 들고, 그릴 때 지금 언어로 푼다. */
interface StopNote {
  failed: boolean;
  key: PlainMessageKey;
}

export interface StopWorkInitial {
  stage?: StopStage;
  note?: StopNote;
}

type KillFn = (workspaceId: string, sessionId: string) => Promise<WorkKillResult>;

/** Product container: owner + running/idle only; the request, its outcome, the refetch. */
export function StopWorkControl({
  workspaceId,
  memberId,
  session,
  initial,
  kill = killWorkSession,
}: {
  workspaceId: string;
  memberId: string;
  session: WorkSession;
  initial?: StopWorkInitial;
  /** Test seam; the product always uses the core wrapper. */
  kill?: KillFn;
}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const queryClient = useQueryClient();
  const [stage, setStage] = useState<StopStage>(initial?.stage ?? 'idle');
  const [note, setNote] = useState<StopNote | null>(initial?.note ?? null);
  const stoppable = canStopSession(session, memberId);
  const ended = session.status === 'ended';
  // 내가 멈춘 세션만 「멈춤」을 말한다. 다른 이유로 끝난 세션에는 아무것도 그리지 않는다.
  const effective: StopStage =
    stage === 'requested' && ended ? 'stopped' : stage;

  // 눌린 버튼이 사라지는 자리라 포커스가 잃는다: 상태가 바뀌면 말로 알린다(스크린리더).
  const announceKey =
    effective === 'confirm'
      ? 'work.stop.ask'
      : effective === 'requested'
        ? note?.key
        : effective === 'stopped'
          ? STOP_STOPPED_KEY
          : undefined;
  const announce = announceKey === undefined ? '' : formatMessage(announceKey);
  useEffect(() => {
    if (announce !== '') AccessibilityInfo.announceForAccessibility(announce);
  }, [announce]);

  if (!stoppable && effective !== 'requested' && effective !== 'stopped') {
    return null;
  }

  const confirm = async () => {
    if (stage !== 'confirm') return;
    // 시각과 같은 프레임, 탭 한 번에 한 번(lib/haptics 계약).
    haptics.warning();
    setStage('busy');
    setNote(null);
    try {
      const result = await kill(workspaceId, session.id);
      setStage('requested');
      setNote({failed: false, key: stopRequestedKey(result)});
      void queryClient.invalidateQueries({
        queryKey: agentKeys.workSessions(workspaceId),
      });
    } catch (error) {
      // 실패하면 누르기 전으로 돌아간다: 아직 돌고 있는 작업에 다시 시도할 수 있어야 한다.
      setStage('idle');
      setNote({failed: true, key: stopFailureKey(error)});
    }
  };

  return (
    <StopWorkControlView
      stage={effective}
      note={note}
      onAsk={() => {
        setNote(null);
        setStage('confirm');
      }}
      onCancel={() => setStage('idle')}
      onConfirm={() => void confirm()}
    />
  );
}

/** Presentational: everything above is data. */
function StopWorkControlView({
  stage,
  note,
  onAsk,
  onCancel,
  onConfirm,
}: {
  stage: StopStage;
  note: StopNote | null;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const busy = stage === 'busy';
  return (
    <View style={styles.card} testID="work-stop">
      <SectionLabel label={formatMessage('work.stop.section')} />
      <View style={styles.body}>
        {stage === 'stopped' ? (
          <View
            accessible
            accessibilityRole="text"
            accessibilityLabel={formatMessage(STOP_STOPPED_KEY)}
            style={styles.stoppedRow}
            testID="work-stop-stopped">
            <Text style={styles.stoppedChip}>{formatMessage('work.stop.stoppedChip')}</Text>
            <Text style={styles.line}>{formatMessage(STOP_STOPPED_KEY)}</Text>
          </View>
        ) : stage === 'requested' ? (
          <Sentence style={styles.line} testID="work-stop-requested">
            {note === null ? '' : formatMessage(note.key)}
          </Sentence>
        ) : stage === 'idle' ? (
          <OutlineButton
            label={formatMessage('work.stop.action')}
            accessibilityLabel={formatMessage('work.stop.section')}
            accessibilityHint={formatMessage('work.stop.askHint')}
            onPress={onAsk}
            testID="work-stop-ask"
          />
        ) : (
          <View style={styles.confirm} testID="work-stop-confirm">
            <Text accessibilityRole="header" style={styles.confirmAsk}>
              {formatMessage('work.stop.ask')}
            </Text>
            <Sentence style={styles.hint}>{formatMessage(STOP_DETAIL_KEY)}</Sentence>
            <DangerButton
              label={formatMessage('work.stop.action')}
              busyLabel={formatMessage('work.stop.busy')}
              busy={busy}
              accessibilityLabel={formatMessage('work.stop.confirmAria')}
              onPress={onConfirm}
              testID="work-stop-confirm-button"
            />
            <OutlineButton
              label={formatMessage('work.stop.keep')}
              accessibilityLabel={formatMessage('work.stop.keepAria')}
              disabled={busy}
              onPress={onCancel}
              testID="work-stop-cancel"
            />
          </View>
        )}
        {note?.failed ? (
          <Sentence
            accessibilityRole="alert"
            style={[styles.hint, styles.dangerText]}
            testID="work-stop-error">
            {formatMessage(note.key)}
          </Sentence>
        ) : null}
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {paddingBottom: space.sm},
    body: {paddingHorizontal: SAFE_GUTTER, gap: space.sm},
    line: {fontSize: font.label, lineHeight: line.label, color: color.text},
    hint: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    dangerText: {color: color.dangerText},
    confirm: {gap: space.sm},
    confirmAsk: {
      fontSize: font.body,
      lineHeight: line.body,
      color: color.text,
      fontWeight: '600',
    },
    stoppedRow: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    stoppedChip: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      fontWeight: '700',
      borderRadius: ds2Radius.row,
      overflow: 'hidden',
      backgroundColor: color.tagFill,
      paddingHorizontal: space.sm,
      paddingVertical: space.xs,
    },
  });
