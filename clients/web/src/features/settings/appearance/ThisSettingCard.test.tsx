// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WEB_USER_THEMES_ENTRY } from "@momo/core/design/userTheme";
import { APPEARANCE_STORAGE_KEY, getAppearance, reloadAppearanceForTest } from "@/design/theme";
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
  it("창이 서는 것만으로는 저장 0 · 모양 그대로, 「적용」에서만 새 내 테마를 저장해 고르고 파일의 칸을 얹는다", async () => {
    installWebLocks();
    const page = await mount();
    const before = { appearance: localStorage.getItem(APPEARANCE_STORAGE_KEY), themes: localStorage.getItem(WEB_USER_THEMES_ENTRY) };
    pick(page, fileOf(sea, "바다 안개.oort-theme.json"));
    const apply = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>(`[data-testid="${THIS_SETTING_TEST_ID.importApply}"]`);
      if (!found) throw new Error("no import dialog");
      return found;
    });
    expect({ appearance: localStorage.getItem(APPEARANCE_STORAGE_KEY), themes: localStorage.getItem(WEB_USER_THEMES_ENTRY) }).toEqual(before);
    expect(getAppearance().theme).toBe("dawnsky");

    act(() => apply.click());
    await waitFor(() => expect(getAppearance().theme.startsWith("user:")).toBe(true));
    expect(getUserThemes().map((theme) => [theme.name, theme.base, theme.overrides])).toEqual([["바다 안개", "dawnsky", { dark: { band: night } }]]);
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
