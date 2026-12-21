import { describe, expect, it } from "vitest";
import enSettings from "../i18n/catalogs/en-US/settings.json";
import esSettings from "../i18n/catalogs/es-419/settings.json";
import frSettings from "../i18n/catalogs/fr-FR/settings.json";
import jaSettings from "../i18n/catalogs/ja-JP/settings.json";
import koSettings from "../i18n/catalogs/ko-KR/settings.json";
import zhHansSettings from "../i18n/catalogs/zh-Hans/settings.json";
import zhHantSettings from "../i18n/catalogs/zh-Hant/settings.json";
import {
  DEFAULT_APPEARANCE,
  changeAppearance,
  readMobileAppearance,
  readWebAppearance,
} from "./appearance";
import { NO_BACKGROUND } from "./mobileBackground";
import {
  buildWorkspaceDefaultAppearancePayload,
  parseWorkspaceDefaultAppearance,
  resolveWorkspaceDefaultForMobile,
  resolveWorkspaceDefaultForWeb,
} from "./workspaceDefaultAppearance";

const NEW_I18N_KEYS = [
  "settings.appearance.followingWorkspaceDefault",
  "settings.workspace.defaultAppearanceTitle",
  "settings.workspace.defaultAppearanceDescription",
  "settings.workspace.defaultAppearanceThemeLabel",
  "settings.workspace.defaultAppearanceAccentLabel",
  "settings.workspace.defaultAppearanceWallpaperLabel",
  "settings.workspace.defaultAppearanceReset",
  "settings.workspace.defaultAppearanceSaved",
  "settings.workspace.defaultAppearanceCleared",
  "settings.workspace.defaultAppearanceAccentDefault",
  "settings.workspace.defaultAppearanceWallpaperNone",
  "settings.workspace.defaultAppearanceThemeDawnsky",
  "settings.workspace.defaultAppearanceThemeGraphite",
  "settings.workspace.defaultAppearanceThemeNoeul",
  "settings.workspace.defaultAppearanceAccentSeongun",
  "settings.workspace.defaultAppearanceAccentHongyeom",
  "settings.workspace.defaultAppearanceAccentHyeseong",
  "settings.workspace.defaultAppearanceAccentGamram",
] as const;

describe("workspaceDefaultAppearance — 파싱과 페이로드(ADR-0174 W1)", () => {
  it("닫힌 키와 문법만 통과시키고 색 모드·사진·user:·#RRGGBB·초과 길이는 버린다", () => {
    expect(
      parseWorkspaceDefaultAppearance({
        theme: "catalog:nord",
        accent: "seongun",
        wallpaper: "saebyeok",
        scheme: "dark",
        extra: "ignored",
      })
    ).toEqual({ theme: "catalog:nord", accent: "seongun", wallpaper: "saebyeok" });

    expect(
      parseWorkspaceDefaultAppearance({
        theme: "user:mine",
        accent: "#FF0000",
        wallpaper: "image",
      })
    ).toBeUndefined();

    expect(parseWorkspaceDefaultAppearance({ wallpaper: "photo" })).toBeUndefined();
    expect(parseWorkspaceDefaultAppearance({ theme: "a".repeat(65) })).toBeUndefined();
    expect(parseWorkspaceDefaultAppearance({})).toBeUndefined();
    expect(parseWorkspaceDefaultAppearance(null)).toBeUndefined();
  });

  it("페이로드에 색 모드를 싣지 않고, 셋 다 앱 기본이면 null(삭제)을 돌려준다", () => {
    expect(
      buildWorkspaceDefaultAppearancePayload({ theme: "dawnsky", accent: null, wallpaper: null })
    ).toBeNull();
    expect(
      buildWorkspaceDefaultAppearancePayload({ theme: "dawnsky", accent: "dawn", wallpaper: "" })
    ).toBeNull();

    const payload = buildWorkspaceDefaultAppearancePayload({
      theme: "graphite",
      accent: "hongyeom",
      wallpaper: "slate",
    });
    expect(payload).toEqual({ theme: "graphite", accent: "hongyeom", wallpaper: "slate" });
    expect(payload).not.toHaveProperty("scheme");
  });
});

