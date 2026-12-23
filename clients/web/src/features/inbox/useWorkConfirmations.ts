import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { listWorkConfirmations, projectOfWorkFrame, projectQueryKeys } from "@momo/core/features/projects/api";
import type { ServerWorkConfirmation } from "@momo/core/features/inbox/serverInbox";
import { useSession } from "@/app/session";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// 「내 확인 차례」 (#8202, ADR-0236 D10). 사이드바 · 인박스 · 독의 수와 인박스의 줄이 이 읽기 하나를 나눠 쓴다: 수가 1인데 줄이 없는 일이
// 생기지 않는다. 인박스 목록과 따로 읽는 까닭은 인박스를 열지 않아도 수가 맞아야 해서다.
//
// 되풀이해 묻지 않는다. 업무가 바뀌면 개인 채널의 프레임이 알려 주고(`WorkConfirmationsLiveSync`), 이 앱에서 답하면 `useWorkMoves`가 다시
// 읽힌다. 프로젝트에서 빠진 것은 서버가 알리지 않아서, 줄이 서 있는 동안에만 창으로 돌아올 때 다시 묻는다. 프로젝트 기능이 꺼진 서버는
// 프레임을 보내지 않고 칸도 주지 않으므로 처음 한 번 묻고 만다.

const NONE: readonly ServerWorkConfirmation[] = [];
const STALE_MS = 15_000;
const FRAME_WINDOW_MS = 250;

export function useWorkConfirmations() {
  const { workspaceId } = useSession();
  const query = useGuardedCachedQuery({
    queryKey: projectQueryKeys.confirmations(workspaceId),
    queryFn: () => listWorkConfirmations(workspaceId),
    keepPrevious: true,
    staleTime: STALE_MS,
    refetchOnWindowFocus: (read: { state: { data: unknown } }) => ((read.state.data as readonly unknown[] | undefined)?.length ?? 0) > 0,
    enabled: workspaceId !== "",
  });
  return { rows: query.data ?? NONE, isPending: query.isPending, isError: query.isError, refetch: () => void query.refetch() };
}

/** 앱 셸에 하나만 선다. 아무것도 그리지 않는다. */
export function WorkConfirmationsLiveSync() {
  const { workspaceId, session, realtime } = useSession();
  const client = useQueryClient();
  const memberId = session.member.id;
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
        if (projectOfWorkFrame(frame) !== null) refresh();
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
