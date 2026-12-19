import type { MessageKey } from "../../i18n/generated/messages";
import type { WorkItemCreatedVia, WorkItemParticipant } from "./model";

// =============================================================================
// 업무 상세의 카드 · 칸 모형(증보 H2 ~ H4, 시안 W1c · W1d · W7 · W12).
// 결정은 승인 카드와 같은 결정 행으로 보낸다(「진행」 = 승인, 「그만」 = 거부).
// 「고치기」는 카드 결과가 아니라 사람의 말(`prompt`) 쓰기다 — `api.ts` `postWorkItemNote`.
// =============================================================================

/** 「요청」 칸 표식. 표식 모양은 각 칸(wh-U1 · mcp-U8)이 그리고, 여기서는 고르기와 열쇠만. */
export type RequestMarker =
  | { kind: "signal" }
  | { kind: "cli" }
  | { kind: "agentOpened" }
  | { kind: "onBehalf"; memberId: string };

export const REQUEST_MARKER_KEY: Record<RequestMarker["kind"], MessageKey> = {
  signal: "workItems.request.signal",
  cli: "workItems.request.cli",
  agentOpened: "workItems.request.agentOpened",
  onBehalf: "workItems.request.onBehalf",
};

/** 신호 → 명령줄(`startedFrom: "cli"` 또는 `createdVia: "dev"`) → 에이전트가 연 업무 → 「○○ 님 요청으로」 차례. */
export function requestMarker(f: {
  startedFrom: "signal" | "cli" | null;
  createdVia?: WorkItemCreatedVia | null;
  requesterIsAgent: boolean;
  onBehalfOfMemberId: string;
}): RequestMarker {
  if (f.startedFrom === "signal") return { kind: "signal" };
  if (f.startedFrom === "cli" || f.createdVia === "dev") return { kind: "cli" };
  if (f.requesterIsAgent) return { kind: "agentOpened" };
  return { kind: "onBehalf", memberId: f.onBehalfOfMemberId };
}

/** 목록 줄의 함께하는 에이전트: 겹친 원 최대 셋 + 넘친 수. 사람은 줄에 그리지 않는다. */
export function rowAgents(participants: readonly WorkItemParticipant[], max = 3): { shown: string[]; more: number } {
  const agents = participants.filter((p) => p.kind === "agent").map((p) => p.memberId);
  return { shown: agents.slice(0, max), more: Math.max(0, agents.length - max) };
}

/**
 * 「제가 맡아도 될까요?」(H3). 「허락」은 결정자(등록한 사람과 집 채널의 활성 비게스트 사람) 누구나,
 * 「아니요」는 등록한 사람만 — 둘 다 서버가 판정해 내려 준다. 칸이 없으면 누를 수 없음으로 읽는다.
 */
export interface ClaimCard { approvalId: string; agentMemberId: string; canAllow: boolean; canDeny: boolean; expiresAtMs: number | null }
export type ClaimAction = "allow" | "deny";
export const CLAIM_ACTION_KEY: Record<ClaimAction, MessageKey> = { allow: "workItems.claim.allow", deny: "workItems.claim.deny" };
export function claimActions(card: Pick<ClaimCard, "canAllow" | "canDeny">): ClaimAction[] {
  const actions: ClaimAction[] = [];
  if (card.canAllow) actions.push("allow");
  if (card.canDeny) actions.push("deny");
  return actions;
}

export type PlanSourceKind = "memory" | "channel" | "repo";
/** 「작업 계획 초안」(H4 ③). 글은 출처 `agent` — 「에이전트 보고」로, 명령 · 링크가 아닌 일반 글로 그린다. */
export interface PlanDraftCard {
  approvalId: string;
  agentMemberId: string;
  revision: number;
  goal: string;
  steps: string[];
  sources: { kind: PlanSourceKind; label: string }[];
  deliverables: string;
  ifBlocked: string;
  canDecide: boolean;
}
export type PlanAction = "proceed" | "revise" | "stop";
export const PLAN_ACTION_KEY: Record<PlanAction, MessageKey> = {
  proceed: "workItems.plan.proceed",
  revise: "workItems.plan.revise",
  stop: "workItems.plan.stop",
};
export const PLAN_SOURCE_KEY: Record<PlanSourceKind, MessageKey> = {
  memory: "workItems.plan.sourceMemory",
  channel: "workItems.plan.sourceChannel",
  repo: "workItems.plan.sourceRepo",
};
/** 판 상한 [추정] 5판(H4 ④) — 넘으면 「진행 · 그만」만 남는다. */
export const PLAN_REVISION_LIMIT = 5;
export function planActions(card: Pick<PlanDraftCard, "revision" | "canDecide">): PlanAction[] {
  if (!card.canDecide) return [];
  return card.revision < PLAN_REVISION_LIMIT ? ["proceed", "revise", "stop"] : ["proceed", "stop"];
}
