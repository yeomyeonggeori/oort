import type { RosterMember } from "@momo/core/lib/api";
import {
  dmPeerStatusDot,
  type StatusDot,
} from "@momo/core/features/presence/statusDot";
import { useAssistantStatus } from "@/features/agents/useAssistantStatus";
import { useFormatMessage } from "@/i18n/useFormatMessage";

export function useDmStatusDot(
  member: RosterMember | null,
  mayAct: boolean,
  nowMs: number
): StatusDot | null {
  const formatMessage = useFormatMessage();
  const agentId = member?.kind === "agent" ? member.id : null;
  const status = useAssistantStatus(agentId);
  return agentId ? status : dmPeerStatusDot({ formatMessage, member, mayAct, nowMs, liveness: undefined });
}
