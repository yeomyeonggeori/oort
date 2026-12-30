import {
  AGENT_INVITE_NOTICE_LIMIT,
  agentArrivalNotices,
  agentInviteNoticesQueryKey,
  isAgentInviteNoticeFrame,
  markInviteNoticeRowsRead,
  type AgentInviteNotice,
} from '@momo/core/features/hostedAgents/inviteNotices';
import {
  listAgentOwnerNotifications,
  markAgentOwnerNotificationRead,
  type AgentOwnerNotification,
} from '@momo/core/lib/api';
import {focusManager, useQueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef} from 'react';

import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';
import {useWorkspaceIdentity, workspaceKeys} from '../workspace/queries';
import {hostedKeys} from './queries';

// =============================================================================
// 내가 받은 초대 알림 (ADR-0162 증보 18 IV7, #8079 · #8126). 웹 `useInviteNotices.ts`와
// 같은 원천 · 같은 코어 함수를 쓴다. 인박스의 줄과 하단 탭 배지 수가 이 읽기 하나를 나눠
// 쓴다: 수가 1인데 줄이 없는 일이 생기지 않는다.
//
// 초대를 받는 서버에서만 묻는다(`agentInvitesEnabled`). 꺼 둔 서버와 옛 서버에는 요청도
// 줄도 없다. 개인 채널의 신호(`InviteNoticesLiveSync`)가 알려 주고, 앱으로 돌아오거나
// 인박스를 다시 열 때 다시 본다.
// =============================================================================

const NONE: readonly AgentOwnerNotification[] = [];
const STALE_MS = 15_000;
const FRAME_WINDOW_MS = 250;

function useNoticeRows(): readonly AgentOwnerNotification[] {
  const {workspaceId} = useSession();
  const identity = useWorkspaceIdentity(workspaceId);
  const open = identity.agentInvitesEnabled;
  const query = useGuardedCachedQuery({
    queryKey: agentInviteNoticesQueryKey(workspaceId),
    queryFn: () => listAgentOwnerNotifications(workspaceId, {limit: AGENT_INVITE_NOTICE_LIMIT}),
    keepPrevious: true,
    staleTime: STALE_MS,
    retry: false,
    enabled: open,
  });
  return open ? (query.data ?? NONE) : NONE;
}

/** 인박스의 「초대를 받고 들어왔어요」, 새것부터. */
export function useAgentArrivals(): readonly AgentInviteNotice[] {
  const rows = useNoticeRows();
  return useMemo(() => agentArrivalNotices(rows, Date.now()), [rows]);
}

/** 읽음을 화면에 먼저 적고 서버에 보낸다. 하나라도 거절되면 서버의 사실로 되돌리고 던진다. */
export function useReadInviteNotices() {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  return useCallback(
    async (ids: readonly string[]): Promise<void> => {
      if (ids.length === 0) return;
      const key = agentInviteNoticesQueryKey(workspaceId);
      await client.cancelQueries({queryKey: key});
      client.setQueryData<AgentOwnerNotification[]>(key, rows =>
        markInviteNoticeRowsRead(rows, ids, Date.now()),
      );
      const sent = await Promise.allSettled(
        ids.map(id => markAgentOwnerNotificationRead(workspaceId, id)),
      );
      const refused = sent.find(one => one.status === 'rejected');
      if (refused === undefined) return;
      void client.invalidateQueries({queryKey: key});
      throw refused.reason;
    },
    [client, workspaceId],
  );
}

/** 인박스 당겨서 새로고침 · 탭 진입 때 초대 알림 목록도 함께 다시 읽는다. */
export function useInvalidateInviteNotices() {
  const {workspaceId} = useSession();
  const client = useQueryClient();
  return useCallback(
    () => client.invalidateQueries({queryKey: agentInviteNoticesQueryKey(workspaceId)}),
    [client, workspaceId],
  );
}

/** 앱 셸에 하나만 선다. 아무것도 그리지 않는다. */
export function InviteNoticesLiveSync(): null {
  const {workspaceId, member} = useSession();
  const {rail, subscriptionsWanted} = useRealtime();
  const client = useQueryClient();
  const memberId = member.id;
  const joinedOnce = useRef(false);
  const scope = `${workspaceId}:${memberId}`;
  const scopeRef = useRef(scope);
  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    joinedOnce.current = false;
  }

  useEffect(() => {
    if (!rail?.subscribePersonal || !subscriptionsWanted) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (!focusManager.isFocused()) return;
      timer ??= setTimeout(() => {
        timer = null;
        if (!focusManager.isFocused()) return;
        for (const queryKey of [
          agentInviteNoticesQueryKey(workspaceId),
          ['hosted-agents', 'agent-invites', workspaceId],
          hostedKeys.connections(workspaceId),
          workspaceKeys.roster(workspaceId),
        ]) {
          void client.invalidateQueries({queryKey});
        }
      }, FRAME_WINDOW_MS);
    };
    const stop = rail.subscribePersonal(memberId, {
      onFrame: frame => {
        if (isAgentInviteNoticeFrame(frame)) refresh();
      },
      onResync: () => {
        if (!joinedOnce.current) {
          joinedOnce.current = true;
          return;
        }
        if (!focusManager.isFocused()) return;
        void client.invalidateQueries({queryKey: agentInviteNoticesQueryKey(workspaceId)});
      },
    });
    const stopFocus = focusManager.subscribe(focused => {
      if (focused) {
        void client.invalidateQueries({queryKey: agentInviteNoticesQueryKey(workspaceId)});
      }
    });
    return () => {
      stop();
      stopFocus();
      if (timer !== null) clearTimeout(timer);
    };
  }, [rail, subscriptionsWanted, memberId, workspaceId, client]);

  return null;
}
