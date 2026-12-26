// 프로필 창을 연 자리. 창은 처음 열 때 받는 묶음이라(`MemberProfileProvider`), 연 순간에 읽어야 하는 것은 여기 있다.

export interface MemberProfileTarget {
  memberId: string;
  opener: HTMLElement | null;
  /**
   * 연 줄이 멤버 탭의 줄이면 닫을 때 초점을 돌릴 줄의 멤버 id 차례: 그 사람(정지되면 「정지됨」 묶음으로 옮겨 새 줄이 선다) →
   * 열 때의 다음 줄 → 앞 줄. 연 줄이 그대로 있으면 쓰지 않는다.
   */
  neighbors: string[];
}

export const DIRECTORY_ROW = "[data-directory-row]";

/** 멤버 탭에서 연 줄 자신과 이웃(다음 줄이 먼저, 없으면 앞 줄)의 멤버 id. 다른 자리(채널·스레드·멘션)에서 열었으면 없다. */
export function openerNeighbors(opener: HTMLElement | null): string[] {
  if (opener === null || !opener.matches(DIRECTORY_ROW)) return [];
  const rows = Array.from(document.querySelectorAll<HTMLElement>(DIRECTORY_ROW));
  const index = rows.indexOf(opener);
  if (index < 0) return [];
  return [opener, rows[index + 1], rows[index - 1]]
    .map((row) => row?.dataset.memberId)
    .filter((id): id is string => id !== undefined);
}
