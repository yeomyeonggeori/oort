import type {ServerWorkConfirmation} from '@momo/core/features/inbox/serverInbox';
import {relativeLabel} from '@momo/core/features/inbox/model';
import {NOTE_FIELDS, passStep, RETURN_REASON_MAX, returnStep, type WorkStep} from '@momo/core/features/projects/steps';
import {NOTE_KEY} from '@momo/core/features/projects/words';
import {ApiError} from '@momo/core/lib/api';
import {useQueryClient} from '@tanstack/react-query';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Keyboard, StyleSheet, Text, View} from 'react-native';

import {OutlineButton, PrimaryButton, Sentence} from '../../design/atoms';
import {FEED_ROW, font, line, radius, space, type Palette} from '../../design/tokens';
import {FeedListRow} from '../../design/feedRowParts';
import {useStyles} from '../../design/theme';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {Field} from '../../shell/sheetForm';
import {refreshWork} from '../workItemDetail/useWorkMoves';
import {NoteText} from '../workItemDetail/WorkEvidence';
import {useAsking} from './useAsking';
import {useWorkEvidence} from './useWorkEvidence';

// =============================================================================
// 인박스의 「내 확인 차례」 한 줄 (#8202). 업무 첫 화면과 웹 인박스의 「결정 대기」와 같은 말이고, 같은 확인(`POST …/confirm`)을 보낸다.
//
// - 승인은 이 화면의 다른 승인처럼 한 번 더 묻고 보낸다(#7512). 수정 요청은 까닭 한 줄을 쓰는 것이 곧 그 확인이다.
// - 본 단계(`stepId`)로만 보낸다: 그 사이 다른 확인으로 넘어갔으면 서버가 「이미 끝난 줄」로 답하고, 그것은 실패가 아니라 정해진 것이다.
// - 줄을 눌러 업무를 여는 길은 아직 없다. 누르는 줄로 그리지 않고, **근거가 이 줄 안에 다 선다**: 평소에는 조심할
//   것과 한 일을 짧게, 답하려고 누르면 쪽지 전부를. 근거를 읽지 못했으면 답하는 단추 대신 그 사실과 다시 하기가 선다.
// - 되돌릴 수 없는 승인은 무엇을 승인하는지 물음 안에서 다 말한다. 줄의 제목은 한 줄에서 잘린다.
// - 쪽지 전부는 줄의 본문이 아니라 답하는 자리에 선다: 본문은 한 덩어리로 읽혀서, 그 안의 결과물 주소에 낭독 초점이 닿지 않는다.
// =============================================================================

type Step = 'ask' | 'approve' | 'return';

