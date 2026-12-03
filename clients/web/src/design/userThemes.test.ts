// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WEB_USER_THEMES_ENTRY, serializeUserTheme, type UserTheme } from "@momo/core/design/userTheme";
import { changeAppearance, serializeAppearance } from "@momo/core/design/appearance";
import { createDerivedApplier } from "./themes/derivedApplier";
import { APPEARANCE_STORAGE_KEY, getAppearance, reloadAppearanceForTest, updateAppearance } from "./theme";
import { getUserThemes, reloadUserThemesForTest, subscribeUserThemes } from "./userThemes";
import { deleteUserTheme, renameUserTheme, storeUserTheme } from "./userThemesWrite";

// 내 테마 목록 저장소(#6186): 같은 기기의 다른 탭과 함께 쓰는 항목이다. 이 탭이 처음 읽은 목록으로 덮어쓰지 않는다.

/** 시험 색(웹 린트가 색 글자를 막아 채널로 만든다). */
const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
const NIGHT = hex(0x14, 0x1b, 0x2b);
const LIGHT_INK = hex(0xf1, 0xf1, 0xf3);
const theme = (n: number, over: Partial<UserTheme> = {}): UserTheme => ({ id: `mine-${n}`, name: `테마 ${n}`, base: "dawnsky", signal: null, overrides: {}, ...over });
const writeFromOtherTab = (list: UserTheme[]) => localStorage.setItem(WEB_USER_THEMES_ENTRY, JSON.stringify({ v: 1, themes: list }));
const stored = () => JSON.parse(localStorage.getItem(WEB_USER_THEMES_ENTRY) ?? '{"themes":[]}').themes as UserTheme[];
const storedIds = () => stored().map((t) => t.id);

/**
 * 탭 공통 잠금(Web Locks)의 대역: 같은 이름의 요청은 한 번에 하나씩, 들어온 차례로 돌고, 다음 요청은 앞의 것이 끝난 뒤 다른 일(다른
 * 탭)이 끼어들 틈(매크로 태스크)을 두고 시작한다.
 */
function installLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  const requests: string[] = [];
  const locks = {
    request: (name: string, callback: () => unknown) => {
      requests.push(name);
      const run = tail.then(() => new Promise((resolve) => setTimeout(resolve, 0))).then(callback);
      tail = run.catch(() => undefined);
      return run;
    },
  };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  return requests;
}

beforeEach(() => {
  localStorage.clear();
  reloadUserThemesForTest();
  reloadAppearanceForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "locks");
  localStorage.clear();
  reloadUserThemesForTest();
});