describe("workspaceDefaultAppearance — 세 경우와 모르는 id 폴백(ADR-0174 W3)", () => {
  it("웹: 내 값 있음 · 공간 값만 있음 · 둘 다 없음 세 경우를 가른다", () => {
    const freshWeb = readWebAppearance({});
    const wsDefault = { theme: "graphite", accent: "seongun", wallpaper: "saebyeok" };

    // 1) 공간 값만 있음 → 공간 기본 + following true
    const followed = resolveWorkspaceDefaultForWeb(freshWeb, wsDefault);
    expect(followed.following).toBe(true);
    expect(followed.effective.theme).toBe("graphite");
    expect(followed.effective.signal).toEqual({ preset: "seongun" });
    expect(followed.effective.wallpaper).toEqual({ kind: "preset", id: "saebyeok" });
    expect(followed.effective.scheme).toBe("system");

    // 2) 내 값 있음 → 내 값 유지 + following false
    const chosenWeb = changeAppearance(freshWeb, { theme: "noeul" }, "self", 1_000);
    const mine = resolveWorkspaceDefaultForWeb(chosenWeb, wsDefault);
    expect(mine.following).toBe(false);
    expect(mine.effective.theme).toBe("noeul");
    expect(mine.effective.signal).toBeNull();
    expect(mine.effective.wallpaper).toBeUndefined();

    // 3) 둘 다 없음 → 앱 기본 + following false
    const neither = resolveWorkspaceDefaultForWeb(freshWeb, undefined);
    expect(neither.following).toBe(false);
    expect(neither.effective.theme).toBe(DEFAULT_APPEARANCE.theme);
    expect(neither.effective.signal).toBeNull();
    expect(neither.effective.wallpaper).toBeUndefined();
  });

  it("모르는 테마 id는 해당 칸만 앱 기본으로 돌아가고 나머지 유효한 칸은 적용된다", () => {
    const freshWeb = readWebAppearance({});
    const res = resolveWorkspaceDefaultForWeb(freshWeb, {
      theme: "catalog:future-unknown-theme",
      accent: "gamram",
      wallpaper: "slate",
    });
    expect(res.following).toBe(true);
    expect(res.effective.theme).toBe("dawnsky");
    expect(res.effective.signal).toEqual({ preset: "gamram" });
    expect(res.effective.wallpaper).toEqual({ kind: "solid", id: "slate" });
  });

  it("폰: 배경만 직접 고른 기기도 내 값 있음으로 본다", () => {
    const freshMobile = { ...readMobileAppearance({}), scheme: "light" as const, marks: null };
    const wsDefault = { theme: "graphite", accent: "hyeseong", wallpaper: "noeul" };

    const followed = resolveWorkspaceDefaultForMobile(freshMobile, NO_BACKGROUND, wsDefault);
    expect(followed.following).toBe(true);
    expect(followed.appearance.theme).toBe("graphite");
    expect(followed.appearance.signal).toEqual({ preset: "hyeseong" });
    expect(followed.background).toEqual({ kind: "preset", id: "noeul" });

    const withOwnBg = resolveWorkspaceDefaultForMobile(
      freshMobile,
      { kind: "solid", id: "amber" },
      wsDefault
    );
    expect(withOwnBg.following).toBe(false);
    expect(withOwnBg.appearance.theme).toBe("dawnsky");
    expect(withOwnBg.background).toEqual({ kind: "solid", id: "amber" });
  });

  it("빌드 상수가 꺼져 있으면 투영 칸을 읽지 않는다", () => {
    const freshWeb = readWebAppearance({});
    const res = resolveWorkspaceDefaultForWeb(freshWeb, { theme: "graphite" }, false);
    expect(res.following).toBe(false);
    expect(res.effective.theme).toBe("dawnsky");
  });
});

describe("workspaceDefaultAppearance — 일곱 언어 사전과 영어 화면 한글 0개", () => {
  it("새 키가 일곱 언어 모두에 있고 en-US에는 한글이 0개다", () => {
    const catalogs: readonly Record<string, string>[] = [
      koSettings,
      enSettings,
      jaSettings,
      zhHansSettings,
      zhHantSettings,
      esSettings,
      frSettings,
    ];
    for (const catalog of catalogs) {
      for (const key of NEW_I18N_KEYS) {
        const value = catalog[key];
        expect(typeof value).toBe("string");
        expect(value.length).toBeGreaterThan(0);
      }
    }
    const enCatalog: Record<string, string> = enSettings;
    const hangul = /[가-힣]/;
    for (const key of NEW_I18N_KEYS) {
      expect(enCatalog[key]).not.toMatch(hangul);
    }
  });
});