/** 근거. 짧은 꼴은 웹 「결정 대기」의 한 줄과 같다: 조심할 것(없으면 남은 것)이 먼저, 그다음 한 일(없으면 결과물). */
function Evidence({note, whole, id}: {note: WorkStep | null; whole: boolean; id: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  if (note === null || note.redacted) {
    return <Sentence style={styles.quiet} testID={`work-confirm-note-${id}`}>{formatMessage(note === null ? 'workItems.flow.noNote' : 'workItems.flow.redactedNote')}</Sentence>;
  }
  if (whole) {
    return (
      <View style={styles.note} testID={`work-confirm-note-${id}`}>
        <Sentence style={styles.noteName}>{formatMessage('workItems.origin.agentReport')}</Sentence>
        {NOTE_FIELDS.map(field => {
          const text = note.note[field];
          return text === undefined ? null : (
            <View key={field}>
              <Sentence style={[styles.noteName, field === 'caution' && styles.warnName]}>{formatMessage(NOTE_KEY[field])}</Sentence>
              <NoteText field={field} text={text} style={styles.noteText} />
            </View>
          );
        })}
      </View>
    );
  }
  const {caution, left, done, results} = note.note;
  const warn = caution ?? left;
  const main = done ?? results;
  return (
    <View style={styles.brief} testID={`work-confirm-note-${id}`}>
      {warn ? (
        <Sentence style={styles.noteText} numberOfLines={2}>
          <Text style={styles.warnName}>{formatMessage(NOTE_KEY[caution ? 'caution' : 'left'])}</Text>
          {'\u00A0\u00A0'}
          {warn}
        </Sentence>
      ) : null}
      {main ? <Sentence style={styles.quiet} numberOfLines={2}>{main}</Sentence> : null}
    </View>
  );
}

export function WorkConfirmRow({row, nowMs, online, receipt, draft = '', onDraft, onSettled, onReveal, onCancel, onAsking}: {
  row: ServerWorkConfirmation;
  nowMs: number;
  online: boolean;
  /** 방금 정해진 것. 있으면 단추 대신 이 문장이 선다. */
  receipt?: string | undefined;
  /** 쓰다 만 까닭. 칩을 옮겨 이 줄이 다시 서도 남는다. */
  draft?: string | undefined;
  onDraft?: (reason: string) => void;
  onSettled: (note: string) => void;
  /** 보여야 할 아래 끝(창 좌표). 자판이나 아래 막대에 가린 만큼 목록이 밀어 올린다. */
  onReveal?: (bottom: number) => void;
  /** 묻던 것을 답하지 않고 닫았다. */
  onCancel?: () => void;
  /** 물음이 서 있는 동안. 목록이 그동안 줄의 자리를 지킨다. */
  onAsking?: (asking: boolean) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const client = useQueryClient();
  const [step, setStep] = useState<Step>('ask');
  const [reason, setReason] = useState(draft);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const sending = useRef(false);
  useAsking(step !== 'ask' && receipt === undefined, onAsking);
  const id = row.stepId;
  const evidence = useWorkEvidence(row, receipt === undefined);
  const asking = step !== 'ask' && evidence.state === 'read';
  const reasoning = asking && step === 'return';

  // 묻는 단추가 아래 막대나 자판 뒤에 서지 않게 한다: 물음이 설 때, 그 높이가 바뀔 때, 자판이 다 선 뒤. 목록이 스스로 올리는 것은 글 칸까지다.
  const answerRef = useRef<View>(null);
  const reveal = useCallback(() => {
    if (onReveal === undefined) return;
    answerRef.current?.measureInWindow((_x, y, _width, height) => onReveal(y + height));
  }, [onReveal]);
  useEffect(() => {
    if (!reasoning) return undefined;
    const shown = Keyboard.addListener('keyboardDidShow', reveal);
    return () => shown.remove();
  }, [reasoning, reveal]);

  const send = async (pass: boolean) => {
    const text = reason.trim();
    if (sending.current || (!pass && text === '')) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    // 「내 업무」와 열린 상세에도 같은 답이 선다.
    const settle = (note: string) => {
      refreshWork(client, workspaceId, row.number, row.projectId);
      onSettled(note);
    };
    try {
      await (pass ? passStep(workspaceId, row.number, id) : returnStep(workspaceId, row.number, id, text, null));
      settle(formatMessage(pass ? 'workItems.flow.approved' : 'workItems.flow.returned'));
    } catch (error) {
      const refused = error instanceof ApiError ? error : null;
      if (refused?.code === 'work_item_step_closed' || refused?.code === 'work_item_not_waiting') {
        settle(formatMessage('workItems.flow.already'));
      } else {
        const words = formatMessage(refused?.status === 403 || refused?.status === 404 ? 'workItems.flow.notReviewer' : 'workItems.flow.sendFailed');
        setFailure(words);
        AccessibilityInfo.announceForAccessibility(words);
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const go = (next: Step) => {
    setFailure(null);
    setStep(next);
  };
  const cancel = (
    <OutlineButton
      size="small"
      onMuted
      label={formatMessage('common.action.cancel')}
      disabled={busy}
      onPress={() => {
        go('ask');
        onCancel?.();
      }}
      testID={`work-confirm-cancel-${id}`}
    />
  );
  const actions = receipt !== undefined ? (
    <Sentence style={styles.said} testID={`work-confirm-receipt-${id}`}>{receipt}</Sentence>
  ) : !online ? (
    <Sentence style={styles.quiet} testID={`work-confirm-offline-${id}`}>{formatMessage('workItems.offline.writeLater')}</Sentence>
  ) : evidence.state === 'reading' ? (
    <Sentence style={styles.quiet} testID={`work-confirm-reading-${id}`}>{formatMessage('common.state.loading')}</Sentence>
  ) : evidence.state === 'failed' ? (
    <View style={styles.answer}>
      <Sentence style={styles.failed} testID={`work-confirm-unread-${id}`}>{formatMessage('workItems.flow.noteFailed')}</Sentence>
      <View style={styles.buttons}>
        <OutlineButton size="small" onCard label={formatMessage('workItems.error.retry')} onPress={evidence.retry} testID={`work-confirm-reread-${id}`} />
      </View>
    </View>
  ) : (
    <View ref={answerRef} style={styles.answer} onLayout={asking ? reveal : undefined} testID={`work-confirm-answer-${id}`}>
      {asking ? <Evidence note={evidence.note} whole id={id} /> : null}
      {step === 'ask' ? (
        <View style={styles.buttons}>
          <OutlineButton size="small" onCard label={formatMessage('workItems.flow.requestChange')} onPress={() => go('return')} testID={`work-confirm-return-${id}`} />
          <PrimaryButton size="small" label={formatMessage('workItems.flow.approve')} onPress={() => go('approve')} testID={`work-confirm-approve-${id}`} />
        </View>
      ) : (
        <View style={styles.box}>
          {step === 'approve' ? (
            <View accessible>
              <Sentence style={styles.asked} testID={`work-confirm-asked-${id}`}>{row.title}</Sentence>
              <Sentence style={styles.prompt}>{formatMessage('inbox.approval.phoneConfirmApprove')}</Sentence>
            </View>
          ) : (
            <Field
              autoFocus
              accessibilityLabel={formatMessage('workItems.flow.returnWhat')}
              placeholder={formatMessage('workItems.flow.returnWhat')}
              maxLength={RETURN_REASON_MAX}
              value={reason}
              onChangeText={text => {
                setReason(text);
                onDraft?.(text);
              }}
              editable={!busy}
              returnKeyType="send"
              onSubmitEditing={() => void send(false)}
              testID={`work-confirm-reason-${id}`}
            />
          )}
          <View style={styles.buttons}>
            {cancel}
            <PrimaryButton
              size="small"
              label={formatMessage(step === 'approve' ? 'inbox.approval.phoneConfirmApproveAction' : 'workItems.flow.requestChange')}
              busyLabel={formatMessage('common.state.sending')}
              busy={busy}
              disabled={busy || (step === 'return' && reason.trim() === '')}
              onPress={() => void send(step === 'approve')}
              testID={`work-confirm-send-${id}`}
            />
          </View>
        </View>
      )}
      {failure !== null ? <Sentence style={styles.failed} testID={`work-confirm-failure-${id}`}>{failure}</Sentence> : null}
    </View>
  );
  const turn = formatMessage('workItems.flow.yourTurn');
  const time = relativeLabel(formatMessage, row.requestedAtMs, nowMs);
  return (
    <FeedListRow
      lead={{kind: 'tile', icon: 'work', tone: 'warn'}}
      title={row.title}
      source={row.projectName}
      time={time}
      preview={turn}
      unread
      footnote={evidence.state === 'read' && receipt === undefined && !(online && asking) ? <Evidence note={evidence.note} whole={false} id={id} /> : undefined}
      actions={actions}
      accessibilityLabel={[row.title, row.projectName, turn, time].join(', ')}
      testID={`work-confirm-row-${id}`}
    />
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  answer: {width: '100%', gap: space.sm},
  brief: {gap: FEED_ROW.bodyGap},
  note: {gap: space.sm, paddingTop: space.xs},
  noteName: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
  noteText: {fontSize: font.label, lineHeight: line.label, color: color.text},
  warnName: {fontWeight: '600', color: color.warn},
  buttons: {flexDirection: 'row', flexWrap: 'wrap', gap: FEED_ROW.actionsGap},
  box: {gap: space.sm, padding: space.md, borderRadius: radius.row, backgroundColor: color.surfaceMuted},
  asked: {fontSize: font.label, lineHeight: line.label, color: color.text, fontWeight: '600'},
  prompt: {fontSize: font.label, lineHeight: line.label, color: color.text},
  said: {fontSize: font.label, lineHeight: line.label, color: color.text},
  quiet: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
  failed: {fontSize: font.label, lineHeight: line.label, color: color.danger},
});
