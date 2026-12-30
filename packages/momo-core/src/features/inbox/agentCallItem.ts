import type { LocaleService } from "../../i18n/context";
import { uuidEq, type Approval, type Channel } from "../../lib/api";
import { canDecideApproval } from "../approvals/canDecide";
import { agentInviteJosa } from "../hostedAgents/agentInvite";
import { AGENT_CALL_ACTION } from "../timeline/agentCall";
import { waitsForParticipant } from "../timeline/approvalNote";
import { dmPeer, type Directory } from "../workspace/directory";
import { relativeLabel, type FeedItem } from "./model";

/** 다른 사람이 답할 부르기 요청인가. 끝난 승인 목록처럼 `status !== "pending"`인 행에서 남의 부르기만 거를 때 쓴다. */
export function isOthersAgentCall(approval: Pick<Approval, "workspaceActionId" | "pinnedTargetId">, viewerId: string | undefined): boolean {
  return approval.workspaceActionId === AGENT_CALL_ACTION && waitsForParticipant({ id: AGENT_CALL_ACTION, targetMemberId: approval.pinnedTargetId }, viewerId);
}

/**
 * 인박스에 선 에이전트 부르기 요청 (#8126, ADR-0217).
 *
 * 승인 원장은 방의 모든 대기 승인을 주므로, **내가 결정할 수 없는 요청**은 줄도 배지도 되지 않는다
 * (`null`). 내가 답할 요청은 도구 승인의 말(「되돌릴 수 없음」 · 만료 시각) 대신, 어느 대화에 누구를 들이는지 묻는다. 다른 승인은 받은 그대로다.
 */
export function agentCallItem(
  item: FeedItem,
  approval: Pick<Approval, "workspaceActionId" | "pinnedTargetId" | "channelId" | "createdAtMs" | "status" | "canDecide" | "admissionOnly">,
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
  // 막 끝난 요청의 줄은 결과를 말하고 물러난다. 기다리는 요청만 자격을 묻는다.
  const waiting = approval.status === undefined || approval.status === "pending";
  if (isOthersAgentCall(approval, viewerId) || (waiting && !canDecideApproval(approval, viewerId))) return null;
  const channel = channels.find((row) => uuidEq(row.id, approval.channelId));
  const peer = channel === undefined || viewerId === undefined ? undefined : dmPeer(channel, directory, viewerId)?.displayName.trim();
  const named = { agent: item.actor, josa: agentInviteJosa(item.actor) };
  const place = peer ? formatMessage("timeline.agentCall.place", { name: peer }) : item.channelLabel;
  return {
    ...item,
    ...(waiting ? { canDecide: true } : {}),
    predicate: formatMessage("timeline.agentCall.question", named),
    reason: place,
    note: undefined,
    managedBy: undefined,
    timeLabel: approval.createdAtMs === undefined ? "" : relativeLabel(formatMessage, approval.createdAtMs, nowMs),
    agentCall: {
      place,
      question: formatMessage("timeline.agentCall.inboxQuestion", { ...named, who: peer ? "one" : "other", name: peer ?? "" }),
      scope: formatMessage(approval.admissionOnly === true ? "timeline.agentCall.scopeAfterOnly" : "timeline.agentCall.scope"),
    },
  };
}
