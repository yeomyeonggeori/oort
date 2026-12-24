import React from 'react';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {QuickAction} from '../../design/QuickActions';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useHuddleHeaderSlot} from './useHuddleHeaderSlot';

/**
 * 프로필 빠른 동작의 「허들」 (#8126). 판정은 대화 머리와 같은 훅이다 — 통화 부품이 없는 판, 허들이 꺼진 서버, 에이전트와의 1:1 에서는 **아무것도
 * 그리지 않는다**(지금 앱은 1단계라 통화 부품이 없다, `productionRuntime.ts`).
 */
export function HuddleQuickAction({
  channelId,
  selfMemberId,
  agentDm,
  offline,
}: {
  channelId: string;
  selfMemberId: string;
  agentDm: boolean;
  offline: boolean;
}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const slot = useHuddleHeaderSlot({channelId, selfMemberId, agentDm, offline});
  if (slot === undefined) return null;
  return (
    <QuickAction
      icon={CONV_ICONS.headphones}
      iconSize={CONV_ICON_SIZE.headphones}
      label={formatMessage('mobile.profile.huddle')}
      accessibilityLabel={slot.label}
      filled={slot.state !== 'idle'}
      busy={slot.state === 'idle' && slot.busy === true}
      disabled={slot.state === 'idle' && slot.disabled === true}
      onPress={slot.state === 'joined' ? slot.onOpen : slot.onPress}
      testID="conversation-info-huddle"
    />
  );
}
