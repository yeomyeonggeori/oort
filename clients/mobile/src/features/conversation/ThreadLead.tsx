import {canReactToMessage} from '@momo/core/features/timeline/model';
import {dayDividerSegments, dividerText} from '@momo/core/features/timeline/divider';
import {memberNameParts, missingMemberLabelKey, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type Message} from '@momo/core/lib/api';
import React, {useEffect, useRef, useState, type MutableRefObject} from 'react';
import {Image, Keyboard, Pressable, StyleSheet, Text, View} from 'react-native';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {usePalette, useStyles} from '../../design/theme';
import {ds2Radius, font, line, slopTo, space, type Palette} from '../../design/tokens';
import {useLocaleService} from '../../i18n/useLocaleService';
import {Avatar} from './Avatar';
import {withFaceOrigin} from '../directory/faceOrigin';
import {keyboardPaneLift} from './ConversationLayout';
import {ReactionPickerSheet, timeLabel} from './MessageActionSheet';
import type {MessageRowActions} from './MessageRow';
import {LeadReactContext, ThreadLeadContext} from './rowContexts';
import {useRoomDoor} from './roomDoor';
import {ROW_FACE} from './rowFace';
import type {HiddenRun} from '@momo/core/features/moderation/hiddenRuns';
import {HiddenNameMark} from '../moderation/HiddenRow';

// =============================================================================
// 스레드 화면 맨 위의 원글 (#8126, 확정 시안 phone-ui-a #thread — owner 2026-12-23).
//
// 원글은 답글과 같은 작은 말풍선이 아니다: 누가 언제 쓴 글인지가 먼저 서고 글이 말풍선 없이 크게, 칸 전체를 쓴다. 그 아래가 답글이다.
//
// **글을 그리는 것은 여전히 `MessageRow` 다.** 카드 · 첨부 · 링크 카드 · 반응 · 꾹 누르기 · 낭독이 한 벌로 남는다. 줄은 `ThreadLeadContext` 를
// 읽어 「줄 보기」 모양으로 서고, 얼굴과 이름만 이 그릇이 맡는다(눈의 것이라 낭독에서는 숨는다 — 줄이 이미 누가 언제를 말한다).
// =============================================================================

