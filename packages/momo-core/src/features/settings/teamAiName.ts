// =============================================================================
// 화면이 팀 AI를 부르는 이름 (#8097). 「도우미」라고 하지 않고 그 워크스페이스의 이름으로 부른다.
//
// 이름은 멤버의 지금 표시 이름이 먼저다(팀이 「라봇」으로 바꿨으면 「라봇」). 아직 만들기 전이거나 누구인지 모르면
// 사전의 처음 이름(`teamAi.helper.defaultName`: 코메토 · Cometto)이다. 문장은 사전에 있고, 이름과 그 이름의 받침만 값으로 간다.
// =============================================================================

import type { LocaleService } from "../../i18n/context";
import type { MessageArgs, MessageKey } from "../../i18n/generated/messages";
import { takesFinalForm } from "../../lib/koreanParticle";

/** 팀 AI의 이름(`{agent}`)과 받침(`{josa}`) 둘만 받는 문구의 키. 표가 키를 들고 다닐 때 이 타입으로 좁힌다. */
export type TeamAiNamedKey = {
  [K in MessageKey]: MessageArgs[K] extends { agent: string; josa: string }
    ? Exclude<keyof MessageArgs[K], "agent" | "josa"> extends never
      ? K
      : never
    : never;
}[MessageKey];

export function teamAiNameArgs(agentName: string): { agent: string; josa: "final" | "other" } {
  return { agent: agentName, josa: takesFinalForm(agentName) ? "final" : "other" };
}

/** 번역되는 문장에 넣을 이름. 멤버를 모르거나 이름이 비어 있으면 지금 언어의 처음 이름이다. */
export function teamAiNameOf(
  formatMessage: LocaleService["formatMessage"],
  member: { displayName?: string | null } | null | undefined
): string {
  return member?.displayName?.trim() || formatMessage("teamAi.helper.defaultName");
}
