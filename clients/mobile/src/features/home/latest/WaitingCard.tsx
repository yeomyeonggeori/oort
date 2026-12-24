import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import {approvalOpensOnCard, type FeedItem} from '@momo/core/features/inbox/model';
import type {ServerWorkConfirmation} from '@momo/core/features/inbox/serverInbox';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, Image, LayoutAnimation, StyleSheet, Text, useWindowDimensions, View} from 'react-native';

import {PrimaryButton, Sentence, STACK_PILL_SCALE} from '../../../design/atoms';
import {HOME_ICONS, SHEET_ICONS} from '../../../design/icons';
import {LiftedPressable} from '../../../design/LiftedPress';
import {useStyles} from '../../../design/theme';
import {font, line, radius, SAFE_GUTTER, space, TOUCH_TARGET, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {haptics} from '../../../lib/haptics';
import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import {useNow} from '../../../lib/useNow';
import {Avatar} from '../../conversation/Avatar';
import {ApprovalDecision, decisionReceiptCopy} from '../../inbox/ApprovalDecision';
import {useInvalidateApprovals, useNeedsAction} from '../../inbox/useInbox';
import {APPROVAL_OFFLINE_KEY, useOnline} from '../../inbox/useOnline';
import {useWorkConfirmations} from '../../inbox/useWorkConfirmations';
import {WorkConfirmRow} from '../../inbox/WorkConfirmRow';

// =============================================================================
// 「나를 기다리는 일」 (#8126, 확정 시안 phone-ui-b2 03). 인박스의 「결정 대기」와 **같은 읽기 · 같은 결정**이다: 새 길을 만들지 않는다.
//
// - 줄을 누르면 그 대화로 간다. 「승인」은 이 자리에서 한 번 더 묻고 보낸다(#7512) — 결정은 되돌릴 수 없다.
// - 여기서 다 보이지 않는 것은 여기서 정하지 않는다: 카드에서만 정하는 승인(#5462) · 실행할 곳을 고르는 승인 · 기한이 지난 승인은 「보기」다.
// - 업무 확인은 쪽지를 본 뒤 정한다. 「보기」가 인박스의 그 줄을 이 자리에 편다.
// - 정해지면 무엇이 됐는지 잠깐 말하고 줄이 닫힌다.
// =============================================================================

const RECEIPT_MS = 1_200;
const FACES = 3;
const FACE = 30;
const ROW_FACE = 36;

type Item = {key: string; kind: 'approval'; item: FeedItem} | {key: string; kind: 'confirm'; row: ServerWorkConfirmation};

export interface WaitingWork {
  items: readonly Item[];
  refetch: () => Promise<unknown>;
}
export function useWaitingWork(): WaitingWork {
  const approvals = useNeedsAction(isSurfaceProvided('approvals'));
  const confirmations = useWorkConfirmations();
  const items = useMemo<Item[]>(() => [
    ...approvals.items.flatMap(item => (item.kind === 'approval' && item.pending && item.approvalId !== undefined ? [{key: item.approvalId, kind: 'approval' as const, item}] : [])),
    ...confirmations.rows.map(row => ({key: row.stepId, kind: 'confirm' as const, row})),
  ], [approvals.items, confirmations.rows]);
  const again = useRef([approvals.refetch, confirmations.refetch]);
  again.current = [approvals.refetch, confirmations.refetch];
  return {items, refetch: useCallback(() => Promise.all(again.current.map(read => read())), [])};
}

export function WaitingCard({work, directory, onOpenConversation}: {
  work: WaitingWork;
  directory: Directory;
  onOpenConversation: (channelId: string, title: string, at?: {messageId: string; seq: number}) => void;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotionRef();
  const online = useOnline();
  const nowMs = useNow();
  // 큰 글자에서는 단추가 글 아래 제 줄로 내려간다 — 무엇을 승인하는지가 잘리면 안 된다.
  const stack = useWindowDimensions().fontScale >= STACK_PILL_SCALE;
  const [open, setOpen] = useState(false);
  /** 이 자리에서 결정을 편 줄. */
  const [deciding, setDeciding] = useState<string | null>(null);
  // 정해진 줄은 원장에서 바로 빠진다. 무엇이 됐는지 말하는 동안은 이 자리가 붙들고 있는다.
  const [told, setTold] = useState<{item: Item; note: string}[]>([]);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => {
    for (const timer of timers.current) clearTimeout(timer);
  }, []);
  const glide = useCallback(() => {
    if (!reduceMotion.current) LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
  }, [reduceMotion]);
  const invalidateApprovals = useInvalidateApprovals();
  const {refetch} = work;
  const tell = useCallback((item: Item, note: string) => {
    setTold(known => [...known.filter(entry => entry.item.key !== item.key), {item, note}]);
    setDeciding(null);
    AccessibilityInfo.announceForAccessibility(note);
    if (item.kind === 'approval') invalidateApprovals();
    else void refetch();
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      glide();
      setTold(known => known.filter(entry => entry.item.key !== item.key));
    }, RECEIPT_MS);
    timers.current.add(timer);
  }, [glide, invalidateApprovals, refetch]);

  const notes = new Map(told.map(entry => [entry.item.key, entry.note]));
  const shown = [...work.items, ...told.map(entry => entry.item).filter(item => !work.items.some(known => known.key === item.key))];
  if (shown.length === 0) return null;
  const left = work.items.filter(item => !notes.has(item.key)).length;
  const faces = [...new Set(shown.flatMap(item => (item.kind === 'approval' && item.item.actorMemberId !== undefined ? [item.item.actorMemberId] : [])))].slice(0, FACES);
  return (
    <View style={styles.card} testID="home-waiting">
      <LiftedPressable
        accessibilityRole="button"
        accessibilityState={{expanded: open}}
        accessibilityLabel={formatMessage('mobile.home.waiting', {count: left})}
        onPress={() => {
          haptics.light();
          glide();
          setOpen(!open);
          setDeciding(null);
        }}
        style={({pressed}) => [styles.head, pressed && styles.pressed]}
        testID="home-waiting-toggle">
        {faces.length > 0 ? (
          <View style={styles.faces}>
            {faces.map((id, at) => (
              <View key={id} style={[styles.face, at > 0 && styles.faceNext]}>
                <Avatar directory={directory} memberId={id} size={FACE} squareRadius={radius.badge} ground="muted" />
              </View>
            ))}
          </View>
        ) : null}
        <Text lineBreakStrategyIOS="hangul-word" style={styles.title}>{formatMessage('mobile.home.waiting', {count: left})}</Text>
        <Image source={HOME_ICONS.down} style={[styles.chevron, open && styles.chevronOpen]} />
      </LiftedPressable>
      {open ? shown.map(entry => {
        const note = notes.get(entry.key);
        const receipt = note === undefined ? null : (
          <View style={styles.receipt} testID={`home-waiting-receipt-${entry.key}`}>
            <Image source={SHEET_ICONS.check} style={styles.check} />
            <Sentence style={styles.receiptText}>{note}</Sentence>
          </View>
        );
        if (entry.kind === 'confirm') {
          if (deciding === entry.key && note === undefined) {
            return (
              <View key={entry.key} style={[styles.item, styles.itemOpen]}>
                <WorkConfirmRow row={entry.row} nowMs={nowMs} online={online} onSettled={text => tell(entry, text)} />
              </View>
            );
          }
          return (
            <View key={entry.key} style={styles.item} testID={`home-waiting-${entry.key}`}>
              <View style={[styles.line, stack && styles.lineStack]}>
                <View style={styles.tile}><Image source={HOME_ICONS.layers} style={styles.tileIcon} /></View>
                <View style={[styles.words, stack && styles.wordsStack]}>
                  <Text numberOfLines={stack ? undefined : 2} lineBreakStrategyIOS="hangul-word" style={styles.name}>{entry.row.title}</Text>
                  <Text numberOfLines={stack ? undefined : 1} style={styles.detail}>{`${entry.row.projectName} · ${entry.row.stageName}`}</Text>
                </View>
                {receipt ?? <PrimaryButton size="small" label={formatMessage('mobile.home.open')} onPress={() => { glide(); setDeciding(entry.key); }} testID={`home-waiting-open-${entry.key}`} />}
              </View>
            </View>
          );
        }
        const {item} = entry;
        const elsewhere = approvalOpensOnCard(item) || item.execution != null || item.deadlinePassed === true;
        const go = () => onOpenConversation(item.channelId, item.channelLabel, item.messageId !== undefined && item.seq !== undefined ? {messageId: item.messageId, seq: item.seq} : undefined);
        const asking = deciding === entry.key && note === undefined;
        return (
          <View key={entry.key} style={styles.item} testID={`home-waiting-${entry.key}`}>
            <View style={[styles.line, stack && styles.lineStack]}>
              {item.actorMemberId !== undefined ? <Avatar directory={directory} memberId={item.actorMemberId} size={ROW_FACE} squareRadius={radius.badge} ground="muted" /> : <View style={styles.tile}><Image source={HOME_ICONS.bot} style={styles.tileIcon} /></View>}
              <LiftedPressable accessibilityRole="button" onPress={go} style={({pressed}) => [styles.words, stack && styles.wordsStack, pressed && styles.pressed]} testID={`home-waiting-go-${entry.key}`}>
                <Text numberOfLines={stack ? undefined : 2} lineBreakStrategyIOS="hangul-word" style={styles.name}>{item.predicate}</Text>
                <Text numberOfLines={stack ? undefined : 1} style={styles.detail}>{[item.actor, item.channelLabel].filter(Boolean).join(' · ')}</Text>
              </LiftedPressable>
              {receipt ?? (asking ? null : (
                <PrimaryButton
                  size="small"
                  label={formatMessage(elsewhere ? 'mobile.home.open' : 'timeline.approval.approve')}
                  accessibilityLabel={elsewhere ? undefined : formatMessage('inbox.approval.approveSubject', {subject: item.predicate})}
                  onPress={() => {
                    if (elsewhere) return go();
                    glide();
                    setDeciding(entry.key);
                  }}
                  testID={`home-waiting-approve-${entry.key}`}
                />
              ))}
            </View>
            {!asking ? null : online ? (
              <View style={styles.decision}>
                <ApprovalDecision
                  approvalId={entry.key}
                  lead={null}
                  shape="pill"
                  confirmBeforeCommit
                  initialConfirm="approve"
                  subject={item.predicate}
                  onConfirmCancel={() => {
                    glide();
                    setDeciding(null);
                  }}
                  onSettled={(outcome: DecisionOutcome) => tell(entry, decisionReceiptCopy(outcome, formatMessage))}
                  testIDPrefix={`home-approval-${entry.key}`}
                />
              </View>
            ) : (
              <Sentence style={[styles.detail, styles.decision]}>{formatMessage(APPROVAL_OFFLINE_KEY)}</Sentence>
            )}
          </View>
        );
      }) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {marginHorizontal: SAFE_GUTTER, marginBottom: space.sm, borderRadius: radius.card, backgroundColor: color.surface, boxShadow: color.elevationRest, overflow: 'hidden'},
    head: {minHeight: TOUCH_TARGET + space.md, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.md},
    pressed: {backgroundColor: color.surfacePressed},
    faces: {flexDirection: 'row'},
    face: {borderWidth: 2, borderColor: color.surface, borderRadius: radius.pill, backgroundColor: color.surface},
    faceNext: {marginLeft: -space.md},
    title: {flex: 1, paddingVertical: space.sm, fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    chevron: {width: 20, height: 20, tintColor: color.icon},
    chevronOpen: {transform: [{rotate: '180deg'}]},
    item: {borderTopWidth: StyleSheet.hairlineWidth, borderColor: color.border},
    itemOpen: {paddingHorizontal: space.md},
    line: {minHeight: TOUCH_TARGET + space.xl, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: space.sm, paddingHorizontal: space.md},
    lineStack: {flexWrap: 'wrap', justifyContent: 'flex-end'},
    wordsStack: {flexBasis: '70%'},
    tile: {width: ROW_FACE, height: ROW_FACE, borderRadius: radius.badge, backgroundColor: color.surfaceMuted, alignItems: 'center', justifyContent: 'center'},
    tileIcon: {width: 18, height: 18, tintColor: color.icon},
    words: {flex: 1, minWidth: 0, minHeight: TOUCH_TARGET, justifyContent: 'center', borderRadius: radius.badge},
    name: {fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    detail: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    decision: {paddingHorizontal: space.md, paddingBottom: space.md},
    receipt: {flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: space.xs},
    receiptText: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    check: {width: 18, height: 18, tintColor: color.ok},
  });
