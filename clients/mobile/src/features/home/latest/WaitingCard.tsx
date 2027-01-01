import {askDecisionMode, ARRIVAL_GUARD_MS} from '@momo/core/features/timeline/requestBundle';
import {memberFor} from '@momo/core/features/workspace/directory';
import {useSession} from '../../../session/useSession';
import {approvalRowControl, awaitedApprovalId} from '@momo/core/features/approvals/canDecide';
import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import type {FeedItem} from '@momo/core/features/inbox/model';
import type {ServerWorkConfirmation} from '@momo/core/features/inbox/serverInbox';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, Image, LayoutAnimation, ScrollView, StyleSheet, Text, View} from 'react-native';

import {PrimaryButton, Sentence} from '../../../design/atoms';
import {HOME_ICONS, SHEET_ICONS} from '../../../design/icons';
import {MODERATION_ICONS} from '../../../design/icons/moderationIcons';
import {LiftedPressable} from '../../../design/LiftedPress';
import {useStyles} from '../../../design/theme';
import {font, HOME_PANE, homeLook, line, radius, space, TOUCH_TARGET, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {haptics} from '../../../lib/haptics';
import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import {DecisionFlightContext, type DecisionDirection, type DecisionFlight} from '../../conversation/rowContexts';
import {Avatar} from '../../conversation/Avatar';
import {ApprovalDecision, decisionReceiptCopy} from '../../inbox/ApprovalDecision';
import {useInvalidateApprovals, useNeedsAction} from '../../inbox/useInbox';
import {APPROVAL_OFFLINE_KEY, useOnline} from '../../inbox/useOnline';
import {useWorkConfirmations} from '../../inbox/useWorkConfirmations';
import {useHidden} from '../../moderation/hiddenContext';

// =============================================================================
// 답할 것 카드 한 장 (#8126, 확정 시안 phone-home-3). 인박스의 「결정 대기」와 **같은 읽기 · 같은 결정**이다: 새 길을 만들지 않는다.
//
// - 맨 앞 하나만 보인다. 나머지는 「N건 더」 한 줄이고, 누르면 인박스 탭이다 — 이 자리에서 펼치지 않는다.
// - 「승인」은 이 자리에서 한 번 더 묻고 보낸다(#7512) — 결정은 되돌릴 수 없다. 글 쪽을 누르면 묻기를 거두고 그 글로 간다.
// - 여기서 다 보이지 않는 것은 여기서 정하지 않는다: 카드에서만 정하는 승인(#5462) · 실행할 곳을 고르는 승인 · 기한이 지난 승인은 「보기」로 그
//   글에, 쪽지를 읽고 정하는 업무 확인은 「보기」로 인박스에 간다.
// - 묻기가 선 뒤 `ARRIVAL_GUARD_MS` 동안은 두 대답도 글 쪽도 눌림을 받지 않는다: 「승인」을 두 번 누른 손이 물음을 읽기 전에 정하거나 떠나지 않게.
// - 큰 글자에서는 목록과 함께 굴러간다. 평소에는 하단 줄 위까지만 큰다(`most`). 글이 더 길면 카드 안에서 글만 굴러가고, 단추는 늘 보인다.
// - 묻고 있는 것은 맨 앞에 붙든다. 그 물음이 사라지면 묻기도 걷힌다 — 늦게 온 답은 제 물음만 정하고, 새로 온 물음을 건드리지 않는다.
// =============================================================================

/** 무엇이 됐는지 말하고 다음 것이 오기까지. 내가 정한 대로 되지 않았으면(기한이 지났거나 다른 곳에서 먼저 정했다) 읽을 틈을 더 준다. */
const RECEIPT_MS = 1_200;
const MISSED_RECEIPT_MS = 4_000;
/** 「N건 더」 앞의 얼굴. */
const MORE_FACES = 2;

type Item = {key: string; kind: 'approval'; item: FeedItem} | {key: string; kind: 'confirm'; row: ServerWorkConfirmation};

export interface WaitingWork {
  items: readonly Item[];
  refetch: () => Promise<unknown>;
}
export function useWaitingWork(): WaitingWork {
  const approvals = useNeedsAction(isSurfaceProvided('approvals'));
  const confirmations = useWorkConfirmations();
  // 가릴 목록을 처음 읽는 동안(길어도 1초)은 승인을 세우지 않는다: 「가린 글」로 섰다가 바뀌지 않게.
  const known = useHidden().book !== null;
  const items = useMemo<Item[]>(() => [
    ...(known ? approvals.items : []).flatMap(item => {
      const approvalId = awaitedApprovalId(approvalRowControl(item, {offline: false}));
      return approvalId !== null ? [{key: approvalId, kind: 'approval' as const, item}] : [];
    }),
    ...confirmations.rows.map(row => ({key: row.stepId, kind: 'confirm' as const, row})),
  ], [approvals.items, confirmations.rows, known]);
  const again = useRef([approvals.refetch, confirmations.refetch]);
  again.current = [approvals.refetch, confirmations.refetch];
  return {items, refetch: useCallback(() => Promise.all(again.current.map(read => read())), [])};
}

/** 이 자리에서 정할 수 있는 승인인가. 아니면 「보기」다. 신고해서 가린 카드도 「보기」다: 무엇을 허락하는지 펼쳐 본 다음에 정한다(ADR-0241 D5). */
const decidesHere = (entry: Item): boolean =>
  entry.kind === 'approval' &&
  approvalRowControl(entry.item, {offline: false}).kind === 'decide' &&
  askDecisionMode(entry.item.decisionMode, entry.item.reversible) === 'inline' &&
  entry.item.execution == null &&
  entry.item.deadlinePassed !== true &&
  !entry.item.hidden;
const actorOf = (entry: Item): string[] => (entry.kind === 'approval' && entry.item.actorMemberId !== undefined ? [entry.item.actorMemberId] : []);

/** 누른 대로 적혔다. 아니면 체크를 세우지 않는다. */
const landed = ({kind, status}: DecisionOutcome): boolean => kind === 'committed' && (status === 'approved' || status === 'rejected');

// 큰 글자에서 칸마다 같은 카드를 그려도 확인 단계와 전송 잠금, 결과는 홈에 하나다.
export function useWaitingCard({work, directory, most, stack, onOpenConversation, onOpenInbox}: {
  stack: boolean;
  work: WaitingWork;
  directory: Directory;
  /** 카드가 클 수 있는 높이. 아직 재지 않았으면 없다. */
  most?: number;
  onOpenConversation: (channelId: string, title: string, at?: {messageId: string; seq?: number}) => void;
  onOpenInbox: () => void;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const {member} = useSession();
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotionRef();
  const online = useOnline();
  const [sending, setSending] = useState<ReadonlyMap<string, DecisionDirection>>(new Map());
  const flight = useMemo<DecisionFlight>(() => ({
    ids: sending,
    tell: (id, direction) => setSending(previous => {
      const next = new Map(previous);
      if (direction === null) next.delete(id);
      else next.set(id, direction);
      return next;
    }),
  }), [sending]);
  /** 한 번 더 묻고 있는 승인. */
  const [askingId, setAskingId] = useState<string | null>(null);
  /** 방금 정한 것과 그 한마디. */
  const [told, setTold] = useState<{item: Item; note: string; landed: boolean} | null>(null);
  /** 여기서 정한 것. 서버의 새 목록이 오기 전에도 다시 서지 않는다. */
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => {
    for (const timer of timers.current) clearTimeout(timer);
  }, []);
  const glide = useCallback(() => {
    if (!reduceMotion.current) LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
  }, [reduceMotion]);
  const invalidateApprovals = useInvalidateApprovals();
  const settle = useCallback((item: Item, outcome: DecisionOutcome) => {
    const note = decisionReceiptCopy(outcome, formatMessage);
    const asPressed = landed(outcome);
    glide();
    setDone(known => new Set(known).add(item.key));
    setAskingId(known => (known === item.key ? null : known));
    setTold({item, note, landed: asPressed});
    AccessibilityInfo.announceForAccessibility(note);
    invalidateApprovals();
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      glide();
      setTold(known => (known?.item.key === item.key ? null : known));
    }, asPressed ? RECEIPT_MS : MISSED_RECEIPT_MS);
    timers.current.add(timer);
  }, [glide, invalidateApprovals, formatMessage]);

  const {items} = work;
  useEffect(() => {
    setDone(known => {
      const next = new Set([...known].filter(key => items.some(item => item.key === key)));
      return next.size === known.size ? known : next;
    });
  }, [items]);
  const open = items.filter(item => !done.has(item.key));
  const asked = open.find(item => item.key === askingId && decidesHere(item)) ?? null;
  useEffect(() => {
    if (askingId !== null && asked === null) setAskingId(null);
  }, [askingId, asked]);
  const askedAt = useRef(0);
  // 묻기가 걷히면 글은 다시 두 줄이다. 굴려 둔 자리가 남으면 첫 줄이 가려진다.
  const words = useRef<ScrollView>(null);
  const asking = asked !== null;
  useEffect(() => {
    if (!asking) words.current?.scrollTo({y: 0, animated: false});
  }, [asking]);

  const front = asked ?? told?.item ?? open[0];
  if (front === undefined) return null;
  const note = asked === null && told !== null ? told.note : null;
  const rest = open.filter(item => item.key !== front.key);
  const faces = [...new Set(rest.flatMap(actorOf))].filter(id => !actorOf(front).includes(id)).slice(0, MORE_FACES);
  const here = decidesHere(front);
  const go = () => {
    if (asking && Date.now() - askedAt.current < ARRIVAL_GUARD_MS) return;
    setAskingId(null);
    if (front.kind === 'confirm') return onOpenInbox();
    const {channelId, channelLabel, messageId, seq} = front.item;
    // 승인은 카드가 실린 글의 id 만 안다(차례는 모른다). 그 글로 가는 데는 id 로 넉넉하다.
    onOpenConversation(channelId, channelLabel, messageId === undefined ? undefined : {messageId, seq});
  };
  const veiled = front.kind === 'approval' && front.item.hidden === true;
  const item = front.kind === 'approval' && !veiled ? front.item : undefined;
  const requester = memberFor(directory, item?.onBehalfOf);
  const request = requester && (requester.id.toLowerCase() === member.id.toLowerCase()
    ? formatMessage('timeline.origin.requesterSelf')
    : formatMessage('timeline.origin.requester', {name: requester.displayName}));
  const {who, question} = front.kind === 'confirm'
    ? {who: `${front.row.projectName} · ${front.row.stageName}`, question: front.row.title}
    : veiled ? {who: '', question: front.item.actor} : {who: front.item.agentCall?.place ?? front.item.actor, question: front.item.agentCall?.question ??
      (front.item.approvalAction ? formatMessage('timeline.requestBundle.ask', {action: front.item.approvalAction}) : front.item.predicate)};
  const content = (
    <>
      <LiftedPressable accessibilityRole="button" onPress={go} style={({pressed}) => [styles.words, stack && styles.wordsStack, pressed && styles.pressed]} testID={`home-waiting-go-${front.key}`}>
        {front.kind === 'approval' && front.item.actorMemberId !== undefined ? (
          <Avatar directory={directory} memberId={front.item.actorMemberId} size={HOME_PANE.cardFace} squareRadius={radius.badge} ground="muted" />
        ) : (
          <View style={styles.tile}><Image source={veiled ? MODERATION_ICONS.flagRow : front.kind === 'confirm' ? HOME_ICONS.layers : HOME_ICONS.bot} style={styles.tileIcon} /></View>
        )}
        <View style={styles.text}>
          {who ? <Text numberOfLines={stack ? undefined : 1} style={styles.who}>{[who, request].filter(Boolean).join(' · ')}</Text> : null}
          {note !== null ? (
            // 결과는 물음의 자리에 선다 — 단추가 걷혀도 카드의 키가 그대로다.
            <View style={styles.receipt} testID={`home-waiting-receipt-${front.key}`}>
              {told?.landed ? <Image source={SHEET_ICONS.check} style={styles.check} testID="home-waiting-check" /> : null}
              <Text numberOfLines={told?.landed ? (stack ? 2 : 1) : undefined} style={styles.receiptText}>{note}</Text>
            </View>
          ) : (
            // 목록 위에 고정할 때만 두 줄까지다. 정하기 직전에는 물음을 자르지 않는다.
            <Text numberOfLines={stack || asked !== null ? undefined : 2} lineBreakStrategyIOS="hangul-word" style={styles.question}>{question}</Text>
          )}
          {item && !note ? (
            <Text style={styles.status} numberOfLines={stack || asking ? undefined : 1}>
              {[formatMessage('inbox.feedOutcome.approval'), item.note ?? item.agentCall?.scope ?? item.detail ?? item.timeLabel].filter(Boolean).join(' · ')}
            </Text>
          ) : null}
        </View>
      </LiftedPressable>
      {note !== null || asked !== null ? null : here ? (
        <PrimaryButton
          size="small"
          label={formatMessage('timeline.approval.approve')}
          accessibilityLabel={formatMessage('inbox.approval.approveSubject', {subject: question})}
          disabled={!online}
          onPress={() => {
            haptics.light();
            glide();
            askedAt.current = Date.now();
            setAskingId(front.key);
            AccessibilityInfo.announceForAccessibility(formatMessage('inbox.approval.phoneConfirmApprove'));
          }}
          testID={`home-waiting-approve-${front.key}`}
        />
      ) : (
        <PrimaryButton size="small" label={formatMessage(item && !item.deadlinePassed ? 'timeline.requestBundle.openDecision' : 'mobile.home.open')} onPress={go} testID={`home-waiting-open-${front.key}`} />
      )}
    </>
  );
  return (
    <View style={[styles.card, !stack && most !== undefined && {maxHeight: most}]} testID="home-waiting">
      <View style={styles.main} testID={`home-waiting-${front.key}`}>
        {stack ? <View style={[styles.line, styles.lineStack]}>{content}</View> : (
          <ScrollView
            ref={words}
            alwaysBounceVertical={false}
            scrollsToTop={false}
            onContentSizeChange={() => {
              // 묻기가 서며 글이 다 펴졌는데 넘치면, 아래에 더 있다고 굴림 막대가 잠깐 선다.
              if (asking) words.current?.flashScrollIndicators();
            }}
            style={styles.scroll}
            contentContainerStyle={styles.line}
            testID="home-waiting-words">
            {content}
          </ScrollView>
        )}
        {note === null && here && !online ? <Sentence style={styles.offline}>{formatMessage(APPROVAL_OFFLINE_KEY)}</Sentence> : null}
        {asked !== null && online ? (
          <DecisionFlightContext.Provider value={flight}>
            <ApprovalDecision
              key={asked.key}
              approvalId={asked.key}
              asked
              subject={question}
              onSettled={(outcome: DecisionOutcome) => settle(asked, outcome)}
              testIDPrefix={`home-approval-${asked.key}`}
            />
          </DecisionFlightContext.Provider>
        ) : null}
      </View>
      {rest.length > 0 ? (
        <LiftedPressable accessibilityRole="button" onPress={onOpenInbox} style={({pressed}) => [styles.more, pressed && styles.pressed]} testID="home-waiting-more">
          {faces.length > 0 ? (
            <View style={styles.faces}>
              {faces.map((id, at) => (
                <View key={id} style={at > 0 && styles.faceNext}>
                  <Avatar directory={directory} memberId={id} size={HOME_PANE.tinyFace} squareRadius={HOME_PANE.tinyCorner} ground="muted" />
                </View>
              ))}
            </View>
          ) : null}
          <Text numberOfLines={1} style={styles.moreWord}>{formatMessage('mobile.home.more', {count: rest.length})}</Text>
          <Image source={SHEET_ICONS.chevron} style={styles.chevron} />
        </LiftedPressable>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {
      marginTop: space.sm, marginHorizontal: space.md, marginBottom: HOME_PANE.cardBottom,
      borderRadius: radius.card, backgroundColor: homeLook(color).lift, boxShadow: color.elevationRest, overflow: 'hidden',
    },
    main: {flexShrink: 1, gap: space.sm, paddingVertical: HOME_PANE.cardPadY, paddingLeft: space.md, paddingRight: HOME_PANE.cardPadRight},
    scroll: {flexGrow: 0, flexShrink: 1},
    line: {flexDirection: 'row', alignItems: 'center', gap: HOME_PANE.cardGap},
    lineStack: {flexWrap: 'wrap', justifyContent: 'flex-end'},
    words: {flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: HOME_PANE.cardGap, borderRadius: radius.badge},
    wordsStack: {flexBasis: '100%'},
    pressed: {backgroundColor: color.surfacePressed},
    tile: {width: HOME_PANE.cardFace, height: HOME_PANE.cardFace, borderRadius: radius.badge, backgroundColor: color.surfaceMuted, alignItems: 'center', justifyContent: 'center'},
    tileIcon: {width: HOME_PANE.icon, height: HOME_PANE.icon, tintColor: color.icon},
    text: {flex: 1, minWidth: 0},
    who: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    status: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    question: {fontSize: font.body, lineHeight: line.heading, fontWeight: '600', color: color.text},
    offline: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    receipt: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    receiptText: {flexShrink: 1, fontSize: font.body, lineHeight: line.heading, fontWeight: '600', color: color.text},
    check: {width: 18, height: 18, tintColor: color.ok},
    more: {
      minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: HOME_PANE.cardMorePadX,
      borderTopWidth: 1, borderColor: homeLook(color).line,
    },
    faces: {flexDirection: 'row'},
    faceNext: {marginLeft: HOME_PANE.tinyOverlap},
    moreWord: {flex: 1, minWidth: 0, fontSize: HOME_PANE.small, lineHeight: line.heading, fontWeight: '500', color: color.textMuted},
    chevron: {width: 16, height: 16, tintColor: color.icon},
  });
