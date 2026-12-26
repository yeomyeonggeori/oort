import { slotScopedName } from "@momo/core/lib/accountSet";

// =============================================================================
// 마지막으로 읽은 신고 목록을 기기에 둔다 (ADR-0241 D5). 서버에 닿지 못해도, 앱을 다시 열어 답이 오기 전에도 신고한 글이 비치지 않게.
//
// 칸(계정)마다 한 자리이고, 맨 앞에 누구의 것인지(워크스페이스 · 멤버)를 적는다. 주인이 다르면 읽지 않는다. 두는 것은 글의 번호뿐이다.
// 로그아웃하거나 만료되거나 계정을 기기에서 빼면 `accountData.ts`가 지운다.
// =============================================================================

const keyOf = (slot: number) => slotScopedName("momo.web.hidden.v1", slot);

/** 없거나 남의 것이거나 못 읽으면 `undefined` — 「한 번도 못 읽은 기기」다. 빈 목록으로 보면 신고한 글이 비친다. */
export function readStoredHidden(slot: number, owner: string): string[] | undefined {
  try {
    const [whose, ...ids] = JSON.parse(localStorage.getItem(keyOf(slot)) ?? "[]") as string[];
    return whose === owner ? ids : undefined;
  } catch {
    return undefined;
  }
}

/** `null`이면 지운다(신고가 없는 옛 서버). */
export function storeHidden(slot: number, owner: string, ids: readonly string[] | null): void {
  if (ids === null) return forgetHidden(slot);
  try {
    localStorage.setItem(keyOf(slot), JSON.stringify([owner, ...ids]));
  } catch {
    // 저장소가 막혔으면 다음에 열 때 서버의 답을 기다린다.
  }
}

export function forgetHidden(slot: number): void {
  try {
    localStorage.removeItem(keyOf(slot));
  } catch {
    // 저장소가 없으면 지울 것도 없다.
  }
}
