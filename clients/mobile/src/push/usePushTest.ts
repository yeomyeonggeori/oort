import {hidesPushTest, readPushTestOffered, runPushTest} from '@momo/core/features/settings/pushTest';
import {addNotificationReceivedListener} from 'expo-notifications';
import {useCallback, useEffect, useRef, useState} from 'react';

import {useGuardedCachedQuery} from '../query/useGuardedCachedQuery';
import {parsePushEnvelope, pushPayloadOfRequest} from './envelope';
import {usePushOwner} from './pushOwner';

// =============================================================================
// 정말 오는지 눌러 보기 (#4342, 확정 시안 2장 A).
//
// 「방금 왔어요」는 **이 폰이 그 알림을 받았을 때만** 말한다. 서버의 「보냈다」는 Apple 이 받았다는 뜻이라, iOS 가 막은 폰에서도 참이다.
// 알림 계정이 다른 계정이면(#4289) 시험은 이 폰으로 오지 않으므로 줄을 세우지 않는다.
// =============================================================================

export type PushTestView = 'idle' | 'sending' | 'arrived' | 'missed';

/** 서버가 보냈다고 한 뒤 이 폰에 닿기까지 기다리는 만큼. */
const ARRIVE_MS = 10_000;

const wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

export function usePushTest(workspaceId: string, memberId: string): {offered: boolean; view: PushTestView; send: () => void} {
  const owner = usePushOwner({workspaceId, memberId});
  const mine = owner.memberId === memberId;
  const offered = useGuardedCachedQuery<boolean>({
    queryKey: ['push-test-offered', workspaceId],
    queryFn: () => readPushTestOffered(workspaceId),
    enabled: mine,
    retry: false,
  });
  const [view, setView] = useState<PushTestView>('idle');
  const gone = useRef(false);
  const busy = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);

  const send = useCallback(() => {
    if (busy.current) return;
    busy.current = true;
    setView('sending');
    let arrived = false;
    const ear = addNotificationReceivedListener(notification => {
      if (parsePushEnvelope(pushPayloadOfRequest(notification.request))?.reason !== 'test_notification') return;
      arrived = true;
      if (!gone.current) setView('arrived');
    });
    const over = () => arrived || gone.current;
    void (async () => {
      const outcome = await runPushTest(workspaceId, wait, over);
      for (let waited = 0; outcome === 'sent' && waited < ARRIVE_MS && !over(); waited += 500) await wait(500);
      ear.remove();
      busy.current = false;
      if (over()) return;
      // 1분에 셋을 넘겼으면 보내지 않았다: 안 왔다고 하지 않는다.
      setView(outcome === 'busy' || outcome === 'unavailable' ? 'idle' : 'missed');
    })();
  }, [workspaceId]);

  return {offered: mine && offered.data === true && !hidesPushTest(offered.error), view, send};
}
