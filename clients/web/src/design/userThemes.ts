import { useSyncExternalStore } from "react";
import {
  WEB_USER_THEMES_ENTRY,
  markUserThemeChanges,
  nextUserThemeId,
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
// 같은 기기의 다른 탭도 같은 항목을 쓴다: 그 탭의 저장(`storage` 이벤트)을 받아 다시 읽고, 쓰기 직전에는 저장소의 최신 목록에
// 합친다(이 탭이 처음 읽은 목록 전체로 덮어쓰면 다른 탭의 테마가 사라진다).
// =============================================================================

function storageOrNull(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readList(): UserTheme[] {
  try {
    const storage = storageOrNull();
    return storage ? parseUserThemes(storage.getItem(WEB_USER_THEMES_ENTRY)) : [];
  } catch {
    return [];
  }
}

let themes: UserTheme[] = readList();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** 다른 탭이 목록을 바꿨다. */
function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== WEB_USER_THEMES_ENTRY) return;
  themes = readList();
  notify();
}
if (typeof window !== "undefined") window.addEventListener("storage", onStorage);

/** 쓰기 직전의 최신 목록: 저장소를 쓸 수 있으면 저장소, 아니면(막힌 브라우저) 이 탭의 목록. */
function latest(): UserTheme[] {
  return storageOrNull() ? readList() : themes;
}

/**
 * 목록을 바꾼다. 저장소를 쓸 수 없는 브라우저는 이 탭이 살아 있는 동안만 남긴다(외양 저장소와 같은 규칙). 저장소는 있는데 쓰기가
 * 실패하면(공간 부족) 이 탭의 목록도 바꾸지 않고 `false`다: 부르는 쪽이 「저장하지 못했어요」를 말하고 초안을 지킨다.
 */
function commit(next: UserTheme[]): boolean {
  const storage = storageOrNull();
  if (storage) {
    try {
      if (next.length === 0) storage.removeItem(WEB_USER_THEMES_ENTRY);
      else storage.setItem(WEB_USER_THEMES_ENTRY, serializeUserThemes(next));
    } catch {
      return false;
    }
  }
  themes = next;
  notify();
  return true;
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

export type StoreUserThemeResult = { ok: true; id: string } | { ok: false; reason: SaveUserThemeRefusal | "storage" };

/**
 * 저장한다. `create`는 새로 만들기다: 다른 탭이 같은 id를 먼저 썼으면 쓰이지 않은 다음 id로 바꿔 넣는다(남의 테마를 고치기로 덮지
 * 않는다). 그 밖은 같은 id의 고치기다. 상한(20개)은 쓰기 직전의 최신 목록으로 잰다. 값이 달라진 항목에 「누가 · 언제」 표식을 찍는다.
 */
export function storeUserTheme(theme: UserTheme, options: { create?: boolean } = {}): StoreUserThemeResult {
  const fresh = latest();
  const id = options.create && fresh.some((item) => item.id === theme.id) ? nextUserThemeId(fresh) : theme.id;
  const prev = options.create ? undefined : fresh.find((item) => item.id === id);
  const marked = markUserThemeChanges(prev, { ...theme, id }, "self", Date.now());
  const result = saveUserTheme(fresh, marked);
  if (!result.ok) return result;
  if (!commit(result.list)) return { ok: false, reason: "storage" };
  return { ok: true, id };
}

/** 지운다. 마지막 하나를 지우면 저장소 항목도 걷는다(값 0). */
export function deleteUserTheme(id: string): void {
  const fresh = latest();
  if (!fresh.some((theme) => theme.id === id)) return;
  commit(removeUserTheme(fresh, id));
}

/** 시험 전용: 저장소를 다시 읽는다. */
export function reloadUserThemesForTest(): void {
  themes = readList();
}
