import {
  markUserThemeChanges,
  removeUserTheme,
  saveUserTheme,
  serializeUserTheme,
  type SaveUserThemeRefusal,
  type UserTheme,
} from "@momo/core/design/userTheme";
import { tabLockAvailable, withTabLock } from "./tabLock";
import { commitUserThemes, latestUserThemes, userThemesPersist } from "./userThemes";

// 내 테마 목록에 넣기 · 고치기 · 지우기 (꾸미기 CZ-2 #6186). 편집기(`MyThemesBody`, 지연 청크)만 부른다: 메인 번들은 읽기 · 구독
// (`userThemes.ts`)만 든다.
//
// 같은 기기의 탭들이 한 항목을 쓴다. 읽고 → 고치고 → 쓰는 한 번은 탭 공통 잠금(`tabLock.ts`: Web Locks, 없으면 IndexedDB
// 트랜잭션) 안에서 돈다: 두 탭의 저장이 겹쳐도 뒤의 쪽은 앞의 쪽이 쓴 목록을 읽고 그 위에 쓴다(둘 다 성공을 받고 한쪽이 사라지는
// 일이 없다). 잠금 안에서 id · 상한 · 고치는 대상의 판(편집을 시작할 때의 기록)을 다시 잰다.
//
// 잠금을 쓸 수 없으면(둘 다 없음 · 얻기 전에 거절) **쓰지 않고** 저장 실패를 돌려준다: 부르는 쪽이 창 · 초안을 지키고 까닭을 말한다.
// 잠금 밖에서 쓰면 같은 순간 쓴 다른 탭의 테마를 말없이 지울 수 있다. 저장소 자체를 쓸 수 없는 브라우저는 나눌 것이 없으므로 잠금
// 없이 이 탭에만 두고 `persisted: false`를 돌려준다(부르는 쪽이 「이 탭에서만」을 말한다).

export type StoreUserThemeRefusal = SaveUserThemeRefusal | "storage" | "gone" | "conflict";
export type StoreUserThemeResult = { ok: true; id: string; persisted: boolean } | { ok: false; reason: StoreUserThemeRefusal };
export type UserThemeWriteResult = { ok: true; persisted: boolean } | { ok: false; reason: "storage" | "gone" };
/** 이름 바꾸기는 바꾸기 전 · 뒤의 기록도 돌려준다: 같은 탭에 열린 편집기가 자기 시작 판을 옮길지 잰다. */
export type RenameUserThemeResult =
  | { ok: true; persisted: boolean; previous: UserTheme; theme: UserTheme }
  | { ok: false; reason: "storage" | "gone" };

const STORAGE_FAILED = { ok: false as const, reason: "storage" as const };

/** `write`를 탭 공통 잠금 안에서 한 번 돌린다. 이 약속은 거절로 끝나지 않는다(무엇이 던져도 저장 실패다). */
function atomically<T>(write: () => T): Promise<T | typeof STORAGE_FAILED> {
  try {
    if (!userThemesPersist()) return Promise.resolve(write());
  } catch {
    return Promise.resolve(STORAGE_FAILED);
  }
  if (!tabLockAvailable()) return Promise.resolve(STORAGE_FAILED);
  return withTabLock(write).then(
    (outcome) => (outcome.ran ? outcome.value : STORAGE_FAILED),
    () => STORAGE_FAILED
  );
}

/**
 * 새 내 테마의 id: 시계 · 탭에 기대지 않는 난수(`mine-` + 96비트, 16진). 지운 테마의 id를 다시 내주지 않는다: 지운 테마를 고른 채
 * 열려 있던 다른 탭이 같은 id로 만든 새 테마를 자기가 고른 테마로 읽지 않게. 옛 `mine-<n>` · `mine-<시각>`은 그대로 읽는다.
 */
function freshUserThemeId(list: readonly UserTheme[]): string {
  for (;;) {
    const id = `mine-${randomHex(12)}`;
    if (!list.some((item) => item.id === id)) return id;
  }
}

function randomHex(bytes: number): string {
  const values = new Uint8Array(bytes);
  const source = typeof crypto === "undefined" ? undefined : crypto;
  if (source && typeof source.getRandomValues === "function") source.getRandomValues(values);
  // `crypto`가 없는 아주 옛 엔진: 수학 난수(시계가 아니다).
  else for (let i = 0; i < bytes; i++) values[i] = Math.floor(Math.random() * 256);
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
}

/**
 * 저장한다. `create`는 새로 만들기다: 쓰지 않은 새 id를 받는다. 그 밖은 같은 id의 고치기다: 그 사이 다른 탭이 지웠으면 `gone`
 * (되살리지 않는다), 편집을 시작할 때의 기록(`expected`, `serializeUserTheme`)과 지금 기록이 다르면 `conflict`(남의 고침을 덮지
 * 않는다). 상한(20개)은 잠금 안의 최신 목록으로 잰다. 값이 달라진 항목에 「누가 · 언제」 표식을 찍는다.
 */
export function storeUserTheme(theme: UserTheme, options: { create?: boolean; expected?: string } = {}): Promise<StoreUserThemeResult> {
  return atomically((): StoreUserThemeResult => {
    const fresh = latestUserThemes();
    const now = Date.now();
    const id = options.create ? freshUserThemeId(fresh) : theme.id;
    const prev = options.create ? undefined : fresh.find((item) => item.id === id);
    if (!options.create) {
      if (!prev) return { ok: false, reason: "gone" };
      if (options.expected !== undefined && serializeUserTheme(prev) !== options.expected) return { ok: false, reason: "conflict" };
    }
    const result = saveUserTheme(fresh, markUserThemeChanges(prev, { ...theme, id }, "self", now));
    if (!result.ok) return result;
    const committed = commitUserThemes(result.list);
    return committed ? { ok: true, id, persisted: committed === "saved" } : STORAGE_FAILED;
  });
}

/** 이름만 바꾼다: 잠금 안의 최신 기록에 이름을 얹는다(그 사이 다른 탭이 고친 색을 덮지 않는다). 지워졌으면 `gone`. */
export function renameUserTheme(id: string, name: string): Promise<RenameUserThemeResult> {
  return atomically((): RenameUserThemeResult => {
    const fresh = latestUserThemes();
    const prev = fresh.find((item) => item.id === id);
    if (!prev) return { ok: false, reason: "gone" };
    const result = saveUserTheme(fresh, { ...prev, name });
    if (!result.ok) return STORAGE_FAILED;
    const committed = commitUserThemes(result.list);
    const theme = result.list.find((item) => item.id === id);
    return committed && theme ? { ok: true, persisted: committed === "saved", previous: prev, theme } : STORAGE_FAILED;
  });
}

/** 지운다. 이미 없으면 그대로 성공이다. 마지막 하나를 지우면 저장소 항목도 걷는다(값 0). */
export function deleteUserTheme(id: string): Promise<UserThemeWriteResult> {
  return atomically((): UserThemeWriteResult => {
    const fresh = latestUserThemes();
    if (!fresh.some((theme) => theme.id === id)) return { ok: true, persisted: userThemesPersist() };
    const committed = commitUserThemes(removeUserTheme(fresh, id));
    return committed ? { ok: true, persisted: committed === "saved" } : STORAGE_FAILED;
  });
}
