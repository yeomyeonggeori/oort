import {File, Paths} from 'expo-file-system';

// =============================================================================
// 마지막으로 읽은 신고 목록을 기기에 둔다 (ADR-0241 D5). 서버에 닿지 못해도, 앱을 다시 열어 답이 오기 전에도 신고한 글이 비치지 않게.
//
// 맨 앞에 누구의 것인지(워크스페이스 · 멤버)를 적고, 주인이 다르면 읽지 않는다. 두는 것은 글의 번호뿐이다. 로그아웃하거나 만료되면
// `session/useSession.tsx`가 지운다.
//
// `storage/kv.ts`의 저장소가 아니라 작은 파일 하나다. 그 저장소는 값을 지워도 옛 값이 파일에 한동안 남는다. 파일은 지우면 통째로 없어진다.
// =============================================================================

const kept = () => new File(Paths.document, 'oort-hidden-messages.json');

/** 없거나 남의 것이거나 못 읽으면 `undefined` — 「한 번도 못 읽은 기기」다. 빈 목록으로 보면 신고한 글이 비친다. */
export function readStoredHidden(owner: string): string[] | undefined {
  try {
    const [whose, ...ids] = JSON.parse(kept().textSync()) as string[];
    return whose === owner ? ids : undefined;
  } catch {
    return undefined;
  }
}

/** `null`이면 지운다(신고가 없는 옛 서버). */
export function storeHidden(owner: string, ids: readonly string[] | null): void {
  if (ids === null) return forgetHidden();
  try {
    kept().write(JSON.stringify([owner, ...ids]));
  } catch {
    // 못 적었으면 다음에 앱을 켤 때 답을 1초까지 기다린다.
  }
}

export function forgetHidden(): void {
  try {
    const file = kept();
    if (file.exists) file.delete();
  } catch {
    // 못 지웠어도 주인이 다르면 읽지 않는다.
  }
}
