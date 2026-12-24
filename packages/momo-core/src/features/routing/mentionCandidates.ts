import type { RosterMember } from "../../lib/api";
import { rosterPaused } from "../agents/agentOps";
import { matchedAlias } from "./helperAliases";

/** `@` 목록 하나가 보이는 줄 수. 화면을 덮지 않는 길이다. */
export const MENTION_CANDIDATE_LIMIT = 6;

/**
 * `@` 뒤에 친 글자로 부를 멤버를 고른다. 웹과 폰이 함께 쓴다.
 *
 * - 활성 멤버의 핸들 · 표시 이름을 부분일치로 좁히고, 별칭이 맞춘 멤버(도우미)가 앞에 온다. 그 밖의 차례는 명부 그대로다.
 * - **멈춘 에이전트는 사람과 움직이는 에이전트 뒤에 선다** (#8079). 명부는 이름 차례라 취소하거나 시간이 지난 초대, 내보낸 에이전트가
 *   앞의 여섯 줄을 모두 채우고 사람이 하나도 안 보였다. 명부의 표시는 「멈춤」 하나라 주인이 잠시 멈춘 것과 가를 수 없다.
 * - **이름을 다 쳐도 앞에 서지는 않는다.** 「내보내고 새로 초대」는 늘 멈춘 `@hermes`와 움직이는 `@hermes-2`를 남긴다. `@hermes`를 다 친
 *   사람이 부르려는 것은 움직이는 쪽이다. 대신 핸들이나 이름을 다 친 멈춘 에이전트 하나는 맞는 사람이 많아도 마지막 줄에 선다.
 */
export function matchMentionMembers(
  members: readonly RosterMember[],
  query: string,
  limit = MENTION_CANDIDATE_LIMIT
): RosterMember[] {
  const needle = query.trim().toLowerCase();
  const alias: RosterMember[] = [];
  const named: RosterMember[] = [];
  const pausedHandle: RosterMember[] = [];
  const pausedName: RosterMember[] = [];
  const paused: RosterMember[] = [];
  for (const member of members) {
    if (member.status !== "active") continue;
    const handle = member.handle.toLowerCase();
    const name = member.displayName.toLowerCase();
    const byAlias = needle !== "" && matchedAlias(member, needle) !== null;
    if (!byAlias && !handle.includes(needle) && !name.includes(needle)) continue;
    if (rosterPaused(member) !== true) (byAlias ? alias : named).push(member);
    else (handle === needle ? pausedHandle : name === needle ? pausedName : paused).push(member);
  }
  const live = [...alias, ...named];
  const [exact, ...rest] = [...pausedHandle, ...pausedName, ...paused];
  if (exact === undefined) return live.slice(0, limit);
  const kept = pausedHandle.length + pausedName.length > 0 ? live.slice(0, limit - 1) : live;
  return [...kept, exact, ...rest].slice(0, limit);
}
