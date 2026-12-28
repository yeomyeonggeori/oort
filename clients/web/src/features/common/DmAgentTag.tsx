import { useMemo, useSyncExternalStore } from "react";
import {
  dmAgentLeadOf,
  dmAgentsInOrder,
  dmAgentTagText,
  watchDmAgentLeads,
} from "@momo/core/features/agents/dmAgents";
import type { RosterMember } from "@momo/core/lib/api";
import { MemberAvatar } from "@/features/common/MemberAvatar";

/** 이 대화에 함께 있는 에이전트들, 마지막으로 말한 것이 앞이다. 목록과 대화 머리가 같은 앞자리를 읽는다. */
export function useDmAgentsInOrder(channelId: string, agents: readonly RosterMember[]): RosterMember[] {
  const read = () => dmAgentLeadOf(channelId);
  const lead = useSyncExternalStore(watchDmAgentLeads, read, read);
  return useMemo(() => dmAgentsInOrder(agents, lead), [agents, lead]);
}

/**
 * 이름 뒤의 이름표 (#8126, 확정 시안 2 B): 얼굴과 이름, 둘 이상이면 「코메토 +1」. 보이는 표시일 뿐이라 누르는 곳이 아니고 읽히지도 않는다 — 곁의 낭독 이름
 * (`labelSpoken`)이 모두의 이름을 말한다. 크기와 줄어드는 차례는 `tokens.css`의 `agent-tag`다.
 */
export function DmAgentTag({ channelId, agents }: { channelId: string; agents: readonly RosterMember[] }) {
  const ordered = useDmAgentsInOrder(channelId, agents);
  if (ordered.length === 0) return null;
  const { name, more } = dmAgentTagText(ordered);
  return (
    <span aria-hidden="true" className="agent-tag" data-testid="dm-agent-tag" data-agents={ordered.length}>
      <MemberAvatar member={ordered[0]!} size="tag" />
      <span className="truncate">{name}</span>
      {more !== null && <span data-numeric>{more}</span>}
    </span>
  );
}

/** 에이전트가 함께 있는 대화의 이름 한 줄: 보이는 것은 이름(과 핸들) 뒤의 이름표, 읽히는 것은 `spoken` 하나다. */
export function DmNameWithAgents({
  channelId,
  name,
  handle,
  agents,
  spoken,
}: {
  channelId: string;
  name: string;
  handle: string | null;
  agents: readonly RosterMember[];
  /** 「윤서, 코메토 함께」(`labelSpoken`). */
  spoken: string;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="sr-only">{spoken}</span>
      <span aria-hidden="true" className="min-w-0 truncate">
        {name}
      </span>
      {handle !== null && (
        <span aria-hidden="true" className="min-w-0 truncate text-meta font-normal text-ink-muted">
          {handle}
        </span>
      )}
      <DmAgentTag channelId={channelId} agents={agents} />
    </span>
  );
}
