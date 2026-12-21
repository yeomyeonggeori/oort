import type {
  ChannelActionItem,
  ChannelActionKey,
} from '@momo/core/features/channels/actionModel';
import {isChannelActionStatusIcon} from '@momo/core/features/channels/actionModel';
import {
  channelLeaveConfirmBodyKey,
} from '@momo/core/features/channels/model';
import type {Channel} from '@momo/core/lib/api';
import React from 'react';
import {StyleSheet} from 'react-native';
import {Sentence} from '../../design/atoms';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {CONFIRM_ARM_MS, ConfirmStep, GroupCard, ListRow, RowStatusIcon, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {font, line, type Palette} from '../../design/tokens';
import {DmLeaveConfirm, ignoreDiscard} from '../sidebar/DmLeaveConfirm';
import {RenameChannelBody} from '../sidebar/RenameChannelBody';
import type {ChannelRowActions, DmLeaveStepView} from '../sidebar/useChannelRowActions';
import {
  CONVERSATION_DELEGATE_KEY,
  CONVERSATION_INFO_KEYS,
  conversationMenuAccessibleLabel,
  conversationMenuTitle,
} from './conversationMenu';

// =============================================================================
// 대화 머리 ⋮ 가 여는 시트 (#4319, owner 10-27). 옛 것은 시스템 알림창(제목 + 「취소」 + 「고정한 메시지」)이었다.
// 그릇·머리·행은 #4318 의 공용 부품이고, 모양은 두 행동 시트(메시지 · 대화 행)와 같은 문법이다 — 앞 아이콘 없는 행, 묶음마다 카드 하나.
//
//   카드 1 (이 대화)  대화 정보 · 고정한 메시지 · 작업 맡기기 — 다른 곳으로 가는 문. 행 끝에 ›.
//                     정보는 `onOpenInfo` 가 있을 때만, 작업 맡기기는 일대일 에이전트 DM 에서만 선다. 고정은 늘 선다.
//   카드 2 (알림)     알림 켜짐 / 알림 꺼짐 — 코어 표의 낱말.
//   카드 3 (떠나기)   DM 은 대화 닫기, 채널은 채널 나가기 — 둘은 한 대화에 함께 서지 않는다. 채널 나가기만 위험색이고 확인 단계를 지난다.
//   카드 4 (대화 나가기) 사람끼리의 1:1 에만 — 맨 아래 따로 선 카드, 위험색, 확인 단계(ADR-0177 증보 2026-11-14 D21). 「목록에서 숨기기」가
//                     안 서는 때(안 읽음이 있다)에도 선다.
//
// ## 닫는 길이 행마다 다르다 (`phone-sheets.md` §2 「행동은 시트가 내려간 뒤에」)
//
// * 첫 카드의 행 셋은 **다른 곳으로 가는 문**이다(정보 화면 · 고정 목록 · 작업 시트) — `closesSheet`: 시트가 먼저 미끄러져 내리고 그 뒤에
//   문이 한 번 열린다. Modal 위에 화면을 쌓지 않는다(§1 규칙 2). 행 끝의 ›(`chevron`)가 그 뜻이다.
// * 알림 · 닫기 · 나가기는 **서버에 닿는 행동**이라 시트가 현재 알림 상태와 실패를 스스로 보여야 한다 — `closesSheet` 가 아니다.
//   성공하면 훅(`useChannelRowActions`)이 시트를 걷고 낭독한다. 실패는 시트가 열린 채 그 자리에서 말한다. DM 닫기·채널 나가기가 성공하면
//   열려 있던 대화도 걷힌다(훅의 `onLeft` → 화면의 뒤로).
//
// ## 항목은 이 파일이 정하지 않는다
//
// 알림 · 닫기 · 나가기는 부르는 쪽이 코어 표의 답(`conversationMenuActionItems`)을 그대로 넘기고 여기는 **그리기만** 한다 — 내밀지 말지(`canLeaveChannel`·
// `dmCloseOffered`)도, 낱말도, 위험색도 코어의 것이다. 「채널 나가기」만 확인 단계를 지난다(되돌릴 길이 없다 — 다시 들어오려면 관리자가 추가해야
// 한다). 「목록에서 숨기기」는 되돌릴 수 있어(닫은 대화 목록·새 메시지) 확인 단계도 위험색도 없다(코어 표가 그렇게 답한다).
// =============================================================================

export function ConversationMenuSheet({
  title,
  kind,
  pinLabel,
  onOpenPins,
  onOpenInfo,
  onOpenMedia,
  onDelegateWork,
  items,
  confirmingLeave,
  isPending,
  error,
  leave,
  onRun,
  onConfirmLeave,
  onCancelLeave,
  dmLeave = null,
  onConfirmDmLeave,
  onCancelDmLeave,
  rename = null,
  onConfirmRename,
  onClearRenameFailure,
  onClose,
}: {
  /** 대화의 이름 — DM 은 상대 이름, 채널은 `#` 없는 이름(머리의 `# ` 는 여기서 붙인다). */
  title: string;
  /** 종류. 채널 목록이 오기 전에는 `undefined` — 머리는 이름만 말하고 정보 행은 서지 않는다. */
  kind: Channel['kind'] | undefined;
  /** 「고정한 메시지」 행의 낱말 — 코어 `pinListHeaderLabel(개수, 상태)` 의 답. */
  pinLabel: string;
  onOpenPins: () => void;
  /**
   * 「대화 정보 / 채널 정보」 문. **정보 화면을 가진 호출자만 준다** — 주지 않으면 행이 서지 않는다(눌러도 아무 일도 없는 행은 없다).
   * 종류를 모르는 동안에도 서지 않는다(무엇이라 부를지 모른다).
   */
  onOpenInfo?: () => void;
  /** 「사진 · 동영상」 문(#7678). 보관된 대화 · 꺼진 서버에서는 주지 않아 숨긴다. */
  onOpenMedia?: () => void;
  /** 「작업 맡기기」 문. 일대일 에이전트 DM 에서만 준다. */
  onDelegateWork?: () => void;
  /** 코어 표의 알림 · 닫기 · 나가기(`conversationMenuActionItems`). 채널을 아직 모르면 비어 있다. */
  items: readonly ChannelActionItem[];
  confirmingLeave: boolean;
  isPending: (key: ChannelActionKey) => boolean;
  /** 알림·닫기가 서버에서 거절됐을 때 그 자리에서 하는 말(토스트가 아니다). */
  error: string | null;
  leave: {pending: boolean; error: string | null};
  onRun: (key: ChannelActionKey) => void;
  onConfirmLeave: () => void;
  onCancelLeave: () => void;
  /** 1:1 「대화 나가기」 확인 단계(훅의 `dmLeave`). 있으면 메뉴 대신 선다. */
  dmLeave?: DmLeaveStepView | null;
  onConfirmDmLeave?: () => void;
  onCancelDmLeave?: () => void;
  /** 「이름 바꾸기」 단계(훅의 `rename`, ADR-0225 D10 · #5835). 있으면 머리까지 이 단계의 것으로 바뀐다. */
  rename?: ChannelRowActions['rename'];
  onConfirmRename?: (name: string) => void;
  onClearRenameFailure?: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const infoLabel = formatMessage( kind === 'dm' ? CONVERSATION_INFO_KEYS.dm : CONVERSATION_INFO_KEYS.channel,
  );
  const renameItem = items.find(item => item.key === 'rename');
  const mute = items.find(item => item.key === 'mute');
  // DM 은 「목록에서 숨기기」, 채널은 「채널 나가기」 — 코어 표가 한 대화에 둘을 함께 내지 않는다(`isDm`).
  const leaving = items.find(item => item.key === 'close-dm' || item.key === 'leave');
  // 「대화 나가기」는 숨기기와 따로 선다(D21) — 숨기기가 안 서는 때(안 읽음)에도 선다.
  const leavingDm = items.find(item => item.key === 'leave-dm');

  const actionRow = (item: ChannelActionItem): React.JSX.Element => {
    const busy = isPending(item.key);
    return (
      <ListRow
        title={busy && item.busyLabel ? item.busyLabel : item.label}
        // 알림 상태 표지는 오른쪽 값 자리다. 앞 칸·행 차례·위험색은 #4319 계약을 따른다.
        trailing={isChannelActionStatusIcon(item.icon) ? ( <RowStatusIcon name={item.icon} />
          ) : undefined}
        tone={item.tone === 'danger' ? 'danger' : 'default'}
        busy={busy}
        // 닫는 길로 보내지 않는다: 이 시트는 왕복 중의 「…하는 중」과 실패를 스스로 보이는 면이라 행동이 끝날 때까지 떠 있어야 한다.
        onPress={() => onRun(item.key)}
        testID={`conversation-menu-${item.testKey}`}
      />
    );
  };

  return (
    <PageSheet
      height="fit"
      onClose={onClose}
      accessibilityLabel={conversationMenuAccessibleLabel(title, kind, formatMessage)}
      scrimLabel={formatMessage('chat.menu.dismiss')}
      scrimTestID="conversation-menu-backdrop"
      // 1:1 나가기 요청이 가는 동안은 몸짓으로 닫히지 않는다(요청은 이미 나갔다).
      dirty={dmLeave?.pending === true || rename?.pending === true}
      onDiscardPrompt={ignoreDiscard}
      testID="conversation-menu-sheet">
      {rename !== null && onConfirmRename ? (
        <RenameChannelBody
          current={title}
          pending={rename.pending}
          failure={rename.failure}
          onSubmit={onConfirmRename}
          onEdit={onClearRenameFailure ?? ignoreDiscard}
          testIDPrefix="conversation-menu-rename"
        />
      ) : (
      <>
      <SheetHeader
        title={conversationMenuTitle(title, kind)}
        titleTestID="conversation-menu-title"
        closeLabel={formatMessage('chat.menu.dismiss')}
        closeTestID="conversation-menu-close"
        closeDisabled={dmLeave?.pending === true}
      />
      <SheetScroll testID="conversation-menu-scroll" scrollToTopWhen={dmLeave !== null}>
        {dmLeave !== null && onConfirmDmLeave && onCancelDmLeave ? (
          <DmLeaveConfirm
            step={dmLeave}
            onConfirm={onConfirmDmLeave}
            onCancel={onCancelDmLeave}
            testID="conversation-menu-dm-leave-confirm"
          />
        ) : confirmingLeave ? (
          <ConfirmStep
            testID="conversation-menu-leave-confirm"
            confirmArmMs={CONFIRM_ARM_MS}
            headline={formatMessage('timeline.channelLeave.title')}
            detail={formatMessage(channelLeaveConfirmBodyKey(kind), {name: title})}
            error={leave.error}
            errorTestID="conversation-menu-leave-error"
            confirmLabel={formatMessage('timeline.channelLeave.confirm')}
            pendingLabel={formatMessage('timeline.channelLeave.busy')}
            cancelLabel={formatMessage('timeline.channelLeave.cancel')}
            pending={leave.pending}
            onCancel={onCancelLeave}
            onConfirm={onConfirmLeave}
            cancelTestID="conversation-menu-leave-cancel"
            confirmTestID="conversation-menu-leave-confirm-button"
          />
        ) : (
          <>
            {error !== null ? (
              <Sentence
                accessibilityRole="alert"
                style={styles.error}
                testID="conversation-menu-error">
                {error}
              </Sentence>
            ) : null}
            <GroupCard testID="conversation-menu-doors">
              {onOpenInfo !== undefined && kind !== undefined ? (
                <ListRow
                  title={infoLabel}
                  accessory="chevron"
                  accessibilityHint={formatMessage(
                        'chat.menu.openInfoHint',
                        {
                          label:infoLabel},
                      )}
                  onPress={onOpenInfo}
                  closesSheet
                  testID="conversation-menu-info"
                />
              ) : null}
              {onOpenMedia !== undefined ? (
                <ListRow
                  title={formatMessage('chat.menu.media')}
                  accessory="chevron"
                  accessibilityHint={formatMessage('chat.menu.openMediaHint')}
                  onPress={onOpenMedia}
                  closesSheet
                  testID="conversation-menu-media"
                />
              ) : null}
              <ListRow
                title={pinLabel}
                accessory="chevron"
                accessibilityHint={formatMessage('chat.menu.openPinsHint')}
                onPress={onOpenPins}
                closesSheet
                testID="conversation-menu-pins"
              />
              {onDelegateWork !== undefined ? (
                <ListRow
                  title={formatMessage(CONVERSATION_DELEGATE_KEY)}
                  accessory="chevron"
                  accessibilityHint={formatMessage(
                        'chat.menu.openDelegateHint',
                      )}
                  onPress={onDelegateWork}
                  closesSheet
                  testID="conversation-menu-delegate"
                />
              ) : null}
            </GroupCard>
            {renameItem !== undefined ? ( <GroupCard>{actionRow(renameItem)}</GroupCard>
                ) : null}
            {mute !== undefined ? ( <GroupCard>{actionRow(mute)}</GroupCard>
                ) : null}
            {leaving !== undefined ? ( <GroupCard>{actionRow(leaving)}</GroupCard>
                ) : null}
            {leavingDm !== undefined ? ( <GroupCard>{actionRow(leavingDm)}</GroupCard>
                ) : null}
          </>
        )}
      </SheetScroll>
      </>
      )}
    </PageSheet>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    error: {fontSize: font.label, color: color.danger, lineHeight: line.label},
  });