describe("다른 탭과 함께 쓰는 목록", () => {
  it("다른 탭의 저장을 받아 다시 읽고(구독자에게 알린다), 이 탭의 저장은 그 목록에 더한다", async () => {
    const heard = vi.fn();
    const stop = subscribeUserThemes(heard);
    expect(getUserThemes()).toEqual([]);
    writeFromOtherTab([theme(1)]);
    window.dispatchEvent(new StorageEvent("storage", { key: WEB_USER_THEMES_ENTRY }));
    expect(getUserThemes().map((t) => t.id)).toEqual(["mine-1"]);
    expect(heard).toHaveBeenCalled();
    const result = await storeUserTheme(theme(2), { create: true });
    expect(result.ok).toBe(true);
    expect(storedIds()).toEqual(["mine-1", result.ok ? result.id : ""]);
    stop();
  });

  it("새로 만들기는 남의 id를 덮지 않고, 지운 테마의 id를 다시 내주지 않는다", async () => {
    writeFromOtherTab([theme(1, { name: "다른 탭" })]);
    const first = await storeUserTheme(theme(1, { name: "이 탭" }), { create: true });
    if (!first.ok) throw new Error("저장 실패");
    expect(stored().map((t) => t.name)).toEqual(["다른 탭", "이 탭"]);
    expect(first.id).not.toBe("mine-1");
    expect(await deleteUserTheme(first.id)).toEqual({ ok: true });
    const again = await storeUserTheme(theme(1, { name: "다시" }), { create: true });
    expect(again.ok && again.id).not.toBe(first.id);
    expect(storedIds()).not.toContain(first.id);
  });

  it("두 탭의 저장이 겹쳐도 둘 다 남는다: 잠금 안에서 최신 목록을 읽고 그 위에 쓴다", async () => {
    const requests = installLocks();
    // 두 탭이 같은 빈 목록을 보고 거의 같은 순간에 「저장」을 누른다.
    const [a, b] = await Promise.all([
      storeUserTheme(theme(1, { name: "탭 A" }), { create: true }),
      storeUserTheme(theme(1, { name: "탭 B" }), { create: true }),
    ]);
    expect(requests).toEqual(["momo.web.userThemes.write", "momo.web.userThemes.write"]);
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect(a.ok && b.ok && a.id !== b.id).toBe(true);
    expect(stored().map((t) => t.name).sort()).toEqual(["탭 A", "탭 B"]);
  });

  it("잠금 요청이 거절돼도(저장소 접근이 막힌 문서 등) 쓰기는 한 번 돌고 결과가 돌아온다(창이 「저장 중」에 갇히지 않는다)", async () => {
    Object.defineProperty(navigator, "locks", {
      value: { request: () => Promise.reject(new DOMException("denied", "SecurityError")) },
      configurable: true,
    });
    const created = await storeUserTheme(theme(1), { create: true });
    expect(created.ok).toBe(true);
    expect(await renameUserTheme(created.ok ? created.id : "", "새 이름")).toEqual({ ok: true });
    expect(await deleteUserTheme(created.ok ? created.id : "")).toEqual({ ok: true });
    expect(storedIds()).toEqual([]);
  });

  it("고치는 사이 다른 탭이 지웠으면 되살리지 않고, 다른 탭이 먼저 고쳤으면 덮지 않는다", async () => {
    installLocks();
    writeFromOtherTab([theme(1), theme(2)]);
    reloadUserThemesForTest();
    const startedFrom = serializeUserTheme(getUserThemes()[1]);
    writeFromOtherTab([theme(2, { name: "다른 탭이 고침" })]);
    expect(await storeUserTheme(theme(1, { name: "이 탭" }), { expected: serializeUserTheme(theme(1)) })).toEqual({ ok: false, reason: "gone" });
    expect(await storeUserTheme(theme(2, { overrides: { dark: { band: NIGHT } } }), { expected: startedFrom })).toEqual({ ok: false, reason: "conflict" });
    expect(await renameUserTheme("mine-1", "새 이름")).toEqual({ ok: false, reason: "gone" });
    expect(stored()).toEqual([theme(2, { name: "다른 탭이 고침" })]);
  });

  it("저장 공간이 모자라 쓰지 못하면 실패를 돌려주고 이 탭의 목록도 바꾸지 않는다", async () => {
    writeFromOtherTab([theme(1)]);
    reloadUserThemesForTest();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(await storeUserTheme(theme(2), { create: true })).toEqual({ ok: false, reason: "storage" });
    expect(await renameUserTheme("mine-1", "새 이름")).toEqual({ ok: false, reason: "storage" });
    expect(getUserThemes()).toEqual([theme(1)]);
  });

  it("같은 id로 다시 저장하면 값이 달라진 역할에만 표식이 찍힌다", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const created = await storeUserTheme(theme(1, { overrides: { dark: { band: NIGHT } } }), { create: true });
    if (!created.ok) throw new Error("저장 실패");
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    await storeUserTheme(theme(1, { id: created.id, overrides: { dark: { band: NIGHT, ink: LIGHT_INK } } }));
    expect(getUserThemes()[0].marks).toEqual({
      "dark.band": { source: "self", changedAtMs: 1_000 },
      "dark.ink": { source: "self", changedAtMs: 2_000 },
    });
  });
});

describe("지운 내 테마를 가리키던 탭", () => {
  /** 다른 탭이 외양 기록을 바꿔 쓴다(그 탭의 저장소 쓰기와 같다). */
  const appearanceFromOtherTab = (patch: Parameters<typeof changeAppearance>[1]) =>
    localStorage.setItem(APPEARANCE_STORAGE_KEY, serializeAppearance(changeAppearance(getAppearance(), patch, "self", 5_000)));

  it("다른 탭이 테마를 옮긴 뒤 이 탭이 다른 값(밀도)만 바꿔도 지운 테마의 참조가 되살아나지 않는다", () => {
    writeFromOtherTab([theme(1, { base: "graphite" })]);
    reloadUserThemesForTest();
    updateAppearance({ theme: "user:mine-1" });
    // 다른 탭: 그 테마를 지우고 새벽하늘로 옮겼다.
    appearanceFromOtherTab({ theme: "dawnsky" });
    writeFromOtherTab([]);
    updateAppearance({ density: "compact" });
    const stored = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!);
    expect([stored.theme, stored.density]).toEqual(["dawnsky", "compact"]);
    expect(getAppearance().theme).toBe("dawnsky");
  });

  it("고른 내 테마가 목록에서 사라지면 적용기가 그 바탕으로 풀고, 같은 이름의 새 테마를 고른 것으로 읽지 않는다", async () => {
    const doc = document.implementation.createHTMLDocument("t");
    writeFromOtherTab([theme(1, { base: "graphite" })]);
    reloadUserThemesForTest();
    updateAppearance({ theme: "user:mine-1", signal: null });
    const applier = createDerivedApplier({ doc, storage: null });
    applier.sync();
    // 다른 탭이 지웠다(이 탭의 외양은 아직 그 테마를 가리킨다).
    writeFromOtherTab([]);
    reloadUserThemesForTest();
    applier.sync();
    expect(getAppearance().theme).toBe("graphite");
    // 그 뒤 새로 만든 테마는 지운 테마의 id를 받지 않는다.
    const next = await storeUserTheme(theme(1, { name: "새 테마", base: "noeul" }), { create: true });
    expect(next.ok && next.id).not.toBe("mine-1");
    expect(getAppearance().theme).toBe("graphite");
  });
});
