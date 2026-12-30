import {sendRestProbe, startRestProbe} from '@momo/core/features/connection/restProbe';
import {useCallback, useEffect, useRef} from 'react';

import {useOnline} from '../features/inbox/useOnline';
import {useAppForeground} from '../features/readState/useViewingBeat';

// =============================================================================
// 앱을 켜다 서버에 닿지 못했을 때 스스로 다시 잇는다 (#8126). 기기의 인터넷이 돌아오는 것은 `useAuthGate` 가 듣지만, 서버만 잠깐 멈췄던 때에는 아무도 다시 묻지
// 않아 「연결되면 이어서 시도해요」가 빈말이었다.
//
// 로그인을 곧바로 다시 잇지 않고 서버가 살아 있는지부터 조용히 묻는다: 이을 때마다 화면의 말과 단추가 걷혔다 서고, 화면을 읽어 주는 기능이 같은 말을 되풀이한다.
// 켠 뒤의 끊김은 `ConnectionProvider` 가 같은 물음(`restProbe`)으로 맡는다. 되풀이하는 자리는 이 둘뿐이다.
// =============================================================================

const WAITS_MS = [3_000, 6_000, 12_000, 24_000, 30_000];

/** `cut` 인 동안, 앱이 앞에 있고 기기가 붙어 있을 때만 묻는다. 돌려주는 것은 사람이 누르는 다시 시도다: 간격이 처음부터다. */
export function useRejoin(cut: boolean, retry: () => void): () => void {
  const foreground = useAppForeground();
  const online = useOnline();
  // 서버가 살아 있다고 해 놓고 로그인은 못 이었을 때에도 간격은 이어서 는다.
  const asked = useRef(0);
  useEffect(() => {
    if (!foreground) asked.current = 0;
  }, [foreground]);
  const latest = useRef(retry);
  latest.current = retry;
  const asking = cut && foreground && online;
  useEffect(() => {
    if (!asking) return undefined;
    let here = true;
    const stop = startRestProbe({
      waitMs: () => WAITS_MS[Math.min(asked.current, WAITS_MS.length - 1)]!,
      send: async () => {
        asked.current += 1;
        const {status} = await sendRestProbe();
        // 5xx 는 서버 앞의 장비가 대신 한 답이거나 서버가 아직 준비 중이다.
        if (here && status < 500) latest.current();
      },
    });
    return () => {
      here = false;
      stop();
    };
  }, [asking]);
  return useCallback(() => {
    asked.current = 0;
    latest.current();
  }, []);
}
