import { useId, useState } from "react";
import { UserMinus } from "lucide-react";
import { removeDmAgent, type Channel } from "@momo/core/lib/api";
import { removableDmAgents } from "@momo/core/features/agents/dmAdmission";
import type { Directory } from "@momo/core/features/workspace/directory";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/design/ui/dropdown-menu";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/**
 * DM 헤더 ⋮ 메뉴 안에 붙는 에이전트 내보내기 구역(#6680).
 * 내보낼 수 있는 에이전트가 없으면 아무것도 그리지 않는다(일반 1:1 · 그룹 DM에는 0줄).
 */
export function DmAgentsMenuSection({
  workspaceId,
  channel,
  directory,
  onChanged,
  onDone,
  showSeparator = true,
}: {
  workspaceId: string;
  channel: Channel;
  directory: Directory;
  onChanged: () => Promise<unknown>;
  onDone: () => void;
  showSeparator?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const labelId = useId();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const agents = removableDmAgents(channel, directory);
  if (agents.length === 0) return null;
  async function remove(agentId: string) {
    setPending(agentId);
    setError(null);
    try {
      await removeDmAgent(workspaceId, channel.id, agentId);
      await onChanged();
      onDone();
    } catch {
      setError(formatMessage("chat.dmAgents.removeFailed"));
    } finally {
      setPending(null);
    }
  }
  return (
    <>
      {showSeparator && <DropdownMenuSeparator />}
      <DropdownMenuGroup aria-labelledby={labelId}>
        <DropdownMenuLabel id={labelId} data-testid="dm-agent-section">
          {formatMessage("chat.dmAgents.description")}
        </DropdownMenuLabel>
        {agents.map((agent) => (
          <DropdownMenuItem
            key={agent.id}
            disabled={pending !== null}
            data-testid="dm-agent-remove"
            onSelect={(event) => {
              event.preventDefault();
              void remove(agent.id);
            }}
          >
            <UserMinus className="size-4 shrink-0" aria-hidden="true" />
            {pending === agent.id
              ? formatMessage("chat.dmAgents.removing")
              : formatMessage("chat.dmAgents.remove", {
                  name: agent.displayName,
                  handle: agent.handle,
                })}
          </DropdownMenuItem>
        ))}
        {error !== null ? (
          <p className="px-2 py-2 text-meta text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </DropdownMenuGroup>
    </>
  );
}
