import type { RosterMember } from "@momo/core/lib/api";
import { isDefaultIdentity, railAssistantBrand, verifiedAgentBrand } from "@momo/core/features/workspace/avatar";

export interface ComposerContextHost {
  online: true;
  text: string;
}

/** #8092 명부에서 실제 작업 기기와 접속을 모두 확인한 코딩 에이전트만. */
export function composerContextHost(agent: RosterMember | null, connected: string): ComposerContextHost | null {
  if (!agent || agent.kind !== "agent" || !agent.hostOnline || isDefaultIdentity(agent) || railAssistantBrand(agent)) return null;
  if (agent.executionPlace !== "local_machine" && verifiedAgentBrand(agent) !== "claude") return null;
  return { online: true, text: connected };
}

/** 띠가 서는가: 인용 중이거나 호스트 칩이 있을 때. */
export function composerContextBandShows(options: {
  quoting: boolean;
  host: ComposerContextHost | null;
}): boolean {
  return options.quoting || options.host !== null;
}
