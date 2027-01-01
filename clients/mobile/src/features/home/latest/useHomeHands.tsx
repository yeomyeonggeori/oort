import type {ChannelActionKey} from '@momo/core/features/channels/actionModel';
import {quietBefore, quietReceipt, withQuiet} from '@momo/core/features/channels/quiet';
import {effectiveUnreadStartSeq} from '@momo/core/features/readState/model';
import React, {useCallback, useMemo, useRef} from 'react';
import {StyleSheet, View} from 'react-native';

import {space} from '../../../design/tokens';
import {useLocaleService} from '../../../i18n/useLocaleService';
import {haptics} from '../../../lib/haptics';
import {useHomeDock} from '../../../shell/HomeDock';
import type {MenuOrigin} from '../../conversation/MoreMenu';
import {useMarkRead} from '../../inbox/useInbox';
import type {ChannelRowTarget} from '../../sidebar/channelRowActions';
import type {SidebarRow} from '../../sidebar/rows';
import type {ChannelRowActions, MuteState} from '../../sidebar/useChannelRowActions';
import {ToastBar, useHomeToast} from '../HomeToast';
import type {RowHands} from './homeParts';
import type {Pins} from './usePins';
import type {ReadAhead} from './useReadAhead';

// =============================================================================
// 홈의 줄에서 하는 일 (#8126): 읽음 · 안 읽음으로 · 알림 · 고정과 그 차례. 꾹 누른 메뉴와 화면 읽기의 동작이, 홈의 줄에서도 찾기의 줄에서도 이 손을 쓴다.
//
// 메뉴를 먼저 걷고 줄에서 바꾼다. 무엇이 됐는지는 탭바 위의 한 줄이 말하고, 되돌릴 수 있으면 「되돌리기」가 붙는다.
// =============================================================================

export interface HomeHands {
  /** 줄에 건네는 손. 한 벌뿐이고 늘 지금의 것을 부른다(`LatestRow` 의 memo). 여는 일은 홈과 찾기가 저마다 든다. */
  hands: Omit<RowHands, 'open'>;
  /** 읽음 · 안 읽음 · 알림이면 맡아서 `true` 다. 나머지는 메뉴가 한다. */
  act: (target: ChannelRowTarget, key: ChannelActionKey, mute?: MuteState) => boolean;
  turnPin: (channelId: string) => void;
  movePin: (pane: readonly string[], channelId: string, to: number) => void;
  say: (text: string, undo?: () => void, mark?: React.ReactNode) => void;
  /** 말하는 한 줄. 셸 안에서는 셸이 그리고 여기는 비어 있다. */
  dock: React.ReactNode;
}

export function useHomeHands({visible, undoable, ahead, pins, rowActions, actionTargetFor, onOpenMenu}: {
  /** 줄이 보인다(홈이나 찾기). 떠나면 말하던 것을 거둔다. */
  visible: boolean;
  /** 되돌릴 수 있는 새 홈이다. 옛 서버의 줄에서는 메뉴가 예전처럼 제 일을 한다. */
  undoable: boolean;
  ahead: ReadAhead;
  pins: Pins;
  rowActions: ChannelRowActions;
  actionTargetFor: (row: SidebarRow) => ChannelRowTarget | null;
  onOpenMenu: (target: ChannelRowTarget, origin: MenuOrigin | null) => void;
}): HomeHands {
  const locale = useLocaleService();
  const {formatMessage} = locale;
  const markRead = useMarkRead();
  const {toast, say, clear} = useHomeToast(visible);
  const dock = useHomeDock(
    toast === null ? null : (
      <View pointerEvents="box-none" style={layout.dock}>
        <ToastBar key={toast.id} toast={toast} label={formatMessage('mobile.home.undo')} />
      </View>
    ),
  );
  const failed = useCallback(() => {
    haptics.error();
    say(formatMessage('mobile.home.failed'));
  }, [formatMessage, say]);

  const {ids, set, move} = pins;
  /** `was` 는 누르기 전의 차례다. 고정 풀기를 되돌리면 맨 뒤가 아니라 있던 자리로 돌아간다. */
  const setPin = useCallback((channelId: string, pin: boolean, was: readonly string[], undoing = false) => {
    void set(channelId, pin, undoing ? was : undefined).then(outcome => {
      if (outcome === 'failed') return failed();
      if (outcome === 'full') return say(formatMessage('mobile.home.pinsFull'));
      if (undoing) return clear();
      say(formatMessage(pin ? 'mobile.home.didPin' : 'mobile.home.didUnpin'), () => setPin(channelId, !pin, was, true));
    });
  }, [set, failed, say, clear, formatMessage]);
  const turnPin = (channelId: string) => setPin(channelId, !ids.some(id => id.toLowerCase() === channelId.toLowerCase()), ids);
  const movePin = useCallback((pane: readonly string[], channelId: string, to: number) => {
    void move(pane, channelId, to).then(outcome => {
      if (outcome === 'failed') failed();
    });
  }, [move, failed]);

  const {run} = rowActions;
  const act = (target: ChannelRowTarget, key: ChannelActionKey, mute?: MuteState): boolean => {
    if (!undoable) return false;
    const {readState} = target;
    const id = target.channel.id.toLowerCase();
    if (key === 'mute') {
      const next = mute ?? {muted: !target.muted};
      // 되돌리면 끝나는 때까지 그대로 돌아간다. 그 사이 끝난 기한은 다시 걸지 않는다.
      const undo = () =>
        run(withQuiet(target, next.muted, next.mutedUntilMs), 'mute', again => (again ? clear() : failed()), quietBefore(target, Date.now()));
      run(target, 'mute', ok => (ok ? say(quietReceipt(locale, next, Date.now()), undo) : failed()), next);
      return true;
    }
    if (key === 'mark-unread' && readState !== null) {
      run(target, 'mark-unread', ok => (ok
        ? say(formatMessage('mobile.home.didUnread'), () => {
            void markRead(target.channel.id, readState.latestSeq, 'mark_read_menu').then(() => clear(), failed);
          })
        : failed()));
      return true;
    }
    if (key === 'mark-read' && readState !== null) {
      ahead.hold(id, Math.max(readState.latestSeq, ahead.rows.find(row => row.id === id)?.line?.seq ?? 0));
      run(target, 'mark-read', ok => {
        if (!ok) {
          ahead.letGo(id);
          return failed();
        }
        // 읽은 자리는 뒤로 가지 않는다. 처음 안 읽은 글부터 「안 읽음」을 다시 건다.
        say(formatMessage('mobile.home.didRead'), () => {
          ahead.letGo(id);
          void markRead(target.channel.id, readState.lastReadSeq, 'mark_unread', {markUnreadBeforeSeq: effectiveUnreadStartSeq(readState)}).then(() => clear(), failed);
        });
      });
      return true;
    }
    return false;
  };

  const now = useRef<Omit<RowHands, 'open'>>(null as never);
  now.current = {
    menu: (row, origin) => {
      const target = actionTargetFor(row.row);
      if (target !== null) onOpenMenu(target, origin);
    },
    pin: row => turnPin(row.row.targetId),
    run: (row, key) => {
      const target = actionTargetFor(row.row);
      if (target !== null && !act(target, key)) run(target, key);
    },
  };
  const hands = useMemo<Omit<RowHands, 'open'>>(() => ({
    menu: (row, origin) => now.current.menu(row, origin),
    pin: row => now.current.pin(row),
    run: (row, key) => now.current.run(row, key),
  }), []);
  return {hands, act, turnPin, movePin, say, dock};
}

const layout = StyleSheet.create({dock: {alignItems: 'center', paddingBottom: space.xs}});
