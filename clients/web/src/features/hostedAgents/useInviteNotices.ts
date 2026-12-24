import { useCallback, useEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { agentInviteArrival } from "@momo/core/features/hostedAgents/agentInvite";
import {
  AGENT_INVITE_NOTICE_LIMIT,
  agentArrivalNotices,
  agentInviteNoticesQueryKey,
  answeredInviteNotices,
  isAgentInviteNoticeFrame,
  openReuseNotices,
  type AgentInviteNotice,
} from "@momo/core/features/hostedAgents/inviteNotices";
import {
  listAgentOwnerNotifications,
  markAgentOwnerNotificationRead,
  type AgentOwnerNotification,
} from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { useLiveRoomRail, useLiveRooms } from "@/features/notifications/liveRooms";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import type { MessageNewEvent } from "@/lib/realtime";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { hostedListQueryKey, hostedWorkspaceQuery } from "./hostedCredentialScope";

// 내가 받은 초대 알림 (ADR-0162 증보 18 IV7, #8079). 인박스의 줄 · 인박스의 수 · 화면 위 띠가 이 읽기 하나를 나눠 쓴다: 수가 1인데
// 줄이 없는 일이 생기지 않는다.
//
// 초대를 받는 서버에서만 묻는다(`agentInvitesEnabled`). 꺼 둔 서버와 옛 서버에는 요청도 줄도 없다. 되풀이해 묻지 않는다: 개인 채널의
// 신호가 알려 주고(`InviteNoticesLiveSync`), 창으로 돌아올 때 다시 본다.

const NONE: readonly AgentOwnerNotification[] = [];
const STALE_MS = 15_000;
const FRAME_WINDOW_MS = 250;

function useNoticeRows(): readonly AgentOwnerNotification[] {
  const { workspaceId } = useSession();
  // 이 읽기는 다시 시도하지 않고 화면마다 나눠 쓴다. 한 번 실패했다고 띠와 줄을 치우지 않고, 처음부터 못 읽었으면 창으로 돌아올 때 다시 읽는다.
  const workspace = useGuardedCachedQuery({ ...hostedWorkspaceQuery(workspaceId), keepPrevious: true, refetchOnWindowFocus: true });
  const open = workspace.data?.agentInvitesEnabled === true;
  const query = useGuardedCachedQuery({
    queryKey: agentInviteNoticesQueryKey(workspaceId),
    queryFn: () => listAgentOwnerNotifications(workspaceId, { limit: AGENT_INVITE_NOTICE_LIMIT }),
    keepPrevious: true,
    staleTime: STALE_MS,
    refetchOnWindowFocus: true,
    enabled: open,
  });
  return open ? (query.data ?? NONE) : NONE;
}

/** 인박스의 「초대를 받고 들어왔어요」, 새것부터. */
export function useAgentArrivals(): readonly AgentInviteNotice[] {
  const rows = useNoticeRows();
  return useMemo(() => agentArrivalNotices(rows, Date.now()), [rows]);
}

/** 화면 위 띠가 지금 물을 「같은 초대가 한 번 더 쓰였어요」 하나. */
export function useOpenReuseNotice(): AgentInviteNotice | null {
  const rows = useNoticeRows();
  return useMemo(() => openReuseNotices(rows)[0] ?? null, [rows]);
}

/** 읽음을 화면에 먼저 적고 서버에 보낸다. 하나라도 거절되면 서버의 사실로 되돌리고 던진다. */
export function useReadInviteNotices() {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  return useCallback(
    async (ids: readonly string[]): Promise<void> => {
      if (ids.length === 0) return;
      const key = agentInviteNoticesQueryKey(workspaceId);
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<AgentOwnerNotification[]>(key, (rows) =>
        rows?.map((row) => (ids.includes(row.id) && row.readAtMs === undefined ? { ...row, readAtMs: Date.now() } : row))
      );
      const sent = await Promise.allSettled(ids.map((id) => markAgentOwnerNotificationRead(workspaceId, id)));
      const refused = sent.find((one) => one.status === "rejected");
      if (refused === undefined) return;
      void client.invalidateQueries({ queryKey: key });
      throw refused.reason;
    },
    [client, workspaceId]
  );
}

/**
 * 그 초대나 에이전트에 답했다: 「맞아요」이거나, 내보냈다. 띠를 거치지 않고 답해도 띠가 함께 내려가고, 인박스의 「들어왔어요」도 읽은 것이 된다.
 */
export function useAnswerInviteReuse() {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const read = useReadInviteNotices();
  return useCallback(
    (about: { inviteId: string } | { agentMemberId: string }) => {
      const queryKey = agentInviteNoticesQueryKey(workspaceId);
      const answered = () =>
        answeredInviteNotices(client.getQueryData<AgentOwnerNotification[]>(queryKey) ?? [], about).map((notice) => notice.id);
      // 알림이 아직 이 화면에 닿지 않았을 수 있다. 한 번 더 읽어 마저 적는다: 이미 답한 일로 띠가 뒤늦게 서지 않는다.
      // 적지 못했으면 띠가 다시 선다.
      void (async () => {
        await read(answered());
        await client.invalidateQueries({ queryKey });
        await read(answered());
      })().catch(() => undefined);
    },
    [client, read, workspaceId]
  );
}

/**
 * 도착 줄이 실시간으로 서면 누구의 화면이든 명부와 연결 목록을 바로 다시 읽는다. 알림은 초대한 사람에게만 가서, 다른 사람의 화면에서는
 * 막 들어온 에이전트의 인사가 다음 명부 읽기(30초)까지 「나간 멤버」의 말로 보였고, 다른 관리자의 도착 줄에는 「내보내기」가 서지 않았다.
 * 승인 카드와 같은 방을 듣는다(구독은 나눠 쓴다).
 */
function useArrivalLines(): void {
  const { workspaceId, realtime } = useSession();
  const client = useQueryClient();
  const rooms = useLiveRooms(workspaceId, { muted: true });
  const onMessage = useCallback(
    (event: MessageNewEvent) => {
      if (event.type !== "message.new" || agentInviteArrival(event.payload) === null) return;
      void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
      void client.invalidateQueries({ queryKey: hostedListQueryKey(workspaceId) });
    },
    [client, workspaceId]
  );
  useLiveRoomRail({ realtime, workspaceId, rooms }, onMessage);
}

/** 앱 셸에 하나만 선다. 아무것도 그리지 않는다. */
export function InviteNoticesLiveSync() {
  const { workspaceId, session, realtime } = useSession();
  const client = useQueryClient();
  const memberId = session.member.id;
  useArrivalLines();
  useEffect(() => {
    if (!realtime?.subscribePersonal) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // 만들 때와 읽을 때의 신호가 같은 모양이라 뜻을 읽지 않고 다시 묻기만 한다. 들어온 에이전트의 이름(명부)과 도착 줄의
    // 「내보내기」(연결)도 이때 함께 새로워져야 한다.
    const refresh = () => {
      timer ??= setTimeout(() => {
        timer = null;
        for (const queryKey of [
          agentInviteNoticesQueryKey(workspaceId),
          ["hosted-agents", "agent-invites", workspaceId],
          hostedListQueryKey(workspaceId),
          rosterQueryKey(workspaceId),
        ]) {
          void client.invalidateQueries({ queryKey });
        }
      }, FRAME_WINDOW_MS);
    };
    const stop = realtime.subscribePersonal(memberId, {
      onFrame: (frame) => {
        if (isAgentInviteNoticeFrame(frame)) refresh();
      },
      // 처음 이어진 때도 읽는다. 목록은 먼저 읽었는데 소켓이 늦게 이어졌으면(서버를 다시 올리는 때) 그 사이의 신호는 오지 않는다.
      onResync: () => void client.invalidateQueries({ queryKey: agentInviteNoticesQueryKey(workspaceId) }),
    });
    return () => {
      stop();
      if (timer !== null) clearTimeout(timer);
    };
  }, [realtime, memberId, workspaceId, client]);
  return null;
}
