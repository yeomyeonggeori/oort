// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WEB_USER_THEMES_ENTRY, serializeUserTheme, type UserTheme } from "@momo/core/design/userTheme";
import { changeAppearance, readWebAppearance, serializeAppearance } from "@momo/core/design/appearance";
import { createDerivedApplier } from "./themes/derivedApplier";
import { APPEARANCE_STORAGE_KEY, getAppearance, reloadAppearanceForTest, subscribeTheme, updateAppearance } from "./theme";
import { getUserThemes, reloadUserThemesForTest, subscribeUserThemes } from "./userThemes";
import { installIndexedDb, installWebLocks, uninstallTabLocks } from "./tabLockTestKit";
import { deleteUserTheme, renameUserTheme, storeUserTheme, type StoreUserThemeResult } from "./userThemesWrite";

// 내 테마 목록 저장소(#6186): 같은 기기의 다른 탭과 함께 쓰는 항목이다. 이 탭이 처음 읽은 목록으로 덮어쓰지 않는다.

/** 시험 색(웹 린트가 색 글자를 막아 채널로 만든다). */
const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
const NIGHT = hex(0x14, 0x1b, 0x2b);
const LIGHT_INK = hex(0xf1, 0xf1, 0xf3);
const theme = (n: number, over: Partial<UserTheme> = {}): UserTheme => ({ id: `mine-${n}`, name: `테마 ${n}`, base: "dawnsky", signal: null, overrides: {}, ...over });
const writeFromOtherTab = (list: UserTheme[]) => localStorage.setItem(WEB_USER_THEMES_ENTRY, JSON.stringify({ v: 1, themes: list }));
const stored = () => JSON.parse(localStorage.getItem(WEB_USER_THEMES_ENTRY) ?? '{"themes":[]}').themes as UserTheme[];
const storedIds = () => stored().map((t) => t.id);

beforeEach(() => {
  localStorage.clear();
  reloadUserThemesForTest();
  reloadAppearanceForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
  uninstallTabLocks();
  localStorage.clear();
  reloadUserThemesForTest();
});

describe("다른 탭과 함께 쓰는 목록", () => {
  beforeEach(() => {
    installWebLocks();
  });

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
    expect(await deleteUserTheme(first.id)).toEqual({ ok: true, persisted: true });
    const again = await storeUserTheme(theme(1, { name: "다시" }), { create: true });
    expect(again.ok && again.id).not.toBe(first.id);
    expect(storedIds()).not.toContain(first.id);
  });

  it("잠금 요청이 거절되면 쓰지 않고 저장 실패로 끝난다(창이 「저장 중」에 갇히지 않는다)", async () => {
    writeFromOtherTab([theme(1)]);
    reloadUserThemesForTest();
    Object.defineProperty(navigator, "locks", {
      value: { request: () => Promise.reject(new DOMException("denied", "SecurityError")) },
      configurable: true,
    });
    expect(await storeUserTheme(theme(2), { create: true })).toEqual({ ok: false, reason: "storage" });
    expect(await renameUserTheme("mine-1", "새 이름")).toEqual({ ok: false, reason: "storage" });
    expect(await deleteUserTheme("mine-1")).toEqual({ ok: false, reason: "storage" });
    expect(stored()).toEqual([theme(1)]);
  });

  it("고치는 사이 다른 탭이 지웠으면 되살리지 않고, 다른 탭이 먼저 고쳤으면 덮지 않는다", async () => {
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
    installWebLocks();
    const next = await storeUserTheme(theme(1, { name: "새 테마", base: "noeul" }), { create: true });
    expect(next.ok && next.id).not.toBe("mine-1");
    expect(getAppearance().theme).toBe("graphite");
  });
});

