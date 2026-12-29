import {focusManager, useQueryClient} from '@tanstack/react-query';
import {useEffect, useRef} from 'react';

import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';
import {workspaceKeys} from './queries';

// =============================================================================
// 개인 채널의 `dm.members.changed` 신호가 오면 대화 목록을 다시 읽는다 (#8126).
//
// - 신호가 몰려도 250ms로 합쳐 `workspaceKeys.channels(workspaceId)`를 한 번만 다시 읽는다.
// - 앱이 뒤에 있을 때는 새로 읽지 않고, 앞으로 올 때의 지금 규칙을 그대로 쓴다.
// - 처음 붙을 때의 첫 `onResync`는 앱을 막 열 때 읽는 목록과 겹치므로 건너뛰고, 다시 붙은 뒤에만 한 번 읽는다.
// - 새 구독을 만들지 않고 `channelRail`이 이미 듣는 개인 채널 구독을 나눠 쓴다.
//
// 아무것도 그리지 않는다.
// =============================================================================

const DEBOUNCE_MS = 250;

export function DmMembersLiveSync(): null {
  const {workspaceId, member} = useSession();
  const {rail, subscriptionsWanted} = useRealtime();
  const client = useQueryClient();
  const memberId = member.id;
  // 첫 연결의 `onResync`만 건너뛴다. 백그라운드 유예 뒤 구독을 내렸다 다시 붙을 때는 재연결로 본다.
  const joinedOnce = useRef(false);
  const scope = `${workspaceId}:${memberId}`;
  const scopeRef = useRef(scope);
  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    joinedOnce.current = false;
  }

  useEffect(() => {
    if (!rail?.subscribeDmMembers || !subscriptionsWanted) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (!focusManager.isFocused()) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (!focusManager.isFocused()) return;
        void client.invalidateQueries({queryKey: workspaceKeys.channels(workspaceId)});
      }, DEBOUNCE_MS);
    };
    const stop = rail.subscribeDmMembers(memberId, {
      onSignal: () => refresh(),
      onResync: () => {
        if (!joinedOnce.current) {
          joinedOnce.current = true;
          return;
        }
        refresh();
      },
    });
    return () => {
      stop();
      if (timer !== null) clearTimeout(timer);
    };
  }, [rail, subscriptionsWanted, memberId, workspaceId, client]);

  return null;
}
