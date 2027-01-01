import type {ChannelActionItem, ChannelActionKey} from '@momo/core/features/channels/actionModel';
import type {QuietChoice} from '@momo/core/features/channels/quiet';
import type {Channel} from '@momo/core/lib/api';
import React from 'react';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {RenameChannelSheet} from '../sidebar/RenameChannelSheet';
import type {ChannelLeaveStep, ChannelRowActions, DmLeaveStepView} from '../sidebar/useChannelRowActions';
import {CONVERSATION_DELEGATE_KEY, CONVERSATION_INFO_KEYS, conversationMenuAccessibleLabel} from './conversationMenu';
import {MoreMenu, useActionRows, type MenuOrigin, type MoreMenuRow} from './MoreMenu';

// =============================================================================
// 대화 머리 ⋮ 가 여는 메뉴 (#4319 → #8126, 확정 시안 phone-sheets A). 그릇 · 움직임 · 확인은 `MoreMenu` 가 지고 여기는 **무엇이 어느 장에 서는가**만 안다.
//
//   첫 장     대화 정보 · 고정한 메시지(개수) · 알림 끄기/켜기 · 작업 맡기기(일대일 에이전트 DM) · 더 보기
//   더 보기   이름 바꾸기 · 링크 복사 · 목록에서 숨기기(DM) / 채널 나가기 · 대화 나가기(사람끼리 1:1, 되돌릴 수 없다 — ADR-0177 증보 D21)
//
// 「사진 · 동영상」은 여기 없다 — 대화 정보의 첫 화면에 바로 선다.
//
// 항목은 이 파일이 정하지 않는다: 알림 · 이름 · 링크 · 숨기기 · 나가기는 부르는 쪽이 코어 표의 답(`conversationMenuActionItems`)을 넘기고, 내밀지 말지도 낱말도
// 위험색도 코어의 것이다. 정보 · 고정은 메뉴가 닫힌 뒤 열리고, 작업 맡기기와 이름 바꾸기는 다른 Modal 이라 이 Modal 이 다 내려간 뒤에 선다(#5417).
// =============================================================================

export function ConversationMoreMenu({
  open,
  origin,
  title,
  kind,
  pinCount,
  onOpenPins,
  onOpenInfo,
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
  open: boolean;
  /** 누른 ⋮ 의 자리. 재지 못했으면 `null` 이고 메뉴만 선다. */
  origin?: MenuOrigin | null;
  /** 대화의 이름 — DM 은 상대 이름, 채널은 `#` 없는 이름. */
  title: string;
  /** 종류. 채널 목록이 오기 전에는 `undefined` 이고 정보 줄은 서지 않는다. */
  kind: Channel['kind'] | undefined;
  /** 고정한 메시지의 수. 아직 모르면 `null` — 세지 않는다. */
  pinCount: number | null;
  onOpenPins: () => void;
  onOpenInfo?: () => void;
  /** 「작업 맡기기」 문. 일대일 에이전트 DM 에서만 준다. */
  onDelegateWork?: () => void;
  items: readonly ChannelActionItem[];
  confirmingLeave: boolean;
  isPending: (key: ChannelActionKey) => boolean;
  error: string | null;
  leave: ChannelLeaveStep;
  /** `quiet` 는 「알림 끄기」에서 고른 만큼이다. */
  onRun: (key: ChannelActionKey, quiet?: QuietChoice) => void;
  onConfirmLeave: () => void;
  onCancelLeave: () => void;
  dmLeave?: DmLeaveStepView | null;
  onConfirmDmLeave: () => void;
  onCancelDmLeave: () => void;
  rename?: ChannelRowActions['rename'];
  onConfirmRename: (name: string) => void;
  onClearRenameFailure: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const actions = useActionRows(isPending, onRun, 'conversation-menu');
  const door = (key: string, icon: MoreMenuRow['icon'], label: string, press: MoreMenuRow['press'], value?: string): MoreMenuRow => ({
    testID: `conversation-menu-${key}`, icon, title: label, value, press,
  });
  const near = [
    ...(onOpenInfo !== undefined && kind !== undefined
      ? [door('info', 'info', formatMessage(kind === 'dm' ? CONVERSATION_INFO_KEYS.dm : CONVERSATION_INFO_KEYS.channel), menu => menu.closeThen(onOpenInfo))]
      : []),
    door('pins', 'pin', formatMessage('timeline.pins.listNone'), menu => menu.closeThen(onOpenPins),
      pinCount !== null && pinCount > 0 ? formatMessage('attachments.mediaList.countShort', {count: pinCount}) : undefined),
    ...actions(items, ['mute']),
    ...(onDelegateWork !== undefined
      ? [door('delegate', 'delegate', formatMessage(CONVERSATION_DELEGATE_KEY), menu => menu.handoff(onDelegateWork))]
      : []),
  ];
  return (
    <>
      <MoreMenu
        open={open && rename === null}
        origin={origin ?? null}
        end
        near={near}
        far={actions(items, ['rename', 'copy-link', 'close-dm', 'leave', 'leave-dm'])}
        confirm={
          dmLeave !== null
            ? {kind: 'dm', step: dmLeave, onConfirm: onConfirmDmLeave, onCancel: onCancelDmLeave}
            : confirmingLeave
              ? {kind: 'channel', channelKind: kind, ...leave, onConfirm: onConfirmLeave, onCancel: onCancelLeave}
              : null
        }
        error={error}
        accessibilityLabel={conversationMenuAccessibleLabel(title, kind, formatMessage)}
        dismissLabel={formatMessage('chat.menu.dismiss')}
        prefix="conversation-menu"
        testID="conversation-menu-sheet"
        onClose={onClose}
      />
      {open && rename !== null ? (
        <RenameChannelSheet
          current={title}
          rename={rename}
          onConfirm={onConfirmRename}
          onClearFailure={onClearRenameFailure}
          onClose={onClose}
          testIDPrefix="conversation-menu-rename"
        />
      ) : null}
    </>
  );
}
