// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { THEMES } from "@momo/core/design/themes";
import { WALLPAPER_VARS } from "@momo/core/design/wallpaper";
import { installWebLocks, uninstallTabLocks } from "@/design/tabLockTestKit";
import {
  APPEARANCE_STORAGE_KEY,
  getAppearance,
  getEffectiveAppearance,
  reloadAppearanceForTest,
  subscribeEffectiveAppearance,
  subscribeTheme,
} from "@/design/theme";
import { endThemeTryOn, resetThemeTryOnForTest, startThemeTryOn } from "@/design/themeTryOn";
import { reloadUserThemesForTest } from "@/design/userThemes";
import { LIVE_ATTRIBUTE, wallpaperRuntime } from "@/design/wallpaper/runtime";
import { inspectThemeText } from "./ThisSettingBody";

// 입어 보기(#6245)는 색·글꼴만이 아니라 세팅 파일의 모든 값을 입힌다. 배경은 저장된 모양을 읽던 소비자라서,
// 입어 보기 동안 화면 변수(루트)에 반영되고 복귀하면 되돌아오는지 진짜 런타임으로 잰다.

const FILE = JSON.stringify({
  format: "oort-theme",
  version: 1,
  id: "look",
  name: "숲 아침",
  extends: "oort:noeul",
  scheme: "light",
  wallpaper: { kind: "solid", id: "sage" },
});

/** 팔레트 CSS가 칠하는 모양으로 첫 파티 테마 변수를 루트 인라인에 꽂는다(jsdom에는 스타일시트가 없다). */
function seedPaletteVars(): void {
  const root = document.documentElement;
  const pair = (light: string, dark: string) => `light-dark(${light.toLowerCase()}, ${dark.toLowerCase()})`;
  const l = THEMES.noeul.light;
  const d = THEMES.noeul.dark;
  const color = (role: keyof typeof l.color) => pair(l.color[role], d.color[role]);
  const vars: Record<string, string> = {
    "--canvas-mid": pair(l.canvas[1], d.canvas[1]),
    "--ink": color("ink"),
    "--on-primary": color("on-primary"),
    "--on-signal": color("on-signal"),
    "--ink-muted": color("ink-muted"),
    "--signal-text": color("signal-text"),
    "--agent": color("agent"),
    "--ok": color("ok"),
    "--warn": color("warn"),
    "--danger": color("danger"),
    "--icon": color("icon"),
    "--signal": color("signal"),
    ...(l.band ? { "--band": pair(l.band.band, d.band?.band ?? l.band.band) } : {}),
  };
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
}

beforeEach(() => {
  installWebLocks();
  localStorage.clear();
  document.documentElement.removeAttribute("style");
  reloadUserThemesForTest();
  reloadAppearanceForTest();
  resetThemeTryOnForTest();
  seedPaletteVars();
  if (typeof window.matchMedia !== "function") {
    vi.stubGlobal(
      "matchMedia",
      (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
    );
  }
});

afterEach(() => {
  wallpaperRuntime().detach();
  resetThemeTryOnForTest();
  uninstallTabLocks();
  vi.unstubAllGlobals();
});

describe("입어 보기가 배경까지 입힌다 (#6245)", () => {
  it("입어 보기 동안 화면 변수에 배경이 반영되고, 복귀하면 되돌아오며, 저장은 0건이다", () => {
    const root = document.documentElement;
    const layer = document.createElement("div");
    document.body.append(layer);
    const runtime = wallpaperRuntime();
    runtime.attach(layer);
    expect(root.hasAttribute(LIVE_ATTRIBUTE)).toBe(false);
    expect(root.style.getPropertyValue(WALLPAPER_VARS.scrim("light"))).toBe("");
    const savedRaw = localStorage.getItem(APPEARANCE_STORAGE_KEY);

    const inspected = inspectThemeText(FILE, "forest.oort-theme.json", FILE.length, { keepFontSize: false });
    if (inspected.kind !== "ready") throw new Error("expected ready");
    act(() => {
      startThemeTryOn(inspected.plan, inspected.look.name, {
        key: "card:wallpaper",
        text: FILE,
        fileName: "forest.oort-theme.json",
        bytes: FILE.length,
        keepFontSize: false,
        origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 },
      });
    });

    // 입어 본 모양에는 배경이 있고 저장된 모양에는 없다. 화면은 입어 본 모양을 그린다.
    expect(getEffectiveAppearance().wallpaper).toEqual({ kind: "solid", id: "sage" });
    expect(getAppearance().wallpaper).toBeUndefined();
    expect(root.hasAttribute(LIVE_ATTRIBUTE)).toBe(true);
    expect(root.style.getPropertyValue(WALLPAPER_VARS.scrim("light"))).not.toBe("");
    expect(layer.style.backgroundColor).not.toBe("");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(savedRaw);

    // 복귀하면 변수 · 속성 · 그림이 모두 걷힌다.
    act(() => {
      endThemeTryOn();
    });
    expect(root.hasAttribute(LIVE_ATTRIBUTE)).toBe(false);
    expect(root.style.getPropertyValue(WALLPAPER_VARS.scrim("light"))).toBe("");
    expect(layer.style.backgroundColor).toBe("");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(savedRaw);
  });

  it("입어 보기 켜짐 · 꺼짐은 화면 구독(subscribeEffectiveAppearance)에 알리되 저장 구독(subscribeTheme)에는 알리지 않는다", () => {
    const inspected = inspectThemeText(FILE, "forest.oort-theme.json", FILE.length, { keepFontSize: false });
    if (inspected.kind !== "ready") throw new Error("expected ready");
    const effective = vi.fn();
    const saved = vi.fn();
    const offEffective = subscribeEffectiveAppearance(effective);
    const offSaved = subscribeTheme(saved);
    act(() => {
      startThemeTryOn(inspected.plan, inspected.look.name, {
        key: "card:x",
        text: FILE,
        fileName: "x.oort-theme.json",
        bytes: FILE.length,
        keepFontSize: false,
        origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 },
      });
    });
    const afterStart = effective.mock.calls.length;
    expect(afterStart).toBeGreaterThan(0);
    expect(saved).not.toHaveBeenCalled();
    act(() => {
      endThemeTryOn();
    });
    expect(effective.mock.calls.length).toBeGreaterThan(afterStart);
    offEffective();
    offSaved();
  });
});
