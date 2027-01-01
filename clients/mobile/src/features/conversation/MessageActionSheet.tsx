import {ReactionPicker} from '../expressions/ReactionPicker';
import type {Channel, Message} from '@momo/core/lib/api';
import {attachmentPreviewLine} from '@momo/core/features/attachments/model';
import {makeRequestLine} from '@momo/core/features/expressions/makeRequestLine';
import type {MessageActionAvailability} from '@momo/core/features/timeline/model';
import {pinActionLabelKey} from '@momo/core/features/timeline/pins';
import type {MentionRenotifyMenuItemState} from '@momo/core/features/timeline/mentionRenotify';
import {dayDividerSegments, dividerText} from '@momo/core/features/timeline/divider';
import {editedMark} from '@momo/core/features/timeline/editedLabel';
import {
  QUICK_REACTIONS,
  type ReactionChip,
} from '@momo/core/features/timeline/reactions';
import React, {useState} from 'react';
import {StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import type {ConvIconName} from '../../design/icons';
import {PageSheet, usePageSheetAction, usePageSheetClose} from '../../design/PageSheet';
import {CONFIRM_ARM_MS, ConfirmStep} from '../../design/sheetParts';
import {font, line, space, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {useLocaleService} from '../../i18n/useLocaleService';
import {emojiFrequency} from '../emoji/preferences';
import {AuthorBlock, MessageReport} from '../moderation/MessageReport';
import {MOD} from '../moderation/moderationDesign';
import {useMakeLanding} from './makeLanding';
import {PressMenu, PressMenuCaption, PressMenuItem, type PressMenuControl, type PressMenuProps, type PressStripItem} from './PressMenu';
import {PRESS_MENU} from './pressMenuLayout';

/** hh:mm, 24-hour, local. The row's own clock is never used for ordering. */
export function timeLabel(atMs: number): string {
  const d = new Date(atMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

// =============================================================================
// 메시지 메뉴 — 폰에서 hover 를 대신하는 것.
//
// 웹은 이 문제를 두 갈래로 풀었다: hover 가 있는 기기에는 행 옆의 액션 열, 없는 기기에는 길게 누르기. 그 갈림은 **화면 폭이 아니라 포인터
// 종류**를 축으로 삼는다(B11 R2 M2). React Native 에서 그 축은 한쪽으로 접혀 있다 — 폰은 언제나 터치다.
//
// ## 시트가 아니라 누른 글 곁이다 (#8126, 확정 시안 phone-ui-a #press — owner 2026-12-23)
//
// 바텀시트(#4318)는 화면의 4분의 3을 덮고 누른 글을 가렸다. 이제 글은 제자리에 남고 반응 띠와 메뉴가 곁에 선다. 그릇(자리 · 움직임 · 닫는
// 길)은 `PressMenu` 가 지고, 이 파일은 **무엇이 어느 줄에 서는가**만 안다. 무엇이 되는지의 판정은 예전 그대로 `availability`(코어)와 핸들러다.
//
// - **바로 서는 줄은 다섯까지**다: 답장 · 스레드 · 복사 · 고치기(내 글) · 더 보기. 나머지(고정 · 다시 알리기 · 신호 글의 조작 · 지우기)는
//   「더 보기」 뒤다 — 새 화면이 아니라 같은 자리에서 줄만 바뀐다. 지우기는 손가락 바로 옆에 두지 않고, 같은 자리에서 한 번 더 묻는다.
//   더 볼 것이 하나뿐이고 그것이 지우기가 아니면 「더 보기」 없이 바로 선다.
// - **두 「답」은 가는 곳이 다르다.** 「답장」은 이 대화에 남아 저 글을 가리키고(ADR-0148), 「스레드」는 그 글의 스레드로 간다.
// - **지우기의 확인은 한 줄이다**(확정 시안: 「이 글을 지울까요? / 되돌릴 수 없어요.」). 서버에 undo 가 없어 되돌리기가 아니라 확인이고, 확정 단추는 선 뒤
//   `CONFIRM_ARM_MS` 동안 눌림을 받지 않는다. 지우는 왕복 동안 메뉴는 닫히지 않고 「지우는 중…」을 말한다(성공 뒤에야 부모가 닫는다).
// - **고르면 닫힌 뒤에 행동한다.** 방금 고른 반응이 그 자리의 칩으로 늘어나는 것이 바로 보인다. 「고치기」와 「＋」는 다른 Modal 을 띄우므로
//   iOS 가 이 Modal 을 다 내렸다고 알린 뒤에 부른다(#5417 — 겹치면 iOS 가 뒤의 제시를 거절해 영영 안 뜬다).
// - **신고도 같은 자리에서 끝난다**(ADR-0241 D11): 「신고하기」를 누르면 메뉴가 글 바로 아래의 한 장으로 바뀌고, 보낸 뒤에도 거기서 결과를 말한다.
//   보내는 동안에는 바깥을 눌러도 닫히지 않는다. 「차단하기」도 같다.
// - 「＋」는 큰 단의 반응 고르개 시트다(#5504: 이모티콘 · 이모지 · GIF). 닫으면 대화로 돌아온다.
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
  /** 목록의 줄이 선 자리(#8126). 재지 못했으면 `null` 이고 글 없이 메뉴만 선다. */
  anchor?: PressMenuProps['anchor'];
  /** 떠 있는 글 — 목록의 줄을 한 번 더 그린 것. */
  held?: React.ReactNode;
  /** 내 글인가(메뉴가 오른쪽 끝에 맞는다) · 줄 안에서 글이 시작하는 자리. */
  end?: boolean;
  start?: number;
  dragRef?: PressMenuProps['dragRef'];
  onLifted?: (lifted: boolean) => void;
  onClose: () => void;
  onToggleReaction: (emoji: string) => void;
  onReply: () => void;
  /**
   * 답장 (ADR-0148 인용).
   * 항목이 서는 조건은 `availability.quote`(코어의 `canQuoteMessage`)와 이 핸들러 **둘 다**다.
   */
  onQuote?: () => void;
  /**
   * 메시지 복사 (BL-2). 복사되는 것은 **저자가 친 원문**이다 — 화면에 그려진 모양이 아니라
   * 마크다운 소스. 사람이 꺼내려는 것은 명령어·해시·경로이고, 붙여 넣을 곳은 대개 터미널이다.
   */
  onCopy?: () => void;
  /**
   * 고정하기 / 고정 해제하기 (이슈 #1112). 낱말은 코어의 `pinActionLabelKey` 이고, 방향은 한 콜백이
   * 진다. 고정은 **채널의 사실**이라 작성자 관문이 없다.
   */
  onPin?: () => void;
  /** A2 #7509 (시안 R1-c/d): 내 글의 「다시 알리기」 항목 상태와 핸들러. */
  renotify?: MentionRenotifyMenuItemState | null;
  onRenotify?: () => void;
  /** 「고치기」. 메뉴가 닫히고 iOS 가 그 Modal 을 **다 내린 뒤에** `onClose` 다음으로 불린다(#5417) - 편집 시트처럼 다른 Modal 을 곧바로 세워도 된다. */
  onEdit: () => void;
  onDelete: () => void;
  /** 있고 `availability.report`면 「신고하기」가 선다. 신고의 답을 받은 순간 한 번 불린다. 메뉴는 아직 열려 있다. */
  onReported?: () => void;
  /** 「차단하기」가 서는가(ADR-0241 D11). 한 장이 선 뒤에는 거짓이 되어도(차단했다) 그 장이 그대로 결과를 말한다. */
  blockable?: boolean;
  /** 차단한 순간 한 번 불린다. 메뉴는 아직 열려 있다. */
  onBlocked?: () => void;
  /** 신호 글 전용 길게 누르기 조작 + 웹/맥 원문 안내 1줄 (ADR-0235 D3 · D5, #7468). */
  signalSheetActions?: SignalSheetActions;
}

export function MessageActionSheet(sheet: MessageActionSheetProps): React.JSX.Element {
  const [picking, setPicking] = useState(false);
  return picking
    ? <ReactionPickerSheet onClose={sheet.onClose} onToggleReaction={sheet.onToggleReaction} />
    : <Menu {...sheet} onPicker={() => setPicking(true)} />;
}

/** 큰 단의 반응 고르개(#5504: 이모티콘 · 이모지 · GIF 세 탭, 처음은 이모지). 표준 그림 문자 · 팀 이모지 · 이모티콘 · GIF 어느 것을 골라도 반응 하나로 달린다. */
export function ReactionPickerSheet({onClose, onToggleReaction}: Pick<MessageActionSheetProps, 'onClose' | 'onToggleReaction'>): React.JSX.Element {
  const {formatMessage} = useLocaleService();
  return (
    <PageSheet
      height="large"
      onClose={onClose}
      accessibilityLabel={formatMessage('emoji.picker.title')}
      scrimLabel={formatMessage('chat.actionSheet.dismiss')}
      scrimTestID="sheet-backdrop"
      testID="message-action-sheet">
      <Picker onToggleReaction={onToggleReaction} />
    </PageSheet>
  );
}

function Picker({onToggleReaction}: Pick<MessageActionSheetProps, 'onToggleReaction'>): React.JSX.Element {
  const close = usePageSheetClose();
  const afterClose = usePageSheetAction();
  // 「AI와 만들기」 요청을 보낸 뒤 그 DM 으로 가는 길(#4962) — 대화 화면이 컨텍스트로 준다. 없으면 시트는 「확인」으로 끝난다.
  const openMadeConversation = useMakeLanding();
  return (
    <ReactionPicker
      onClose={() => close?.()}
      onReact={reaction => afterClose(() => onToggleReaction(reaction))}
      // 「＋」→ AI와 만들기는 **안쪽 시트**에서 열린다. 그 시트가 제 몸을 내린 뒤 이 길을 부르므로, 이 시트도 내린 뒤에 대화로 간다(`makeLanding.ts`).
      onOpenConversation={openMadeConversation ? (channel: Channel) => afterClose(() => openMadeConversation(channel)) : undefined}
    />
  );
}

type MenuView = 'near' | 'far' | 'confirm' | 'report' | 'block';
interface Row {
  key: string;
  icon: ConvIconName;
  title: string;
  detail?: string | undefined;
  warn?: boolean;
  danger?: boolean;
  quiet?: boolean;
  disabled?: boolean;
  press: (menu: PressMenuControl) => void;
}

/** 큰 글자에서 메뉴 폭이 자라는 끝. 좁은 화면(320)에서도 양쪽 가장자리가 남는다. */
const WIDEST = 1.3;
/** 확인 단계의 어림 높이(기본 글자). 그린 뒤에는 잰 값을 쓴다. */
const CONFIRM_ESTIMATE = 126;
const NOTICE_ESTIMATE = 60;
const REPORT_ESTIMATE = 214;
const BLOCK_ESTIMATE = 290;
const NO_STRIP: readonly PressStripItem[] = [];

function Menu(sheet: MessageActionSheetProps & {onPicker: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const locale = useLocaleService();
  const {formatMessage} = locale;
  const {fontScale, width} = useWindowDimensions();
  const {message, chips, availability, signalSheetActions: signal, renotify, onPicker} = sheet;
  const [sending, setSending] = useState(false);
  const [view, setView] = useState<MenuView>(sheet.startInDeleteConfirm ? 'confirm' : 'near');

  const row = (key: string, icon: ConvIconName, title: string, press: Row['press'], more: Partial<Row> = {}): Row => ({key, icon, title, press, ...more});
  /** 닫고 나서 부모의 행동을 부른다. */
  const then = (action: () => void): Row['press'] => menu => menu.closeThen(action);
  const near: Row[] = [];
  if (availability.quote && sheet.onQuote) near.push(row('sheet-quote', 'reply', formatMessage('chat.pressMenu.reply'), then(sheet.onQuote)));
  if (availability.reply) near.push(row('sheet-reply', 'thread', formatMessage('chat.pressMenu.thread'), then(sheet.onReply)));
  if (sheet.onCopy) near.push(row('sheet-copy', 'copy', formatMessage('chat.pressMenu.copy'), then(sheet.onCopy)));
  // 편집 시트는 **다른 Modal** 이라 이 Modal 이 iOS 에서 다 내려간 뒤에 세워야 한다(#5417).
  if (availability.edit) near.push(row('sheet-edit', 'pencil', formatMessage('chat.actionSheet.edit'), menu => menu.handoff(sheet.onEdit)));

  const far: Row[] = [];
  const pinned = sheet.pinned === true;
  if (availability.pin && sheet.onPin) far.push(row('sheet-pin', pinned ? 'unpin' : 'pin', formatMessage(pinActionLabelKey(pinned)), then(sheet.onPin)));
  if (renotify) {
    far.push(row('sheet-renotify', 'bell', renotify.title, then(() => sheet.onRenotify?.()), {
      detail: renotify.detail, warn: renotify.warnDetail, disabled: renotify.disabled,
    }));
  }
  if (signal?.canPause && signal.onPause) far.push(row('sheet-signal-pause', 'pause', formatMessage('timeline.signal.actionPause'), then(signal.onPause)));
  if (signal?.canTakeOver && signal.onTakeOver) far.push(row('sheet-signal-take-over', 'takeOver', formatMessage('timeline.signal.actionTakeOver'), then(signal.onTakeOver)));
  if (signal?.canRevertDecision && signal.onRevertDecision) far.push(row('sheet-signal-revert', 'revert', formatMessage('timeline.signal.actionRevertDecision'), then(signal.onRevertDecision)));
  const earlier = signal?.earlierSignalMessageId ?? null;
  if (earlier !== null && signal?.onJumpToEarlierSignal) {
    far.push(row('sheet-signal-jump-earlier', 'chevronUp', formatMessage('timeline.signal.actionOpenEarlierSignal'), then(() => signal.onJumpToEarlierSignal?.(earlier))));
  }
  if (availability.report && sheet.onReported) far.push(row('sheet-report', 'flag', formatMessage('moderation.report.action'), () => setView('report')));
  if (sheet.blockable) far.push(row('sheet-block', 'block', formatMessage('moderation.block.action'), () => setView('block'), {danger: true}));
  if (availability.delete) far.push(row('sheet-delete', 'trash', formatMessage('chat.actionSheet.delete'), () => setView('confirm'), {danger: true}));

  // 더 볼 것이 하나뿐이고 지우기가 아니면 한 번 더 누르게 하지 않는다.
  const only = far.length === 1 && signal === undefined && far[0]?.danger !== true;
  const hasMore = signal !== undefined || (far.length > 0 && !only);
  const rows = view === 'far'
    ? [row('sheet-back', 'back', formatMessage('chat.pressMenu.back'), () => setView('near'), {quiet: true}), ...far]
    : [...near, ...(only ? far : []), ...(hasMore ? [row('sheet-more', 'more', formatMessage('chat.pressMenu.more'), () => setView('far'))] : [])];

  const scale = Math.max(1, fontScale);
  const rowHeight = Math.max(PRESS_MENU.rowHeight, line.heading * scale + 2 * space.sm);
  const card = view === 'report' || view === 'block';
  const estimate = view === 'confirm' || card
    ? (view === 'confirm' ? CONFIRM_ESTIMATE : view === 'report' ? REPORT_ESTIMATE : BLOCK_ESTIMATE) * scale
    : rows.length * rowHeight + PRESS_MENU.end + (view === 'near' ? PRESS_MENU.caption : signal ? NOTICE_ESTIMATE * scale : 0);

  const now = sheet.nowMs ?? Date.now();
  const edited = editedMark(locale, message, now);
  const day = dividerText(dayDividerSegments(formatMessage, message.createdAtMs, now));
  const time = timeLabel(message.createdAtMs);
  // 글 없이 사진 · 파일만 보낸 메시지는 「내용 없는 메시지」가 아니라 개수로 말한다 (#4294).
  const preview =
    (makeRequestLine(formatMessage, message) ?? message.body ?? '').trim() ||
    (attachmentPreviewLine((key, values) => formatMessage(key, values as never), message.attachments) ?? '') ||
    formatMessage('chat.actionSheet.empty');

  const strip = view === 'confirm' || card || !availability.react ? NO_STRIP : [
    ...QUICK_REACTIONS.map((emoji): PressStripItem => {
      const mine = chips.some(chip => chip.emoji === emoji && chip.mine);
      return {
        key: emoji, glyph: emoji, selected: mine, testID: `quick-reaction-${emoji}`,
        label: formatMessage(mine ? 'chat.actionSheet.removeReaction' : 'chat.actionSheet.addReaction', {emoji}),
        onPick: menu => {
          if (!mine) emojiFrequency.record(emoji);
          menu.closeThen(() => sheet.onToggleReaction(emoji));
        },
      };
    }),
    // 다른 Modal 을 띄우고, 부모는 아직 열려 있다고 안다.
    {key: 'all', glyph: {icon: 'plus' as const}, testID: 'all-reactions', label: formatMessage('chat.actionSheet.allEmoji'), onPick: (menu: PressMenuControl) => menu.handoff(onPicker, true)},
  ];

  return (
    <PressMenu
      anchor={sheet.anchor ?? null}
      held={sheet.held}
      end={sheet.end === true}
      start={sheet.start ?? 0}
      dragRef={sheet.dragRef}
      onLifted={sheet.onLifted}
      view={view}
      form={card}
      locked={sending}
      width={card ? Math.min(MOD.reportWidth * Math.min(scale, WIDEST), width - 2 * PRESS_MENU.edge) : PRESS_MENU.width * Math.min(scale, WIDEST)}
      estimate={estimate}
      strip={strip}
      onClose={sheet.onClose}
      accessibilityLabel={formatMessage(view === 'report' ? 'moderation.report.action' : view === 'block' ? 'moderation.block.action' : 'chat.actionSheet.title')}
      dismissLabel={formatMessage('chat.actionSheet.dismiss')}
      testID="message-action-sheet">
      {view === 'confirm' ? (
        <ConfirmStep
          inMenu
          testID="delete-confirm"
          confirmArmMs={CONFIRM_ARM_MS}
          headline={formatMessage('chat.actionSheet.deleteTitle')}
          detail={formatMessage('chat.actionSheet.deleteDetail')}
          confirmLabel={formatMessage('chat.actionSheet.delete')}
          pendingLabel={formatMessage('chat.actionSheet.deleting')}
          cancelLabel={formatMessage('chat.actionSheet.deleteCancel')}
          pending={sheet.deletePending === true}
          onCancel={() => setView('far')}
          // 닫는 길로 보내지 않는다: 왕복 중 메뉴가 「지우는 중…」을 말하고, 성공 뒤에야 부모가 닫는다.
          onConfirm={sheet.onDelete}
          cancelTestID="delete-cancel"
          confirmTestID="delete-confirm-button"
        />
      ) : view === 'report' && sheet.onReported ? (
        <MessageReport message={message} onSending={setSending} onReported={sheet.onReported} />
      ) : view === 'block' && sheet.onBlocked ? (
        <AuthorBlock message={message} onSending={setSending} onCancel={() => setView('far')} onBlocked={sheet.onBlocked} />
      ) : (
        <>
          {view === 'near' ? (
            <PressMenuCaption
              day={day}
              time={time}
              edited={edited?.hasTime ? edited.full : undefined}
              spoken={[sheet.authorLabel, `${day} ${time}`, edited?.hasTime ? edited.full : null, preview].filter(Boolean).join(', ')}
            />
          ) : null}
          {rows.map(({key, icon, title, detail, warn, danger, quiet, disabled, press}) => (
            <PressMenuItem key={key} testID={key} icon={icon} title={title} detail={detail} detailWarn={warn} danger={danger} quiet={quiet} disabled={disabled} onPress={press} />
          ))}
          {view === 'far' && signal ? (
            <Text style={styles.notice} testID="sheet-signal-raw-notice">{formatMessage('timeline.signal.phoneRawNotice')}</Text>
          ) : null}
          <View style={styles.end} />
        </>
      )}
    </PressMenu>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    end: {height: PRESS_MENU.end},
    notice: {paddingHorizontal: space.lg, paddingVertical: space.sm, fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
  });
