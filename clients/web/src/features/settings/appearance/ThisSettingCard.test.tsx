// @vitest-environment jsdom

import { fireEvent } from "@testing-library/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import refusedThemeFileColors from "@momo/core/design/__fixtures__/themeFileColors.json";
import { exportWebThemeFile } from "@momo/core/design/themeFile";
import { COLOR_ROLES, isThemeId, THEMES, THEME_IDS } from "@momo/core/design/themes";
import { WEB_USER_THEMES_ENTRY } from "@momo/core/design/userTheme";
import { APPEARANCE_STORAGE_KEY, getAppearance, reloadAppearanceForTest, updateAppearance } from "@/design/theme";
import { lookVarsFor } from "@/design/themes/derived";
import { installWebLocks, uninstallTabLocks } from "@/design/tabLockTestKit";
import { getUserThemes, reloadUserThemesForTest } from "@/design/userThemes";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { ThisSettingCard } from "./ThisSettingCard";
import { THIS_SETTING_TEST_ID } from "./thisSettingIds";

// 「이 세팅」 카드(#6243): 파일을 고르고 가져오기 창이 서는 것만으로는 저장 · 모양 쓰기가 0이고(C10-24 1), 「적용」에서만
// 새 내 테마 하나와 지금 모양이 바뀐다.

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  await import("./ThisSettingBody");
}, 60_000);

function reset() {
  localStorage.clear();
  reloadAppearanceForTest();
  reloadUserThemesForTest();
}
beforeEach(reset);
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  uninstallTabLocks();
  reset();
});

async function waitFor<T>(fn: () => T): Promise<T> {
  actEnv.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    return await vi.waitFor(fn, { timeout: 15_000, interval: 10 });
  } finally {
    actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  }
}

async function mount(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(<LocaleProvider locale={korean}><ThisSettingCard /></LocaleProvider>));
  await waitFor(() => expect(host?.querySelector(`[data-testid="${THIS_SETTING_TEST_ID.export}"]`)).not.toBeNull());
  return host;
}

/** jsdom의 `File`에는 `text()`가 없다: 브라우저와 같은 모양으로 붙인다. */
function fileOf(content: string, name: string): File {
  const file = new File([content], name, { type: "application/json" });
  Object.defineProperty(file, "text", { value: vi.fn(() => Promise.resolve(content)), configurable: true });
  return file;
}

function applyButton(): Promise<HTMLButtonElement> {
  return waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>(`[data-testid="${THIS_SETTING_TEST_ID.importApply}"]`);
    if (!button) throw new Error("no import dialog");
    return button;
  });
}

function pick(page: HTMLElement, file: File) {
  const input = page.querySelector<HTMLInputElement>(`[data-testid="${THIS_SETTING_TEST_ID.file}"]`)!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
}

// 색 글자를 그대로 적지 않는다(웹 eslint의 raw color 규칙, `MyThemesCard.test.tsx`와 같은 길).
const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
const night = hex(0x14, 0x1b, 0x2b);

const sea = JSON.stringify({
  format: "oort-theme",
  version: 1,
  id: "look",
  name: "바다 안개",
  extends: "oort:dawnsky",
  scheme: "dark",
  overrides: { dark: { band: night } },
  text: { density: "spacious" },
});