describe("탭 사이의 저장 차례", () => {
  /** 같은 저장소를 쓰는 다른 탭: 모듈을 새로 읽은 다른 인스턴스(제 메모리 목록 · 외양 기록을 따로 든다). */
  async function otherTab() {
    vi.resetModules();
    const [write, list, look] = await Promise.all([import("./userThemesWrite"), import("./userThemes"), import("./theme")]);
    return { write, list, look };
  }
  /** 지켜보는 항목에 잠금 밖에서 쓴 기록(쓰기 직전 `held()`가 거짓이었던 항목). */
  function writesOutside(keys: string[], held: () => boolean): string[] {
    const outside: string[] = [];
    const setItem = Storage.prototype.setItem;
    const removeItem = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (keys.includes(key) && !held()) outside.push(key);
      return setItem.call(this, key, value);
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key: string) {
      if (keys.includes(key) && !held()) outside.push(key);
      return removeItem.call(this, key);
    });
    return outside;
  }
  /** `key`를 처음 읽은 직후(읽은 값은 그대로 돌려준다, `when`이 참일 때) `interrupt`를 한 번 부른다. */
  function onFirstRead(key: string, when: () => boolean, interrupt: () => void) {
    let fired = false;
    const getItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, read: string) {
      const value = getItem.call(this, read);
      if (!fired && read === key && when()) {
        fired = true;
        interrupt();
      }
      return value;
    });
  }
  const storedAppearance = () => JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}") as { theme?: string; density?: string; fontSize?: string };

  afterEach(() => {
    uninstallTabLocks();
    vi.resetModules();
  });

  it.each([
    ["Web Locks", installWebLocks],
    ["IndexedDB 트랜잭션", installIndexedDb],
  ])("%s: 탭 A가 잠금 안에서 목록을 읽는 순간 탭 B가 저장을 눌러도 둘 다 남고, 목록 쓰기는 늘 잠금 안에서 일어난다", async (_name, install) => {
    if (install === installIndexedDb) Reflect.deleteProperty(navigator, "locks");
    const lock = install();
    const b = await otherTab();
    const outside = writesOutside([WEB_USER_THEMES_ENTRY], lock.held);
    let bSave = null as Promise<StoreUserThemeResult> | null;
    onFirstRead(WEB_USER_THEMES_ENTRY, lock.held, () => {
      bSave = b.write.storeUserTheme(theme(1, { name: "탭 B" }), { create: true });
    });
    const a = await storeUserTheme(theme(1, { name: "탭 A" }), { create: true });
    const bResult = await (bSave ?? Promise.resolve(null));
    await lock.idle();
    expect({ outside, a: a.ok, b: bResult?.ok, names: stored().map((t) => t.name).sort() }).toEqual({
      outside: [],
      a: true,
      b: true,
      names: ["탭 A", "탭 B"],
    });
  });

  it.each([
    ["잠금 없음", () => undefined],
    [
      "잠금 요청 거절",
      () =>
        Object.defineProperty(navigator, "locks", {
          value: { request: () => Promise.reject(new DOMException("denied", "SecurityError")) },
          configurable: true,
        }),
    ],
  ])("%s: 탭 공통 잠금을 쓸 수 없으면 쓰기 전에 실패를 돌려준다(다른 탭이 그 사이 쓴 테마를 지우지 않는다)", async (_name, install) => {
    install();
    // 탭 A가 목록을 읽는 순간, 잠금 없이 도는 다른 탭(다른 프로세스)이 빈 목록을 읽고 자기 테마를 써 넣는다.
    let otherWrote = false;
    onFirstRead(WEB_USER_THEMES_ENTRY, () => true, () => {
      otherWrote = true;
      writeFromOtherTab([theme(9, { name: "탭 B" })]);
    });
    const a = await storeUserTheme(theme(1, { name: "탭 A" }), { create: true });
    if (!otherWrote) writeFromOtherTab([...stored(), theme(9, { name: "탭 B" })]);
    const names = stored().map((t) => t.name).sort();
    // 둘 다 남거나, 탭 A는 실패를 받는다(성공을 받고 한쪽이 사라지는 일은 없다).
    expect(a.ok ? names : a.reason).toEqual(a.ok ? ["탭 A", "탭 B"] : "storage");
    expect(names).toContain("탭 B");
  });

  it("같은 밀리초에 만들고 지운 뒤 다른 탭이 새로 만들어도 지운 테마의 id를 다시 받지 않는다", async () => {
    installWebLocks();
    vi.spyOn(Date, "now").mockReturnValue(1_764_000_000_000);
    const a = await otherTab();
    const first = await a.write.storeUserTheme(theme(1), { create: true });
    if (!first.ok) throw new Error("저장 실패");
    expect(await a.write.deleteUserTheme(first.id)).toMatchObject({ ok: true });
    const b = await otherTab();
    const second = await b.write.storeUserTheme(theme(1, { base: "graphite" }), { create: true });
    if (!second.ok) throw new Error("저장 실패");
    expect(second.id).not.toBe(first.id);
    expect(storedIds()).toEqual([second.id]);
  });

  it("이 탭이 밀도를 쓰기 직전 다른 탭이 그 테마를 지우고 흑연을 골라도, 지운 참조가 되살아나지 않고 그 선택도 지워지지 않는다", async () => {
    const lock = installWebLocks();
    writeFromOtherTab([theme(1, { base: "graphite" })]);
    reloadUserThemesForTest();
    updateAppearance({ theme: "user:mine-1", signal: null });
    await lock.idle();
    const b = await otherTab();
    const outside = writesOutside([APPEARANCE_STORAGE_KEY, WEB_USER_THEMES_ENTRY], lock.held);
    // 이 탭이 외양을 저장소에 쓰는 바로 그 순간, 다른 탭(제품 경로)이 그 테마를 지우고 흑연을 고른다.
    let fired = false;
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (!fired && key === APPEARANCE_STORAGE_KEY && value.includes("compact")) {
        fired = true;
        void b.write.deleteUserTheme("mine-1");
        b.look.updateAppearance({ theme: "graphite", signal: null });
      }
      if ([APPEARANCE_STORAGE_KEY, WEB_USER_THEMES_ENTRY].includes(key) && !lock.held()) outside.push(key);
      return setItem.call(this, key, value);
    });
    updateAppearance({ density: "compact" });
    await lock.idle();
    expect({ fired, outside, list: storedIds(), theme: storedAppearance().theme, density: storedAppearance().density }).toEqual({
      fired: true,
      outside: [],
      list: [],
      theme: "graphite",
      density: "compact",
    });
  });

  it("외양 쓰기가 한 번 실패한 뒤 저장소가 돌아오면, 못 쓴 필드만 최신 기록에 합친다(그 사이 다른 탭이 옮긴 테마를 되돌리지 않는다)", () => {
    writeFromOtherTab([theme(1, { base: "graphite" })]);
    reloadUserThemesForTest();
    updateAppearance({ theme: "user:mine-1", signal: null });
    const setItem = Storage.prototype.setItem;
    const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    updateAppearance({ density: "compact" });
    fail.mockImplementation(function (this: Storage, key: string, value: string) {
      return setItem.call(this, key, value);
    });
    // 다른 탭: 그 테마를 지우고 흑연을 골랐다.
    writeFromOtherTab([]);
    localStorage.setItem(APPEARANCE_STORAGE_KEY, serializeAppearance(changeAppearance(readWebAppearance({}), { theme: "graphite" }, "self", 5_000)));
    updateAppearance({ fontSize: "larger" });
    expect(storedAppearance()).toMatchObject({ theme: "graphite", density: "compact", fontSize: "larger" });
  });

  it("다른 탭이 새 테마를 만들어 고른 뒤 목록 소식이 닿기 전에 이 탭이 밀도만 바꿔도, 살아 있는 그 선택을 풀지 않는다", async () => {
    const doc = document.implementation.createHTMLDocument("t");
    const applier = createDerivedApplier({ doc, storage: null });
    const stop = subscribeTheme(() => applier.sync());
    try {
      // 다른 탭: 테마를 만들고 골랐다. 이 탭에는 아직 목록의 `storage` 소식이 오지 않았다.
      writeFromOtherTab([theme(7, { base: "graphite" })]);
      localStorage.setItem(APPEARANCE_STORAGE_KEY, serializeAppearance(changeAppearance(getAppearance(), { theme: "user:mine-7" }, "self", 5_000)));
      updateAppearance({ density: "compact" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(storedAppearance()).toMatchObject({ theme: "user:mine-7", density: "compact" });
      expect(getAppearance().theme).toBe("user:mine-7");
    } finally {
      stop();
    }
  });
});
