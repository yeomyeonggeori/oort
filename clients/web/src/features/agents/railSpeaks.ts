import type { AgentRunProgress } from "@momo/core/lib/api";
import { isOpenRunPhase } from "@momo/core/features/agents/runPhase";

/**
 * 에이전트와의 1:1에서 이 일의 지금을 입력창 위 줄이 말하는가 (#8126). 열려 있는 일은 모두 그렇다: 부른 글 아래에는 아무것도 서지 않는다. 승인을 기다리는 일은
 * 승인 카드가 묻고, 카드가 화면 밖이면 입력창 위 줄이 말한다. 끝난 일만 부른 글 아래의 줄이 말한다.
 */
export const railSpeaksFor = (run: AgentRunProgress): boolean => isOpenRunPhase(run.phase);