describe("이 세팅 › 가져오기", () => {
  it.each(THEME_IDS)("%s를 왕복하면 밝고 어두운 실제 팔레트의 색 토큰이 같고 목록도 그대로다", async (source) => {
    installWebLocks();
    const out = exportWebThemeFile({ ...getAppearance(), theme: source }, null, "밤");
    if (!out.ok) throw new Error(out.reason);
    const page = await mount();
    pick(page, fileOf(out.text, "밤.oort-theme.json"));
    const apply = await applyButton();
    await act(async () => apply.click());
    await waitFor(() => expect(document.querySelector(`[data-testid="${THIS_SETTING_TEST_ID.importDialog}"]`)).toBeNull());
    const state = getAppearance();
    for (const mode of ["light", "dark"] as const) {
      const vars = lookVarsFor(state, mode)?.vars;
      for (const role of COLOR_ROLES) {
        const actual = vars?.[`--${role}`] ?? (isThemeId(state.theme) ? THEMES[state.theme][mode].color[role] : undefined);
        const pair = actual?.match(/^light-dark\(([^,]+), ([^)]+)\)$/);
        expect((pair ? pair[mode === "light" ? 1 : 2] : actual)?.toUpperCase()).toBe(THEMES[source][mode].color[role]);
      }
    }
    expect(state.theme).toBe(source);
    expect(getUserThemes()).toHaveLength(0);
  });

  it("기본 제공 테마에 한 모드의 띠만 얹은 모양도 내 테마를 만들지 않고 왕복한다", async () => {
    installWebLocks();
    const sand = hex(0xee, 0xee, 0xdd);
    const out = exportWebThemeFile({ ...getAppearance(), theme: "dawnsky", overrides: { light: { band: sand } } }, null, "밤");
    if (!out.ok) throw new Error(out.reason);
    const page = await mount();
    pick(page, fileOf(out.text, "밤.oort-theme.json"));
    const apply = await applyButton();
    await act(async () => apply.click());
    await waitFor(() => expect(document.querySelector(`[data-testid="${THIS_SETTING_TEST_ID.importDialog}"]`)).toBeNull());
    const state = getAppearance();
    expect(state.theme).toBe("dawnsky");
    expect(state.overrides?.light?.band?.toUpperCase()).toBe(sand.toUpperCase());
    expect(state.overrides?.dark).toBeUndefined();
    expect(getUserThemes()).toHaveLength(0);
  });

  it("목록이 가득 차도 고친 색 없는 바탕을 고른다", async () => {
    const themes = Array.from({ length: 20 }, (_, i) => ({ id: `mine-${i}`, name: "밤", base: "dawnsky", signal: null, overrides: {} }));
    localStorage.setItem(WEB_USER_THEMES_ENTRY, JSON.stringify({ v: 1, themes }));
    reloadUserThemesForTest();
    expect(getUserThemes()).toHaveLength(20);
    const page = await mount();
    pick(page, fileOf(JSON.stringify({ ...JSON.parse(sea), name: "WWW.example.invalid", extends: "oort:graphite", overrides: {} }), "밤.json"));
    const apply = await applyButton();
    const dialog = document.querySelector(`[data-testid="${THIS_SETTING_TEST_ID.importDialog}"]`)!;
    const adjusted = Array.from(dialog.querySelectorAll("dt")).find((label) => label.textContent === "조정");
    expect(adjusted?.nextElementSibling?.textContent).toContain("look");
    expect(dialog.textContent).not.toContain("WWW.example.invalid");
    await act(async () => apply.click());
    expect(getAppearance().theme).toBe("graphite");
    expect(getUserThemes()).toHaveLength(20);
  });

  it("저장한 이름에서 경로를 빼고 사람이 주소를 적으면 저장을 막고 이유를 보인다", async () => {
    localStorage.setItem(WEB_USER_THEMES_ENTRY, JSON.stringify({ v: 1, themes: [{ id: "mine-a", name: "~/밤", base: "dawnsky", signal: null, overrides: {} }] }));
    reloadUserThemesForTest();
    updateAppearance({ theme: "user:mine-a" });
    const page = await mount();
    fireEvent.click(page.querySelector(`[data-testid="${THIS_SETTING_TEST_ID.export}"]`)!);
    const input = document.querySelector<HTMLInputElement>(`[data-testid="${THIS_SETTING_TEST_ID.exportName}"]`)!;
    expect(input.value).toBe("look");
    fireEvent.change(input, { target: { value: "WWW.example.invalid" } });
    expect(document.querySelector<HTMLButtonElement>(`[data-testid="${THIS_SETTING_TEST_ID.exportSave}"]`)?.disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("주소");
  });

  it.each(refusedThemeFileColors)("편집기의 색 판정을 통과하지 못한 파일은 적용을 열지 않는다", async (fields) => {
    const page = await mount();
    pick(page, fileOf(JSON.stringify({ ...JSON.parse(sea), overrides: {}, ...fields }), "밤.json"));
    await waitFor(() => expect(document.querySelector(`[data-testid="${THIS_SETTING_TEST_ID.importError}"]`)).not.toBeNull());
    expect(document.querySelector(`[data-testid="${THIS_SETTING_TEST_ID.importApply}"]`)).toBeNull();
  });

  it("창이 서는 것만으로는 저장 0 · 모양 그대로, 「적용」에서만 새 내 테마를 저장해 고르고 파일의 칸을 얹는다", async () => {
    installWebLocks();
    const page = await mount();
    const before = { appearance: localStorage.getItem(APPEARANCE_STORAGE_KEY), themes: localStorage.getItem(WEB_USER_THEMES_ENTRY) };
    // 띠만 든 파일은 내 테마를 만들지 않는다(아래 왕복 시험). 여기는 고친 색이 하나 든 파일이다.
    const white = hex(0xff, 0xff, 0xff);
    pick(page, fileOf(JSON.stringify({ ...JSON.parse(sea), overrides: { dark: { band: night, ink: white } } }), "바다 안개.oort-theme.json"));
    const apply = await applyButton();
    expect({ appearance: localStorage.getItem(APPEARANCE_STORAGE_KEY), themes: localStorage.getItem(WEB_USER_THEMES_ENTRY) }).toEqual(before);
    expect(getAppearance().theme).toBe("dawnsky");

    act(() => apply.click());
    await waitFor(() => expect(getAppearance().theme.startsWith("user:")).toBe(true));
    expect(getUserThemes().map((theme) => [theme.name, theme.base, theme.overrides])).toEqual([["바다 안개", "dawnsky", { dark: { band: night, ink: white } }]]);
    expect({ scheme: getAppearance().scheme, density: getAppearance().density }).toEqual({ scheme: "dark", density: "spacious" });
  });

  it("8KB를 넘는 파일은 읽지 않고 거절 문장만 세운다", async () => {
    const page = await mount();
    const big = fileOf("x".repeat(8193), "큰 파일.oort-theme.json");
    pick(page, big);
    const error = await waitFor(() => {
      const found = document.querySelector(`[data-testid="${THIS_SETTING_TEST_ID.importError}"]`);
      if (!found) throw new Error("no error");
      return found;
    });
    expect(error.textContent).toBe("파일이 너무 커요. 테마 파일은 8KB까지 받아요.");
    expect(big.text).not.toHaveBeenCalled();
  });
});
