import { assistantDeadline, assistantStatus, assistantTurn } from "@momo/core/features/agents/assistantStatus";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useAgentWorkingSignals } from "./agentWorkingSignal";
import { useAgentLiveness } from "./useAgentLiveness";
import { useRerenderAt } from "./useRerenderAt";

export function useAssistantStatus(memberId: string | null, channelId?: string) {
  const t = useFormatMessage();
  const { liveness } = useAgentLiveness(memberId);
  const signals = useAgentWorkingSignals();
  const now = Date.now();
  const turn = assistantTurn(signals.values(), memberId, now, channelId);
  useRerenderAt(assistantDeadline(turn, now));
  return assistantStatus(turn, liveness, now, t);
}
