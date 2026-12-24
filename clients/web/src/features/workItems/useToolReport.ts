import { useEffect } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { listWorkToolLines, removeWorkToolLine } from "@momo/core/features/workItems/api";
import type { WorkItem, WorkToolReport } from "@momo/core/features/workItems/model";
import { latestToolReport, ownsToolReport, toolReportView, type ToolReportView, type WorkToolLine } from "@momo/core/features/workItems/toolReports";
import { ApiError } from "@momo/core/lib/api";
import { retriesAfter } from "@/app/queryClient";
import { useSession } from "@/app/session";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// 내 코딩 도구가 업무에 남긴 줄을 읽고 지운다 (#8080, ADR-0222 증보 K5 · K6).
//
// 새 줄은 실시간 신호를 보내지 않는다(ADR-0236 S9). 업무를 실은 읽기가 새 시각을 가져오면 그때 내 줄도 한 번 다시 읽는다. 새 주기는 없다.
// 남의 업무에서는 아무것도 묻지 않는다: 업무에 실려 온 글이 전부다.

const isGone = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 403);

export interface ToolReportRead {
  view: ToolReportView | null;
  /** 내 줄을 읽지 못했고 받아 둔 것도 없다. 업무에 실려 온 한 줄은 그대로 선다. */
  failed: boolean;
  retry: () => void;
  /** 되돌릴 수 없다. 실패하면 던진다. 이미 없는 줄은 지운 것이다. */
  remove: (lineId: string) => Promise<void>;
}

export function useToolReport(item: WorkItem, me: string, { linesKey, settle }: {
  linesKey: QueryKey;
  /** 지운 뒤, 이 업무를 받아 둔 읽기에 남은 한 줄을 적고 다시 읽힌다. 지운 글이 거기 남지 않게 한다. */
  settle: (left: WorkToolReport | undefined) => Promise<void>;
}): ToolReportRead {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const mine = ownsToolReport(item, me);
  const query = useGuardedCachedQuery<WorkToolLine[]>({
    queryKey: linesKey,
    queryFn: () => listWorkToolLines(workspaceId, item.number),
    enabled: mine,
    keepPrevious: true,
    retry: (count: number, error: unknown) => !isGone(error) && retriesAfter(count, error),
    refetchOnWindowFocus: true,
  });
  // 보호 조회는 읽기가 떠 있는 동안 손으로 뺀 줄을 화면에서 빼지 않는다. 지운 글은 그 답을 기다리지 않고 빠져야 한다.
  const kept = client.getQueryData<WorkToolLine[]>(linesKey);
  const lines = query.data?.filter((line) => kept?.some((k) => k.id === line.id) ?? true);

  const told = item.toolReport?.reportedAtMs ?? null;
  const known = lines && (latestToolReport(lines)?.reportedAtMs ?? null);
  useEffect(() => {
    if (mine && known !== undefined && told !== known) void client.invalidateQueries({ queryKey: linesKey });
    // 업무가 새 시각을 가져온 때만 묻는다. 줄이 바뀐 것은 까닭이 아니다: 답이 어긋나도 되풀이해 묻지 않는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [told]);

  return {
    view: toolReportView(item, me, lines),
    failed: mine && query.isError && lines === undefined,
    retry: () => void query.refetch(),
    remove: async (lineId) => {
      try {
        await removeWorkToolLine(workspaceId, item.number, lineId);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
      }
      await client.cancelQueries({ queryKey: linesKey });
      const left = client.setQueryData<WorkToolLine[]>(linesKey, (old) => old?.filter((line) => line.id !== lineId));
      await settle(latestToolReport(left ?? []));
      void client.invalidateQueries({ queryKey: linesKey });
    },
  };
}
