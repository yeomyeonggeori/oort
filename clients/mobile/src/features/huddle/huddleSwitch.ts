import {uuidEq, type Huddle} from '@momo/core/lib/api';
import type {MessageService} from '@momo/core/i18n/types';
import {Alert} from 'react-native';
import type {HuddleCallValue} from './huddleCallSession';

/** 다른 통화 중에 이 대화의 허들 단추 · 카드를 눌렀을 때 한 번 묻는다(시안 19 U9-6). 기본은 시스템 경고창이다. */
export type ConfirmSwitch = (ask: {title: string; move: string; stay: string}) => Promise<boolean>;

export const alertConfirmSwitch: ConfirmSwitch = ask =>
  new Promise<boolean>(resolve => {
    Alert.alert(ask.title, undefined, [
      {text: ask.stay, style: 'cancel', onPress: () => resolve(false)},
      {text: ask.move, onPress: () => resolve(true)},
    ]);
  });

export interface SwitchAsk {
  title: string;
  move: string;
  stay: string;
}

/** 다른 채널에서 통화 중(`lost` 제외)이면 옮길지 묻는 문장을 만들고, 아니면 `null`이다. */
export function switchAskFor(
  huddle: Pick<HuddleCallValue, 'call' | 'channelTitle'>,
  targetChannelId: string,
  formatMessage: MessageService['formatMessage'],
): SwitchAsk | null {
  const callNow = huddle.call;
  if (callNow === null || callNow.phase === 'lost' || uuidEq(callNow.channelId, targetChannelId)) {
    return null;
  }
  const channel = huddle.channelTitle(callNow.channelId);
  return {
    title: formatMessage('mobile.huddleSwitch.title', {channel}),
    move: formatMessage('mobile.huddleSwitch.move'),
    stay: formatMessage('mobile.huddleSwitch.stay'),
  };
}

/**
 * 대화 머리 단추(`useHuddleHeaderSlot`)와 대화 안 카드(`HuddleRecordRow`)가 함께 쓰는 허들 참가 진입점(시안 19 U9-6 · #2768 H2).
 * 다른 채널에서 통화 중이면 한 번 묻고, 취소하면 지금 통화를 그대로 둔다.
 */
export async function confirmAndStartOrJoin({
  huddle,
  channelId,
  active,
  formatMessage,
  confirmSwitch = alertConfirmSwitch,
}: {
  huddle: Pick<HuddleCallValue, 'call' | 'channelTitle' | 'startOrJoin'>;
  channelId: string;
  active: Huddle | null;
  formatMessage: MessageService['formatMessage'];
  confirmSwitch?: ConfirmSwitch;
}): Promise<boolean> {
  const ask = switchAskFor(huddle, channelId, formatMessage);
  if (ask !== null) {
    const move = await confirmSwitch(ask);
    if (!move) return false;
  }
  await huddle.startOrJoin(channelId, active);
  return true;
}
