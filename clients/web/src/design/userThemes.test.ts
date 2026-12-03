// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WEB_USER_THEMES_ENTRY, type UserTheme } from "@momo/core/design/userTheme";
import { getUserThemes, reloadUserThemesForTest, subscribeUserThemes } from "./userThemes";
import { storeUserTheme } from "./userThemesWrite";

// 내 테마 목록 저장소(#6186): 같은 기기의 다른 탭과 함께 쓰는 항목이다. 이 탭이 처음 읽은 목록으로 덮어쓰지 않는다.

/** 시험 색(웹 린트가 색 글자를 막아 채널로 만든다). */
const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
const NIGHT = hex(0x14, 0x1b, 0x2b);
const LIGHT_INK = hex(0xf1, 0xf1, 0xf3);
const theme = (n: number, over: Partial<UserTheme> = {}): UserTheme => ({ id: `mine-${n}`, name: `테마 ${n}`, base: "dawnsky", signal: null, overrides: {}, ...over });
const writeFromOtherTab = (list: UserTheme[]) => localStorage.setItem(WEB_USER_THEMES_ENTRY, JSON.stringify({ v: 1, themes: list }));
const storedIds = () => (JSON.parse(localStorage.getItem(WEB_USER_THEMES_ENTRY) ?? '{"themes":[]}').themes as UserTheme[]).map((t) => t.id);

beforeEach(() => {
  localStorage.clear();
  reloadUserThemesForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  reloadUserThemesForTest();
});

describe("다른 탭과 함께 쓰는 목록", () => {
  it("다른 탭의 저장을 받아 다시 읽고(구독자에게 알린다), 이 탭의 저장은 그 목록에 더한다", () => {
    const heard = vi.fn();
    const stop = subscribeUserThemes(heard);
    expect(getUserThemes()).toEqual([]);
    writeFromOtherTab([theme(1)]);
    window.dispatchEvent(new StorageEvent("storage", { key: WEB_USER_THEMES_ENTRY }));
    expect(getUserThemes().map((t) => t.id)).toEqual(["mine-1"]);
    expect(heard).toHaveBeenCalled();
    expect(storeUserTheme(theme(2), { create: true })).toEqual({ ok: true, id: "mine-2" });
    expect(storedIds()).toEqual(["mine-1", "mine-2"]);
    stop();
  });

  it("이벤트가 오기 전이라도 저장 직전의 목록에 합치고, 새로 만들기가 남의 id를 덮지 않는다", () => {
    // 이 탭은 빈 목록을 읽었고, 다른 탭이 같은 id(mine-1)를 먼저 썼다.
    writeFromOtherTab([theme(1, { name: "다른 탭" })]);
    const result = storeUserTheme(theme(1, { name: "이 탭" }), { create: true });
    expect(result).toEqual({ ok: true, id: "mine-2" });
    const stored = JSON.parse(localStorage.getItem(WEB_USER_THEMES_ENTRY)!).themes as UserTheme[];
    expect(stored.map((t) => [t.id, t.name])).toEqual([["mine-1", "다른 탭"], ["mine-2", "이 탭"]]);
  });

  it("저장 공간이 모자라 쓰지 못하면 실패를 돌려주고 이 탭의 목록도 바꾸지 않는다", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(storeUserTheme(theme(1), { create: true })).toEqual({ ok: false, reason: "storage" });
    expect(getUserThemes()).toEqual([]);
  });

  it("같은 id로 다시 저장하면 값이 달라진 역할에만 표식이 찍힌다", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    storeUserTheme(theme(1, { overrides: { dark: { band: NIGHT } } }), { create: true });
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    storeUserTheme(theme(1, { overrides: { dark: { band: NIGHT, ink: LIGHT_INK } } }));
    expect(getUserThemes()[0].marks).toEqual({
      "dark.band": { source: "self", changedAtMs: 1_000 },
      "dark.ink": { source: "self", changedAtMs: 2_000 },
    });
  });
});
