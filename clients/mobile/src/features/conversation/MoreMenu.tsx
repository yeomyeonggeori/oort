import type {ChannelActionItem, ChannelActionKey} from '@momo/core/features/channels/actionModel';
import {channelLeaveConfirmBodyKey, type ChannelLeaveConfirmBodyKey} from '@momo/core/features/channels/model';
import {quietChoiceRows, quietUntilLabel, type QuietChoice} from '@momo/core/features/channels/quiet';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {Channel, RosterMember} from '@momo/core/lib/api';
import React, {useRef, useState, type MutableRefObject} from 'react';
import {StyleSheet, useWindowDimensions, View} from 'react-native';
import {Sentence} from '../../design/atoms';
import type {ConvIconName} from '../../design/icons';
import {CONFIRM_ARM_MS, ConfirmStep} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {BlockAsk} from '../moderation/BlockParts';
import {MemberReport} from '../moderation/MemberReport';
import {MOD} from '../moderation/moderationDesign';
import {DmLeaveConfirm} from '../sidebar/DmLeaveConfirm';
import type {ChannelLeaveStep, DmLeaveStepView} from '../sidebar/useChannelRowActions';
import {PressMenu, PressMenuItem, type PressMenuControl} from './PressMenu';
import {PRESS_MENU} from './pressMenuLayout';
import type {PressDragSink} from './useLongPress';

// =============================================================================
// 「더 보기」 메뉴 (#8126, 확정 시안 phone-sheets A — owner 2026-12-23 「더보기는 A로 가자」).
//
// 세 자리가 같은 메뉴를 쓴다: 대화 머리의 ⋮(`ConversationMoreMenu`) · 홈의 채널 · DM 줄 꾹 누르기(`ChannelRowMenu`) · 대화 정보의 「더 보기」. 그릇은 글을 꾹
// 누를 때의 `PressMenu` 그대로다 — 흐린 바탕, 누른 것에서 자라는 움직임, 아이콘 줄, 「더 보기 → 뒤로」. 바텀시트(#4319 · #4229)는 걷었다.
//
// - **자주 쓰는 줄이 첫 장이고 나머지는 「더 보기」 뒤다.** 나가기는 첫 장에 서지 않는다(뒤 장이 있을 때). 새 홈의 줄만 첫 장에 둔다(확정 시안 phone-home-3).
// - **실패는 메뉴 안에서 말한다.** 알림 · 숨기기는 서버의 답이 올 때까지 메뉴가 서 있고, 답이 오면 닫히는 움직임으로 걷힌다. 주인(훅)이 대상을
//   비워도 메뉴가 갑자기 사라지지 않게 마지막 모습을 들고 있다가 움직임이 끝난 뒤 내려간다(`open`).
// - **나가기의 확인은 메뉴 안 한 물음 · 한 줄 · 단추 둘이다**(`ConfirmStep inMenu`, 글 지우기와 같은 꼴). 1:1 「대화 나가기」의 문장은 코어 것 그대로다(D21).
// =============================================================================

/** 누른 것의 자리(창 좌표)와 흐린 바탕 위에 그대로 남겨 둘 모습. */
export interface MenuOrigin {
  anchor: {x: number; y: number; width: number; height: number};
  held: React.ReactNode;
}

export interface MoreMenuRow {
  testID: string;
  icon: ConvIconName;
  title: string;
  value?: string | undefined;
  danger?: boolean;
  busy?: boolean;
  /** 눌리지 않고 까닭만 말하는 줄(「소유자는 내보낼 수 없어요」). */
  disabled?: boolean;
  /** 누르면 같은 자리에서 이 줄들로 바뀐다(「알림 끄기」 → 한 시간 · 내일 아침까지 · 계속). 고르면 첫 장으로 돌아와 답을 기다린다. */
  choices?: readonly MoreMenuRow[];
  press: (menu: MoreMenuControl) => void;
  /** 제 왕복과 실패를 스스로 말하는 줄(「차단 풀기」). 있으면 이것이 선다. */
  node?: React.ReactNode;
}

export interface MoreMenuControl extends PressMenuControl {
  /** 이 메뉴를 다 내린 뒤 같은 주인이 시트를 잇는다(이름 바꾸기). 주인에게 닫혔다고 하지 않는다. */
  continueIn: (action: () => void) => void;
}

