import {useCallback, useEffect, useState} from 'react';

/**
 * iOS 는 다른 Modal(시트 · 공유 시트 · 경고창 · 스캐너)이 떠 있거나 내려가는 중이면 새 Modal 을 거절하고, 거절했다고 알려 주지 않는다(#5417). 사람이 앱 안에서 연
 * 것이 아니라 언제든 그 위로 올 수 있는 시트는, 떴다는 신호(`onShow`)가 이 시간 안에 없으면 걷고 다시 세운다.
 */
const PRESENT_AGAIN_MS = 600;

/** `key` 와 `onShow` 를 그 시트(`PageSheet`)에 그대로 준다. */
export function usePresentAgain(): {readonly attempt: number; readonly onShow: () => void} {
  const [presented, setPresented] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (presented) return undefined;
    const timer = setTimeout(() => setAttempt(current => current + 1), PRESENT_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [presented, attempt]);
  return {attempt, onShow: useCallback(() => setPresented(true), [])};
}
