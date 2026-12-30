// `lib/api`가 읽는 받은편지함(`inbox/serverInbox`)도 이 목록을 본다. 여기서 `lib/api`를 부르면 서로 부르는 고리가 생겨서 아무것도 들여오지 않는다.

/**
 * 닫힌 hosted scope 집합 (openapi `HostedAgentScope`).
 *
 * 순서가 화면의 순서다: 접속이 먼저고, 읽기가 쓰기보다 앞이며, 작업 두 줄 다음에
 * 워크스페이스를 건드리는 줄이 **맨 마지막**에 선다. 서버 `HOSTED_AGENT_SCOPES`
 * 와 같은 여덟이고 같은 순서다.
 *
 * `workspace:propose` 는 ADR-0186 D2 가 더한 일곱 번째다. 앞의 여섯이 대화에
 * 대한 권한이라면 이것은 워크스페이스에 대한 권한이고, 그래서 목록의 끝에 혼자
 * 선다 — 다만 그 권한의 내용은 **제안**뿐이다. 실행은 사람이 승인 카드를 눌러야
 * 일어나고, 그때 실행하는 것은 승인한 사람의 권한이다.
 *
 * `workspace:initiate` 는 ADR-0186 증보 v5 U-b 가 더한 여덟 번째이고 그 뒤에 선다:
 * 아무도 부르지 않았는데 에이전트가 **먼저** 소유자와의 대화에 승인 카드를 올리는
 * 권한이다. 기본 요청에는 없고, 이미 연결된 에이전트의 승인 범위는 바뀌지 않는다.
 */
export const HOSTED_AGENT_SCOPES = [
  "agent:port:connect",
  "agent:inbox:read",
  "messages:read",
  "messages:write",
  "agent:jobs:read",
  "agent:runs:callback",
  "workspace:propose",
  "workspace:initiate",
] as const;

export type HostedAgentScope = (typeof HOSTED_AGENT_SCOPES)[number];

export function isHostedScope(value: string): value is HostedAgentScope {
  return (HOSTED_AGENT_SCOPES as readonly string[]).includes(value);
}
