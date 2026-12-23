import {ApiError, cancelAgentRun} from '@momo/core/lib/api';
import {useCallback, useRef, useState} from 'react';
import {AccessibilityInfo} from 'react-native';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {nudgeRunProgress} from '../agents/agentRunProgressStore';

// 아무도 가져가지 않은 요청을 줄의 메뉴에서 거둔다 (#8126, 예전 「작업 중」 카드의 「취소」 #4285 를 잇는다).
//
// 대화 안의 「취소」는 부른 글이 화면에 있을 때만 닿는다. 여기는 요청의 id 로 바로 거두므로 옛 글이어도 되고, 카드에서처럼 그 대화의 사람이면 누구나 할 수 있다 —
// 되는지는 서버가 정한다. 확인은 메뉴 안에서 한 번이다. 409 는 실패가 아니라 「이미 끝났다」는 답이다(`runCancel.ts`).

export interface CancelStep {
  runId: string;
  channelId: string;
  pending: boolean;
  error: string | null;
}

export function useCancelRequest(workspaceId: string, onDone: (receipt: string) => void): {
  step: CancelStep | null;
  ask: (runId: string, channelId: string) => void;
  confirm: () => void;
  drop: () => void;
} {
  const formatMessage = useFormatMessage();
  const [step, setStep] = useState<CancelStep | null>(null);
  const now = useRef(step);
  now.current = step;
  const ask = useCallback((runId: string, channelId: string) => {
    haptics.warning();
    setStep({runId, channelId, pending: false, error: null});
  }, []);
  // 보낸 요청은 거둘 수 없다. 답이 올 때까지 단계가 서 있는다.
  const drop = useCallback(() => setStep(known => (known?.pending === true ? known : null)), []);
  const confirm = useCallback(() => {
    const asked = now.current;
    if (asked === null || asked.pending) return;
    setStep({...asked, pending: true, error: null});
    const done = (receipt: string) => {
      nudgeRunProgress(asked.channelId);
      setStep(null);
      onDone(receipt);
    };
    cancelAgentRun(workspaceId, asked.runId).then(
      () => {
        haptics.success();
        done(formatMessage('mobile.home.didCancel'));
      },
      (cause: unknown) => {
        const status = cause instanceof ApiError ? cause.status : 0;
        if (status === 409 || status === 404) return done(formatMessage('mobile.home.cancelOver'));
        haptics.error();
        const error = formatMessage(status === 403 ? 'mobile.home.cancelForbidden' : 'mobile.home.cancelFailed');
        AccessibilityInfo.announceForAccessibility(error);
        setStep({...asked, pending: false, error});
      },
    );
  }, [workspaceId, formatMessage, onDone]);
  return {step, ask, confirm, drop};
}
