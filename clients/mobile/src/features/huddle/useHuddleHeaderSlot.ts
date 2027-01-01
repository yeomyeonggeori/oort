import {useCallback, useMemo} from 'react';
import {uuidEq} from '@momo/core/lib/api';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {
  callIsHereAndLive,
  huddleIsFull,
  linkOf,
  participantCount,
  type HuddleHeaderSlot,
} from './callModel';
import {useRoomDoor} from '../conversation/roomDoor';
import {useHuddlePeers, useOptionalHuddleCall} from './huddleCallSession';
import {alertConfirmSwitch, confirmAndStartOrJoin, type ConfirmSwitch} from './huddleSwitch';
import {useChannelHuddle} from './useChannelHuddle';

export {alertConfirmSwitch, type ConfirmSwitch} from './huddleSwitch';

/**
 * 대화 머리의 허들 자리(`ConversationHeader`의 `huddle`)가 받을 값을 만든다 — #6423 인계 ⑥의 세 모양(쉬는 중 · 열렸지만 안 들어감 ·
 * 참가 중). **안 서는 때는 `undefined`** 다: 공급자가 없거나 런타임이 없는 판 · 이 서버에 허들이 없을 때 · 아직 읽는 중이거나 읽지
 * 못했을 때 · 오프라인이고 이 대화에 통화가 없을 때 · 에이전트와의 1:1. 없는 기능은 말하지 않는다(시안 19 U8).
 *
 * 연결: `<ConversationHeader huddle={slot} …/>`. 이 대화가 통화가 열린 그 대화이면 `joined`(칩)이고, 다른 대화 · 홈에서는 `open`/`idle`
 * 이며 띠(`HuddleBand`)가 통화를 말한다(U9-6).
 */
export function useHuddleHeaderSlot({
  channelId,
  selfMemberId,
  agentDm = false,
  offline = false,
  confirmSwitch = alertConfirmSwitch,
}: {
  channelId: string;
  selfMemberId: string;
  /** 에이전트 1:1이다. 에이전트는 소리에 들어오지 않는다(D-H7) — 허들 칸이 서지 않는다. */
  agentDm?: boolean;
  offline?: boolean;
  confirmSwitch?: ConfirmSwitch;
}): HuddleHeaderSlot | undefined {
  const formatMessage = useFormatMessage();
  const huddle = useOptionalHuddleCall();
  const peers = useHuddlePeers();
  const channel = useChannelHuddle(channelId, {enabled: !agentDm && (huddle?.available ?? false)});
  const active = channel.active;
  const status = channel.status;
  const refreshing = channel.refreshing;
  const {locked} = useRoomDoor();
  const callNow = huddle?.call ?? null;
  const setCallOpen = huddle?.setCallOpen;
  const toggleMicrophone = huddle?.toggleMicrophone;
  const leave = huddle?.leave;

  const request = useCallback(async () => {
    if (huddle === null || offline) return;
    if (status === 'ready' && active === null && refreshing) return;
    await confirmAndStartOrJoin({
      huddle,
      channelId,
      active,
      formatMessage,
      confirmSwitch,
    });
  }, [active, channelId, confirmSwitch, formatMessage, huddle, offline, refreshing, status]);

  return useMemo((): HuddleHeaderSlot | undefined => {
    if (huddle === null || !huddle.available || agentDm) return undefined;
    if (callIsHereAndLive(callNow, channelId)) {
      const count = Math.max(participantCount(callNow), 1);
      const link = linkOf(callNow);
      const micOff = callNow.muted || callNow.listenOnly;
      const self = peers.find(peer => uuidEq(peer.identity, selfMemberId));
      const label =
        link === 'connecting'
          ? formatMessage('mobile.huddleSlot.joinedConnecting')
          : link === 'reconnecting'
            ? formatMessage('mobile.huddleSlot.joinedReconnecting')
            : link === 'listenOnly'
              ? formatMessage('mobile.huddleSlot.joinedListenOnly')
              : formatMessage(micOff ? 'mobile.huddleSlot.joinedMuted' : 'mobile.huddleSlot.joined', {count});
      const base = {
        state: 'joined' as const,
        count,
        label,
        announce: formatMessage('mobile.huddleSlot.entered', {count}),
        onOpen: () => setCallOpen?.(true),
        menu: {
          muteLabel: formatMessage(callNow.muted ? 'huddles.control.microphoneOn' : 'huddles.control.microphoneOff'),
          leaveLabel: formatMessage('huddles.control.leave'),
          onToggleMute: () => void toggleMicrophone?.(),
          onLeave: () => void leave?.(),
        },
      };
      if (link === 'connecting' || link === 'listenOnly') {
        return {...base, link, micOff, speaking: false};
      }
      if (micOff) {
        return {...base, link, micOff: true, speaking: false};
      }
      return {...base, link, micOff: false, speaking: self?.speaking ?? false};
    }
    if (offline || status !== 'ready') return undefined;
    // 새 말을 받지 않는 1:1이면 시작도 참가도 흐리고 안 눌린다(ADR-0241 D11). 이미 들어가 있는 통화는 위에서 그대로 섰다.
    if (locked) return {state: 'idle', label: formatMessage('huddles.control.start'), disabled: true, onPress: () => {}};
    if (active !== null) {
      const count = active.participants.length;
      const full = huddleIsFull(active);
      return {
        state: 'open',
        label: formatMessage(full ? 'mobile.huddleSlot.openFull' : 'mobile.huddleSlot.open', {count}),
        count,
        full,
        onPress: () => {
          if (!full) void request();
        },
      };
    }
    if (refreshing) {
      // 한 번 준비된 대화(허들 없음)를 다시 읽는 동안에도 같은 자리 · 같은 헤드폰 모양을 유지하고
      // 누름만 막는다(웹 #6468 · #6545와 같은 규칙). 낭독은 「허들 다시 확인 중」 까닭을 전한다.
      return {
        state: 'idle',
        label: formatMessage('huddles.control.rechecking'),
        busy: true,
        disabled: true,
        onPress: () => {},
      };
    }
    return {
      state: 'idle',
      label: formatMessage('huddles.control.start'),
      onPress: () => void request(),
    };
  }, [active, agentDm, callNow, channelId, formatMessage, huddle, leave, locked, offline, peers, refreshing, request, selfMemberId, setCallOpen, status, toggleMicrophone]);
}
