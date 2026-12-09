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
import { ListboxSelect, scrollOptionIntoContainer } from "@/design/ui/listbox-select";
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

function pressKey(target: HTMLElement, key: string, opts: { shiftKey?: boolean } = {}) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, shiftKey: opts.shiftKey, bubbles: true, cancelable: true })
    );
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

function parseLightDarkPair(source: string, tokenName: string): [string, string] {
  const re = new RegExp(
    `--${tokenName}:\\s*light-dark\\(\\s*(#[0-9a-f]{6})\\s*,\\s*(#[0-9a-f]{6})\\s*\\)`,
    "i"
  );
  const match = source.match(re);
  expect(match, `--${tokenName}`).not.toBeNull();
  return [match![1]!, match![2]!];
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const lum = (hex: string) => {
    const v = hex.replace("#", "");
    const [r, g, b] = [0, 2, 4].map((i) => {
      const c = parseInt(v.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const l1 = lum(fgHex);
  const l2 = lum(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("FontFamilyRows #6603: 시안 8 C9 ④ 묶음 · 견본 · 왼쪽 체크 · 유령 단추", () => {
  it("puts System font (Default) first inside the Korean group, omits uninstalled fonts, hides installed group before load, and paints per-row samples", async () => {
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

    // Before loading installed fonts on browser path, second group must not exist.
    const trigger = byId<HTMLButtonElement>(host, "font-sans-picker");
    expect(trigger.getAttribute("role")).toBe("combobox");
    expect(trigger.textContent).toContain("시스템 서체 (기본)");
    act(() => trigger.click());
    expect(document.querySelector('[data-testid="font-sans-group-installed"]')).toBeNull();
    // Close before loading
    pressKey(byId<HTMLElement>(document, "font-sans-listbox"), "Escape");

    // Manual input is collapsed by default; guide line and ghost toggle are shown.
    expect(host.querySelector('[data-testid="font-sans-input"]')).toBeNull();
    expect(byId(host, "font-sans-manual-guide").textContent).toContain("목록에 없는 글꼴은 이름을 직접 적을 수 있어요");
    expect(byId(host, "font-sans-manual-toggle").textContent).toBe("이름으로 적기");

    // Load installed fonts
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    act(() => trigger.click());

    const listbox = byId<HTMLElement>(document, "font-sans-listbox");
    const groups = [...listbox.querySelectorAll<HTMLElement>('[role="group"]')];
    expect(groups.map((g) => g.getAttribute("data-font-group"))).toEqual(["korean", "installed"]);
    expect(groups[0]?.firstElementChild?.textContent).toBe("한글 글꼴");
    expect(groups[1]?.firstElementChild?.textContent).toBe("이 기기에 설치된 글꼴 · 2");

    // First group starts with System font + Default badge, followed by installed Korean fonts only.
    const koreanOptions = [...groups[0]!.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(koreanOptions.map((opt) => opt.getAttribute("data-value"))).toEqual([
      "",
      "Apple SD Gothic Neo",
      "나눔고딕",
    ]);
    // Uninstalled recommendations (Pretendard, Malgun Gothic, etc.) are omitted.
    expect(koreanOptions.some((opt) => opt.getAttribute("data-value") === "Pretendard")).toBe(false);
    expect(koreanOptions.some((opt) => opt.getAttribute("data-value") === "Malgun Gothic")).toBe(false);

    // System font row has left check slot with svg and right "기본" badge, no sample.
    const sysRow = koreanOptions[0]!;
    expect(sysRow.firstElementChild?.hasAttribute("data-font-check-slot")).toBe(true);
    expect(sysRow.firstElementChild?.querySelector("svg")).not.toBeNull();
    expect(sysRow.querySelector('[data-font-row-meta="badge"]')?.textContent).toBe("기본");
    expect(sysRow.querySelector("[data-font-sample]")).toBeNull();

    // Installed font rows have empty left check slot and right sample painted via CSSOM fontStack.
    const appleSd = koreanOptions[1]!;
    expect(appleSd.firstElementChild?.hasAttribute("data-font-check-slot")).toBe(true);
    expect(appleSd.firstElementChild?.querySelector("svg")).toBeNull();
    const sample = appleSd.querySelector<HTMLElement>("[data-font-sample]")!;
    expect(sample.textContent).toBe("가나다 Aa 123");
    expect(sample.style.getPropertyValue("font-family")).toBe('"Apple SD Gothic Neo", var(--font-sans)');

    // Installed group has only remaining installed fonts, no duplicates from the Korean group.
    const installedOptions = [...groups[1]!.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(installedOptions.map((opt) => opt.getAttribute("data-value"))).toEqual(["Arial", "Menlo"]);

    // Picking an installed Korean font applies it immediately.
    act(() => appleSd.click());
    expect(getAppearance().fontSans).toBe("Apple SD Gothic Neo");
    expect(document.documentElement.getAttribute("data-font-sans")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--font-user-sans")).toBe(
      '"Apple SD Gothic Neo", var(--font-sans)'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("hides the legacy installed-fonts row on macOS desktop and shows Mac group count", async () => {
    const loadFonts = vi.fn(async () => ({
      status: "ok" as const,
      families: ["Apple SD Gothic Neo", "Menlo", "Helvetica Neue"],
    }));
    const host = mount(
      <LocaleProvider locale={korean}>
        <FontFamilyRows installedSourceOverride="desktop" loadFontsOverride={loadFonts} />
      </LocaleProvider>
    );
    // Legacy row is absent on macOS desktop.
    expect(host.querySelector('[data-testid="font-list"]')).toBeNull();

    await act(async () => {
      await Promise.resolve();
    });

    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const installedGroup = byId<HTMLElement>(document, "font-sans-group-installed");
    expect(installedGroup.firstElementChild?.textContent).toBe("이 맥에 설치된 글꼴 · 2");
    expect(loadFonts).toHaveBeenCalledTimes(1);
  });

  it("expands the manual input only when toggled or when the stored font is not in the list", async () => {
    vi.stubGlobal("queryLocalFonts", async () => [
      { family: "Apple SD Gothic Neo" },
      { family: "Menlo" },
    ]);

    const host = mountKorean();
    expect(host.querySelector('[data-testid="font-sans-input"]')).toBeNull();
    act(() => byId<HTMLButtonElement>(host, "font-sans-manual-toggle").click());
    expect(host.querySelector('[data-testid="font-sans-input"]')).not.toBeNull();
    act(() => byId<HTMLButtonElement>(host, "font-sans-manual-toggle").click());
    expect(host.querySelector('[data-testid="font-sans-input"]')).toBeNull();

    // Unmount and remount with a stored font not in the list -> starts expanded.
    act(() => root?.unmount());
    root = null;
    hostEl?.remove();
    hostEl = null;

    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        v: 2,
        scheme: "light",
        theme: "dawnsky",
        signal: null,
        density: "comfortable",
        fontSans: "CustomOffListFont",
      })
    );
    reloadAppearanceForTest();
    const host2 = mountKorean(() => "missing");
    expect(byId<HTMLInputElement>(host2, "font-sans-input").value).toBe("CustomOffListFont");
  });

  it("ships zero font files under clients/web", () => {
    const webRoot = resolveWebRoot();
    const fontFiles = walkFiles(webRoot).filter((file) =>
      /\.(?:woff2?|ttf|otf|ttc|eot|dfont)$/i.test(file)
    );
    expect(fontFiles).toEqual([]);
  });
});

describe("FontFamilyRows #6603: 없는 글꼴이면 시스템 서체 + 1줄 알림 + 목록 예외 1줄 대비 >= 4.5:1", () => {
  it("falls back to the system font, shows one missing row without opacity reduction, and keeps contrast >= 4.5:1 in light and dark", async () => {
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

    // Inside the picker, ONLY the saved missing font appears as a disabled row with ink-muted text (no opacity-50).
    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const listbox = byId<HTMLElement>(document, "font-sans-listbox");
    const disabledRows = [...listbox.querySelectorAll<HTMLElement>('[role="option"][aria-disabled="true"]')];
    expect(disabledRows).toHaveLength(1);
    const missingRow = disabledRows[0]!;
    expect(missingRow.getAttribute("data-value")).toBe("NoSuchFontOnThisDevice");
    expect(missingRow.textContent).toContain("이 기기에 없음");
    expect(missingRow.className).not.toContain("opacity-50");
    expect(missingRow.className).toContain("text-ink-muted");

    // Verify computed WCAG contrast of --ink-muted on --surface and --surface-hover in BOTH light and dark.
    const tokensCss = readFileSync(join(resolveWebRoot(), "src/design/tokens.css"), "utf8");
    const [inkMutedLight, inkMutedDark] = parseLightDarkPair(tokensCss, "ink-muted");
    const [surfaceLight, surfaceDark] = parseLightDarkPair(tokensCss, "surface");
    const [hoverLight, hoverDark] = parseLightDarkPair(tokensCss, "surface-hover");

    expect(contrastRatio(inkMutedLight, surfaceLight)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(inkMutedDark, surfaceDark)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(inkMutedLight, hoverLight)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(inkMutedDark, hoverDark)).toBeGreaterThanOrEqual(4.5);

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

describe("FontFamilyRows #6603: 목록 안 상태 글 5종 분리 + 읽기 실패 재시도", () => {
  it("shows distinct in-list status sentences matching outside row copy for loading, error (+retry), denied, unsupported, and empty", async () => {
    const seen = new Map<string, string>();

    // 1) unsupported (no queryLocalFonts)
    const hostUnsupported = mountKorean();
    act(() => byId<HTMLButtonElement>(hostUnsupported, "font-sans-picker").click());
    const unsupportedText = byId(document, "font-sans-installed-status").textContent ?? "";
    expect(document.querySelector('[data-testid="font-sans-group-installed"]')).toBeNull();
    expect(byId(hostUnsupported, "font-list").textContent).toContain(unsupportedText);
    seen.set("unsupported", unsupportedText);

    // 2) loading -> error (+retry) -> empty(0) -> ok
    act(() => root?.unmount());
    root = null;
    hostEl?.remove();
    hostEl = null;

    let call = 0;
    let resolveLoading: (value: { family: string }[]) => void = () => {};
    vi.stubGlobal("queryLocalFonts", () => {
      call += 1;
      if (call === 1) return new Promise<{ family: string }[]>((res) => (resolveLoading = res));
      if (call === 2) return Promise.reject(new TypeError("read failed"));
      if (call === 3) {
        const err = new Error("denied");
        err.name = "NotAllowedError";
        return Promise.reject(err);
      }
      return Promise.resolve([]);
    });

    const host = mountKorean();
    act(() => byId<HTMLButtonElement>(host, "font-list-load").click());
    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const loadingText = byId(document, "font-sans-installed-status").textContent ?? "";
    expect(byId(host, "font-list").textContent).toContain(loadingText);
    seen.set("loading", loadingText);

    // Finish loading with 0 fonts -> empty
    await act(async () => resolveLoading([]));
    const emptyText = byId(document, "font-sans-installed-status").textContent ?? "";
    expect(byId(host, "font-list").textContent).toContain(emptyText);
    seen.set("empty", emptyText);

    // Trigger error (call === 2) -> retry button visible in list
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    const errorStatus = byId(document, "font-sans-installed-status");
    const errorText = errorStatus.querySelector("span")?.textContent ?? "";
    expect(byId(host, "font-list").textContent).toContain(errorText);
    seen.set("error", errorText);

    // Click in-list retry button -> triggers call === 3 (denied)
    await act(async () => byId<HTMLButtonElement>(document, "font-sans-installed-retry").click());
    const deniedText = byId(document, "font-sans-installed-status").textContent ?? "";
    expect(byId(host, "font-list").textContent).toContain(deniedText);
    seen.set("denied", deniedText);

    // Every state must produce a distinct sentence.
    expect(new Set(seen.values()).size).toBe(5);
  });
});

describe("FontFamilyRows #6603: 키보드 전용 조작 · Tab/Shift+Tab 초점 · 공용 ListboxSelect 스크롤", () => {
  it("opens, navigates with arrows/typeahead, chooses with Enter, cancels with Esc, and moves focus on Tab / Shift+Tab", async () => {
    vi.stubGlobal("queryLocalFonts", async () => [
      { family: "Apple SD Gothic Neo" },
      { family: "Arial" },
      { family: "Menlo" },
      { family: "나눔고딕" },
    ]);

    const host = mount(
      <LocaleProvider locale={korean}>
        <div>
          <button type="button" data-testid="before-font-btn">
            앞 단추
          </button>
          <FontFamilyRows />
        </div>
      </LocaleProvider>
    );
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());

    const beforeBtn = byId<HTMLButtonElement>(host, "before-font-btn");
    const trigger = byId<HTMLButtonElement>(host, "font-sans-picker");
    const manualToggle = byId<HTMLButtonElement>(host, "font-sans-manual-toggle");
    act(() => trigger.focus());

    // Open with ArrowDown
    pressKey(trigger, "ArrowDown");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    let listbox = byId<HTMLElement>(document, "font-sans-listbox");
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("");

    // Walk installed options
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

    // Tab closes the list and moves focus to the NEXT focusable control after trigger (not body)
    pressKey(trigger, "ArrowDown");
    listbox = byId<HTMLElement>(document, "font-sans-listbox");
    pressKey(listbox, "Tab");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(manualToggle);

    // Shift+Tab closes the list and moves focus to the PREVIOUS focusable control before trigger
    act(() => trigger.focus());
    pressKey(trigger, "ArrowDown");
    listbox = byId<HTMLElement>(document, "font-sans-listbox");
    pressKey(listbox, "Tab", { shiftKey: true });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(beforeBtn);
  });

  it("moves focus adjacently on Tab / Shift+Tab in shared ListboxSelect and centers off-screen options on open", () => {
    const host = mount(
      <div>
        <button type="button" data-testid="shared-prev">
          Prev
        </button>
        <ListboxSelect
          value="b"
          placeholder="Pick"
          onValueChange={() => {}}
          options={[
            { value: "a", label: "Alpha" },
            { value: "b", label: "Bravo" },
          ]}
          data-testid="shared-select"
        />
        <button type="button" data-testid="shared-next">
          Next
        </button>
      </div>
    );

    const prev = byId<HTMLButtonElement>(host, "shared-prev");
    const trigger = byId<HTMLButtonElement>(host, "shared-select");
    const next = byId<HTMLButtonElement>(host, "shared-next");

    act(() => trigger.click());
    pressKey(document.querySelector<HTMLElement>('[role="listbox"]')!, "Tab");
    expect(document.activeElement).toBe(next);

    act(() => trigger.click());
    pressKey(document.querySelector<HTMLElement>('[role="listbox"]')!, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(prev);

    // Direct geometry check for scrollOptionIntoContainer
    const container = document.createElement("div");
    const option = document.createElement("div");
    Object.defineProperty(container, "clientHeight", { value: 300 });
    Object.defineProperty(container, "clientTop", { value: 1 });
    Object.defineProperty(container, "offsetHeight", { value: 302 });
    container.scrollTop = 0;
    container.getBoundingClientRect = () =>
      ({ top: 100, bottom: 402, height: 302, left: 0, right: 200, width: 200, x: 0, y: 100, toJSON: () => ({}) });
    option.getBoundingClientRect = () =>
      ({ top: 900, bottom: 936, height: 36, left: 0, right: 200, width: 200, x: 0, y: 900, toJSON: () => ({}) });

    scrollOptionIntoContainer(container, option, "center");
    // Expected center delta: (900 - 101) - (300 - 36)/2 = 799 - 132 = 667
    expect(container.scrollTop).toBe(667);

    // Home/End nearest alignment accounts for padding, fractional container height, and group heading.
    const padded = document.createElement("div");
    padded.style.paddingTop = "4px";
    padded.style.paddingBottom = "4px";
    padded.style.borderTopWidth = "1px";
    padded.style.borderBottomWidth = "1px";
    const group = document.createElement("div");
    group.setAttribute("role", "group");
    const firstOpt = document.createElement("div");
    firstOpt.setAttribute("role", "option");
    const lastOpt = document.createElement("div");
    lastOpt.setAttribute("role", "option");
    group.append(firstOpt, lastOpt);
    padded.append(group);
    document.body.append(padded);
    try {
      Object.defineProperty(padded, "clientHeight", { value: 438 });
      Object.defineProperty(padded, "clientTop", { value: 1 });
      Object.defineProperty(padded, "offsetHeight", { value: 440 });
      // Fractional border-box height (440.4 vs rounded offsetHeight 440) must not drift across 8000px jumps.
      padded.getBoundingClientRect = () =>
        ({ top: 8, bottom: 448.4, height: 440.4, left: 0, right: 200, width: 200, x: 0, y: 8, toJSON: () => ({}) });
      lastOpt.getBoundingClientRect = () =>
        ({ top: 8652, bottom: 8688, height: 36, left: 0, right: 200, width: 200, x: 0, y: 8652, toJSON: () => ({}) });
      padded.scrollTop = 0;
      scrollOptionIntoContainer(padded, lastOpt, "nearest");
      // viewTop = 9, innerBottom = 438 - 4 = 434, relBottom = 8688 - 9 = 8679 -> delta = 8679 - 434 = 8245
      expect(padded.scrollTop).toBe(8245);

      // Home back to first option inside group reveals group heading (at y = 4 - 8245 = -8241 -> viewTop + (-8241) = -8232).
      group.getBoundingClientRect = () =>
        ({ top: 9 + 4 - 8245, bottom: 9 + 8688 - 8245, height: 8684, left: 0, right: 200, width: 200, x: 0, y: 9 + 4 - 8245, toJSON: () => ({}) });
      firstOpt.getBoundingClientRect = () =>
        ({ top: 9 + 31 - 8245, bottom: 9 + 67 - 8245, height: 36, left: 0, right: 200, width: 200, x: 0, y: 9 + 31 - 8245, toJSON: () => ({}) });
      scrollOptionIntoContainer(padded, firstOpt, "nearest");
      expect(padded.scrollTop).toBe(0);
    } finally {
      padded.remove();
    }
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
    expect(listbox.textContent).toContain("System font");
    expect(listbox.textContent).toContain("Default");
    expect(listbox.textContent).toContain("Korean fonts");
    expect(listbox.textContent).toContain("Not installed");
    expect(byId(document, "font-sans-installed-status").textContent).toContain("doesn't support reading installed fonts");
  });

  it("carries every settings.font.* key in all seven locale catalogs", () => {
    const locales = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"];
    const requiredKeys = [
      "settings.font.systemDefault",
      "settings.font.systemMonoDefault",
      "settings.font.systemName",
      "settings.font.systemMonoName",
      "settings.font.defaultBadge",
      "settings.font.samplePreview",
      "settings.font.groupKorean",
      "settings.font.groupInstalled",
      "settings.font.groupInstalledCount",
      "settings.font.groupInstalledMac",
      "settings.font.groupInstalledMacCount",
      "settings.font.notInstalled",
      "settings.font.missingNotice",
      "settings.font.missingMonoNotice",
      "settings.font.enterByName",
      "settings.font.manualGuide",
      "settings.font.pickerBodyLabel",
      "settings.font.pickerCodeLabel",
      "settings.font.installedEmpty",
      "settings.font.listReadyDesktop",
      "settings.font.listIdleBrowser",
      "settings.font.listReadyBrowser",
      "settings.font.listLoading",
      "settings.font.listError",
      "settings.font.listRetry",
      "settings.font.listDenied",
      "settings.font.listUnsupported",
      "settings.font.listEmpty",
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
