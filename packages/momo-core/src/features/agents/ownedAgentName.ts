import type { LocaleService } from "../../i18n/context";

// =============================================================================
// 누구의 것인지 말하는 에이전트의 처음 이름과 핸들 (#8092). 「이서연의 뮤즈」 `@seoyeon-muse`, 「이서연의 Claude」 `@seoyeon-claude`.
//
// 구독으로 쓰는 에이전트와 데려온 비서가 이 한 곳에서 이름을 얻는다. 사람이 고칠 수 있는 처음 값일 뿐이고, 겹칠 때의 번호는 부르는 쪽이 붙인다.
// =============================================================================

/** 서버의 규칙과 같다: 핸들은 2~32자, 표시 이름은 100자까지. */
export const AGENT_HANDLE_MAX = 32;
const AGENT_NAME_MAX = 100;

export interface AgentNameOwner {
  displayName: string;
  handle: string;
}

/**
 * `<주인의 핸들>-<종류>`. 길면 주인 쪽을 줄이고 번호(`-99`)가 설 자리를 남긴다. 구독 에이전트의 이름을 서버도 짓기 때문에
 * (`default_name_candidates`) 규칙이 그것과 글자까지 같다.
 */
export function ownedAgentHandle(ownerHandle: string, tail: string): string {
  const head = ownerHandle
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, Math.max(2, AGENT_HANDLE_MAX - tail.length - 4));
  return `${head.length < 2 ? "my" : head}-${tail}`;
}

/** 「이서연의 뮤즈」 · 「Seoyeon's Muse」. 이름이 비었으면 핸들로 부르고, 길면 주인 쪽을 줄인다. */
export function ownedAgentName(formatMessage: LocaleService["formatMessage"], owner: AgentNameOwner, assistant: string): string {
  const say = (name: string) => formatMessage("hostedAgents.assistant.ownedName", { owner: name, assistant });
  const name = owner.displayName.trim() || owner.handle;
  const over = [...say(name)].length - AGENT_NAME_MAX;
  return over <= 0 ? say(name) : say([...name].slice(0, -over).join("").trimEnd());
}

/** 겹칠 때의 번호를 붙인 핸들. 번호가 길어져도 32자를 넘지 않는다. */
export function numberedAgentHandle(base: string, number: number): string {
  const tail = number === 1 ? "" : `-${number}`;
  return `${base.slice(0, AGENT_HANDLE_MAX - tail.length)}${tail}`;
}
