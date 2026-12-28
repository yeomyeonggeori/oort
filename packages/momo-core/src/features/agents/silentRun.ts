import type { AgentLiveness } from "../../lib/api";
import type { ServerRunFacts } from "./workingSignal";

/**
 * 부를 때만 오는 비서(`wake`)는 중간 보고를 하지 않아도 된다. 그래서 맡은 시간이 답 없이 끝나면 작업 중이던 것도 「가져간 뒤 n분째
 * 소식이 없어요」로 말한다(ADR-0162 증보 22 WK9): 근거 줄(`runPhaseDetail`)에 가져간 채 소식이 끊긴 run으로 넘긴다. 다른 에이전트의
 * run은 받은 그대로다.
 */
export function silentRunFacts(
  facts: ServerRunFacts,
  liveness: Pick<AgentLiveness, "wake"> | null | undefined
): ServerRunFacts {
  return liveness?.wake !== undefined && facts.phase === "running" && facts.leaseState === "stale"
    ? { ...facts, phase: "claimed" }
    : facts;
}