/** 확인 단계. 있으면 줄 대신 선다. `report` · `block`은 사람 신고와 차단의 한 장이다(ADR-0241 D11): 보내는 동안과 실패도 거기서 말한다. */
export type MoreMenuConfirm =
  | {kind: 'report'; member: RosterMember; onBlocked: () => void}
  | {kind: 'block'; member: RosterMember; onCancel: () => void; onDone: () => void}
  | ({kind: 'channel'; channelKind: Channel['kind'] | undefined; onConfirm: () => void; onCancel: () => void} & ChannelLeaveStep)
  | {kind: 'dm'; step: DmLeaveStepView; onConfirm: () => void; onCancel: () => void}
  | {kind: 'request'; pending: boolean; error: string | null; onConfirm: () => void; onCancel: () => void};

interface MoreMenuProps {
  open: boolean;
  /** 닫을 때 움직이지 않고 바로 걷는다: 누른 줄을 끌기 시작해, 떠 있던 줄이 같은 자리에서 손을 따라간다. */
  cut?: boolean;
  origin: MenuOrigin | null;
  /** 메뉴를 누른 것의 오른쪽 끝에 맞춘다. */
  end?: boolean;
  /** 새 홈의 줄에서 연 메뉴. 바탕을 한 단 올리고(`PressMenu`) 떠오른 줄보다 조금 안에서 시작한다. */
  raised?: boolean;
  near: readonly MoreMenuRow[];
  far?: readonly MoreMenuRow[];
  confirm?: MoreMenuConfirm | null;
  error: string | null;
  accessibilityLabel: string;
  dismissLabel: string;
  dragRef?: MutableRefObject<PressDragSink | null>;
  /** testID 의 머리 — `<머리>-more` · `-back` · `-error` · `-backdrop`. */
  prefix: string;
  testID: string;
  /** 확인 단계의 testID 머리. `<머리>-leave-confirm` · `<머리>-dm-leave-confirm`. */
  confirmPrefix?: string;
  onClose: () => void;
}

export function MoreMenu(props: MoreMenuProps): React.JSX.Element | null {
  const {open, cut = false} = props;
  const turn = useRef(0);
  /** 다 걷힌 메뉴의 차례. 주인의 「닫힘」이 한 박자 늦게 와도(홈의 메뉴는 셸이 그린다) 걷힌 메뉴가 다시 서지 않는다. */
  const [gone, setGone] = useState(0);
  const wasOpen = useRef(false);
  const last = useRef(props);
  if (open) {
    if (!wasOpen.current) turn.current += 1;
    last.current = props;
  }
  wasOpen.current = open;
  const mine = turn.current;
  if (!open && cut && gone !== mine) setGone(mine);
  if (gone === mine || (!open && cut)) return null;
  // 닫히는 사이 다시 열리면 다음 차례의 새 메뉴다. 앞 메뉴가 걷혀도 그대로 선다.
  return <Menu key={mine} {...last.current} closing={!open} onGone={() => setGone(known => Math.max(known, mine))} />;
}

/** 오른쪽에 때(「오전 9:00」 · 「내일 오전 9:00까지」)가 서는 줄이다. 개수(고정한 메시지)는 좁은 폭으로 충분하다. */
const hasTime = (row: MoreMenuRow): boolean => row.value !== undefined && !/^\d+\+?$/.test(row.value);

/** 큰 글자에서 메뉴 폭이 자라는 끝(글을 꾹 누를 때와 같다). */
const WIDEST = 1.3;
const CONFIRM_ESTIMATE = 140;
const REPORT_ESTIMATE = 214;
const BLOCK_ESTIMATE = 290;

