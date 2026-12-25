import React, {useCallback, useEffect, useState, useSyncExternalStore} from 'react';
import {AccessibilityInfo, LayoutAnimation} from 'react-native';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {usePushPrompt} from '../../push/PushProvider';
import {AppRunsCard} from '../appRuns/AppRunsCard';
import {setAppRunsOn} from '../appRuns/appRuns';
import {useAppRunsStep} from '../appRuns/useAppRuns';
import {isPhoneOnboardingHeld, subscribePhoneOnboardingHeld} from '../onboarding/phoneFlow';
import {markAppRunsTold} from '../onboarding/phoneOnboardingMarks';
import {PRIMER_GATES} from '../releaseNotes/ReleaseNotesSheet';

// =============================================================================
// 홈 맨 위의 자리. 카드는 한 번에 하나다 (#8174, 시안 crash-notice A).
//
//   알림 권한 안내(셸 위의 장) → 「앱이 꺼진 횟수를 보내요」 → 새 버전
//
// 앞의 것이 끝나야 다음 것이 선다. 새 버전 카드는 업데이트할 때까지 서 있어서, 차례가 바뀌면 앞의 카드가 설 자리가 없다.
// 새 목록(`LatestHome` 의 `top`)과 예전 목록(`ListHeaderComponent`)이 이 자리 하나를 나눠 쓴다. 자리를 옮기려면 `card` 만 옮기면 된다.
// =============================================================================

/** 누가 설 차례인가. */
export function homeTopTurn(at: {
  /** 알림 권한 안내나 첫 연결 흐름이 아직 화면을 쥐고 있다. */
  primer: boolean;
  /** 이 사람에게 아직 알리지 않았다(코어 `appRunsStep` 의 `tell`). */
  tell: boolean;
  /** 이 서버가 받는지 묻는 중이다. 새 버전 카드가 먼저 섰다가 밀려나지 않게 기다린다. */
  asking: boolean;
}): 'none' | 'notice' | 'update' {
  if (at.tell) return at.primer ? 'none' : 'notice';
  return at.asking ? 'none' : 'update';
}

/** 홈이 그려진 뒤, 또 맨 위로 돌아온 뒤 이만큼 있다가 자리를 편다. */
const SETTLE_MS = 600;
/** 「보내지 않을게요」가 서 있는 시간(시안 A). */
const RECEIPT_MS = 1_600;
/** 같은 카드의 글만 바꿀 때: 높이만 미끄러진다. 글까지 흐려지게 하면 두 글이 한 줄에 겹쳐 보인다. */
const SWAP = {duration: LayoutAnimation.Presets.easeInEaseOut.duration, update: {type: LayoutAnimation.Types.easeInEaseOut}};

export function useHomeTop({workspaceId, memberId, drawn, atTop, onTop, update}: {
  workspaceId: string;
  memberId: string;
  /** 홈이 보이고 목록이 그려져 있다. */
  drawn: boolean;
  /** 카드가 서는 목록이 모두 맨 위에 있는가. 안 보이는 목록이라도 내려가 있으면 거짓이다: 그 목록의 읽던 줄도 밀린다. */
  atTop: () => boolean;
  /** 목록이 맨 위로 돌아오면 부를 손. 기다리는 카드가 있을 때만 걸려 있다. */
  onTop: React.RefObject<(() => void) | null>;
  /** 새 버전 카드. 없으면 null. */
  update: React.ReactNode;
}): React.ReactNode {
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotionRef();
  const {gate} = usePushPrompt();
  const held = useSyncExternalStore(subscribePhoneOnboardingHeld, isPhoneOnboardingHeld, isPhoneOnboardingHeld);
  const {step, asking} = useAppRunsStep(workspaceId, memberId);
  const turn = homeTopTurn({primer: held || PRIMER_GATES[gate] === true, tell: step === 'tell', asking});
  const glide = useCallback((how: Parameters<typeof LayoutAnimation.configureNext>[0] = LayoutAnimation.Presets.easeInEaseOut) => {
    if (!reduceMotion.current) LayoutAnimation.configureNext(how);
  }, [reduceMotion]);

  /** 지금 자리에 선 것. `off` 는 「끄기」를 누른 뒤 잠깐 서는 한 줄이고, 시간이 지나야 걷힌다. */
  const [shown, setShown] = useState<'none' | 'notice' | 'off'>('none');
  useEffect(() => {
    if (shown !== 'off') return;
    const timer = setTimeout(() => {
      glide();
      setShown('none');
    }, RECEIPT_MS);
    return () => clearTimeout(timer);
  }, [shown, glide]);

  const due = turn === 'notice';
  useEffect(() => {
    if (shown === 'off' || due === (shown === 'notice')) return;
    if (!due) {
      glide();
      setShown('none');
      return;
    }
    if (!drawn) return;
    // 내려가 읽는 중이면 자리를 펴지 않는다: 읽던 줄이 카드만큼 밀린다. 맨 위로 돌아오면 다시 센다.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!atTop()) return;
        glide();
        setShown('notice');
      }, SETTLE_MS);
    };
    wait();
    onTop.current = wait;
    return () => {
      clearTimeout(timer);
      onTop.current = null;
    };
  }, [due, shown, drawn, glide, atTop, onTop]);

  // 새 버전 카드도 맨 위에서만 선다. 이 서버가 받는지 묻는 동안 기다렸다 서므로, 그 사이 내려가 읽던 줄을 밀지 않는다. 알림이 이미 펴 둔 자리에는
  // 바로 이어 선다.
  const offered = update !== null;
  const [risen, setRisen] = useState(false);
  useEffect(() => {
    if (!offered || shown !== 'none') {
      setRisen(offered);
      return;
    }
    if (risen || turn !== 'update' || !drawn) return;
    const rise = () => {
      if (atTop()) setRisen(true);
    };
    rise();
    onTop.current = rise;
    return () => {
      onTop.current = null;
    };
  }, [shown, risen, offered, turn, drawn, atTop, onTop]);

  // 이미 서 있던 새 버전 카드는 알림이 자리를 펼 때까지 그대로 둔다. 그 카드가 먼저 걷히는 것도 읽던 줄을 민다.
  const [stays, setStays] = useState(false);
  const updating = shown === 'none' && risen && (turn === 'update' || stays);
  useEffect(() => setStays(updating), [updating]);

  if (shown === 'none') return updating ? update : null;
  return (
    <AppRunsCard
      off={shown === 'off'}
      onOff={() => {
        glide(SWAP);
        setShown('off');
        markAppRunsTold(memberId);
        setAppRunsOn(false);
        AccessibilityInfo.announceForAccessibility(formatMessage('appRuns.notice.offDone'));
      }}
      onOk={() => markAppRunsTold(memberId)}
    />
  );
}
