import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { recallAgentRun, recallRefused, recallSent, recallView, restsAgent, type RecallAnswer } from "@momo/core/features/agents/recall";
import type { AgentRunProgress } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { nudgeRunProgress } from "./agentRunProgressStore";
import { useRerenderAt } from "./useRerenderAt";

/**
 * 아무도 안 가져간 부름을 다시 알리는 단추 (#8092). 누가 · 언제 누를 수 있는지는 서버가 정해 진행 답에 싣고(`recallView`), 여기서는 역할도 연결도 보지
 * 않는다. 누르면 단추 자리에 「다시 불렀어요」가 서고, 다음에 부를 수 있는 때가 되면 단추가 돌아온다.
 */
export function RecallButton({ run }: { run: AgentRunProgress }) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  // 줄은 승인 물음에 자리를 내줬다 돌아온다. 그 사이 쉬는 시간을 잊지 않게 비서마다 하나 적어 둔다.
  const kept = ["assistant-recall", workspaceId, run.agentMemberId];
  const [answer, setAnswer] = useState<RecallAnswer | null>(() => client.getQueryData<RecallAnswer>(kept) ?? null);
  const box = useRef<HTMLDivElement>(null);
  const flying = useRef(false);
  const pressed = useRef(false);

  const settle = (next: RecallAnswer) => {
    flying.current = false;
    if (restsAgent(next)) client.setQueryData(kept, next);
    setAnswer(next);
    // 그사이 가져갔거나 깨울 길이 없어졌으면 줄이 달라진다. 다음 박자(30초)를 기다리지 않는다.
    nudgeRunProgress(run.channelId);
  };
  const call = useMutation({
    mutationFn: (runId: string) => recallAgentRun(workspaceId, runId),
    onSuccess: (sent, runId) => settle(recallSent(runId, sent, Date.now())),
    onError: (error, runId) => settle(recallRefused(runId, error, Date.now())),
  });
  const { offer, note, redrawAtMs } = recallView(run, answer, Date.now());
  useRerenderAt(redrawAtMs);

  // 누른 단추가 사라지면 초점이 갈 곳을 잃는다. 같은 자리가 받는다.
  useEffect(() => {
    if (offer || !pressed.current) return;
    pressed.current = false;
    if (document.activeElement === document.body) box.current?.focus();
  }, [offer]);

  return (
    <div ref={box} tabIndex={-1} className="ml-1 flex shrink-0 items-center gap-1 rounded-sm focus-visible:focus-ring" data-testid="recall-agent">
      {offer && (
        <Button type="button" variant="secondary" size="sm" className="tap-target gap-1 px-2" disabled={call.isPending}
          onClick={() => {
            if (flying.current) return;
            flying.current = true;
            pressed.current = true;
            call.mutate(run.id);
          }} data-testid="recall-agent-button">
          <RotateCcw aria-hidden="true" />
          <span className="max-w-action-sm truncate">{formatMessage("timeline.agentRail.recall")}</span>
        </Button>
      )}
      {/* 낭독 자리는 늘 서 있고 말만 바뀐다. 좁은 칸에서는 두 줄로 서고(칸의 높이 안), 자리는 앞의 줄이 내준다. */}
      <span role="status" className={cn("line-clamp-2 break-keep text-timestamp @max-lg:max-w-action-sm", note?.failed ? "text-danger" : "text-ink-muted")} data-testid="recall-agent-note">
        {note && formatMessage(note.key)}
      </span>
    </div>
  );
}
