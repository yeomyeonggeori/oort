import {ReactionPicker} from '../expressions/ReactionPicker';
import type {Channel, Message} from '@momo/core/lib/api';
import {attachmentPreviewLine} from '@momo/core/features/attachments/model';
import {makeRequestLine} from '@momo/core/features/expressions/makeRequestLine';
import type {MessageActionAvailability} from '@momo/core/features/timeline/model';
import type {MentionRenotifyMenuItemState} from '@momo/core/features/timeline/mentionRenotify';
import {QUOTE_ACTION_KEY} from '@momo/core/features/timeline/quote';
import {editedMark} from '@momo/core/features/timeline/editedLabel';
import {pinActionLabelKey} from '@momo/core/features/timeline/pins';
import {COPY_MESSAGE_ACTION_KEY} from '@momo/core/features/timeline/copyLabels';
import {
  QUICK_REACTIONS,
  type ReactionChip,
} from '@momo/core/features/timeline/reactions';
import React, {useCallback, useState} from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import {REACTION_GLYPH_MAX_SCALE, Sentence} from '../../design/atoms';
import {PageSheet, SheetCrossfade, usePageSheetAction, usePageSheetHandoff} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {
  CONFIRM_ARM_MS,
  ConfirmStep,
  GroupCard,
  ListRow,
  RowStatusIcon,
  SheetScroll,
} from '../../design/sheetParts';
import {
  font,
  line,
  PRESSED_OPACITY,
  radius,
  SHEET,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {useLocaleService} from '../../i18n/useLocaleService';
import { CONV_ICONS, CONV_ICON_SIZE } from '../../design/icons';
import { emojiFrequency } from '../emoji/preferences';
import {useEmojiTriggerFocus} from '../emoji/useEmojiTriggerFocus';
import {useMakeLanding} from './makeLanding';

/** hh:mm, 24-hour, local. The row's own clock is never used for ordering. */
export function timeLabel(atMs: number): string {
  const d = new Date(atMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

// =============================================================================
// 메시지 액션 시트 — 폰에서 hover 를 대신하는 것.
//
// 웹은 이 문제를 두 갈래로 풀었다: hover 가 있는 기기에는 행 옆의 액션 열, 없는 기기에는 길게
// 누르기 + 바텀 시트. 그 갈림은 **화면 폭이 아니라 포인터 종류**를 축으로 삼는다(B11 R2 M2).
// React Native 에서 그 축은 한쪽으로 접혀 있다 — 폰은 언제나 터치다. 그래서 여기에는 시트만
// 있고 액션 열은 **이식하지 않는다**.
//
// ## 웹에서 그대로 가져온 결론
//
// - **행당 탭 스톱 1개 이하**(R2 H1). 행 쪽의 대응은 `MessageRow` 가 접근성 요소 하나로 묶는 것.
// - **문구는 웹의 것**. 「고치기」·「지우기」이지 「수정」·「삭제」가 아니고, 삭제 확인은 **반응까지
//   함께 지워진다는 사실**을 누르기 전에 말한다. 서버에 undo 가 없어 되돌리기가 아니라 확인이다.
// - **44px**(R2 H3). 이 파일의 모든 누를 것은 `TOUCH_TARGET` 을 깔고 앉는다.
//
// ## 그릇과 머리 (#4318)
//
// 그릇은 `PageSheet`(내용 맞춤 단)이고 닫는 길이 셋이다: 머리의 **원형 X**, 스크림, 끌어내리기.
// 옛 「닫기」 줄은 없다 — X 가 머리에 고정돼 있어 큰 글씨로 내용이 길어져도(AX5 ≈850pt, SE 667pt)
// 스크롤에 밀려나지 않는다(design-review M-7 이 걱정한 「닫을 수 없는 시트」가 구조로 닫힌다).
// 내용은 화면의 85% 안에서 스크롤한다.
//
// ## 반응을 누르면 시트가 닫힌다
//
// 반응은 한 번에 하나를 고르는 행동이고, 고른 뒤에도 시트가 남아 있으면 방금 누른 것이 반영됐는지
// 보려고 또 닫아야 한다. 닫으면 그 자리에서 칩이 늘어나는 것이 바로 보인다(되돌림은 `MessageRow`
// 가 그 행에 이유와 함께 그린다. 토스트가 아니다).
//
// ## 행동은 시트가 **미끄러져 내린 뒤에** 불린다 (#4318)
//
// 답글·인용·복사·고정·고치기·반응은 부모(`MessageRow`)가 행동 안에서 곧바로 `setSheetOpen(false)`
// 하는 「고르면 곧 닫히는」 행동이다. 그대로 두면 시트가 언마운트되며 스냅으로 사라진다(옛 fade Modal 은
// 언마운트에도 부드럽게 나갔다). `MessageRow` 는 이 PR 의 손이 아니므로 시트 안에서 푼다: 누름을
// X·스크림·끌기와 같은 닫는 길(`usePageSheetAction`)로 보내 슬라이드가 끝난 뒤 행동을 **한 번** 부른다
// (동작 줄이기면 바로). 반응이 칩으로 보이는 데 슬라이드 한 번(260ms)이 더 걸린다 - 고른 것이 시트와
// 함께 사라지고 그 자리에서 칩이 늘어난다.
//
// 「고치기」는 닫는 길이되 **한 걸음 더 기다린다** (#5417): 행동이 곧바로 다른 `Modal`(편집 시트)을 띄우므로, 슬라이드가 끝난 뒤에도 iOS 가 이 시트의 Modal 을
// 다 내렸다고 알릴 때까지(`usePageSheetHandoff`) `onClose` 와 `onEdit` 을 부르지 않는다. 한 화면 갱신에 시트 언마운트와 편집 시트 마운트가 겹치면 iOS 가
// 편집 시트의 제시를 거절해 영영 안 떴다(검증 6a High). 그 밖의 행(답글·인용·복사·고정·반응)은 다른 Modal 을 띄우지 않으므로 그대로 `closesSheet` 다.
//
// 닫는 길로 보내지 **않는** 둘: 「지우기」 행은 시트 안에서 확인 단계로 넘어갈 뿐이고, 확인의 「지우기」
// 는 왕복이 도는 동안 시트가 「지우는 중…」을 말해야 한다(성공 뒤에야 부모가 닫는다). 이 닫힘은 부모의
// `.then(() => setSheetOpen(false))` 라 지금도 스냅이다 - PR 「발견」 참조.
//
// 「+」 는 같은 PageSheet 를 큰 단의 반응 고르개로 바꾼다(#4322 → #5504: 이모티콘 · 이모지 · GIF 세 탭, 처음은 이모지).
// 시트를 겹치지 않고, X 는 빠른 행동 목록으로 돌아온다. 고르면 기존 닫는 길 뒤에 반응을 쓴다.
// =============================================================================

export interface SignalSheetActions {
  canPause: boolean;
  canTakeOver: boolean;
  canRevertDecision: boolean;
  earlierSignalMessageId: string | null;
  onPause?: () => void;
  onTakeOver?: () => void;
  onRevertDecision?: () => void;
  onJumpToEarlierSignal?: (messageId: string) => void;
}

interface MessageActionSheetProps {
  message: Message;
  chips: ReactionChip[];
  availability: MessageActionAvailability;
  /** 이슈 #1112 — 지금 고정돼 있는가. 항목의 낱말이 이 값으로 뒤집힌다. */
  pinned?: boolean;
  /** 이미 해석된 작성자 이름. 행이 쓰던 것과 같은 답을 쓴다. */
  authorLabel: string;
  /** 행이 쓰는 시계(「오늘」의 기준). 시트 머리의 고친 시각 문장과 행 꼬리의 「수정됨」이 같은 시계로 말하게 한다(#5326). 없으면 지금이다. */
  nowMs?: number;
  deletePending?: boolean;
  /**
   * Capture seam (`measure/surfaces.tsx`), inert in the app.
   *
   * The delete confirmation is reached by a press, and the simulator cannot be
   * pressed by a script (spike #837: RN's elements are absent from the
   * accessibility tree and coordinate clicks land nowhere). Without this the one
   * destructive confirmation in the app would be the one screen nobody reviews.
   * Same reasoning as `Timeline`'s `anchorSeq`/`anchorRef`.
   */
  startInDeleteConfirm?: boolean;
  onClose: () => void;
  onToggleReaction: (emoji: string) => void;
  onReply: () => void;
  /**
   * 인용하기 (ADR-0148). 낱말은 코어의 `QUOTE_ACTION_KEY` 이다 — 웹과 폰이 같은 말을 해야 한다.
   * 항목이 서는 조건은 `availability.quote`(코어의 `canQuoteMessage`)와 이 핸들러 **둘 다**다.
   */
  onQuote?: () => void;
  /**
   * 메시지 복사 (BL-2). 복사되는 것은 **저자가 친 원문**이다 — 화면에 그려진 모양이 아니라
   * 마크다운 소스. 사람이 꺼내려는 것은 명령어·해시·경로이고, 붙여 넣을 곳은 대개 터미널이다.
   */
  onCopy?: () => void;
  /**
   * 고정하기 / 고정 해제하기 (이슈 #1112). 낱말은 코어의 `pinActionLabel` 이고, 방향은 한 콜백이
   * 진다. 고정은 **채널의 사실**이라 작성자 관문이 없다.
   */
  onPin?: () => void;
  /** A2 #7509 (시안 R1-c/d): 내 글의 「다시 알리기」 항목 상태와 핸들러. */
  renotify?: MentionRenotifyMenuItemState | null;
  onRenotify?: () => void;
  /** 「고치기」. 시트가 미끄러져 내리고 iOS 가 그 Modal 을 **다 내린 뒤에** `onClose` 다음으로 불린다(#5417) - 편집 시트처럼 다른 Modal 을 곧바로 세워도 된다. */
  onEdit: () => void;
  onDelete: () => void;
  /** 신호 글 전용 길게 누르기 조작 + 웹/맥 원문 안내 1줄 (ADR-0235 D3 · D5, #7468). */
  signalSheetActions?: SignalSheetActions;
}

export function MessageActionSheet(
  sheet: MessageActionSheetProps,
): React.JSX.Element {
  const locale = useLocaleService();
  const [pickerOpen, setPickerOpen] = useState(false);
  return (
    <PageSheet
      height={pickerOpen ? 'large' : 'fit'}
      onClose={sheet.onClose}
      onNavigateBack={pickerOpen ? () => setPickerOpen(false) : undefined}
      accessibilityLabel={pickerOpen ? locale.formatMessage('emoji.picker.title') : locale.formatMessage('chat.actionSheet.title')}
      scrimLabel={locale.formatMessage('chat.actionSheet.dismiss')}
      scrimTestID="sheet-backdrop"
      testID="message-action-sheet"
    >
      <SheetBody
        {...sheet}
        pickerOpen={pickerOpen}
        setPickerOpen={setPickerOpen}
      />
    </PageSheet>
  );
}

function SheetBody({
  message,
  chips,
  availability,
  pinned,
  authorLabel,
  nowMs,
  deletePending,
  startInDeleteConfirm = false,
  pickerOpen,
  setPickerOpen,
  onToggleReaction,
  onReply,
  onQuote,
  onCopy,
  onPin,
  renotify,
  onRenotify,
  onEdit,
  onDelete,
  signalSheetActions,
}: MessageActionSheetProps & {
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const locale = useLocaleService();
  const afterClose = usePageSheetAction();
  const afterDismissed = usePageSheetHandoff();
  // 「AI와 만들기」 요청을 보낸 뒤 그 DM 으로 가는 길(#4962) — 대화 화면이 컨텍스트로 준다. 없으면 시트는 「확인」으로 끝난다.
  const openMadeConversation = useMakeLanding();
  const emojiTrigger = useEmojiTriggerFocus(pickerOpen);
  const [confirmingDelete, setConfirmingDelete] =
    useState(startInDeleteConfirm);

  const isMine = useCallback(
    (emoji: string) => chips.some(chip => chip.emoji === emoji && chip.mine),
    [chips],
  );

  const edited = editedMark(locale, message, nowMs ?? Date.now());

  // 글 없이 사진·파일만 보낸 메시지는 「내용 없는 메시지」가 아니라 개수로 말한다 (#4294).
  const preview =
    (makeRequestLine(locale.formatMessage, message) ?? message.body ?? '').trim() ||
    (attachmentPreviewLine(
      (key, values) => locale.formatMessage(key, values as never),
      message.attachments,
    ) ?? '');

  // 두 항목이 나란히 선다. 같은 「답」이지만 가는 곳이 다르다: 「답글 달기」는 그 메시지의 **스레드**에 단다 —
  // 같은 화면의 입력칸이 답글 머리말과 함께 열리고(#4869, 오른쪽→왼쪽 밀기와 같은 길 — VoiceOver 가 이 항목으로 간다),
  // 그 길이 닫힌 행은 스레드 화면이 열린다. 「인용하기」는 본류에 남아서 저 줄을 가리킨다(ADR-0148). 낱말을 이 파일이
  // 고르지 않는 것이 그 구별을 지키는 방법이다. 순서는 **고치기(내 메시지만) 맨 위**, 그다음 「읽어서 가져가는 것」이고
  // 파괴적인 쪽이 아래(따로 선 카드)로 간다(#5326: 예전에는 고치기가 고정 다음 맨 아래 줄이었다). 고정은 복사 다음이다 — 채널을
  // 바꾸지 메시지를 바꾸지 않는다. 복사는 **묘비에도 있다**(지워진 메시지는 애초에 이 시트로 오지 않는다).
  const rows: React.ReactNode[] = [
    // 고치기는 **맨 위 줄**이다(#5326, owner 2026-11-05: 고치기를 찾지 못했다). 내 메시지에서만 서고(`availability.edit` = 작성자 본인의
    // 살아 있는 글), 남의 메시지의 시트는 답글 달기가 첫 줄이다. 웹 호버 막대의 연필과 같은 낱말이다.
    availability.edit ? (
      // `closesSheet` 가 아니다: 편집 시트는 **다른 Modal** 이라 이 시트의 Modal 이 iOS 에서 다 내려간 뒤에 세워야 한다(#5417, 위 「고치기는 한 걸음 더」).
      <ListRow
        key="edit"
        title={locale.formatMessage('chat.actionSheet.edit')}
        onPress={() => afterDismissed(onEdit)}
        testID="sheet-edit"
      />
    ) : null,
    availability.reply ? (
      <ListRow
        key="reply"
        title={locale.formatMessage('chat.actionSheet.reply')}
        onPress={onReply}
        closesSheet
        testID="sheet-reply"
      />
    ) : null,
    availability.quote && onQuote ? (
      <ListRow
        key="quote"
        title={locale.formatMessage(QUOTE_ACTION_KEY)}
        onPress={onQuote}
        closesSheet
        testID="sheet-quote"
      />
    ) : null,
    onCopy ? (
      // 동사형. 낱말은 코어의 `COPY_MESSAGE_ACTION_KEY` — 웹 메뉴와 이 시트가 같은 말을 쓴다.
      <ListRow
        key="copy"
        title={locale.formatMessage(COPY_MESSAGE_ACTION_KEY)}
        onPress={onCopy}
        closesSheet
        testID="sheet-copy"
      />
    ) : null,
    availability.pin && onPin ? (
      <ListRow
        key="pin"
        title={locale.formatMessage(pinActionLabelKey(pinned === true))}
        onPress={onPin}
        closesSheet
        testID="sheet-pin"
      />
    ) : null,
    renotify ? (
      <ListRow
        key="renotify"
        title={renotify.title}
        detail={renotify.detail}
        detailTone={renotify.warnDetail ? 'warn' : 'default'}
        disabled={renotify.disabled}
        closesSheet={!renotify.disabled}
        onPress={renotify.disabled ? () => undefined : onRenotify}
        trailing={<RowStatusIcon name="bell" />}
        testID="sheet-renotify"
      />
    ) : null,
  ].filter(Boolean);

  // 「+」: 같은 시트가 큰 단의 반응 고르개로 바뀐다. 표준 그림 문자·팀 이모지·이모티콘·GIF 어느 것을 골라도 반응 하나로 달린다(큰 그림 메시지는 보내지 않는다, #5504).
  // `SheetCrossfade` 가 단이 바뀔 때 나가는 쪽을 옅어지게 하고 들어오는 쪽을 서서히(180ms) 보인다(#6151).
  return (
    <SheetCrossfade viewKey={pickerOpen ? 'picker' : 'actions'}>
      {pickerOpen ? (
        <ReactionPicker
          onClose={() => setPickerOpen(false)}
          onReact={reaction => afterClose(() => onToggleReaction(reaction))}
          // 「＋」→ AI와 만들기는 **안쪽 시트**(가져오기·만들기 문)에서 열린다. 그 시트는 제 몸을 내린 뒤 이 길을 부르므로, 바깥의 이 메시지 액션 시트도 여기서 내린 뒤에 대화로 간다 -
          // Modal 위에 Modal 을 쌓은 채 화면이 바뀌지 않게(`makeLanding.ts` 머리말).
          onOpenConversation={
            openMadeConversation
              ? (channel: Channel) => afterClose(() => openMadeConversation(channel))
              : undefined
          }
        />
      ) : (
        <>
          <SheetHeader
            title={locale.formatMessage('chat.actionSheet.title')}
            closeLabel={locale.formatMessage('chat.actionSheet.dismiss')}
            closeTestID="sheet-close"
          />
          <SheetScroll testID="sheet-scroll">
            <GroupCard>
              <View style={styles.preview}>
                {/* 이 메시지의 시각 (#3386). 연속 행은 왼쪽 시각 칸을 접었다 — 5분 묶음 안 개별 발화의
                    시각은 길게 눌러 여는 이 머리에서 본다. */}
                <View style={styles.previewWho}>
                  <Text style={styles.previewAuthor} numberOfLines={1}>
                    {authorLabel}
                  </Text>
                  <Text style={styles.previewTime} testID="sheet-time">
                    {timeLabel(message.createdAtMs)}
                  </Text>
                </View>
                {/* 고친 메시지의 고친 시각 (#5326). 시트 머리가 이 메시지의 시각을 말하는 자리(연속 행이 접은 시각처럼)이고, 행 꼬리의 「수정됨」을
                    누르는 길과 같은 문장이다(`editedMark`, 웹 툴팁과 같은 코어 함수). 시각을 모르는 줄은 말할 것이 없어 줄이 없다. */}
                {edited?.hasTime ? (
                  <Text style={styles.previewEdited} testID="sheet-edited-at">
                    {edited.full}
                  </Text>
                ) : null}
                <Sentence
                  style={styles.previewBody}
                  numberOfLines={2}
                  testID="sheet-preview-body"
                >
                  {preview === '' ? locale.formatMessage('chat.actionSheet.empty') : preview}
                </Sentence>
              </View>
            </GroupCard>

            {confirmingDelete ? (
              <ConfirmStep
                testID="delete-confirm"
                confirmArmMs={CONFIRM_ARM_MS}
                headline={locale.formatMessage('chat.actionSheet.deleteTitle')}
                // 「…」 바로 뒤에 조사를 붙이지 않는다(「…」가 → 「…」 표시가): `hangul-word` 줄바꿈은 닫는 괄호 뒤의 조사를
                // 못 붙잡아 SE 폭에서 줄 머리에 「가」가 떨어졌다(design-review #4318 r4 H1). 웹 `MessageActions.tsx` 의
                // 같은 문장은 브라우저가 어절을 지켜 그대로다.
                detail={locale.formatMessage('chat.actionSheet.deleteDetail')}
                confirmLabel={locale.formatMessage('chat.actionSheet.delete')}
                pendingLabel={locale.formatMessage('chat.actionSheet.deleting')}
                pending={deletePending === true}
                onCancel={() => setConfirmingDelete(false)}
                // 닫는 길로 보내지 않는다: 왕복 중 시트가 「지우는 중…」을 말하고, 성공 뒤에야 부모가 닫는다.
                onConfirm={onDelete}
                cancelTestID="delete-cancel"
                confirmTestID="delete-confirm-button"
              />
            ) : (
              <>
                {availability.react ? (
                  <GroupCard label={locale.formatMessage('chat.actionSheet.quickReactions')}>
                    <View style={styles.reactionRow} testID="quick-reactions">
                      {QUICK_REACTIONS.map(emoji => {
                        const already = isMine(emoji);
                        return (
                          <Pressable
                            key={emoji}
                            accessibilityRole="button"
                            accessibilityState={{selected: already}}
                            accessibilityLabel={
                              already
                                ? locale.formatMessage(
                                    'chat.actionSheet.removeReaction',
                                    {emoji},
                                  )
                                : locale.formatMessage(
                                    'chat.actionSheet.addReaction',
                                    {emoji},
                                  )
                            }
                            onPress={() => {
                              if (!already) emojiFrequency.record(emoji);
                              afterClose(() => onToggleReaction(emoji));
                            }}
                            style={({pressed}) => [
                              styles.reaction,
                              already && styles.reactionMine,
                              pressed && styles.pressed,
                            ]}
                            testID={`quick-reaction-${emoji}`}
                          >
                            <Text
                              style={styles.reactionGlyph}
                              maxFontSizeMultiplier={REACTION_GLYPH_MAX_SCALE}
                            >
                              {emoji}
                            </Text>
                          </Pressable>
                        );
                      })}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={locale.formatMessage(
                          'chat.actionSheet.allEmoji',
                        )}
                        ref={emojiTrigger}
                        onPress={() => setPickerOpen(true)}
                        testID="all-reactions"
                        style={({ pressed }) => [
                          styles.reaction,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Image
                          source={CONV_ICONS.plus}
                          style={{
                            width: CONV_ICON_SIZE.plus,
                            height: CONV_ICON_SIZE.plus,
                          }}
                        />
                      </Pressable>
                    </View>
                  </GroupCard>
                ) : null}
                {rows.length > 0 ? <GroupCard>{rows}</GroupCard> : null}
                {signalSheetActions ? (
                  <>
                    {(signalSheetActions.canPause ||
                      signalSheetActions.canTakeOver ||
                      signalSheetActions.canRevertDecision ||
                      (signalSheetActions.earlierSignalMessageId !== null &&
                        signalSheetActions.onJumpToEarlierSignal !== undefined)) ? (
                      <GroupCard>
                        {signalSheetActions.canPause && signalSheetActions.onPause ? (
                          <ListRow
                            title={locale.formatMessage('timeline.signal.actionPause')}
                            onPress={() => afterClose(() => signalSheetActions.onPause?.())}
                            testID="sheet-signal-pause"
                          />
                        ) : null}
                        {signalSheetActions.canTakeOver && signalSheetActions.onTakeOver ? (
                          <ListRow
                            title={locale.formatMessage('timeline.signal.actionTakeOver')}
                            onPress={() => afterClose(() => signalSheetActions.onTakeOver?.())}
                            testID="sheet-signal-take-over"
                          />
                        ) : null}
                        {signalSheetActions.canRevertDecision && signalSheetActions.onRevertDecision ? (
                          <ListRow
                            title={locale.formatMessage('timeline.signal.actionRevertDecision')}
                            onPress={() => afterClose(() => signalSheetActions.onRevertDecision?.())}
                            testID="sheet-signal-revert"
                          />
                        ) : null}
                        {signalSheetActions.earlierSignalMessageId !== null &&
                        signalSheetActions.onJumpToEarlierSignal ? (
                          <ListRow
                            title={locale.formatMessage('timeline.signal.actionOpenEarlierSignal')}
                            onPress={() =>
                              afterClose(() =>
                                signalSheetActions.onJumpToEarlierSignal?.(
                                  signalSheetActions.earlierSignalMessageId!,
                                ),
                              )
                            }
                            testID="sheet-signal-jump-earlier"
                          />
                        ) : null}
                      </GroupCard>
                    ) : null}
                    <GroupCard>
                      <View style={styles.signalNoticeRow} testID="sheet-signal-raw-notice">
                        <Text style={styles.signalNoticeText}>
                          {locale.formatMessage('timeline.signal.phoneRawNotice')}
                        </Text>
                      </View>
                    </GroupCard>
                  </>
                ) : null}
                {availability.delete ? (
                  <GroupCard>
                    <ListRow
                      title={locale.formatMessage('chat.actionSheet.delete')}
                      tone="danger"
                      onPress={() => setConfirmingDelete(true)}
                      testID="sheet-delete"
                    />
                  </GroupCard>
                ) : null}
              </>
            )}
          </SheetScroll>
        </>
      )}
    </SheetCrossfade>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    preview: {
      gap: space.xs,
      paddingHorizontal: SHEET.cardInset,
      paddingVertical: space.md,
    },
    previewWho: {
      flexDirection: 'row',
      alignItems: 'baseline',
      columnGap: space.sm,
    },
    // AA: `textFaint` 는 본문 대비 4.5 를 못 지난다 — 작성자·시각은 뜻을 나르는 글자다.
    previewAuthor: {
      flexShrink: 1,
      fontSize: font.meta,
      color: color.textMuted,
      fontWeight: '600',
    },
    previewTime: {fontSize: font.meta, color: color.textMuted},
    // 「오후 2:05에 수정됨」: 시각과 같은 격의 서술이라 같은 크기·색이다(AA: `textFaint` 는 뜻을 나르는 글자에 못 쓴다).
    previewEdited: {fontSize: font.meta, color: color.textMuted},
    previewBody: {
      fontSize: font.label,
      color: color.text,
      lineHeight: line.label,
    },
    reactionRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      paddingHorizontal: space.sm,
      paddingVertical: space.sm,
    },
    reaction: {
      minWidth: TOUCH_TARGET,
      minHeight: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: 'transparent',
    },
    reactionMine: {
      borderColor: color.accent,
      backgroundColor: color.accentSurface,
    },
    // 이모지 한 글자의 도형 크기 — 역할 표의 「화면·시트 제목」(22)과 같다.
    reactionGlyph: {fontSize: font.title},
    signalNoticeRow: {
      paddingHorizontal: space.md,
      paddingVertical: space.sm,
    },
    signalNoticeText: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      flexShrink: 1,
    },
    pressed: {opacity: PRESSED_OPACITY},
  });
