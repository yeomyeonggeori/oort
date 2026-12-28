import type { LocaleService } from "../../i18n/context";
import { uuidEq, type Approval, type Channel } from "../../lib/api";
import { agentInviteJosa } from "../hostedAgents/agentInvite";
import { AGENT_CALL_ACTION } from "../timeline/agentCall";
import { dmPeer, type Directory } from "../workspace/directory";
import { relativeLabel, type FeedItem } from "./model";

/** 다른 사람이 답할 부르기 요청인가. 승인 원장은 방의 모든 대기 승인을 주므로 「내가 할 일」을 세는 자리는 이것을 뺀다. */
export function isOthersAgentCall(approval: Pick<Approval, "workspaceActionId" | "pinnedTargetId">, viewerId: string | undefined): boolean {
  return approval.workspaceActionId === AGENT_CALL_ACTION && approval.pinnedTargetId !== undefined && !uuidEq(approval.pinnedTargetId, viewerId);
}

/**
 * 인박스에 선 에이전트 부르기 요청 (#8126, ADR-0217).
 *
 * 승인 원장은 방의 모든 대기 승인을 주므로, **다른 사람이 답할 요청**도 함께 온다. 그것은 내가 할 일이 아니라서 줄도 배지도 되지 않는다
 * (`null`). 내가 답할 요청은 도구 승인의 말(「되돌릴 수 없음」 · 만료 시각) 대신, 어느 대화에 누구를 들이는지 묻는다. 다른 승인은 받은 그대로다.
 */
export function agentCallItem(
  item: FeedItem,
  approval: Pick<Approval, "workspaceActionId" | "pinnedTargetId" | "channelId" | "createdAtMs">,
  context: {
    formatMessage: LocaleService["formatMessage"];
    viewerId: string | undefined;
    channels: readonly Channel[];
    directory: Directory;
    nowMs: number;
  }
): FeedItem | null {
  if (approval.workspaceActionId !== AGENT_CALL_ACTION) return item;
  const { formatMessage, viewerId, channels, directory, nowMs } = context;
  if (isOthersAgentCall(approval, viewerId)) return null;
  const channel = channels.find((row) => uuidEq(row.id, approval.channelId));
  const peer = channel === undefined || viewerId === undefined ? undefined : dmPeer(channel, directory, viewerId)?.displayName.trim();
  const named = { agent: item.actor, josa: agentInviteJosa(item.actor) };
  const place = peer ? formatMessage("timeline.agentCall.place", { name: peer }) : item.channelLabel;
  return {
    ...item,
    predicate: formatMessage("timeline.agentCall.question", named),
    reason: place,
    note: undefined,
    managedBy: undefined,
    timeLabel: approval.createdAtMs === undefined ? "" : relativeLabel(formatMessage, approval.createdAtMs, nowMs),
    agentCall: {
      place,
      question: formatMessage("timeline.agentCall.inboxQuestion", { ...named, who: peer ? "one" : "other", name: peer ?? "" }),
      scope: formatMessage("timeline.agentCall.scope"),
    },
  };
}
