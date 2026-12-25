import type {ProjectDetail} from '@momo/core/features/projects/model';
import {
  acceptAssignment,
  evidenceFor,
  goToNextStage,
  handedNote,
  passStep,
  releaseStep,
  RETURN_REASON_MAX,
  returnStep,
  sentBackTo,
  type WorkStep,
  type WorkSteps,
} from '@momo/core/features/projects/steps';
import {SETTLED_KEY, stageOf, type Settled} from '@momo/core/features/projects/words';
import {awaitsTaking, changedSince, confirmsNow, readWords, workStateOf} from '@momo/core/features/projects/work';
import type {WorkItem, WorkItemLink, WorkNeed} from '@momo/core/features/workItems/model';
import {WORK_STATE_KEY} from '@momo/core/features/workItems/workState';
import type {Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Image, Keyboard, StyleSheet, View} from 'react-native';

import {OutlineButton, PrimaryButton, Sentence} from '../../design/atoms';
import {FEED_TILE_ICONS} from '../../design/icons/feedRowIcons';
import {ButtonPair, GroupCard, useArmed} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {BUTTON, font, line, radius, SHEET, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {Field} from '../../shell/sheetForm';
import {Avatar} from '../conversation/Avatar';
import type {WorkWords} from '../workItems/useWorkWords';
import type {WorkMoves} from './useWorkMoves';
import {NoteWords, WorkLinks} from './WorkEvidence';

// =============================================================================
// 업무 상세의 「지금 할 것」 한 장 (#8202, 확정 시안 B, ADR-0236 D5 ~ D8). 나에게 되돌아온 업무면 그 위에 누가 왜 되돌렸는지가 선다.
//
// - **답하는 단추는 그 줄의 확인할 사람에게만 선다.** 이끄는 사람도 담당도 대신하지 못한다. 근거를 읽지 못했으면 단추 대신 그 사실이 선다.
// - 승인은 한 번 더 묻고 보낸다(#7512). 수정 요청은 까닭 한 줄을 쓰는 것이 곧 그 확인이다. 묻는 단추가 손 밑에 막 섰을 때의 누름은 받지 않는다.
// - 답하면 제자리에서 정해진 말로 바뀌고 단추가 사라진다. 다음 단계가 또 내 차례면 그것이 선다.
// - 남이 맡긴 업무는 받기가 먼저다(D8). **받는 것은 읽은 글이다**: 이 화면이 선 때의 제목과 설명의 판을 쥐고 있다가 함께 보낸다. 그 사이 글이
//   바뀌었으면, 실시간으로 먼저 알았든 서버가 거절했든 「읽고 받기」가 서서 바뀐 글로 데려가고 그다음에 받는다. 받기 전에는 「다음으로」가 서지 않는다.
// - 「그만하기」는 물을 때 보고 있던 줄만 놓는다: 그 사이 도구가 넘겼으면 다음 단계의 쥠에는 닿지 않는다.
// =============================================================================

const CHANGED = 'workItems.flow.textChanged';
const FACE = 36;
const GLYPH = 22;

/** 지금 답할 자리. 단계나 멈춤이 바뀌면 다른 자리다. */
const turnOf = ({flow}: WorkItem) => [flow?.stepId, flow?.stageId, flow?.halt].join('|');

type Evidence = {state: 'reading'} | {state: 'failed'} | {state: 'read'; note: WorkStep | null};
const NO_NOTE: Evidence = {state: 'read', note: null};
export interface StepsRead {
  data: WorkSteps | undefined;
  isFetching: boolean;
  isError: boolean;
  refetch: () => unknown;
}
function evidenceOf(item: WorkItem, steps: StepsRead): Evidence {
  const stepId = item.flow?.stepId;
  const note = stepId ? evidenceFor(steps.data, stepId) : steps.data && handedNote(steps.data.steps);
  if (note !== undefined) return {state: 'read', note};
  return {state: steps.isFetching || (steps.data === undefined && !steps.isError) ? 'reading' : 'failed'};
}

/** 답한 뒤의 카드가 붙드는 것. 업무는 이미 다음으로 넘어가 있다. */
interface Answered {turn: string; as: Settled; memberId: string | null; stage: string | null; evidence: Evidence; links: readonly WorkItemLink[]}

export interface WorkNowProps {
  item: WorkItem;
  /** 아직 모르면 답하는 길을 내지 않는다: 보관한 프로젝트일 수 있다. */
  detail: ProjectDetail | undefined;
  steps: StepsRead;
  links: readonly WorkItemLink[];
  moves: WorkMoves;
  words: WorkWords;
  directory: Directory;
  /** 자판 위로 보여야 할 아래 끝과 자판의 위 끝(창 좌표). */
  onReveal?: (bottom: number, keyboardTop: number) => void;
  /** 바뀐 글의 처음으로 데려간다. */
  onReread: () => void;
}

export function WorkNow({item, detail, steps, links, moves, words, directory, onReveal, onReread}: WorkNowProps): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {workspaceId, member} = useSession();
  const me = member.id;
  const mine = item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, me);
  const live = detail !== undefined && !detail.project.archived && item.status !== 'done' && item.status !== 'cancelled';
  const takes = live && awaitsTaking(item, me);
  const confirming = live && confirmsNow(item, me) && item.flow?.reviewerAvailable === true;
  const passing = live && item.flow?.halt === 'ask' && mine;
  const turn = turnOf(item);
  const [answered, setAnswered] = useState<Answered | null>(null);
  const passed = answered !== null && (takes || (answered.turn !== turn && (confirming || passing)));
  useEffect(() => {
    if (passed) setAnswered(null);
  }, [passed]);

  const evidence = evidenceOf(item, steps);
  const stage = stageOf(detail, item.flow?.stageId)?.name ?? null;
  const answer = async (kind: 'approve' | 'return' | 'next', call: () => Promise<WorkItem | null>, stepId?: string) => {
    const memberId = item.flow?.reviewerMemberId ?? item.assigneeMemberId;
    const result = await moves.run(kind, call, stepId);
    if (result === false || result === 'done') return;
    Keyboard.dismiss();
    setAnswered({turn, as: result, memberId, stage, evidence, links});
    AccessibilityInfo.announceForAccessibility(formatMessage(SETTLED_KEY[result]));
  };

  const [read, setRead] = useState(() => readWords([item]));
  const changed = takes && moves.busy !== 'take' && changedSince(read, [item]).length > 0;
  const refused = moves.failure?.kind === 'take';
  // 단추가 바뀐 것을 보지 않는 사람에게도 말한다. 거절당해 안 것은 이미 말했다.
  useEffect(() => {
    if (changed && !refused) AccessibilityInfo.announceForAccessibility(formatMessage(CHANGED));
  }, [changed, refused, formatMessage]);
  const reread = () => {
    moves.dismiss();
    setRead(readWords([item]));
    onReread();
  };
  const take = async () => {
    // 받은 뒤에는 카드가 사라지고 그 업무의 지금이 선다. 정해진 말은 낭독으로만 한다.
    if (await moves.run('take', () => acceptAssignment(workspaceId, item)) === 'taken') AccessibilityInfo.announceForAccessibility(formatMessage(SETTLED_KEY.taken));
  };

  const card = {words, directory};
  if (answered !== null && !passed) {
    return <TurnCard {...card} {...answered} headline={formatMessage(SETTLED_KEY[answered.as])} testID="work-settled" />;
  }
  // 아직 받지 않은 업무에 「맡길 수 있음」은 맞지 않다. 받는 카드가 지금을 말하고, 링크도 거기 선다.
  const takeOnly = takes && workStateOf(item, me) === 'ready';
  const taking = takes ? (
    <TurnCard {...card} memberId={null} headline={formatMessage('workItems.flow.notTaken')} stage={null} evidence={NO_NOTE} links={takeOnly ? links : []} quiet testID="work-take">
      {moves.offline ? (
        <Quiet words={formatMessage('workItems.offline.writeLater')} testID="work-take-offline" />
      ) : changed ? (
        <GoButton key="reread" kind="take" label="workItems.flow.readAndTake" says={CHANGED} moves={moves} onPress={reread} testID="work-take-reread" />
      ) : (
        <GoButton key={item.flow?.textVersion} kind="take" label="workItems.flow.take" moves={moves} onPress={() => void take()} testID="work-take-go" />
      )}
    </TurnCard>
  ) : null;
  // 인박스의 「수정 요청이 왔어요」를 누르고 온 사람이 까닭을 단계 기록에서 찾지 않는다.
  const back = live && steps.data ? sentBackTo(me, item, steps.data.steps) : null;
  const sentBack = back === null ? null : (
    <TurnCard {...card} memberId={back.endedByMemberId} headline={formatMessage('workItems.flow.sentBack')} stage={null} evidence={NO_NOTE} links={[]} quiet testID="work-sent-back">
      {back.reason === null || back.redacted ? null : <SentBackWhy words={back.reason} />}
    </TurnCard>
  );
  let now: React.JSX.Element | null = null;
  if (confirming || (live && item.flow?.reviewerMemberId != null)) {
    const stepId = item.flow?.stepId;
    now = (
      <TurnCard {...card} memberId={item.flow?.reviewerMemberId ?? null} headline={words.nowWords(item)} stage={stage} evidence={evidence} links={links} testID="work-confirm">
        {evidence.state === 'failed' ? (
          <Unread onRetry={() => void steps.refetch()} />
        ) : !confirming || !stepId || evidence.state !== 'read' ? null : moves.offline ? (
          <Quiet words={formatMessage('workItems.offline.writeLater')} testID="work-confirm-offline" />
        ) : (
          <Answer
            key={turn}
            moves={moves}
            onReveal={onReveal}
            onApprove={() => void answer('approve', () => passStep(workspaceId, item.number, stepId), stepId)}
            onReturn={reason => void answer('return', () => returnStep(workspaceId, item.number, stepId, reason, null), stepId)}
          />
        )}
      </TurnCard>
    );
  } else if (passing) {
    now = (
      <TurnCard {...card} memberId={item.assigneeMemberId} headline={words.nowWords(item)} stage={stage} evidence={evidence} links={links} quiet testID="work-next">
        {takes ? null : moves.offline ? (
          <Quiet words={formatMessage('workItems.offline.writeLater')} testID="work-next-offline" />
        ) : (
          <GoButton key={turn} kind="next" label="workItems.flow.next" moves={moves} onPress={() => void answer('next', () => goToNextStage(workspaceId, item.number))} testID="work-next-go" />
        )}
      </TurnCard>
    );
  } else if (!takeOnly) {
    const lead = detail?.project.myRole === 'lead';
    now = <NowLine item={item} needs={steps.data?.needs} archived={detail?.project.archived === true} taking={takes} releasable={live && item.flow?.held === true && (lead || mine)} links={links} moves={moves} words={words} />;
  }
  return <>{sentBack}{taking}{now}</>;
}