export function ThreadLead({message, hidden, directory, nowMs, replyCount, hasChips, actions, children}: {
  message: Message;
  /** 가린 원글(ADR-0241 D5). 가려져 있으면 얼굴 · 이름 · 때 · 반응 더하기가 없고, 펼치면 이름 옆에 작은 표시가 선다. */
  hidden?: HiddenRun;
  directory: Directory;
  nowMs: number;
  replyCount: number;
  /** 이미 달린 반응이 있는가. 있으면 「반응 더하기」가 그 줄 끝에 선다. */
  hasChips: boolean;
  actions: MessageRowActions | undefined;
  /** 원글의 `MessageRow`. */
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const {formatMessage} = useLocaleService();
  const [picking, setPicking] = useState(false);
  const name = memberNameParts(directory, message.authorMemberId, formatMessage(missingMemberLabelKey(directory))).name;
  const day = dividerText(dayDividerSegments(formatMessage, message.createdAtMs, nowMs));
  const openProfile = actions?.onOpenProfile;
  const face = <Avatar directory={directory} memberId={message.authorMemberId} size={LEAD.face} ground="muted" />;
  const veiled = hidden?.open === false;
  const {locked} = useRoomDoor();
  const react = !veiled && !locked && actions !== undefined && canReactToMessage(message) ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={formatMessage('chat.actionSheet.allEmoji')}
      onPress={() => setPicking(true)}
      hitSlop={slopTo(LEAD.react)}
      style={({pressed}) => [styles.react, pressed && styles.reactPressed]}
      testID="thread-lead-react">
      <Image source={CONV_ICONS.smilePlus} style={[styles.reactIcon, {tintColor: palette.textMuted}]} />
    </Pressable>
  ) : null;
  return (
    <View style={styles.lead} testID="thread-lead">
      {veiled ? null : <View style={[styles.inset, styles.who]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {openProfile ? (
          <Pressable onPress={event => withFaceOrigin(event, from => openProfile(message.authorMemberId, from))} hitSlop={slopTo(LEAD.face)} testID="thread-lead-face">{face}</Pressable>
        ) : face}
        <View style={styles.names}>
          <View style={styles.nameLine}>
            <Text style={styles.name} numberOfLines={1}>{name}</Text>
            {hidden ? <HiddenNameMark mark={hidden.mark} /> : null}
          </View>
          <Text style={styles.when} testID="thread-lead-when">{[day, timeLabel(message.createdAtMs)].join(' ')}</Text>
        </View>
      </View>}
      <LeadReactContext.Provider value={hasChips ? react : null}>
        <ThreadLeadContext.Provider value>{children}</ThreadLeadContext.Provider>
      </LeadReactContext.Provider>
      {react !== null && !hasChips ? <View style={[styles.inset, styles.reactAlone]}>{react}</View> : null}
      <View style={[styles.inset, styles.bar]}>
        <Text accessibilityRole="header" style={styles.barText} testID="thread-lead-count">
          {replyCount > 0 ? formatMessage('timeline.thread.replyCount', {count: replyCount}) : formatMessage('chat.thread.replies')}
        </Text>
      </View>
      {picking && actions ? (
        <ReactionPickerSheet
          onClose={() => setPicking(false)}
          // 거절은 원글의 줄이 말할 자리가 없다 — 반응은 낙관적이고, 되돌아간 칩이 곧 답이다.
          onToggleReaction={emoji => void actions.onToggleReaction(message, emoji).catch(() => undefined)}
        />
      ) : null}
    </View>
  );
}

type LeadItem = {kind: string; startsGroup?: boolean; message?: Message};

/** 원글을 앞세운 목록: 원글 위의 날짜 줄은 원글이 스스로 말하고, 첫 답글은 원글과 같은 분에 쓴 글이어도 제 얼굴 · 이름으로 시작한다. */
export function leadFirst<T extends LeadItem>(items: readonly T[], rootId: string): T[] {
  const at = items.findIndex(item => item.kind === 'message' && item.message !== undefined && uuidEq(item.message.id, rootId));
  if (at < 0) return [...items];
  return items.flatMap((item, index) => {
    if (index < at && item.kind === 'day') return [];
    if (index === at + 1 && item.startsGroup === false) return [{...item, startsGroup: true}];
    return [item];
  });
}

/**
 * 짧은 스레드에서 자판이 올라와도 원글이 위에 남게 목록의 위쪽을 내리는 만큼(pt).
 *
 * 대화 칸은 자판이 오르면 통째로 올라가고 위가 잘린다(`ConversationLayout`). 대화는 아래로 붙어 있어 괜찮지만 스레드의 원글은 위에 있어 그대로
 * 두면 화면 밖으로 간다. 그래서 목록이 한 화면 안이면 잘리는 만큼 목록의 위쪽을 내린다 — 자판과 같은 움직임으로. 한 화면보다 긴 스레드는 아래
 * 답글을 보며 쓰는 것이라 예전 그대로다. 자판이 떠 있는 동안에는 답글이 늘어도 처음 정한 대로다.
 */
export function useLeadRoom(
  enabled: boolean,
  bottomInset: number,
  geometry: MutableRefObject<{contentHeight: number; viewportHeight: number}>,
  /** 자판이 다 올라왔다 — 줄어든 칸에서 끝을 보고 있었으면 다시 끝으로. */
  onRaised: () => void,
): number {
  const [room, setRoom] = useState(0);
  const raised = useRef(onRaised);
  raised.current = onRaised;
  const now = useRef(0);
  useEffect(() => {
    if (!enabled) return undefined;
    const set = (next: number) => {
      now.current = next;
      setRoom(next);
    };
    const shows = Keyboard.addListener('keyboardWillShow', event => {
      const {contentHeight, viewportHeight} = geometry.current;
      if (now.current === 0 && contentHeight > viewportHeight) return;
      const next = keyboardPaneLift(event.endCoordinates.height, bottomInset);
      if (next === now.current) return;
      Keyboard.scheduleLayoutAnimation(event);
      set(next);
    });
    const shown = Keyboard.addListener('keyboardDidShow', () => {
      if (now.current > 0) raised.current();
    });
    const hides = Keyboard.addListener('keyboardWillHide', event => {
      if (now.current === 0) return;
      Keyboard.scheduleLayoutAnimation(event);
      set(0);
    });
    return () => {
      shows.remove();
      shown.remove();
      hides.remove();
    };
  }, [enabled, bottomInset, geometry]);
  return room;
}

const LEAD = {
  face: 42,
  react: 34,
  bar: 46,
} as const;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    lead: {paddingTop: space.sm},
    inset: {paddingHorizontal: ROW_FACE.outer + ROW_FACE.inner},
    who: {flexDirection: 'row', alignItems: 'center', gap: space.md, paddingBottom: space.sm},
    names: {flex: 1},
    nameLine: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    name: {flexShrink: 1, fontSize: font.body, lineHeight: line.heading, fontWeight: '700', color: color.text},
    when: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, fontVariant: ['tabular-nums']},
    reactAlone: {paddingTop: space.sm},
    react: {
      alignSelf: 'flex-start',
      height: LEAD.react,
      paddingHorizontal: space.md,
      justifyContent: 'center',
      borderRadius: ds2Radius.pill,
      backgroundColor: color.surfaceMuted,
    },
    reactPressed: {backgroundColor: color.surfacePressed},
    reactIcon: {width: CONV_ICON_SIZE.smilePlus, height: CONV_ICON_SIZE.smilePlus},
    bar: {
      minHeight: LEAD.bar,
      justifyContent: 'center',
      marginTop: space.md,
      marginBottom: space.sm,
      paddingVertical: space.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
    },
    barText: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.textMuted},
  });
