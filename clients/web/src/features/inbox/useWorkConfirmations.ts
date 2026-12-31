import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { agentDefaultAsk } from "@momo/core/features/inbox/needsMe";
import { listWorkWaiting, numberOfWorkFrame, projectOfWorkFrame, projectQueryKeys } from "@momo/core/features/projects/api";
import { isTeamMemoryAdminNotifiedSignal, type HostedSeatInboxRow, type ServerWorkArrival, type ServerWorkConfirmation, type TeamMemoryAdminNotice } from "@momo/core/features/inbox/serverInbox";
import type { ServerInboxSignalItem } from "@momo/core/features/inbox/signalInbox";
import { useSession } from "@/app/session";
import { useReturnRefresh } from "@/features/github/useReturnRefresh";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// 「내 확인 차례」와 「나에게 온 업무」 (#8202, ADR-0236 D10 · 증보 `#work-arrivals`). 사이드바 · 인박스 · 독의 수와 인박스의 줄이 이 읽기 하나를
// 나눠 쓴다: 수가 1인데 줄이 없는 일이 생기지 않는다. 나에게 온 신호와 팀 기억 알림의 수도 같은 응답에서 센다(#8126). 인박스 목록과 따로 읽는 까닭은 인박스를 열지 않아도 수가 맞아야 해서다.
//
// 한 번 묻는 카드가 보일 때만 다른 관리자의 답을 주기적으로 확인한다. 업무가 바뀌면 개인 채널의 프레임이 알려 주고, 이 앱에서 답하면 `useWorkMoves`가 다시 읽힌다. 프로젝트에 들어가거나
// 빠진 것은 서버가 알리지 않아서 창으로 돌아올 때 다시 묻는다. 이 기기에 적어 둔 「프로젝트 기능이 없는 서버」는 보지 않는다: 기능을 나중에 켠
// 서버에서 처음 프로젝트에 들어간 사람은 인박스만 보고는 알 수 없게 된다.

const NO_CONFIRMATIONS: readonly ServerWorkConfirmation[] = [];
const NO_SEATS: readonly HostedSeatInboxRow[] = [];
const NO_ARRIVALS: readonly ServerWorkArrival[] = [];
const NO_SIGNALS: readonly ServerInboxSignalItem[] = [];
const NO_NOTICES: readonly TeamMemoryAdminNotice[] = [];
const STALE_MS = 15_000;
const FRAME_WINDOW_MS = 250;

export function useWorkConfirmations(watchAsk = false) {
  const { workspaceId, session: { member } } = useSession();
  const query = useGuardedCachedQuery({
    queryKey: projectQueryKeys.confirmations(workspaceId),
    queryFn: () => listWorkWaiting(workspaceId, member.id),
    keepPrevious: true,
    staleTime: STALE_MS,
    refetchInterval: q => watchAsk && agentDefaultAsk(q.state.data?.notices) ? 2000 : false,
    // 돌아온 것은 `WorkConfirmationsLiveSync`가 듣는다. 여기서도 물으면 한 번 돌아올 때 두 번 묻는다.
    refetchOnWindowFocus: false,
    enabled: workspaceId !== "",
  });
  return {
    seats: query.data?.seatViewer === member.id ? query.data.seats ?? NO_SEATS : NO_SEATS,
    rows: query.data?.confirmations ?? NO_CONFIRMATIONS,
    arrivals: query.data?.arrivals ?? NO_ARRIVALS,
    signals: query.data?.signals ?? NO_SIGNALS,
    notices: query.data?.notices ?? NO_NOTICES,
    readAt: query.dataUpdatedAt,
    isPending: query.isPending,
    isError: query.isError,
    refetch: () => void query.refetch(),
  };
}

/** 앱 셸에 하나만 선다. 아무것도 그리지 않는다. */
export function WorkConfirmationsLiveSync() {
  const { workspaceId, session, realtime } = useSession();
  const client = useQueryClient();
  const memberId = session.member.id;
  // react-query는 탭이 다시 보일 때만 안다. 맥 앱에서 다른 앱을 쓰다 돌아오면 창은 줄곧 보였으므로 초점으로도 안다. 방금 받은 답이 있으면 묻지
  // 않는다. 시각은 여기서 견준다: 숨은 창의 시계는 늦어서, 조회가 스스로 낡았다고 적기 전에 초점이 먼저 올 수 있다.
  useReturnRefresh(workspaceId !== "", () => {
    void client.refetchQueries(
      { queryKey: projectQueryKeys.confirmations(workspaceId), type: "active", predicate: (query) => Date.now() - query.state.dataUpdatedAt >= STALE_MS },
      { cancelRefetch: false }
    );
  });
  useEffect(() => {
    if (!realtime?.subscribePersonal) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      timer ??= setTimeout(() => {
        timer = null;
        void client.invalidateQueries({ queryKey: projectQueryKeys.confirmations(workspaceId) });
      }, FRAME_WINDOW_MS);
    };
    let joined = false;
    const stop = realtime.subscribePersonal(memberId, {
      onFrame: (frame) => {
        if (isTeamMemoryAdminNotifiedSignal(frame)) {
          void client.invalidateQueries({ queryKey: ["inbox", workspaceId] });
          return refresh();
        }
        const project = projectOfWorkFrame(frame);
        if (project === null) return;
        // 업무 화면은 닫혀 있는 동안 신호를 듣지 못한다. 온 줄을 눌러 열었을 때 받아 둔 옛 사실이 서지 않게 낡았다고 적어 둔다. 여기서 읽지는
        // 않는다: 열려 있으면 그 화면이 읽는다.
        const number = numberOfWorkFrame(frame);
        for (const queryKey of [projectQueryKeys.work(workspaceId, project), projectQueryKeys.done(workspaceId, project), ...(number === null ? [] : [projectQueryKeys.item(workspaceId, number)])]) {
          void client.invalidateQueries({ queryKey, refetchType: "none" });
        }
        refresh();
      },
      // 처음 이어진 것은 방금 읽은 것과 같은 때다. 끊겼다 이어졌을 때만 놓친 것을 읽는다.
      onResync: () => {
        if (joined) refresh();
        joined = true;
      },
    });
    return () => {
      stop();
      if (timer !== null) clearTimeout(timer);
    };
  }, [realtime, memberId, workspaceId, client]);
  return null;
}