/** 얼굴 · 말 · 단계 → 근거 → 답하는 자리. */
function TurnCard({memberId, headline, stage, evidence, links, words, directory, quiet = false, children, testID}: {
  memberId: string | null;
  headline: string;
  stage: string | null;
  evidence: Evidence;
  links: readonly WorkItemLink[];
  words: WorkWords;
  directory: Directory;
  /** 쪽지가 없다고 말하지 않는다: 확인이 아니라 넘기기만 하는 자리다. */
  quiet?: boolean;
  children?: React.ReactNode;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const note = evidence.state === 'read' ? evidence.note : null;
  return (
    <GroupCard testID={testID}>
      <View style={styles.card}>
        <View accessible accessibilityRole="header" style={styles.head}>
          {memberId === null ? null : <Avatar directory={directory} memberId={memberId} size={FACE} ground="muted" />}
          <View style={styles.headWords}>
            <Sentence style={styles.headline} testID={`${testID}-headline`}>{headline}</Sentence>
            {stage === null ? null : <Sentence style={styles.stage}>{stage}</Sentence>}
          </View>
        </View>
        {evidence.state === 'reading' ? <Quiet words={formatMessage('common.state.loading')} testID={`${testID}-reading`} /> : null}
        {evidence.state === 'read' && !(quiet && note === null) ? (
          <NoteWords note={note} holder={note?.holderMemberId ? words.holderName(note.holderMemberId) : null} testID={`${testID}-note`} />
        ) : null}
        <WorkLinks links={links} />
        {children}
      </View>
    </GroupCard>
  );
}

function Quiet({words, testID}: {words: string; testID: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <Sentence style={styles.quiet} testID={testID}>{words}</Sentence>;
}

function SentBackWhy({words}: {words: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <Sentence style={styles.why} testID="work-sent-back-why">{words}</Sentence>;
}

function Unread({onRetry}: {onRetry: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  return (
    <View style={styles.unread}>
      <Sentence style={styles.failed} testID="work-confirm-unread">{formatMessage('workItems.flow.noteFailed')}</Sentence>
      <OutlineButton size="small" label={formatMessage('workItems.error.retry')} onPress={onRetry} testID="work-confirm-reread" />
    </View>
  );
}

function Failure({moves, kinds}: {moves: WorkMoves; kinds: readonly string[]}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  if (moves.failure === null || !kinds.includes(moves.failure.kind)) return null;
  return <Sentence style={styles.failed} testID="work-now-failure">{formatMessage(moves.failure.key)}</Sentence>;
}

/** 묻지 않고 한 번에 하는 단추: 받기와 「읽고 받기」 · 「다음으로」. 부르는 쪽이 `key`로 새로 세우면, 바뀐 화면 위로 이미 내려오던 누름은 받지 않는다. */
function GoButton({kind, label, says, moves, onPress, testID}: {
  kind: 'take' | 'next';
  label: 'workItems.flow.take' | 'workItems.flow.readAndTake' | 'workItems.flow.next';
  /** 거절의 까닭 대신 설 말. */
  says?: typeof CHANGED;
  moves: WorkMoves;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const armed = useArmed();
  return (
    <View style={styles.answer}>
      <PrimaryButton
        label={formatMessage(label)}
        busyLabel={formatMessage('common.state.sending')}
        busy={moves.busy === kind}
        disabled={moves.busy !== null}
        onPress={armed(onPress)}
        testID={testID}
      />
      {says === undefined ? <Failure moves={moves} kinds={[kind]} /> : <Sentence style={styles.failed} testID="work-take-changed">{formatMessage(says)}</Sentence>}
    </View>
  );
}

type Asking = 'approve' | 'return' | null;

function Answer({moves, onApprove, onReturn, onReveal}: {
  moves: WorkMoves;
  onApprove: () => void;
  onReturn: (reason: string) => void;
  onReveal?: (bottom: number, keyboardTop: number) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [asking, setAsking] = useState<Asking>(null);
  const go = (next: Asking) => {
    moves.dismiss();
    setAsking(next);
  };
  return (
    <View style={styles.answer}>
      {asking === null ? (
        <ButtonPair
          secondary={<OutlineButton label={formatMessage('workItems.flow.requestChange')} disabled={moves.busy !== null} onPress={() => go('return')} testID="work-return" />}
          primary={<PrimaryButton label={formatMessage('workItems.flow.approve')} disabled={moves.busy !== null} onPress={() => go('approve')} testID="work-approve" />}
        />
      ) : asking === 'approve' ? (
        <ApproveBox moves={moves} onCancel={() => go(null)} onSend={onApprove} />
      ) : (
        <ReturnBox moves={moves} onCancel={() => go(null)} onSend={onReturn} onReveal={onReveal} />
      )}
      <Failure moves={moves} kinds={['approve', 'return']} />
    </View>
  );
}

function CancelButton({moves, onPress, testID}: {moves: WorkMoves; onPress: () => void; testID: string}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return <OutlineButton label={formatMessage('common.action.cancel')} disabled={moves.busy !== null} onPress={onPress} testID={testID} />;
}

function ApproveBox({moves, onCancel, onSend}: {moves: WorkMoves; onCancel: () => void; onSend: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const armed = useArmed();
  return (
    <View style={styles.box} testID="work-approve-ask">
      <Sentence style={styles.prompt}>{formatMessage('inbox.approval.phoneConfirmApprove')}</Sentence>
      <ButtonPair
        secondary={<CancelButton moves={moves} onPress={onCancel} testID="work-approve-cancel" />}
        primary={
          <PrimaryButton
            label={formatMessage('inbox.approval.phoneConfirmApproveAction')}
            busyLabel={formatMessage('common.state.sending')}
            busy={moves.busy === 'approve'}
            disabled={moves.busy !== null}
            onPress={armed(onSend)}
            testID="work-approve-send"
          />
        }
      />
    </View>
  );
}

function ReturnBox({moves, onCancel, onSend, onReveal}: {
  moves: WorkMoves;
  onCancel: () => void;
  onSend: (reason: string) => void;
  onReveal?: (bottom: number, keyboardTop: number) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const armed = useArmed();
  const [reason, setReason] = useState('');
  const text = reason.trim();
  const send = () => {
    if (text !== '') onSend(text);
  };
  // 화면은 글 칸만 자판 위로 올린다. 그 아래의 단추까지 보이게 한다: 자판이 다 선 뒤와, 이미 선 채로 이 상자의 높이가 바뀔 때.
  const box = useRef<View>(null);
  const reveal = useCallback(() => {
    const keyboardTop = Keyboard.metrics()?.screenY;
    if (onReveal === undefined || !Keyboard.isVisible() || keyboardTop === undefined) return;
    box.current?.measureInWindow((_x, y, _width, height) => onReveal(y + height, keyboardTop));
  }, [onReveal]);
  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', reveal);
    return () => shown.remove();
  }, [reveal]);
  return (
    <View ref={box} style={styles.box} onLayout={reveal} testID="work-return-ask">
      <Field
        autoFocus
        accessibilityLabel={formatMessage('workItems.flow.returnWhat')}
        placeholder={formatMessage('workItems.flow.returnWhat')}
        maxLength={RETURN_REASON_MAX}
        value={reason}
        onChangeText={setReason}
        editable={moves.busy === null}
        returnKeyType="send"
        onSubmitEditing={send}
        testID="work-return-reason"
      />
      <ButtonPair
        secondary={<CancelButton moves={moves} onPress={onCancel} testID="work-return-cancel" />}
        primary={
          <PrimaryButton
            label={formatMessage('workItems.flow.requestChange')}
            busyLabel={formatMessage('common.state.sending')}
            busy={moves.busy === 'return'}
            disabled={moves.busy !== null || text === ''}
            onPress={armed(send)}
            testID="work-return-send"
          />
        }
      />
    </View>
  );
}

/** 답할 것이 없을 때의 한 줄. 쥔 도구가 있으면 담당과 이끄는 사람이 여기서 놓는다. */
function NowLine({item, needs, archived, taking, releasable, links, moves, words}: {
  item: WorkItem;
  needs: readonly WorkNeed[] | undefined;
  archived: boolean;
  /** 받는 카드가 위에 섰다. */
  taking: boolean;
  releasable: boolean;
  links: readonly WorkItemLink[];
  moves: WorkMoves;
  words: WorkWords;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const {workspaceId, member} = useSession();
  const [asking, setAsking] = useState<string | null>(null);
  const stepId = item.flow?.stepId ?? null;
  const asks = asking !== null && releasable && stepId !== null && uuidEq(asking, stepId);
  useEffect(() => {
    if (asking !== null && !asks) setAsking(null);
  }, [asking, asks]);
  if (asks) {
    return (
      <ReleaseAsk
        moves={moves}
        onCancel={() => {
          moves.dismiss();
          setAsking(null);
        }}
        onSend={() => void moves.run('release', () => releaseStep(workspaceId, item.number, asking)).then(result => {
          if (result !== false) setAsking(null);
        })}
      />
    );
  }
  const state = workStateOf(item, member.id);
  const stored = formatMessage('workItems.project.archivedNow');
  // 맡길 수 있는 업무도, 받기 전이면 그 말이 먼저다.
  const says = item.status === 'cancelled' ? formatMessage('workItems.state.cancelled')
    : state === 'done' || (state === 'ready' && !archived && item.flow?.assigneeAccepted !== false) ? formatMessage(WORK_STATE_KEY[state])
      : words.nowWords(item, needs, {archived, taking});
  const mark = state === 'doing' ? FEED_TILE_ICONS.workDoing : state === 'waiting' ? FEED_TILE_ICONS.workWaiting : null;
  return (
    <GroupCard testID="work-now">
      <View style={styles.lineCard}>
        <View style={styles.line}>
          {mark === null ? null : <Image source={mark} style={[styles.mark, {tintColor: state === 'doing' ? palette.agent : palette.icon}]} accessibilityElementsHidden />}
          <Sentence style={styles.says} testID="work-now-says">{says}</Sentence>
          {releasable && stepId !== null ? (
            <OutlineButton
              size="small"
              label={formatMessage('workItems.flow.release')}
              disabled={moves.offline || moves.busy !== null}
              onPress={() => {
                moves.dismiss();
                setAsking(stepId);
              }}
              testID="work-release"
            />
          ) : null}
        </View>
        {archived && says !== stored ? <Quiet words={stored} testID="work-now-archived" /> : null}
        <WorkLinks links={links} />
      </View>
    </GroupCard>
  );
}

function ReleaseAsk({moves, onCancel, onSend}: {moves: WorkMoves; onCancel: () => void; onSend: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const armed = useArmed();
  return (
    <GroupCard testID="work-release-ask">
      <View style={styles.card}>
        <View style={styles.askWords}>
          <Sentence accessibilityRole="header" style={styles.headline}>{formatMessage('workItems.flow.releaseTitle')}</Sentence>
          <Sentence style={styles.quiet}>{formatMessage('workItems.flow.releaseBody')}</Sentence>
        </View>
        <ButtonPair
          secondary={<CancelButton moves={moves} onPress={onCancel} testID="work-release-cancel" />}
          primary={
            <PrimaryButton
              label={formatMessage('workItems.flow.release')}
              busyLabel={formatMessage('common.state.sending')}
              busy={moves.busy === 'release'}
              disabled={moves.offline || moves.busy !== null}
              onPress={armed(onSend)}
              testID="work-release-send"
            />
          }
        />
        <Failure moves={moves} kinds={['release']} />
      </View>
    </GroupCard>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {gap: space.md, paddingHorizontal: SHEET.cardInset, paddingVertical: space.lg},
    head: {flexDirection: 'row', alignItems: 'center', gap: space.md},
    headWords: {flex: 1},
    headline: {fontSize: font.body, lineHeight: line.body, color: color.text, fontWeight: '600'},
    stage: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    answer: {gap: space.sm},
    box: {gap: space.sm, padding: space.md, borderRadius: radius.row, backgroundColor: color.surfaceMuted},
    prompt: {fontSize: font.label, lineHeight: line.label, color: color.text},
    quiet: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    why: {fontSize: font.body, lineHeight: line.body, color: color.text},
    failed: {fontSize: font.label, lineHeight: line.label, color: color.danger},
    unread: {alignItems: 'flex-start', gap: space.sm},
    askWords: {gap: space.xs},
    lineCard: {gap: space.sm, paddingHorizontal: SHEET.cardInset, paddingVertical: space.md},
    line: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', alignContent: 'center', gap: space.sm, minHeight: BUTTON.smallHeight},
    mark: {width: GLYPH, height: GLYPH},
    says: {flexGrow: 1, flexShrink: 1, fontSize: font.body, lineHeight: line.body, color: color.text},
  });
