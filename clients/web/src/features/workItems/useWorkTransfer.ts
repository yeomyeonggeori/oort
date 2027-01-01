import { useCallback, useEffect, useMemo } from "react";
import { useQueries, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { uuidEq } from "@momo/core/lib/api";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import type { Project } from "@momo/core/features/projects/model";
import { workItemQueryKeys } from "@momo/core/features/workItems/api";
import { KeptReadStopped, listKeptWork, type KeptWork } from "@momo/core/features/workItems/transfer";
import { retriesAfter } from "@/app/queryClient";
import { useProjectList } from "@/features/projects/useProjects";
import { MAX_TEAM_BOARD_CHANNELS } from "@/features/workTab/teamBoard/useTeamBoard";

// 옮기기가 서는가, 어디로 옮기나, 채널에 무엇을 남겼나 (#8080, ADR-0236 증보 2027-01-01).
//
// 남긴 줄의 읽기가 기능의 증거이기도 하다. 길을 모르는 옛 서버와 프로젝트를 끈 서버는 모든 채널에 404로 답하고, 그때는 고르는 자리가 서지 않는다.
// 옮긴 사람이 아닌 채널 사람에게는 서버가 신호를 보내지 않는다(프레임은 프로젝트 사람에게만 간다). 그래서 화면을 열 때와 창으로 돌아올 때 업무 목록과 남긴
// 줄을 **함께** 다시 읽는다. 남긴 줄만 새로 읽으면 남이 옮긴 업무의 옛 줄이 목록에 남아 그 줄을 가린다.
//
// 읽은 것은 **채널마다 따로** 둔다. 볼 수 없게 된 채널의 옛 제목은 다른 채널이 늦거나 실패해도 그 답(`null`)이 온 자리에서 걷힌다. 잠깐의 실패에는
// 그 채널의 앞의 줄을 지킨다.

const keptKey = (workspaceId: string) => [...workItemQueryKeys.all(workspaceId), "kept"] as const;
const NO_PROJECTS: readonly Project[] = [];
const NO_LINES: readonly KeptWork[] = [];
type Lines = KeptWork[] | null;
const linesOf = (results: UseQueryResult<Lines>[]) => results.map((r) => r.data);

/** `all`이면 든 채널을 모두 읽는다(거르지 않은 팀 작업). 그 밖에는 기능이 있는지 알 만큼만 읽는다. */
export function useWorkTransfer(workspaceId: string, channels: readonly string[], filtered: string | null, all: boolean, person: boolean) {
  const client = useQueryClient();
  const list = useProjectList(workspaceId, person);
  // 거른 채널은 상한 밖에 있어도 읽는다.
  const ids = useMemo(() => {
    const first = all ? channels : channels.slice(0, MAX_TEAM_BOARD_CHANNELS);
    return filtered === null || first.some((id) => uuidEq(id, filtered)) ? first : [filtered, ...first];
  }, [channels, filtered, all]);
  const enabled = person && workspaceId !== "" && list.projects !== undefined && !list.gone;
  const read = useQueries({
    queries: ids.map((id) => ({
      queryKey: [...keptKey(workspaceId), id],
      queryFn: ({ signal }: { signal: AbortSignal }): Promise<Lines> => listKeptWork(workspaceId, id, signal),
      enabled,
      retry: (count: number, error: unknown) => !(error instanceof KeptReadStopped) && retriesAfter(count, error),
      refetchOnMount: "always" as const,
    })),
    combine: linesOf,
  });
  /** 옮긴 뒤, 또는 옮겨졌는지 모를 때. 프로젝트의 업무도 이 목록 밑이라 함께 다시 읽는다. 내가 빠진 프로젝트로는 옮길 수 없어서 프로젝트 목록도 묻는다. */
  const refresh = useCallback((numbers: readonly number[]) => {
    void client.invalidateQueries({ queryKey: projectQueryKeys.list(workspaceId) });
    void client.invalidateQueries({ queryKey: workItemQueryKeys.lists(workspaceId) });
    void client.invalidateQueries({ queryKey: keptKey(workspaceId) });
    for (const number of numbers) {
      void client.invalidateQueries({ queryKey: workItemQueryKeys.one(workspaceId, number) });
      void client.invalidateQueries({ queryKey: workItemQueryKeys.events(workspaceId, number) });
    }
  }, [client, workspaceId]);
  useEffect(() => {
    // react-query는 탭이 다시 보일 때만 안다. 맥 앱에서 다른 창을 쓰다 돌아오면 창은 줄곧 보였으므로 초점으로 안다.
    const back = () => refresh([]);
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [refresh]);
  const on = person && !list.gone && read.some((lines) => lines != null);
  return {
    /** 옮길 수 있는 곳: 활성 팀 프로젝트. 길이 없으면 비어 있다. */
    targets: useMemo(() => (on ? (list.projects ?? []).filter((p) => !p.archived && p.personalOwnerId === undefined) : NO_PROJECTS), [on, list.projects]),
    /** 보관한 것까지, 내가 든 프로젝트. 옮긴 업무의 이름표가 읽는다. */
    projects: list.projects ?? NO_PROJECTS,
    kept: useMemo(() => (on ? read.flatMap((lines) => lines ?? []) : NO_LINES), [on, read]),
    /** 이 채널은 읽어 보니 옮길 수 없다(기밀 · 보관). 아직 모르는 채널은 서버가 답한다. */
    closed: (channelId: string | null) => channelId !== null && read[ids.findIndex((id) => uuidEq(id, channelId))] === null,
    refresh,
  };
}
