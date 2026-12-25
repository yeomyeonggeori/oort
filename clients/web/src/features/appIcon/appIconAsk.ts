import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { appIconRunOf, isOver, readAppIconResult, type AppIconAsk, type AppIconResult } from "@momo/core/features/appIcon/model";
import { ApiError, cancelAgentRun, fetchAgentRunSummaries, fetchMessages } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// =============================================================================
// 보낸 부탁이 어떻게 됐나 (#8158). 이모티콘 창(`ComposerMakeAsk`)과 같은 길이다: 그 에이전트의 실행과 그 대화의 글을 읽어 코어가 판정한다.
// 새로 읽는 때는 그 대화에 글이 올 때, 그리고 그물로 몇 초마다. 결과가 서면 멈춘다.
// =============================================================================

export interface SentAppIconAsk extends AppIconAsk {
  channelId: string;
  /** 보낸 글의 순번. 그 뒤에 온 것만 읽는다. */
  seq: number;
}

/** 누가 그릴 수 있나(`GET …/agents/makers?for=app_icon`). 「만들기」가 읽고, 창이 부탁의 결과를 보면 다시 읽게 한다. */
export const appIconMakersKey = (workspaceId: string) => ["app-icon-makers", workspaceId] as const;

const PAGE = 50;
/** 끝났는데 글이 없는 실행은 서버가 한 번 더 해 볼 수 있어서 계속 본다. */
const POLL_MS: Partial<Record<AppIconResult["kind"], number>> = { asked: 2_000, drawing: 5_000, ended: 10_000 };

const runsOf = (workspaceId: string, agentId: string) => fetchAgentRunSummaries(workspaceId, agentId, undefined, PAGE);

/** `watching`이 꺼져 있으면(창이 닫혔다) 읽지 않는다. */
export function useAppIconResult(ask: SentAppIconAsk | null, watching: boolean): AppIconResult {
  const { workspaceId, realtime } = useSession();
  const client = useQueryClient();
  const messageId = ask?.messageId;
  const channelId = ask?.channelId;
  const { data, denied } = useGuardedCachedQuery<AppIconResult>({
    queryKey: ["app-icon-ask", workspaceId, messageId ?? ""],
    enabled: watching && ask !== null,
    keepPrevious: true,
    queryFn: async () => {
      // 실행을 먼저 읽는다: 끝난 실행을 봤으면 그 실행이 남긴 글도 이미 있다.
      const { runs } = await runsOf(workspaceId, ask!.agentId);
      const { messages } = await fetchMessages(workspaceId, ask!.channelId, { after: ask!.seq, limit: PAGE });
      return readAppIconResult(ask!, runs, messages);
    },
    refetchInterval: ({ state }) => POLL_MS[state.data?.kind ?? "asked"] ?? false,
  });
  useEffect(() => {
    if (!realtime || !watching || channelId === undefined) return undefined;
    const refresh = () => void client.invalidateQueries({ queryKey: ["app-icon-ask", workspaceId, messageId] });
    return realtime.subscribeChannel(workspaceId, channelId, { onSubscribed: refresh, onMessage: refresh });
  }, [realtime, client, watching, workspaceId, channelId, messageId]);
  // 그 대화를 더는 읽을 수 없다(401 · 403 · 404).
  if (denied) return { kind: "ended" };
  return data ?? { kind: "asked" };
}

const STOP_TRIES = 5;
/**
 * 부탁을 그만둔다. 실행은 보낸 글보다 조금 늦게 서므로, 안 보이면 잠깐씩 기다려 다시 찾는다. `over`: 그새 끝나서 멈출 것이 없었다. 그
 * 결과는 그대로 읽을 수 있다.
 */
export async function stopAppIconAsk(workspaceId: string, ask: AppIconAsk): Promise<"stopped" | "over"> {
  for (let turn = 0; turn < STOP_TRIES; turn += 1) {
    if (turn > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
    const run = appIconRunOf(ask, (await runsOf(workspaceId, ask.agentId)).runs);
    if (run === undefined) continue;
    if (isOver(run)) return "over";
    try {
      await cancelAgentRun(workspaceId, run.id);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) return "over";
      throw error;
    }
    return "stopped";
  }
  return "stopped";
}
