import { useAssistantStatus } from "./useAssistantStatus";
import type { AssistantStatus } from "@momo/core/features/agents/assistantStatus";
import { cn } from "@/design/lib/cn";
import { useAgentLiveness } from "./useAgentLiveness";
import { WakeAgentButton } from "./WakeAgentButton";

export function AssistantChip({ status, className }: { status: AssistantStatus; className?: string }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1 rounded-full px-2 text-timestamp",
      status.kind === "disconnected" ? "bg-danger-soft text-danger" : "bg-muted-soft text-ink", className)}
      data-testid="agent-liveness" data-state={status.kind} data-tone={status.tone}>
      {status.kind === "unseen" && <span aria-hidden="true" className="size-2 shrink-0 rounded-full border border-current" />}
      <span className="min-w-0 truncate">{status.label}</span>
    </span>
  );
}

export function AgentLivenessLabel({ agentId, channelId, className }: { agentId: string | null; channelId?: string; className?: string }) {
  const status = useAssistantStatus(agentId, channelId);
  return status ? <AssistantChip status={status} className={className} /> : null;
}

/**
 * 라벨과 「다시 깨우기」를 한 덩어리로(에이전트 헤더·작업 패널 머리). 버튼은 owner/admin이
 * 눌러도 되는 상태에서만 서고, 그렇지 않으면 라벨만 남는다. 부르면 신호가 닿는 비서(`ready`) 옆에는
 * 깨울 까닭이 없다. 아직 받지 않은 부름의 줄은 따로 권한다(`MessageRunStatus`).
 */
export function AgentLivenessBar({
  agentId,
  className,
}: {
  agentId: string | null;
  className?: string;
}) {
  const { liveness } = useAgentLiveness(agentId);
  if (agentId === null || liveness === null || liveness === undefined) return null;
  return (
    <div
      className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1", className)}
      data-testid="agent-liveness-bar"
    >
      <AgentLivenessLabel agentId={agentId} />
      {liveness.wake?.state !== "ready" && (
        <WakeAgentButton agentId={agentId} state={liveness.state} wake={liveness.wake} />
      )}
    </div>
  );
}
