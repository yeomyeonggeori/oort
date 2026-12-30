import {reopenDm, type ReadState} from '@momo/core/lib/api';
import type {ReadProjectionPhase} from '@momo/core/features/sidebar/goneDm';
import {useQueryClient} from '@tanstack/react-query';
import {useEffect, useRef} from 'react';

import {applyClosureToReadStates, workspaceKeys} from '../workspace/queries';
import type {DmClosureMode} from './dmVerdicts';

// =============================================================================
// 숨긴 1:1 을 열면 숨김이 풀린다 (ADR-0177 D8 · 증보 2026-12-28, #8126). 웹 `Sidebar` 의 같은 규칙이다.
//
// 서버의 「1:1 열기」는 숨김을 건드리지 않는다. 풀지 않으면 찾아서 연 대화가 나오는 순간 목록에서 도로 사라진다. 찾기 · 얼굴 카드 · 새 대화 · 알림이
// 모두 「지금 열린 대화」 하나로 모이므로 여는 자리마다 붙이지 않고 여기서 본다.
//
//   - 숨긴 적이 있을 때만 쓴다(`closedAtSeq` 가 숫자). 상대가 나간 대화는 풀 것이 없다 — 열려 있는 동안만 보인다.
//   - 열림 하나에 한 번이다. 보고 있는 사이 다른 기기가 숨긴 것을 되돌리지 않는다.
//   - 실패해도 대화는 이미 열려 있다. 말하지 않고, 다음에 열 때 다시 푼다.
// =============================================================================

export function useReopenOpenedDm({workspaceId, openChannelId, mode, phase, byChannel}: {
  workspaceId: string;
  openChannelId: string | null;
  mode: DmClosureMode;
  phase: ReadProjectionPhase;
  byChannel: ReadonlyMap<string, ReadState>;
}): void {
  const client = useQueryClient();
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (openChannelId === null) {
      handled.current = null;
      return;
    }
    // 투영이 와야 숨긴 적이 있는지 안다. 오기 전에 연 대화는 온 뒤에 본다.
    if (phase !== 'ready') return;
    const key = `${workspaceId}:${openChannelId}`.toLowerCase();
    if (handled.current === key) return;
    handled.current = key;
    if (mode !== 'server' || typeof byChannel.get(openChannelId.toLowerCase())?.closedAtSeq !== 'number') return;
    void reopenDm(workspaceId, openChannelId).then(
      () => {
        applyClosureToReadStates(client, workspaceId, openChannelId, null);
        void client.invalidateQueries({queryKey: workspaceKeys.readState(workspaceId)});
      },
      () => undefined,
    );
  }, [workspaceId, openChannelId, mode, phase, byChannel, client]);
}
