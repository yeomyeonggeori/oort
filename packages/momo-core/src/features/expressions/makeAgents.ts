import type { RosterMember } from "../../lib/api";

// =============================================================================
// 이모티콘을 부탁할 수 있는 에이전트 (#8136). 순수 모듈이다.
//
// 「그림 도구가 있는가」를 말해 주는 칸은 명부에 없다. 그래서 **못 하는 것이 확실한** 에이전트만 빼고, 되는지는 부탁한 결과가 말한다:
//   · 서버의 작업기가 모델만 불러 답하는 에이전트(`shared_runner`·`dedicated_runner`)와 기본 신원(코메토)은 등록 카드를 올릴 길이 없다.
//   · 남의 본인 전용 에이전트는 부를 수 없다.
// 같은 서버의 Hermes(`same_server`)는 서버가 그림을 받아 카드로 올려 주는 하나뿐인 자리라 앞에 선다.
// 자리를 말하지 않는 옛 서버의 에이전트는 빼지 않는다.
// =============================================================================

const SAME_SERVER = "same_server";
const NO_CARD_PLACES: ReadonlySet<string> = new Set(["shared_runner", "dedicated_runner"]);
const OWNER_ONLY = "owner_only";

const same = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase();

export function expressionMakeAgents(members: readonly RosterMember[], viewerId: string): RosterMember[] {
  const able = members.filter(
    (member) =>
      member.kind === "agent" &&
      member.status === "active" &&
      member.defaultIdentity !== true &&
      !NO_CARD_PLACES.has(member.executionPlace ?? "") &&
      (member.callableBy !== OWNER_ONLY || same(member.owner?.id ?? member.ownerHumanId, viewerId)),
  );
  const here = able.filter((member) => member.executionPlace === SAME_SERVER);
  return [...here, ...able.filter((member) => member.executionPlace !== SAME_SERVER)];
}

/** 미리 골라 둘 에이전트: 하나뿐이거나, 같은 서버의 Hermes 가 하나뿐일 때. 아니면 사람이 고른다. */
export function preselectedMakeAgent(agents: readonly RosterMember[]): string {
  const here = agents.filter((member) => member.executionPlace === SAME_SERVER);
  return agents.length === 1 ? agents[0].id : here.length === 1 ? here[0].id : "";
}
