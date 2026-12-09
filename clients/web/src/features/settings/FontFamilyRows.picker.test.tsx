// @vitest-environment jsdom

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPEARANCE_STORAGE_KEY,
  getAppearance,
  reloadAppearanceForTest,
  setTheme,
} from "@/design/theme";
import { setMissingUserFontNames, type FontAvailability } from "@/design/userFont";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { FontFamilyRows } from "./FontFamilyRows";

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let root: Root | null = null;
let hostEl: HTMLElement | null = null;

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
});

beforeEach(() => {
  localStorage.clear();
  setMissingUserFontNames({ sans: null, mono: null });
  reloadAppearanceForTest();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  hostEl?.remove();
  hostEl = null;
  localStorage.clear();
  setMissingUserFontNames({ sans: null, mono: null });
  reloadAppearanceForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(tree: ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  hostEl = host;
  root = createRoot(host);
  act(() => root?.render(tree));
  return host;
}

function mountKorean(probeFont?: (name: string) => FontAvailability): HTMLElement {
  return mount(
    <LocaleProvider locale={korean}>
      <FontFamilyRows probeFont={probeFont} />
    </LocaleProvider>
  );
}

function byId<T extends HTMLElement>(scope: ParentNode, id: string): T {
  const node = scope.querySelector<T>(`[data-testid="${id}"]`);
  expect(node, id).not.toBeNull();
  return node!;
}

function pressKey(target: HTMLElement, key: string) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function activeOption(listbox: HTMLElement): HTMLElement | null {
  const activeId = listbox.getAttribute("aria-activedescendant");
  return activeId ? document.getElementById(activeId) : null;
}

function resolveWebRoot(): string {
  const cwd = process.cwd();
  return existsSync(join(cwd, "src/features/settings")) ? cwd : resolve(cwd, "clients/web");
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe("FontFamilyRows #6603: 한글 글꼴 첫 묶음과 미설치 항목", () => {
  it("lists Korean fonts as the first group, disables uninstalled Korean fonts, and puts remaining installed fonts below", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("unexpected network call while picking a font");
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("queryLocalFonts", async () => [
      { family: "Menlo" },
      { family: "Arial" },
      { family: "Apple SD Gothic Neo" },
      { family: "나눔고딕" },
    ]);

    const host = mountKorean();
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());

    const trigger = byId<HTMLButtonElement>(host, "font-sans-picker");
    expect(trigger.getAttribute("role")).toBe("combobox");
    expect(trigger.textContent).toContain("시스템 서체 (기본)");

    act(() => trigger.click());

    const listbox = byId<HTMLElement>(document, "font-sans-listbox");
    const groups = [...listbox.querySelectorAll<HTMLElement>('[role="group"]')];
    expect(groups.map((g) => g.getAttribute("data-font-group"))).toEqual(["korean", "installed"]);
    expect(groups[0]?.textContent).toContain("한글 글꼴");
    expect(groups[1]?.textContent).toContain("이 기기에 설치된 글꼴");

    const koreanOptions = [...groups[0]!.querySelectorAll<HTMLElement>('[role="option"]')];
    const enabledKorean = koreanOptions
      .filter((opt) => opt.getAttribute("aria-disabled") !== "true")
      .map((opt) => opt.getAttribute("data-value"));
    const disabledKorean = koreanOptions
      .filter((opt) => opt.getAttribute("aria-disabled") === "true")
      .map((opt) => opt.getAttribute("data-value"));

    expect(enabledKorean).toEqual(["Apple SD Gothic Neo", "나눔고딕"]);
    expect(disabledKorean).toContain("Pretendard");
    expect(disabledKorean).toContain("Noto Sans KR");

    // Disabled Korean font carries the not-installed hint and cannot be chosen.
    const pretendard = koreanOptions.find((opt) => opt.getAttribute("data-value") === "Pretendard")!;
    expect(pretendard.textContent).toContain("이 기기에 없음");
    act(() => pretendard.click());
    expect(getAppearance().fontSans).toBeUndefined();

    // Installed group has only remaining installed fonts, no duplicates from the Korean group.
    const installedOptions = [...groups[1]!.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(installedOptions.map((opt) => opt.getAttribute("data-value"))).toEqual(["Arial", "Menlo"]);

    // Picking an installed Korean font applies it immediately and syncs the manual input.
    const appleSd = koreanOptions.find((opt) => opt.getAttribute("data-value") === "Apple SD Gothic Neo")!;
    act(() => appleSd.click());
    expect(getAppearance().fontSans).toBe("Apple SD Gothic Neo");
    expect(byId<HTMLInputElement>(host, "font-sans-input").value).toBe("Apple SD Gothic Neo");
    expect(document.documentElement.getAttribute("data-font-sans")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--font-user-sans")).toBe(
      '"Apple SD Gothic Neo", var(--font-sans)'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("ships zero font files under clients/web", () => {
    const webRoot = resolveWebRoot();
    const fontFiles = walkFiles(webRoot).filter((file) =>
      /\.(?:woff2?|ttf|otf|ttc|eot|dfont)$/i.test(file)
    );
    expect(fontFiles).toEqual([]);
  });
});

describe("FontFamilyRows #6603: 없는 글꼴이면 시스템 서체 + 1줄 알림", () => {
  it("falls back to the system font and renders a one-line notice when the saved font is missing on this device", async () => {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        v: 2,
        scheme: "light",
        theme: "dawnsky",
        signal: null,
        density: "comfortable",
        fontSans: "NoSuchFontOnThisDevice",
      })
    );
    reloadAppearanceForTest();
    vi.stubGlobal("queryLocalFonts", async () => [
      { family: "Apple SD Gothic Neo" },
      { family: "Menlo" },
    ]);

    const host = mountKorean();
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());

    // System font fallback: custom attribute and CSS variable are cleared.
    expect(document.documentElement.hasAttribute("data-font-sans")).toBe(false);
    expect(document.documentElement.style.getPropertyValue("--font-user-sans")).toBe("");

    // Stored choice is preserved while a single status notice explains the fallback.
    expect(getAppearance().fontSans).toBe("NoSuchFontOnThisDevice");
    const notice = byId<HTMLElement>(host, "font-sans-missing");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("NoSuchFontOnThisDevice");
    expect(notice.textContent).toContain("시스템 서체");

    // Switching scheme (light -> dark) must keep the missing font on system fallback.
    act(() => setTheme("dark"));
    expect(document.documentElement.hasAttribute("data-font-sans")).toBe(false);
    expect(document.documentElement.style.getPropertyValue("--font-user-sans")).toBe("");
    expect(host.querySelector('[data-testid="font-sans-missing"]')).not.toBeNull();
  });

  it("detects a missing saved font via local probe before any list load and clears the notice when an installed font is chosen", () => {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        v: 2,
        scheme: "system",
        theme: "dawnsky",
        signal: null,
        density: "comfortable",
        fontSans: "GhostSans",
        fontMono: "GhostMono",
      })
    );
    reloadAppearanceForTest();

    const probe = (name: string): FontAvailability =>
      name === "Apple SD Gothic Neo" || name === "D2Coding" ? "installed" : "missing";

    const host = mountKorean(probe);

    expect(document.documentElement.hasAttribute("data-font-sans")).toBe(false);
    expect(document.documentElement.hasAttribute("data-font-mono")).toBe(false);
    expect(byId(host, "font-sans-missing").textContent).toContain("GhostSans");
    expect(byId(host, "font-mono-missing").textContent).toContain("GhostMono");

    // Picking an installed Korean body font clears only the body missing notice.
    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const apple = byId<HTMLElement>(document, "font-sans-group-korean").querySelector<HTMLElement>(
      '[role="option"][data-value="Apple SD Gothic Neo"]'
    )!;
    act(() => apple.click());

    expect(host.querySelector('[data-testid="font-sans-missing"]')).toBeNull();
    expect(document.documentElement.getAttribute("data-font-sans")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--font-user-sans")).toBe(
      '"Apple SD Gothic Neo", var(--font-sans)'
    );
    // Code font remains missing and on system monospace fallback.
    expect(host.querySelector('[data-testid="font-mono-missing"]')).not.toBeNull();
    expect(document.documentElement.hasAttribute("data-font-mono")).toBe(false);
  });
});