function Menu({
  origin, end = false, raised = false, near, far = NO_ROWS, confirm = null, error, accessibilityLabel, dismissLabel, dragRef, prefix, testID, confirmPrefix = prefix, onClose,
  closing, onGone,
}: MoreMenuProps & {closing: boolean; onGone: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {fontScale, width} = useWindowDimensions();
  /** `near` · `far` 말고는 펼친 줄의 testID 다. */
  const [page, setPage] = useState('near');
  const [sending, setSending] = useState(false);

  // 더 볼 것이 하나뿐이고 위험한 줄이 아니면 한 번 더 누르게 하지 않는다.
  const only = far.length === 1 && far[0]?.danger !== true;
  const split = far.length > 0 && !only;
  const first = only ? [...near, ...far] : near;
  const choices = [...first, ...far].find(row => row.testID === page)?.choices;
  const rows: readonly MoreMenuRow[] = choices ?? (split && page === 'far' ? far : first);
  const inside = choices !== undefined || (split && page === 'far');
  const card = confirm?.kind === 'report' || confirm?.kind === 'block' ? confirm.kind : null;
  const view = card !== null ? card : confirm !== null ? 'confirm' : inside ? page : 'near';

  const scale = Math.max(1, fontScale);
  const rowHeight = Math.max(PRESS_MENU.rowHeight, line.heading * scale + 2 * space.sm);
  const estimate =
    card !== null ? (card === 'report' ? REPORT_ESTIMATE : BLOCK_ESTIMATE) * scale : view === 'confirm' ? CONFIRM_ESTIMATE * scale : (rows.length + (split || inside ? 1 : 0)) * rowHeight + 2 * PRESS_MENU.end;
  const locked = sending || (confirm?.kind === 'dm' ? confirm.step.pending : confirm?.kind === 'request' && confirm.pending);

  const press = (row: MoreMenuRow) => (menu: PressMenuControl) =>
    row.press({
      ...menu,
      continueIn: action =>
        menu.handoff(() => {
          onGone();
          action();
        }, true),
    });

  return (
    <PressMenu
      exact
      raised={raised}
      anchor={origin?.anchor ?? null}
      held={origin?.held}
      end={end}
      start={raised ? space.xs : 0}
      strip={NO_STRIP}
      dragRef={dragRef}
      view={view}
      form={card !== null}
      width={card !== null ? Math.min(MOD.reportWidth * Math.min(scale, WIDEST), width - 2 * PRESS_MENU.edge) : Math.min((rows.some(hasTime) ? PRESS_MENU.timedWidth : PRESS_MENU.width) * Math.min(scale, WIDEST), width - 2 * PRESS_MENU.edge)}
      estimate={estimate}
      locked={locked}
      closing={closing}
      onClose={() => {
        onGone();
        if (!closing) onClose();
      }}
      accessibilityLabel={accessibilityLabel}
      dismissLabel={dismissLabel}
      backdropTestID={`${prefix}-backdrop`}
      testID={testID}>
      {confirm !== null ? (
        confirm.kind === 'report' ? (
          <MemberReport member={confirm.member} onSending={setSending} onBlocked={confirm.onBlocked} />
        ) : confirm.kind === 'block' ? (
          <BlockAsk member={confirm.member} onSending={setSending} onCancel={confirm.onCancel} onDone={confirm.onDone} />
        ) : confirm.kind === 'dm' ? (
          <DmLeaveConfirm
            inMenu
            step={confirm.step}
            onConfirm={confirm.onConfirm}
            onCancel={confirm.onCancel}
            testID={`${confirmPrefix}-dm-leave-confirm`}
          />
        ) : confirm.kind === 'request' ? (
          <ConfirmStep
            inMenu
            testID={`${confirmPrefix}-request-cancel`}
            confirmArmMs={CONFIRM_ARM_MS}
            headline={formatMessage('mobile.home.cancelAsk')}
            detail={formatMessage('mobile.home.cancelDetail')}
            error={confirm.error}
            errorTestID={`${confirmPrefix}-request-cancel-error`}
            confirmLabel={formatMessage('mobile.home.cancelRequest')}
            pendingLabel={formatMessage('mobile.home.cancelBusy')}
            cancelLabel={formatMessage('mobile.home.cancelKeep')}
            pending={confirm.pending}
            cancelDisabled={confirm.pending}
            onCancel={confirm.onCancel}
            onConfirm={confirm.onConfirm}
            cancelTestID={`${confirmPrefix}-request-cancel-keep`}
            confirmTestID={`${confirmPrefix}-request-cancel-go`}
          />
        ) : (
          <ConfirmStep
            inMenu
            testID={`${confirmPrefix}-leave-confirm`}
            confirmArmMs={CONFIRM_ARM_MS}
            headline={formatMessage('timeline.channelLeave.title')}
            detail={formatMessage(LEAVE_DETAIL[channelLeaveConfirmBodyKey(confirm.channelKind, confirm.browseListed, confirm.selfRole)])}
            error={confirm.error}
            errorTestID={`${confirmPrefix}-leave-error`}
            confirmLabel={formatMessage('timeline.channelLeave.confirm')}
            pendingLabel={formatMessage('timeline.channelLeave.busy')}
            cancelLabel={formatMessage('timeline.channelLeave.cancel')}
            pending={confirm.pending}
            onCancel={confirm.onCancel}
            onConfirm={confirm.onConfirm}
            cancelTestID={`${confirmPrefix}-leave-cancel`}
            confirmTestID={`${confirmPrefix}-leave-confirm-button`}
          />
        )
      ) : (
        <>
          <View style={styles.end} />
          {error !== null ? (
            <Sentence accessibilityRole="alert" style={styles.error} testID={`${prefix}-error`}>
              {error}
            </Sentence>
          ) : null}
          {inside ? (
            <PressMenuItem icon="back" title={formatMessage('chat.pressMenu.back')} quiet onPress={() => setPage('near')} testID={`${prefix}-back`} />
          ) : null}
          {rows.map(row => row.node !== undefined ? <React.Fragment key={row.testID}>{row.node}</React.Fragment> : (
            <PressMenuItem
              key={row.testID}
              icon={row.icon}
              title={row.title}
              value={row.value}
              danger={row.danger}
              busy={row.busy}
              disabled={row.disabled}
              onPress={
                row.choices !== undefined
                  ? () => setPage(row.testID)
                  : choices !== undefined
                    ? menu => {
                        setPage('near');
                        press(row)(menu);
                      }
                    : press(row)
              }
              testID={row.testID}
            />
          ))}
          {split && !inside ? (
            <PressMenuItem icon="more" title={formatMessage('chat.pressMenu.more')} onPress={() => setPage('far')} testID={`${prefix}-more`} />
          ) : null}
          <View style={styles.end} />
        </>
      )}
    </PressMenu>
  );
}

/**
 * 다시 들어오는 길 한 줄. 어느 길인지는 웹과 같은 코어 판정이고, 폰은 짧게 말한다.
 * 비공개 채널은 되돌릴 길이 아예 사라질 수 있다(마지막 멤버면 보관) — 짧아도 그 사실은 남긴다.
 */
const LEAVE_DETAIL = {
  'timeline.channelLeave.bodyPublicBrowse': 'mobile.moreMenu.leavePublicBrowse',
  'timeline.channelLeave.bodyPublic': 'mobile.moreMenu.leavePublic',
  'timeline.channelLeave.bodyPrivate': 'mobile.moreMenu.leavePrivate',
} as const satisfies Record<ChannelLeaveConfirmBodyKey, PlainMessageKey>;

const NO_ROWS: readonly MoreMenuRow[] = [];
const NO_STRIP: readonly [] = [];

const ACTION_ICON: Partial<Record<ChannelActionItem['icon'], ConvIconName>> = {
  rename: 'pencil',
  copy: 'copy',
  'copy-name': 'letters',
  'copy-link': 'link',
  'copy-id': 'fingerprint',
  'mark-read': 'mailOpen',
  'mark-unread': 'mail',
  bell: 'bell',
  'bell-off': 'bellOff',
  hide: 'hide',
  leave: 'leave',
};

const QUIET_ICON: Readonly<Record<QuietChoice, ConvIconName>> = {hour: 'hour', morning: 'morning', always: 'bellOff'};

/**
 * 코어 표의 답(`ChannelActionItem`)을 메뉴의 줄로. 낱말 · 종 · 위험색 · 진행 낱말 · 「복사됨」은 코어 것이다. 이름 바꾸기는 글 칸이 있는 시트라 메뉴를 내린 뒤 잇는다.
 * 읽음 · 안 읽음으로는 폰의 어느 메뉴에서나 이 말이다(확정 시안 phone-home-3, #8126).
 *
 * 「알림 끄기」는 누르면 얼마나인지를 그 자리에서 고른다(#4344, 확정 시안 2장 A). 조용한 동안은 「알림 켜기」이고 오른쪽에 끝나는 때가 선다.
 */
export function useActionRows(
  isPending: (key: ChannelActionKey) => boolean,
  onRun: (key: ChannelActionKey, quiet?: QuietChoice) => void,
  prefix: string,
): (items: readonly ChannelActionItem[], keys: readonly ChannelActionKey[]) => MoreMenuRow[] {
  const locale = useLocaleService();
  const {formatMessage} = locale;
  return (items, keys) =>
    keys.flatMap(key => {
      const item = items.find(found => found.key === key);
      if (item === undefined) return [];
      const busy = isPending(key);
      const now = Date.now();
      const title =
        key === 'mark-read'
          ? formatMessage('mobile.home.toRead')
          : key === 'mark-unread'
            ? formatMessage('mobile.home.toUnread')
            : busy && item.busyLabel
              ? item.busyLabel
              : item.label;
      return [{
        testID: `${prefix}-${item.testKey}`,
        icon: ACTION_ICON[item.icon] ?? 'more',
        title,
        value: item.mutedUntilMs === undefined ? undefined : quietUntilLabel(locale, item.mutedUntilMs, now),
        choices:
          item.muted === false
            ? quietChoiceRows(locale, now).map(({choice, label, time}) => ({
                testID: `${prefix}-quiet-${choice}`,
                icon: QUIET_ICON[choice],
                title: label,
                value: time,
                busy,
                press: () => onRun(key, choice),
              }))
            : undefined,
        danger: item.tone === 'danger',
        busy,
        press: (menu: MoreMenuControl) => (key === 'rename' ? menu.continueIn(() => onRun(key)) : onRun(key)),
      }];
    });
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    end: {height: PRESS_MENU.end},
    error: {paddingHorizontal: space.lg, paddingVertical: space.sm, fontSize: font.label, lineHeight: line.label, color: color.dangerText},
  });
