import { useCallback, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { answerAgentAsk, isGrantConflict, type AskAction } from "@momo/core/features/memory/agentGrantPage";
import { agentTeamMemoryGrantsQueryKey } from "@momo/core/features/memory/agentGrantsApi";
import { projectQueryKeys } from "@momo/core/features/projects/api";

export function useAgentAsk(ws: string, memberId: string, askId?: string) {
  const client = useQueryClient();
  const [answered, setAnswered] = useState<{ws: string; memberId: string; seq?: number; conflict?: boolean}>();
  const mine = answered?.ws === ws && answered.memberId === memberId ? answered : undefined;
  const write = useMutation({
    mutationKey: ["agent-ask", ws, memberId],
    mutationFn: (action: AskAction) => answerAgentAsk(ws, action),
    retry: false,
    networkMode: "always",
    onSuccess(result, action) {
      setAnswered({ws, memberId, seq: action.kind === "enable" && result ? result.seq : undefined});
    },
    onSettled(_, error) {
      if (error && !isGrantConflict(error)) return;
      if (error) setAnswered({ws, memberId, conflict: true});
      void client.invalidateQueries({queryKey: ["inbox", ws]});
      void client.invalidateQueries({queryKey: projectQueryKeys.confirmations(ws)});
      void client.invalidateQueries({queryKey: agentTeamMemoryGrantsQueryKey(ws)});
      void client.invalidateQueries({queryKey: ["memory", "notice", ws]});
    },
  });
  return {
    visible: mine ? mine.seq !== undefined || !!mine.conflict : !!askId,
    conflict: mine?.conflict,
    seq: mine?.seq,
    write,
    expire: useCallback(() => setAnswered({ws, memberId}), [ws, memberId]),
  };
}
