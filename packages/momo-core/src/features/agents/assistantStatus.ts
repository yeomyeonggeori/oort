import type { MessageService } from "../../i18n/types";
import type { AgentLiveness } from "../../lib/api";
import { queuedAhead } from "./runPhase";
import { ASSISTANT_UNSEEN_MS, isUntakenHumanRun } from "./runWaiting";
import { IDLE_CUTOFF_MS, isStaleSignal, type AgentWorkingSignal } from "./workingSignal";

const words = {
  calling: "timeline.memberPanel.phaseReceived",
  working: "timeline.agentRail.working",
  earlier: "timeline.agentRail.earlier",
  unseen: "timeline.agentRail.notSeen",
  disconnected: "common.state.notConnected",
} as const;

export interface AssistantStatus {
  kind: keyof typeof words;
  label: string;
  tone: "muted" | "ok" | "danger";
}

/** #8092. 조용한 호스트나 거절된 호출만으로 연결이 끝났다고 하지 않는다.
 * 승인과 일시 정지는 별도의 결정 카드에서 다룬다. */
export function assistantStatus(
  turn: Pick<AgentWorkingSignal, "state" | "server"> | null | undefined,
  liveness: Pick<AgentLiveness, "state" | "wake"> | null | undefined,
  nowMs: number,
  t: MessageService["formatMessage"]
): AssistantStatus | null {
  const show = (kind: AssistantStatus["kind"]): AssistantStatus => ({
    kind, label: t(words[kind]),
    tone: kind === "disconnected" ? "danger" : kind === "working" ? "ok" : "muted",
  });
  if (liveness?.state === "inactive" || liveness?.wake?.state === "ended") return show("disconnected");
  if (!turn || turn.state === "awaiting_approval") return null;
  const facts = turn.server;
  if (!facts) return show(turn.state === "working" ? "working" : "calling");
  if (facts.phase === "claimed" || facts.phase === "running") {
    return facts.leaseState === "stale" ? null : show("working");
  }
  if (facts.phase !== "queued") return null;
  if ((queuedAhead(facts) ?? 0) > 0 || facts.waitingReason === "earlier_work") return show("earlier");
  if (isUntakenHumanRun(facts) && nowMs >= facts.queuedAtMs + ASSISTANT_UNSEEN_MS) return show("unseen");
  return show("calling");
}

/** 목록과 프로필에는 다른 대화의 글이나 작업 이름을 옮기지 않는다. */
export function assistantTurn(
  signals: Iterable<AgentWorkingSignal>, memberId: string | null, nowMs: number, channelId?: string
): AgentWorkingSignal | undefined {
  if (!memberId) return;
  let latest: AgentWorkingSignal | undefined;
  for (const turn of signals) {
    if (turn.memberId.toLowerCase() !== memberId.toLowerCase() || isStaleSignal(turn, nowMs)) continue;
    if (channelId && turn.channelId.toLowerCase() !== channelId.toLowerCase()) continue;
    if (!latest || turn.lastActivityAtMs > latest.lastActivityAtMs) latest = turn;
  }
  return latest;
}

/** 낱말이 바뀔 때만 목록을 다시 그린다. */
export function assistantDeadline(turn: AgentWorkingSignal | undefined, nowMs: number): number | null {
  if (!turn) return null;
  const deadline = !turn.server ? turn.lastActivityAtMs + IDLE_CUTOFF_MS + 1
    : isUntakenHumanRun(turn.server) ? turn.server.queuedAtMs + ASSISTANT_UNSEEN_MS : null;
  return deadline !== null && deadline > nowMs ? deadline : null;
}
