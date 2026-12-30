import type { RosterMember } from "../../lib/api";
import { asciiAliases } from "./helperAliases";
import { mentionTokenAt } from "./mentionSyntax";

// =============================================================================
// 이 메시지가 부르는 에이전트가 누구인가 (ADR-0134 D1).
//
// 한 메시지가 만들어 내는 요청의 개수는 그 메시지가 부른 에이전트의 수와 같다. 입력칸의 「보내도 답하지 않아요」 한 줄, 개인 에이전트
// 호출, 폰의 요청 고리가 이 함수 하나로 누구를 불렀는지 센다.
//
// 매칭은 사람 이름이 아니라 핸들로만 한다. 이 워크스페이스에는 김인턴이 둘
// (사람 @intern-kim, 에이전트 @kim-intern) 있으므로, 표시 이름으로 고르면
// 사람을 부르거나 엉뚱한 에이전트를 고르게 된다.
// =============================================================================

/** 텍스트에 실제로 적힌 @핸들들, 등장 순서대로, 중복 없이. */
export function mentionedHandles(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    const token = mentionTokenAt(text, at);
    if (token === null) continue;
    at = token.end - 1;
    const { handle } = token;
    if (seen.has(handle)) continue;
    seen.add(handle);
    out.push(handle);
  }
  return out;
}

/**
 * 이 텍스트가 부르는 활성 에이전트들. 사람 멘션과 존재하지 않는 핸들은 뺀다.
 *
 * 존재하지 않는 핸들을 빼는 이유는 서버도 그것으로 run을 만들지 않기 때문이다.
 * 오타 하나가 "에이전트가 여러 명입니다"로 읽히면, 사람은 자기가 고른 값이
 * 왜 막혔는지 알 수 없다.
 */
export function mentionedAgents(
  text: string,
  members: RosterMember[]
): RosterMember[] {
  const handles = mentionedHandles(text);
  if (handles.length === 0) return [];
  const byHandle = new Map<string, RosterMember>();
  // 별칭(ADR-0201 v2 H2): 서버가 이미 「실제 멤버가 이긴다」를 지키지만(H2-4), 화면도
  // 같은 규칙으로 판정해야 두 답이 갈리지 않는다. 누구든(사람 포함) 그 이름을 핸들로 쓰면
  // 별칭은 아무도 부르지 않는다. 한글 별칭은 멘션 문법이 읽지 못하므로 `asciiAliases` 만.
  const realHandles = new Set(
    members
      .filter((member) => member.status !== "deleted")
      .map((member) => member.handle.toLowerCase())
  );
  for (const member of members) {
    if (member.kind !== "agent" || member.status !== "active") continue;
    for (const alias of asciiAliases(member)) {
      if (!realHandles.has(alias)) byHandle.set(alias, member);
    }
  }
  for (const member of members) {
    if (member.kind !== "agent" || member.status !== "active") continue;
    byHandle.set(member.handle.toLowerCase(), member);
  }
  const out: RosterMember[] = [];
  const picked = new Set<string>();
  for (const handle of handles) {
    const member = byHandle.get(handle);
    // `@oort @oort-helper` 는 한 멤버를 두 번 부른 것이다. run도 하나다.
    if (member && !picked.has(member.id)) {
      picked.add(member.id);
      out.push(member);
    }
  }
  return out;
}
