import type { AgentRunProgress, Approval } from "../../lib/api";
import { approvalOpensOnCard } from "../inbox/model";
import { AGENT_CALL_ACTION } from "../timeline/agentCall";
import { runBundleSnapshot, type RequestBundleSnapshot } from "../timeline/requestBundle";
import { canDecideApproval } from "./canDecide";

// =============================================================================
// 한 대화에서 에이전트가 묻고 있는 것들 (#8066). 입력창 위 한 줄과 채널 줄의 점이 이 판정 하나를 읽는다.
//
// 재료는 둘이고 몫이 다르다:
//   승인 원장(`GET …/approvals?status=pending`)  무엇이 아직 묻고 있나, 어느 차례인가, 카드가 어디 있나.
//   run 진행의 `bundle`                        보는 사람이 결정할 수 있나, 그 자리에서 되나, 물음 한 문장.
//
// 서버가 말하지 않은 것은 지어내지 않는다: `bundle`이 이 승인의 것이 아니면 자격은 「모름」이고, 모르는 물음은 단추 대신
// 카드로 보낸다(인박스 배지가 세는 규칙과 같다 — 서버가 「못 한다」고 한 것만 뺀다).
// =============================================================================

/** 카드에 못 박힌 사람 본인만 결정하는 행동. 서버의 `RequestingMember` · `DmParticipant` 행동과 같은 목록이다. */
const PERSON_DECIDED_ACTION_IDS: ReadonlySet<string> = new Set([
  "member.avatar.set",
  "member.display_name.set",
  "expression.set.plan",
  AGENT_CALL_ACTION,
]);

export interface ChannelAsk {
  approvalId: string;
  channelId: string;
  /** 물은 에이전트. */
  agentMemberId: string;
  /** 이 물음이 멈춰 세운 run. 부른 글 아래 장(#8075)이 제 물음을 찾는다. */
  runId?: string;
  /** 물음 한 문장(서버가 쓴 것). 모르면 null. */
  question: string | null;
  /** 내가 답할 물음인가(서버가 「못 한다」고 하지 않았고, 다른 사람을 못 박은 카드도 아니다). */
  mine: boolean;
  /** 이 자리에서 승인 · 거부할 수 있는가. 거짓이면 카드를 열어서 결정한다. */
  inline: boolean;
  /** 진행이 이 승인을 아직 말하지 않았다(원장이 먼저 왔다). 부르는 쪽이 진행을 한 번 당겨 읽는다. */
  unread: boolean;
  /** 서버가 카드에 못 박은 결정자. 모르면 없다. */
  deciderMemberId?: string;
  /** 승인 카드 글. 없으면 채널만 연다. */
  messageId?: string;
  expiresAtMs?: number;
  /** 에이전트를 이 대화에 부르는 요청이다(ADR-0217). 대화 가운데의 줄이 묻고 답받는다(#8126). */
  agentCall?: true;
}

/**
 * 줄 안에서 바로 결정해도 되는가: 서버가 `inline` · 「할 수 있다」 · 묻는 문장을 모두 준 때만이다. 부른 글 아래 장과 입력창 위 줄이
 * 이 함수 하나를 읽어 같은 승인에 다른 답을 내지 않는다.
 */
export function decidesInLine(
  bundle: Pick<RequestBundleSnapshot, "approvalId" | "canDecide" | "decisionMode" | "intent"> | undefined
): boolean {
  return (
    bundle?.approvalId !== undefined &&
    bundle.canDecide === true &&
    bundle.decisionMode === "inline" &&
    bundle.intent !== undefined &&
    /[?？](?:\s*·|\s*$)/.test(bundle.intent)
  );
}

const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** 오래된 물음이 앞이다. 시각을 모르는 옛 서버에서는 id(uuidv7)가 시각을 대신한다. */
function byAsked(a: Approval, b: Approval): number {
  if (a.createdAtMs !== undefined && b.createdAtMs !== undefined && a.createdAtMs !== b.createdAtMs) {
    return a.createdAtMs - b.createdAtMs;
  }
  return a.id.toLowerCase().localeCompare(b.id.toLowerCase());
}

export interface ChannelAskInput {
  channelId: string;
  /** 대기 중인 승인 원장(채널 너머). */
  approvals: readonly Approval[];
  /** 이 대화의 run 진행. */
  runs: readonly AgentRunProgress[];
  viewer: { id: string; kind: "human" | "agent" };
  nowMs: number;
  /** 이 화면에서 이미 결정한 승인인가(원장이 따라오기 전). */
  settled?: (approvalId: string) => boolean;
}

/** 이 대화에서 아직 답을 기다리는 물음들, 오래된 순. */
export function channelAsks(input: ChannelAskInput): ChannelAsk[] {
  const out: ChannelAsk[] = [];
  const pending = input.approvals.filter(
    (approval) =>
      approval.status === "pending" &&
      same(approval.channelId, input.channelId) &&
      (approval.expiresAtMs === undefined || approval.expiresAtMs > input.nowMs) &&
      input.settled?.(approval.id) !== true
  );
  for (const approval of pending.sort(byAsked)) {
    const run = input.runs.find((candidate) => same(candidate.id, approval.runId));
    const snapshot = run === undefined ? undefined : runBundleSnapshot(run);
    const bundle = same(snapshot?.approvalId, approval.id) ? snapshot : undefined;
    // 진행이 원장보다 새롭다: 서버가 이 승인이 끝났다고 말했으면 더는 묻는 것이 아니다.
    if (bundle?.status !== undefined && bundle.status !== "pending") continue;
    const decider =
      approval.workspaceActionId !== undefined && PERSON_DECIDED_ACTION_IDS.has(approval.workspaceActionId)
        ? approval.pinnedTargetId
        : undefined;
    const canDecide = canDecideApproval(approval, input.viewer.id);
    const mine =
      input.viewer.kind === "human" &&
      canDecide &&
      bundle?.canDecide !== false &&
      (approval.canDecide !== undefined || decider === undefined || same(decider, input.viewer.id));
    out.push({
      approvalId: approval.id,
      channelId: approval.channelId,
      agentMemberId: approval.requestedBy,
      ...(approval.runId ? { runId: approval.runId } : {}),
      question: bundle?.intent ?? null,
      unread: bundle === undefined,
      mine,
      inline:
        mine &&
        approval.decisionMode !== "open" &&
        decidesInLine(bundle) &&
        approval.execution === undefined &&
        !approvalOpensOnCard(approval),
      ...(decider !== undefined ? { deciderMemberId: decider } : {}),
      ...(approval.requestMessageId !== undefined ? { messageId: approval.requestMessageId } : {}),
      ...(approval.expiresAtMs !== undefined ? { expiresAtMs: approval.expiresAtMs } : {}),
      ...(approval.workspaceActionId === AGENT_CALL_ACTION ? { agentCall: true as const } : {}),
    });
  }
  return out;
}

/**
 * 줄에 세울 내 물음 하나와 남은 수. 가장 오래된 것이 서고, 이미 서 있던 물음(`shownId`)은 답할 때까지 자리를 지킨다 — 손이 가는
 * 사이에 다른 물음의 단추로 바뀌지 않는다.
 */
export function leadAsk(
  asks: readonly ChannelAsk[],
  shownId: string | null
): { ask: ChannelAsk; more: number } | null {
  const mine = asks.filter((ask) => ask.mine);
  if (mine.length === 0) return null;
  const kept = shownId === null ? undefined : mine.find((ask) => same(ask.approvalId, shownId));
  return { ask: kept ?? mine[0]!, more: mine.length - 1 };
}
