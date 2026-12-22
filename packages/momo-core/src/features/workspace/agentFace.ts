// 에이전트 기본 얼굴의 단 (#8107). 사진이 없는 에이전트는 이 단으로 서로 갈린다.
//
// 단은 **에이전트 id만** 보고 정한다: 이름을 바꿔도, 다른 화면 · 다른 기기에서도 같은 얼굴이다. 색은 여기에 없다 — 각 클라이언트가
// 단마다 자기 토큰을 둔다(웹 `--agent-tone-1..7`). 사람의 여섯 색조와 같은 해시를 쓴다.

/** 얼굴의 단 수. 파랑 다섯(짙은 남색 · 선명한 파랑 · 중간 · 옅은 · 흰 면에 테)과 청록 둘. */
export const AGENT_FACE_TONES = 7;

export type AgentFaceTone = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** 멤버 id의 FNV-1a 32비트. 대소문자를 가리지 않고, 같은 id는 언제나 같은 값이다. */
export function memberIdHash(memberId: string | null | undefined): number {
  const id = (memberId ?? "").toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** 에이전트 id → 1..7. */
export function agentFaceTone(agentMemberId: string | null | undefined): AgentFaceTone {
  return ((memberIdHash(agentMemberId) % AGENT_FACE_TONES) + 1) as AgentFaceTone;
}
