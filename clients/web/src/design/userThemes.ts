import { useSyncExternalStore } from "react";
import {
  WEB_USER_THEMES_ENTRY,
  parseUserThemes,
  removeUserTheme,
  saveUserTheme,
  serializeUserThemes,
  type SaveUserThemeRefusal,
  type UserTheme,
} from "@momo/core/design/userTheme";

// =============================================================================
// 내 테마 목록 저장소 (꾸미기 CZ-2 #6186). 이 기기의 `localStorage` `momo.web.userThemes.v1`(ADR-0174 D3 · ADR-0189 증보 3 D7).
//
// 기록만 든다: 읽기 · 쓰기 · 구독. 파생 엔진은 가져오지 않는다(메인 번들이 이 파일을 읽어도 엔진이 따라 오지 않는다).
// 고른 테마(`theme: "user:<id>"`)는 외양 저장소(`theme.ts`)가 들고, 이 파일은 그 id가 가리키는 **내용**을 든다.
// 목록이 바뀌면 구독자(적용기 · 카드)가 다시 읽는다: 지금 쓰는 내 테마를 고쳐 저장해도 참조는 그대로라 외양 저장소는 모른다.
// =============================================================================

function readList(): UserTheme[] {
  try {
    return typeof localStorage === "undefined" ? [] : parseUserThemes(localStorage.getItem(WEB_USER_THEMES_ENTRY));
  } catch {
    return [];
  }
}

let themes: UserTheme[] = readList();
const listeners = new Set<() => void>();

function commit(next: UserTheme[]): void {
  themes = next;
  try {
    if (typeof localStorage !== "undefined") {
      if (next.length === 0) localStorage.removeItem(WEB_USER_THEMES_ENTRY);
      else localStorage.setItem(WEB_USER_THEMES_ENTRY, serializeUserThemes(next));
    }
  } catch {
    // 저장이 막힌 브라우저: 이 탭이 살아 있는 동안만 남는다(외양 저장소와 같은 규칙).
  }
  for (const listener of listeners) listener();
}

export function getUserThemes(): readonly UserTheme[] {
  return themes;
}

export function getUserTheme(id: string): UserTheme | undefined {
  return themes.find((theme) => theme.id === id);
}

export function subscribeUserThemes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUserThemes(): readonly UserTheme[] {
  return useSyncExternalStore(subscribeUserThemes, getUserThemes, getUserThemes);
}

/** 넣거나(새 id) 바꾼다(같은 id). 21번째는 거절이고 목록은 그대로다. */
export function storeUserTheme(theme: UserTheme): { ok: true } | { ok: false; reason: SaveUserThemeRefusal } {
  const result = saveUserTheme(themes, theme);
  if (!result.ok) return result;
  commit(result.list);
  return { ok: true };
}

/** 지운다. 마지막 하나를 지우면 저장소 항목도 걷는다(값 0). */
export function deleteUserTheme(id: string): void {
  if (!themes.some((theme) => theme.id === id)) return;
  commit(removeUserTheme(themes, id));
}

/** 시험 전용: 저장소를 다시 읽는다. */
export function reloadUserThemesForTest(): void {
  themes = readList();
}
