import { useSyncExternalStore } from "react";
import { WEB_USER_THEMES_ENTRY, parseUserThemes, serializeUserThemes, type UserTheme } from "@momo/core/design/userTheme";

// =============================================================================
// 내 테마 목록 저장소 (꾸미기 CZ-2 #6186). 이 기기의 `localStorage` `momo.web.userThemes.v1`(ADR-0174 D3 · ADR-0189 증보 3 D7).
//
// 기록만 든다: 읽기 · 구독 · 목록 통째 쓰기. 넣기 · 고치기 · 지우기의 규칙(상한 · id · 표식)은 `userThemesWrite.ts`에 있다:
// 그것은 편집기(지연 청크)만 부르므로 메인 번들에 들지 않는다. 파생 엔진은 가져오지 않는다(메인 번들이 이 파일을 읽어도 엔진이 따라 오지 않는다).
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
let listening = false;

/** 쓰기 직전의 최신 목록: 저장소를 쓸 수 있으면 저장소, 아니면(막힌 브라우저) 이 탭의 목록. 쓰는 쪽(`userThemesWrite.ts`)이 부른다. */
export function latestUserThemes(): UserTheme[] {
  return storageOrNull() ? readList() : themes;
}

/** 이 기기의 저장소에 쓸 수 있는가. 아니면(저장소 접근이 막힌 브라우저) 목록은 이 탭에만 있고 다른 탭과 나눌 것이 없다. */
export function userThemesPersist(): boolean {
  return storageOrNull() !== null;
}

/**
 * 이 탭의 목록이 저장소보다 늦었으면(다른 탭의 `storage` 소식이 아직 닿지 않았다) 지금 다시 읽고 구독자에게 알린다. 바뀌었으면 `true`.
 * 저장소를 쓸 수 없는 브라우저에서는 이 탭의 목록이 정본이라 아무것도 하지 않는다.
 */
export function refreshUserThemes(): boolean {
  if (!storageOrNull()) return false;
  const next = readList();
  if (serializeUserThemes(next) === serializeUserThemes(themes)) return false;
  themes = next;
  notify();
  return true;
}

/**
 * 목록을 바꾼다. `"saved"`는 저장소에 썼다. `"tab"`은 저장소를 쓸 수 없는 브라우저라 이 탭이 살아 있는 동안만 남긴다(부르는 쪽이
 * 「이 탭에서만」을 말한다). 저장소는 있는데 쓰기가 실패하면(공간 부족) 이 탭의 목록도 바꾸지 않고 `false`다: 부르는 쪽이
 * 「저장하지 못했어요」를 말하고 초안을 지킨다.
 */
export function commitUserThemes(next: UserTheme[]): "saved" | "tab" | false {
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
  return storage ? "saved" : "tab";
}

export function getUserThemes(): readonly UserTheme[] {
  return themes;
}

export function getUserTheme(id: string): UserTheme | undefined {
  return themes.find((theme) => theme.id === id);
}

export function subscribeUserThemes(listener: () => void): () => void {
  // 다른 탭의 저장은 첫 구독자가 생길 때부터 듣는다(모듈을 싣는 것만으로 창에 리스너를 걸지 않는다).
  if (!listening && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", onStorage);
    listening = true;
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUserThemes(): readonly UserTheme[] {
  return useSyncExternalStore(subscribeUserThemes, getUserThemes, getUserThemes);
}

/** 시험 전용: 저장소를 다시 읽는다. */
export function reloadUserThemesForTest(): void {
  themes = readList();
}