describe("FontFamilyRows #6603: 키보드 전용 조작 (↑ ↓ · 글자 키 · Enter · Esc)", () => {
  it("opens, skips disabled options with arrows, jumps by character key, chooses with Enter, and closes with Esc", async () => {
    vi.stubGlobal("queryLocalFonts", async () => [
      { family: "Apple SD Gothic Neo" },
      { family: "Arial" },
      { family: "Menlo" },
      { family: "나눔고딕" },
    ]);

    const host = mountKorean();
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());

    const trigger = byId<HTMLButtonElement>(host, "font-sans-picker");
    act(() => trigger.focus());

    // Open with ArrowDown
    pressKey(trigger, "ArrowDown");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    let listbox = byId<HTMLElement>(document, "font-sans-listbox");
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("");

    // ArrowDown skips disabled Korean entries and walks enabled options only
    pressKey(listbox, "ArrowDown");
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("Apple SD Gothic Neo");
    pressKey(listbox, "ArrowDown");
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("나눔고딕");
    pressKey(listbox, "ArrowDown");
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("Arial");
    pressKey(listbox, "ArrowUp");
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("나눔고딕");

    // Character key jumps straight to "Menlo"
    pressKey(listbox, "m");
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("Menlo");

    // Enter selects "Menlo", closes the list, and returns focus to trigger
    pressKey(listbox, "Enter");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(getAppearance().fontSans).toBe("Menlo");
    expect(document.activeElement).toBe(trigger);

    // Reopen with Enter, move, then cancel with Escape without mutating selection
    pressKey(trigger, "Enter");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    listbox = byId<HTMLElement>(document, "font-sans-listbox");
    pressKey(listbox, "Home");
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("");
    pressKey(listbox, "Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(getAppearance().fontSans).toBe("Menlo");
    expect(document.activeElement).toBe(trigger);
  });
});

