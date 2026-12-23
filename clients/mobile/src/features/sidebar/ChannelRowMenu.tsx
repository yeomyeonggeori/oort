import {channelActionMenuRef, type ChannelActionItem, type ChannelActionKey} from '@momo/core/features/channels/actionModel';
import React, {type MutableRefObject} from 'react';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {MoreMenu, useActionRows, type MenuOrigin} from '../conversation/MoreMenu';
import type {PressDragSink} from '../conversation/useLongPress';
import type {ChannelRowTarget} from './channelRowActions';
import {RenameChannelSheet} from './RenameChannelSheet';
import type {ChannelRowActions, DmLeaveStepView} from './useChannelRowActions';

// =============================================================================
// 홈의 채널 · DM 줄을 꾹 누르면 줄 곁에 서는 메뉴 (#4229 → #8126, 확정 시안 phone-sheets A 와 같은 결). 누른 줄은 제자리에 남는다.
//
//   첫 장     읽음 처리 / 읽지 않음 · 알림 끄기/켜기 · 링크 복사 · 더 보기
//             (새 첫 화면: 읽음 처리 / 읽지 않음 · 고정 · 알림 · 더 보기 — 줄 대신 미리 보기 카드가 선다)
//   더 보기   이름 바꾸기 · 이름 복사 · ID 복사 · 목록에서 숨기기(DM) / 채널 나가기 · 대화 나가기
//
// 무엇을 내밀지 · 낱말 · 위험색은 코어 표(`channelRowActionItems`)의 답이다 — 웹 줄 메뉴와 같은 표다. 확인과 실패는 메뉴 안에서 한다(`MoreMenu`).
// =============================================================================

export function ChannelRowMenu({
  target,
  origin,
  dragRef,
  pin = null,
  request = null,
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
  /** 메뉴가 열려 있는 줄. 없으면 닫혔다. */
  target: ChannelRowTarget | null;
  origin?: MenuOrigin | null;
  dragRef?: MutableRefObject<PressDragSink | null>;
  /** 새 첫 화면의 고정(#8126). 있으면 첫 장이 읽음 · 고정 · 알림이고 링크 복사는 뒤 장으로 간다. */
  pin?: {pinned: boolean; onPress: () => void} | null;
  /** 이 방에 아무도 가져가지 않은 요청이 있다. 맨 위에서 거둘 수 있다. */
  request?: {asking: boolean; pending: boolean; error: string | null; onAsk: () => void; onConfirm: () => void; onKeep: () => void} | null;
  items: readonly ChannelActionItem[];
  confirmingLeave: boolean;
  isPending: (key: ChannelActionKey) => boolean;
  error: string | null;
  leave: {pending: boolean; error: string | null};
  onRun: (key: ChannelActionKey) => void;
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
  const actions = useActionRows(isPending, onRun, 'channel-sheet');
  const label = target === null ? null : channelActionMenuRef(target.title, target.channel);
  return (
    <>
      <MoreMenu
        open={target !== null && rename === null}
        origin={origin ?? null}
        near={[
          ...(request === null ? [] : [{
            testID: 'channel-sheet-cancel-request',
            icon: 'revert' as const,
            title: formatMessage('mobile.home.cancelRequest'),
            danger: true,
            press: () => request.onAsk(),
          }]),
          ...actions(items, ['mark-read', 'mark-unread']),
          ...(pin === null ? [] : [{
            testID: 'channel-sheet-pin',
            icon: pin.pinned ? 'unpin' as const : 'pin' as const,
            title: formatMessage(pin.pinned ? 'mobile.home.unpin' : 'mobile.home.pin'),
            press: (menu: {closeThen: (then: () => void) => void}) => menu.closeThen(pin.onPress),
          }]),
          ...actions(items, pin === null ? ['mute', 'copy-link'] : ['mute']),
        ]}
        far={actions(items, [...(pin === null ? [] : ['copy-link' as const]), 'rename', 'copy-name', 'copy-id', 'close-dm', 'leave', 'leave-dm'])}
        confirm={
          dmLeave !== null
            ? {kind: 'dm', step: dmLeave, onConfirm: onConfirmDmLeave, onCancel: onCancelDmLeave}
            : confirmingLeave
              ? {kind: 'channel', channelKind: target?.channel.kind, ...leave, onConfirm: onConfirmLeave, onCancel: onCancelLeave}
              : request?.asking === true
                ? {kind: 'request', pending: request.pending, error: request.error, onConfirm: request.onConfirm, onCancel: request.onKeep}
                : null
        }
        error={error}
        accessibilityLabel={label === null ? '' : formatMessage(label.key, label.values as never)}
        dismissLabel={formatMessage('channels.actions.closeSheet')}
        dragRef={dragRef}
        prefix="channel-sheet"
        confirmPrefix="channel"
        testID="channel-action-sheet"
        onClose={onClose}
      />
      {target !== null && rename !== null ? (
        <RenameChannelSheet
          current={target.channel.name ?? target.title}
          rename={rename}
          onConfirm={onConfirmRename}
          onClearFailure={onClearRenameFailure}
          onClose={onClose}
          testIDPrefix="channel-sheet-rename"
        />
      ) : null}
    </>
  );
}
