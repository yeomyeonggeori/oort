import { fetchAgentRunDetail, fetchMessages } from "@momo/core/lib/api";
import { remakeSourceOf, triggerSeqOf, type RemakeSource } from "@momo/core/features/expressions/remake";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

/** 카드를 만든 실행에서 부탁한 글을 되찾는다(#8136). 내가 쓴 부탁이 아니거나 그 글이 남아 있지 않으면 없다. */
export function useRemakeSource({ workspaceId, channelId, runId, memberId }: { workspaceId: string; channelId: string; runId: string; memberId: string }): RemakeSource | null {
  const { data } = useGuardedCachedQuery<RemakeSource | null>({
    queryKey: ["expression-remake", workspaceId, runId, memberId],
    enabled: runId !== "",
    staleTime: Infinity,
    queryFn: async () => {
      const run = await fetchAgentRunDetail(workspaceId, runId);
      const seq = triggerSeqOf(run);
      if (seq === null) return null;
      const page = await fetchMessages(workspaceId, channelId, { after: seq - 1, limit: 1 });
      return remakeSourceOf(run, page.messages[0], memberId);
    },
  });
  return data ?? null;
}