describe("FontFamilyRows #6603: 다국어 사전 7개 언어 완비", () => {
  it("renders English dictionary copy by default without a Korean provider", () => {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        v: 2,
        scheme: "system",
        theme: "dawnsky",
        signal: null,
        density: "comfortable",
        fontSans: "MissingEnglishFont",
      })
    );
    reloadAppearanceForTest();
    const host = mount(<FontFamilyRows probeFont={() => "missing"} />);

    expect(byId(host, "font-sans-missing").textContent).toContain("isn't installed on this device");
    expect(host.textContent).toContain("Enter by name");

    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const listbox = byId<HTMLElement>(document, "font-sans-listbox");
    expect(listbox.textContent).toContain("System font (default)");
    expect(listbox.textContent).toContain("Korean fonts");
    expect(listbox.textContent).toContain("Installed on this device");
    expect(listbox.textContent).toContain("Not installed");
  });

  it("carries every new settings.font.* key in all seven locale catalogs", () => {
    const locales = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"];
    const requiredKeys = [
      "settings.font.systemDefault",
      "settings.font.systemMonoDefault",
      "settings.font.groupKorean",
      "settings.font.groupInstalled",
      "settings.font.notInstalled",
      "settings.font.missingNotice",
      "settings.font.missingMonoNotice",
      "settings.font.enterByName",
      "settings.font.pickerBodyLabel",
      "settings.font.pickerCodeLabel",
      "settings.font.installedEmpty",
      "settings.font.installedLoadPrompt",
      "settings.font.listReadyDesktop",
    ];
    const catalogRoot = resolve(resolveWebRoot(), "../../packages/momo-core/src/i18n/catalogs");
    for (const locale of locales) {
      const json = JSON.parse(
        readFileSync(join(catalogRoot, locale, "settings.json"), "utf8")
      ) as Record<string, string>;
      for (const key of requiredKeys) {
        expect(typeof json[key], `${locale}:${key}`).toBe("string");
        expect(json[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }
  });
});
