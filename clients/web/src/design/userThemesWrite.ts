import {
  markUserThemeChanges,
  removeUserTheme,
  saveUserTheme,
  serializeUserTheme,
  type SaveUserThemeRefusal,
  type UserTheme,
} from "@momo/core/design/userTheme";
import { commitUserThemes, latestUserThemes } from "./userThemes";

// 내 테마 목록에 넣기 · 고치기 · 지우기 (꾸미기 CZ-2 #6186). 편집기(`MyThemesBody`, 지연 청크)만 부른다: 메인 번들은 읽기 · 구독
// (`userThemes.ts`)만 든다.
//
// 같은 기기의 탭들이 한 항목을 쓴다. 읽고 → 고치고 → 쓰는 한 번은 탭 공통 잠금(Web Locks) 안에서 돈다: 두 탭의 저장이 겹쳐도
// 뒤의 쪽은 앞의 쪽이 쓴 목록을 읽고 그 위에 쓴다(둘 다 성공을 받고 한쪽이 사라지는 일이 없다). 잠금 안에서 id · 상한 · 고치는
// 대상의 판(편집을 시작할 때의 기록)을 다시 잰다.
//
// 잠금이 없는 환경(Web Locks 미지원 · 보안 맥락이 아닌 http 주소)은 잠금 없이 같은 차례로 돈다: 한 탭 안의 저장은 그래도 한
// 줄이고(자바스크립트는 한 줄로 돈다) 쓰기 직전에 최신 목록을 읽어 합치지만, 두 탭의 쓰기가 같은 순간에 겹치는 것까지는 막지 못한다.

export type StoreUserThemeRefusal = SaveUserThemeRefusal | "storage" | "gone" | "conflict";
export type StoreUserThemeResult = { ok: true; id: string } | { ok: false; reason: StoreUserThemeRefusal };
export type UserThemeWriteResult = { ok: true } | { ok: false; reason: "storage" | "gone" };

const LOCK_NAME = "momo.web.userThemes.write";

/**
 * 탭 공통 잠금 안에서 `write`를 돌린다(없는 환경은 잠금 없이). 잠금 요청 자체가 거절되면(저장소 접근이 막힌 문서 등) 잠금 없이 한 번
 * 돌린다: 부르는 쪽이 「저장 중」에 갇히지 않게 이 약속은 늘 결과로 끝난다(쓰기 안의 오류는 `settle`이 저장 실패로 바꾼다).
 */
function serialized<T>(write: () => T): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks || typeof locks.request !== "function") return Promise.resolve().then(write);
  let ran = false;
  return Promise.resolve()
    .then(() =>
      locks.request(LOCK_NAME, () => {
        ran = true;
        return write();
      })
    )
    .catch((error: unknown) => {
      if (ran) throw error;
      return write();
    });
}

/** 쓰기 약속이 거절로 끝나지 않게 한다: 무엇이 던져도 저장 실패다. */
const settle = <T>(pending: Promise<T>): Promise<T | { ok: false; reason: "storage" }> =>
  pending.catch(() => ({ ok: false as const, reason: "storage" as const }));

/**
 * 새 내 테마의 id: 만든 시각으로 짓는다(같은 시각이 이미 있으면 다음 수). 지운 테마의 id를 다시 내주지 않는다: 지운 테마를 고른 채
 * 열려 있던 다른 탭이 같은 id로 만든 새 테마를 자기가 고른 테마로 읽지 않게.
 */
let lastMinted = 0;
function freshUserThemeId(list: readonly UserTheme[], now: number): string {
  // 이 탭이 같은 밀리초 안에 지우고 다시 만들어도 앞의 id를 다시 쓰지 않게, 마지막에 낸 수보다 늘 크다.
  for (let n = Math.max(now, lastMinted + 1); ; n++) {
    const id = `mine-${n.toString(36)}`;
    if (list.some((item) => item.id === id)) continue;
    lastMinted = n;
    return id;
  }
}

/**
 * 저장한다. `create`는 새로 만들기다: 쓰지 않은 새 id를 받는다. 그 밖은 같은 id의 고치기다: 그 사이 다른 탭이 지웠으면 `gone`
 * (되살리지 않는다), 편집을 시작할 때의 기록(`expected`, `serializeUserTheme`)과 지금 기록이 다르면 `conflict`(남의 고침을 덮지
 * 않는다). 상한(20개)은 잠금 안의 최신 목록으로 잰다. 값이 달라진 항목에 「누가 · 언제」 표식을 찍는다.
 */
export function storeUserTheme(theme: UserTheme, options: { create?: boolean; expected?: string } = {}): Promise<StoreUserThemeResult> {
  return settle(serialized((): StoreUserThemeResult => {
    const fresh = latestUserThemes();
    const now = Date.now();
    const id = options.create ? freshUserThemeId(fresh, now) : theme.id;
    const prev = options.create ? undefined : fresh.find((item) => item.id === id);
    if (!options.create) {
      if (!prev) return { ok: false, reason: "gone" };
      if (options.expected !== undefined && serializeUserTheme(prev) !== options.expected) return { ok: false, reason: "conflict" };
    }
    const result = saveUserTheme(fresh, markUserThemeChanges(prev, { ...theme, id }, "self", now));
    if (!result.ok) return result;
    if (!commitUserThemes(result.list)) return { ok: false, reason: "storage" };
    return { ok: true, id };
  }));
}

/** 이름만 바꾼다: 잠금 안의 최신 기록에 이름을 얹는다(그 사이 다른 탭이 고친 색을 덮지 않는다). 지워졌으면 `gone`. */
export function renameUserTheme(id: string, name: string): Promise<UserThemeWriteResult> {
  return settle(serialized((): UserThemeWriteResult => {
    const fresh = latestUserThemes();
    const prev = fresh.find((item) => item.id === id);
    if (!prev) return { ok: false, reason: "gone" };
    const result = saveUserTheme(fresh, { ...prev, name });
    if (!result.ok) return { ok: false, reason: "storage" };
    return commitUserThemes(result.list) ? { ok: true } : { ok: false, reason: "storage" };
  }));
}

/** 지운다. 이미 없으면 그대로 성공이다. 마지막 하나를 지우면 저장소 항목도 걷는다(값 0). */
export function deleteUserTheme(id: string): Promise<UserThemeWriteResult> {
  return settle(serialized((): UserThemeWriteResult => {
    const fresh = latestUserThemes();
    if (!fresh.some((theme) => theme.id === id)) return { ok: true };
    return commitUserThemes(removeUserTheme(fresh, id)) ? { ok: true } : { ok: false, reason: "storage" };
  }));
}
