import {
  markUserThemeChanges,
  nextUserThemeId,
  removeUserTheme,
  saveUserTheme,
  type SaveUserThemeRefusal,
  type UserTheme,
} from "@momo/core/design/userTheme";
import { commitUserThemes, latestUserThemes } from "./userThemes";

// 내 테마 목록에 넣기 · 고치기 · 지우기 (꾸미기 CZ-2 #6186). 편집기(`MyThemesBody`, 지연 청크)만 부른다: 메인 번들은 읽기 · 구독
// (`userThemes.ts`)만 든다. 쓰기 직전에 저장소의 최신 목록을 읽어 합친다(다른 탭의 테마를 덮지 않는다).

export type StoreUserThemeResult = { ok: true; id: string } | { ok: false; reason: SaveUserThemeRefusal | "storage" };

/**
 * 저장한다. `create`는 새로 만들기다: 다른 탭이 같은 id를 먼저 썼으면 쓰이지 않은 다음 id로 바꿔 넣는다(남의 테마를 고치기로 덮지
 * 않는다). 그 밖은 같은 id의 고치기다. 상한(20개)은 쓰기 직전의 최신 목록으로 잰다. 값이 달라진 항목에 「누가 · 언제」 표식을 찍는다.
 */
export function storeUserTheme(theme: UserTheme, options: { create?: boolean } = {}): StoreUserThemeResult {
  const fresh = latestUserThemes();
  const id = options.create && fresh.some((item) => item.id === theme.id) ? nextUserThemeId(fresh) : theme.id;
  const prev = options.create ? undefined : fresh.find((item) => item.id === id);
  const marked = markUserThemeChanges(prev, { ...theme, id }, "self", Date.now());
  const result = saveUserTheme(fresh, marked);
  if (!result.ok) return result;
  if (!commitUserThemes(result.list)) return { ok: false, reason: "storage" };
  return { ok: true, id };
}

/** 지운다. 마지막 하나를 지우면 저장소 항목도 걷는다(값 0). */
export function deleteUserTheme(id: string): void {
  const fresh = latestUserThemes();
  if (!fresh.some((theme) => theme.id === id)) return;
  commitUserThemes(removeUserTheme(fresh, id));
}
