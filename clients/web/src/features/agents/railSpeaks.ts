import type { AgentRunProgress } from "@momo/core/lib/api";
import { isOpenRunPhase } from "@momo/core/features/agents/runPhase";
import { requestBundleState, runBundleSnapshot } from "@momo/core/features/timeline/requestBundle";

/**
 * 에이전트와의 1:1에서 이 일의 지금을 입력창 위 줄이 말하는가 (#8126). 앞에 n건 · 받음 · 가져감 · 작업 중 · 일시 정지가 그렇다: 부른 글 아래에는 아무것도
 * 서지 않는다. 승인을 기다리는 일과 끝난 일은 부른 글 아래의 줄이 말한다.
 */
export const railSpeaksFor = (run: AgentRunProgress): boolean =>
  isOpenRunPhase(run.phase) && requestBundleState({ ...runBundleSnapshot(run), run }) !== "approval";
