import {useEffect, useSyncExternalStore} from 'react';
import {AccessibilityInfo} from 'react-native';

import {useFormatMessage} from '../i18n/useFormatMessage';
import {clearPushStuck, pushIsStuck, subscribeRinging} from './pushOwner';

/**
 * 로그인 화면에서 알림 계정을 다른 멤버로 바꿨는데 앞사람의 등록이 서버에 남아, 새 사람의 이 폰이 알림을 받지 못한다(#4289, ADR-0227 D7). 목록에서 뺄 때와 같은 말을 새
 * 화면의 홈이 한다: 그 일을 시킨 로그인 화면은 이미 내려갔다. 등록되면 스스로 걷힌다.
 */
export function usePushStuckNotice(): {readonly notice: string | null; readonly dismissNotice: () => void} {
  const stuck = useSyncExternalStore(subscribeRinging, pushIsStuck);
  const notice = useFormatMessage()('mobile.workspaces.signOutLeft');
  useEffect(() => {
    if (stuck) AccessibilityInfo.announceForAccessibility(notice);
  }, [stuck, notice]);
  return {notice: stuck ? notice : null, dismissNotice: clearPushStuck};
}
