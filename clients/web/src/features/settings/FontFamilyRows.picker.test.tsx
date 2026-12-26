// @vitest-environment jsdom

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { act, type ReactElement } from "react";
import { getByRole } from "@testing-library/react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLocaleService,
  loadMessageCatalog,
  resolveLocaleContext,
  type SupportedLocale,
} from "@momo/core/i18n";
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
import type { AppLocale, LocaleSnapshot } from "@/i18n/localeStore";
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

async function localeForTest(initial: SupportedLocale): Promise<{
  appLocale: AppLocale;
  switchTo: (next: SupportedLocale) => Promise<void>;
}> {
  const initialCatalog = await loadMessageCatalog(initial);
  const initialCtx = resolveLocaleContext(initial, { languages: [initial] });
  const service = createLocaleService({ ...initialCtx, catalog: initialCatalog });
  const listeners = new Set<() => void>();
  let snapshot: LocaleSnapshot = {
    preference: initial,
    context: service.context,
    status: "ready",
    hasError: false,
    needsReload: false,
  };
  const switchTo = async (next: SupportedLocale) => {
    const catalog = await loadMessageCatalog(next);
    const ctx = resolveLocaleContext(next, { languages: [next] });
    service.updateContext({ ...ctx, catalog });
    snapshot = {
      preference: next,
      context: service.context,
      status: "ready",
      hasError: false,
      needsReload: false,
    };
    listeners.forEach((listener) => listener());
  };
  const appLocale: AppLocale = {
    service,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setPreference: async (pref) => {
      if (pref !== "system") await switchTo(pref);
    },
    retry: async () => {},
    refresh: async () => {},
  };
  return { appLocale, switchTo };
}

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

/** 받아 온 것과 빌드가 낸 것(`artifacts`는 게이트의 빌드와 캡처가 서는 자리다). 저장소의 파일이 아니다. */
const NOT_OURS = new Set(["node_modules", "dist", "artifacts"]);

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (NOT_OURS.has(entry.name)) continue;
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

describe("FontFamilyRows #6603: 묶음 · 견본 · 왼쪽 체크 · 이름 입력 제거", () => {
  it("puts System font at top, Korean group first under ko-KR, omits uninstalled fonts and manual input, and paints per-row samples", async () => {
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

    // Before loading installed fonts on browser path, installed group must not exist.
    const trigger = byId<HTMLButtonElement>(host, "font-sans-picker");
    expect(trigger.getAttribute("role")).toBe("combobox");
    expect(trigger.textContent).toContain("시스템 서체 (기본)");
    act(() => trigger.click());
    expect(document.querySelector('[data-testid="font-sans-group-installed"]')).toBeNull();
    pressKey(byId<HTMLElement>(document, "font-sans-listbox"), "Escape");

    // Manual entry section is completely removed.
    expect(host.querySelector('[data-testid="font-sans-input"]')).toBeNull();
    expect(host.querySelector('[data-testid="font-sans-manual-guide"]')).toBeNull();
    expect(host.querySelector('[data-testid="font-sans-manual-toggle"]')).toBeNull();
    expect(host.querySelector('[data-testid="font-sans-apply"]')).toBeNull();

    // Load installed fonts
    await act(async () => byId<HTMLButtonElement>(host, "font-list-load").click());
    act(() => trigger.click());

    const listbox = byId<HTMLElement>(document, "font-sans-listbox");
    // System font row sits at the very top, directly above the language group.
    const allOptions = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];
    const sysRow = allOptions[0]!;
    expect(sysRow.getAttribute("data-value")).toBe("");
    expect(sysRow.closest('[role="group"]')).toBeNull();
    expect(sysRow.firstElementChild?.hasAttribute("data-font-check-slot")).toBe(true);
    expect(sysRow.firstElementChild?.querySelector("svg")).not.toBeNull();
    expect(sysRow.querySelector('[data-font-row-meta="badge"]')?.textContent).toBe("기본");
    expect(sysRow.querySelector("[data-font-sample]")).toBeNull();

    const groups = [...listbox.querySelectorAll<HTMLElement>('[role="group"]')];
    expect(groups.map((g) => g.getAttribute("data-font-group"))).toEqual(["language", "installed"]);
    expect(groups[0]?.getAttribute("data-font-language")).toBe("ko");
    expect(groups[0]?.querySelector("[data-font-group-title]")?.textContent).toBe("한글 글꼴");
    expect(groups[0]?.querySelector("[data-font-group-count]")?.textContent).toBe("2");
    expect(groups[1]?.querySelector("[data-font-group-title]")?.textContent).toBe("이 기기에 설치된 글꼴");
    expect(groups[1]?.querySelector("[data-font-group-count]")?.textContent).toBe("2");
    expect(groups[1]?.firstElementChild?.textContent).not.toContain("·");

    // First group contains installed Korean fonts only.
    const koreanOptions = [...groups[0]!.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(koreanOptions.map((opt) => opt.getAttribute("data-value"))).toEqual([
      "Apple SD Gothic Neo",
      "나눔고딕",
    ]);
    // Uninstalled recommendations (Pretendard, Malgun Gothic, etc.) are omitted.
    expect(koreanOptions.some((opt) => opt.getAttribute("data-value") === "Pretendard")).toBe(false);
    expect(koreanOptions.some((opt) => opt.getAttribute("data-value") === "Malgun Gothic")).toBe(false);

    // Installed font rows have empty left check slot and right sample painted via CSSOM fontStack.
    const appleSd = koreanOptions[0]!;
    expect(appleSd.firstElementChild?.hasAttribute("data-font-check-slot")).toBe(true);
    expect(appleSd.firstElementChild?.querySelector("svg")).toBeNull();
    const sample = appleSd.querySelector<HTMLElement>("[data-font-sample]")!;
    expect(sample.textContent).toBe("가나다 Aa 123");
    expect(sample.style.getPropertyValue("font-family")).toBe('"Apple SD Gothic Neo", var(--font-sans)');

    // Installed group has only remaining installed fonts, no duplicates from the language group.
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
    expect(installedGroup.querySelector("[data-font-group-title]")?.textContent).toBe(
      "이 맥에 설치된 글꼴"
    );
    expect(installedGroup.querySelector("[data-font-group-count]")?.textContent).toBe("2");
    expect(installedGroup.firstElementChild?.textContent).not.toContain("·");
    expect(loadFonts).toHaveBeenCalledTimes(1);
  });

  it("orders language group by app locale (ko/ja/zh-Hans/zh-Hant vs en/es/fr), localizes samples, and preserves chosen font across locale switches", async () => {
    const allFamilies = [
      "Apple SD Gothic Neo",
      "Arial",
      "BiauKaiTC",
      "Hiragino Sans",
      "Hiragino Sans GB",
      "Menlo",
      "PingFang SC",
      "PingFang TC",
      "YuGothic",
    ];
    const loadFonts = vi.fn(async () => ({ status: "ok" as const, families: allFamilies }));
    const { appLocale, switchTo } = await localeForTest("ko-KR");

    const host = mount(
      <LocaleProvider locale={appLocale}>
        <FontFamilyRows installedSourceOverride="desktop" loadFontsOverride={loadFonts} />
      </LocaleProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });

    // Pick a Korean font under ko-KR
    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const koListbox = byId<HTMLElement>(document, "font-sans-listbox");
    expect(
      koListbox.querySelector('[data-testid="font-sans-group-language"] [data-font-group-title]')
        ?.textContent
    ).toBe("한글 글꼴");
    expect(
      koListbox.querySelector('[data-testid="font-sans-group-language"] [data-font-group-count]')
        ?.textContent
    ).toBe("1");
    expect(koListbox.querySelector("[data-font-sample]")?.textContent).toBe("가나다 Aa 123");
    act(() =>
      koListbox
        .querySelector<HTMLElement>('[role="option"][data-value="Apple SD Gothic Neo"]')!
        .click()
    );
    expect(getAppearance().fontSans).toBe("Apple SD Gothic Neo");

    const cases: Array<{
      locale: SupportedLocale;
      expectedGroup: string | null;
      expectedHeading: string | null;
      expectedFirstInGroup: string | null;
      expectedSample: string;
    }> = [
      {
        locale: "ja-JP",
        expectedGroup: "ja",
        expectedHeading: "日本語フォント",
        expectedFirstInGroup: "Hiragino Sans",
        expectedSample: "あいう Aa 123",
      },
      {
        locale: "zh-Hans",
        expectedGroup: "zh-Hans",
        expectedHeading: "简体中文字体",
        expectedFirstInGroup: "PingFang SC",
        expectedSample: "汉字 Aa 123",
      },
      {
        locale: "zh-Hant",
        expectedGroup: "zh-Hant",
        expectedHeading: "繁體中文字體",
        expectedFirstInGroup: "PingFang TC",
        expectedSample: "漢字 Aa 123",
      },
      {
        locale: "en-US",
        expectedGroup: null,
        expectedHeading: null,
        expectedFirstInGroup: null,
        expectedSample: "Aa Bb 123",
      },
      {
        locale: "es-419",
        expectedGroup: null,
        expectedHeading: null,
        expectedFirstInGroup: null,
        expectedSample: "Aa Ññ 123",
      },
      {
        locale: "fr-FR",
        expectedGroup: null,
        expectedHeading: null,
        expectedFirstInGroup: null,
        expectedSample: "Aa Éé 123",
      },
    ];

    for (const c of cases) {
      await act(async () => {
        await switchTo(c.locale);
      });
      // Chosen font stays intact across app language switches.
      expect(getAppearance().fontSans, c.locale).toBe("Apple SD Gothic Neo");
      expect(byId<HTMLButtonElement>(host, "font-sans-picker").getAttribute("data-value"), c.locale).toBe(
        "Apple SD Gothic Neo"
      );

      act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
      const listbox = byId<HTMLElement>(document, "font-sans-listbox");
      const langGroup = listbox.querySelector<HTMLElement>('[data-testid="font-sans-group-language"]');
      const installedGroup = byId<HTMLElement>(listbox, "font-sans-group-installed");

      if (c.expectedGroup !== null) {
        expect(langGroup, c.locale).not.toBeNull();
        expect(langGroup!.getAttribute("data-font-language"), c.locale).toBe(c.expectedGroup);
        expect(langGroup!.querySelector("[data-font-group-title]")?.textContent, c.locale).toBe(
          c.expectedHeading
        );
        const firstOpt = langGroup!.querySelector<HTMLElement>('[role="option"]');
        expect(firstOpt?.getAttribute("data-value"), c.locale).toBe(c.expectedFirstInGroup);
      } else {
        expect(langGroup, c.locale).toBeNull();
        const groups = [...listbox.querySelectorAll<HTMLElement>('[role="group"]')];
        expect(groups.map((g) => g.getAttribute("data-font-group")), c.locale).toEqual(["installed"]);
        expect(
          installedGroup.querySelectorAll('[role="option"]').length,
          c.locale
        ).toBe(allFamilies.length);
      }

      // Per-row sample text follows the active app locale.
      const sampleEl = listbox.querySelector<HTMLElement>("[data-font-sample]");
      expect(sampleEl?.textContent, c.locale).toBe(c.expectedSample);

      // Selected font remains marked selected in whichever group it lands in.
      const selectedRow = listbox.querySelector<HTMLElement>(
        '[role="option"][data-value="Apple SD Gothic Neo"]'
      );
      expect(selectedRow?.getAttribute("aria-selected"), c.locale).toBe("true");

      pressKey(listbox, "Escape");
    }
  });

  // 화면의 글은 이 기기에 깔린 글꼴로 그린다. 앱이 담은 것은 터미널의 셋뿐이다(#8091): 글꼴을 더하면 여기서 멈춘다. 지문을 적어 두는 까닭은
  // 라이선스다: D2Coding은 한 글자라도 고치면 이름을 바꿔야 한다(OFL 3항).
  it("ships no font file under clients/web but the terminal's three, byte for byte", () => {
    const webRoot = resolveWebRoot();
    const shipped = walkFiles(webRoot)
      .filter((file) => /\.(?:woff2?|ttf|otf|ttc|eot|dfont)$/i.test(file))
      .map((file) => {
        const bytes = readFileSync(file);
        return `${relative(webRoot, file)} ${bytes.length} ${createHash("sha256").update(bytes).digest("hex")}`;
      });
    const fonts = "src/features/workbench/local/fonts";
    expect(shipped.sort()).toEqual([
      `${fonts}/D2Coding-Bold.woff2 1778032 04ea99aba419eb50a87c93417cacb732393b621c860165c1c68424f944542cc9`,
      `${fonts}/D2Coding-Regular.woff2 1680012 e856e578eae86551ae9a61b66f4f27b6c102086525598e21b6091ca42eba5419`,
      `${fonts}/TermBox.woff2 3252 a816b9a6eaa49e38a23b4091768dcceebe4773cdfcce96b4941855d985aad59a`,
    ]);
    // 글꼴을 나눠 줄 때 함께 주어야 하는 글.
    expect(readFileSync(join(webRoot, fonts, "OFL.txt"), "utf8")).toContain("SIL OPEN FONT LICENSE Version 1.1");
  });

  it("counts no copy that a build left on this computer", () => {
    const dir = mkdtempSync(join(tmpdir(), "momo-font-files-"));
    try {
      for (const file of ["src/a.woff2", "dist/assets/b.woff2", "artifacts/dist-ade-gate/assets/c.woff2"]) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), "");
      }
      expect(walkFiles(dir).map((file) => relative(dir, file))).toEqual([join("src", "a.woff2")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FontFamilyRows #6603: 없는 글꼴이면 시스템 서체 + 1줄 알림 + 목록 예외 1줄 대비 >= 4.5:1", () => {
  it("falls back to the system font, shows one missing row without sample or opacity reduction, and keeps contrast >= 4.5:1 in light and dark", async () => {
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
    expect(host.querySelector('[data-testid="font-sans-input"]')).toBeNull();
    const notice = byId<HTMLElement>(host, "font-sans-missing");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("NoSuchFontOnThisDevice");
    expect(notice.textContent).toContain("시스템 서체");

    // Inside the picker, ONLY the saved missing font appears as a disabled row without a sample.
    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const listbox = byId<HTMLElement>(document, "font-sans-listbox");
    const disabledRows = [...listbox.querySelectorAll<HTMLElement>('[role="option"][aria-disabled="true"]')];
    expect(disabledRows).toHaveLength(1);
    const missingRow = disabledRows[0]!;
    expect(missingRow.getAttribute("data-value")).toBe("NoSuchFontOnThisDevice");
    expect(missingRow.textContent).toContain("이 기기에 없음");
    expect(missingRow.querySelector("[data-font-sample]")).toBeNull();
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
    const apple = byId<HTMLElement>(document, "font-sans-group-language").querySelector<HTMLElement>(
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

    // 2) loading -> empty(0) -> error (+retry) -> denied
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
    const nextPicker = byId<HTMLButtonElement>(host, "font-mono-picker");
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

    // Tab closes the list and moves focus to the NEXT focusable control after trigger (font-mono-picker)
    pressKey(trigger, "ArrowDown");
    listbox = byId<HTMLElement>(document, "font-sans-listbox");
    pressKey(listbox, "Tab");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(nextPicker);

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
    padded.setAttribute(
      "style",
      "padding-top: 4px; padding-bottom: 4px; border-top-width: 1px; border-bottom-width: 1px"
    );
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
  it("renders English dictionary copy without a language group or manual input when using default en-US locale", () => {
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
    expect(host.textContent).not.toContain("Enter by name");
    expect(host.querySelector('[data-testid="font-sans-manual-toggle"]')).toBeNull();

    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const listbox = byId<HTMLElement>(document, "font-sans-listbox");
    expect(listbox.textContent).toContain("System font");
    expect(listbox.textContent).toContain("Default");
    expect(listbox.textContent).not.toContain("Korean fonts");
    expect(listbox.querySelector('[data-testid="font-sans-group-language"]')).toBeNull();
    expect(listbox.textContent).toContain("Not installed");
    expect(byId(document, "font-sans-installed-status").textContent).toContain(
      "can't read installed fonts"
    );
  });

  it("carries every active settings.font.* key and omits removed manual-entry keys in all seven locale catalogs", () => {
    const locales = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"];
    const requiredKeys = [
      "settings.font.systemDefault",
      "settings.font.systemMonoDefault",
      "settings.font.systemName",
      "settings.font.systemMonoName",
      "settings.font.defaultBadge",
      "settings.font.samplePreview",
      "settings.font.groupKorean",
      "settings.font.groupJapanese",
      "settings.font.groupChineseSimplified",
      "settings.font.groupChineseTraditional",
      "settings.font.groupInstalled",
      "settings.font.groupInstalledMac",
      "settings.font.notInstalled",
      "settings.font.missingNotice",
      "settings.font.missingMonoNotice",
      "settings.font.pickerBodyLabel",
      "settings.font.pickerCodeLabel",
      "settings.font.listIdleBrowser",
      "settings.font.listReadyBrowser",
      "settings.font.listLoading",
      "settings.font.listError",
      "settings.font.listRetry",
      "settings.font.listDenied",
      "settings.font.listUnsupported",
      "settings.font.listEmpty",
      "settings.font.searchPlaceholder",
      "settings.font.searchClear",
      "settings.font.searchResultsGroup",
      "settings.font.searchEmpty",
    ];
    const removedKeys = [
      "settings.font.enterByName",
      "settings.font.manualGuide",
      "settings.font.installedEmpty",
      "settings.font.listReadyDesktop",
      "settings.font.groupInstalledCount",
      "settings.font.groupInstalledMacCount",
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
      for (const key of removedKeys) {
        expect(json[key], `${locale}:${key} removed`).toBeUndefined();
      }
    }
  });
});

function setSearchInputValue(input: HTMLInputElement, next: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, next);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("FontFamilyRows #6703: 언어 지원 감지 묶음 · 오른쪽 수 · 목록 안 찾기 (F1~F4)", () => {
  it("groups user-installed CJK fonts by system language tags on macOS desktop, omits language group on Latin locales, and renders trailing counts without middle dot (F1 · F4)", async () => {
    const desktopFonts = [
      {
        name: "Apple SD Gothic Neo",
        localizedName: "Apple SD 산돌고딕 Neo",
        languages: ["ko"] as const,
      },
      { name: "Studio Custom KR", localizedName: "스튜디오 한글", languages: ["ko"] as const },
      { name: "Studio Custom JP", languages: ["ja"] as const },
      { name: "Studio Custom SC", languages: ["zh-Hans"] as const },
      { name: "Studio Custom TC", languages: ["zh-Hant"] as const },
      { name: "Helvetica", languages: [] as const },
    ];
    const loadFonts = vi.fn(async () => ({
      status: "ok" as const,
      families: desktopFonts.map((f) => f.name),
      fonts: desktopFonts,
    }));
    const { appLocale, switchTo } = await localeForTest("ko-KR");
    const host = mount(
      <LocaleProvider locale={appLocale}>
        <FontFamilyRows installedSourceOverride="desktop" loadFontsOverride={loadFonts} />
      </LocaleProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });

    // ko-KR: user-installed Korean font lands in first language group with trailing counts & zero middle-dot.
    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const langGroup = byId<HTMLElement>(document, "font-sans-group-language");
    const installedGroup = byId<HTMLElement>(document, "font-sans-group-installed");
    expect(langGroup.querySelector("[data-font-group-title]")?.textContent).toBe("한글 글꼴");
    expect(langGroup.querySelector("[data-font-group-count]")?.textContent).toBe("2");
    expect(langGroup.firstElementChild?.textContent).not.toContain("·");
    expect(
      [...langGroup.querySelectorAll<HTMLElement>('[role="option"]')].map((o) =>
        o.getAttribute("data-value")
      )
    ).toEqual(["Apple SD Gothic Neo", "Studio Custom KR"]);
    expect(installedGroup.querySelector("[data-font-group-title]")?.textContent).toBe(
      "이 맥에 설치된 글꼴"
    );
    expect(installedGroup.querySelector("[data-font-group-count]")?.textContent).toBe("4");
    expect(installedGroup.firstElementChild?.textContent).not.toContain("·");
    pressKey(byId<HTMLElement>(document, "font-sans-search"), "Escape");

    // ja-JP / zh-Hans / zh-Hant each lift their own user-installed font.
    for (const [locale, expected] of [
      ["ja-JP", "Studio Custom JP"],
      ["zh-Hans", "Studio Custom SC"],
      ["zh-Hant", "Studio Custom TC"],
    ] as const) {
      await act(async () => {
        await switchTo(locale);
      });
      act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
      const group = byId<HTMLElement>(document, "font-sans-group-language");
      expect(
        [...group.querySelectorAll<HTMLElement>('[role="option"]')].map((o) =>
          o.getAttribute("data-value")
        ),
        locale
      ).toEqual([expected]);
      expect(group.querySelector("[data-font-group-count]")?.textContent, locale).toBe("1");
      pressKey(byId<HTMLElement>(document, "font-sans-search"), "Escape");
    }

    // en-US / es-419 / fr-FR: single installed group (F4), zero Korean characters on English UI.
    for (const locale of ["en-US", "es-419", "fr-FR"] as const) {
      await act(async () => {
        await switchTo(locale);
      });
      act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
      expect(document.querySelector('[data-testid="font-sans-group-language"]'), locale).toBeNull();
      const single = byId<HTMLElement>(document, "font-sans-group-installed");
      expect(single.querySelector("[data-font-group-count]")?.textContent, locale).toBe("6");
      expect(single.firstElementChild?.textContent, locale).not.toContain("·");
      if (locale === "en-US") {
        const searchInput = byId<HTMLInputElement>(document, "font-sans-search");
        expect(searchInput.placeholder).not.toMatch(/[\uAC00-\uD7A3]/);
        setSearchInputValue(searchInput, "zzz-no-match");
        expect(byId<HTMLElement>(document, "font-sans-search-empty").textContent).toBe(
          "No matching fonts."
        );
        expect(byId<HTMLElement>(document, "font-sans-search-empty").textContent).not.toMatch(
          /[\uAC00-\uD7A3]/
        );
      }
      pressKey(byId<HTMLElement>(document, "font-sans-search"), "Escape");
    }
  });

  it("focuses the top search box on open, searches Korean and English names with highlight under flat group, moves to list on ArrowDown, and returns to search on ArrowUp (F2)", async () => {
    const desktopFonts = [
      {
        name: "Apple SD Gothic Neo",
        localizedName: "Apple SD 산돌고딕 Neo",
        languages: ["ko"] as const,
      },
      { name: "BM Jua", localizedName: "배달의민족 주아", languages: ["ko"] as const },
      { name: "Pretendard", languages: ["ko"] as const },
      { name: "나눔고딕", localizedName: "Nanum Gothic", languages: ["ko"] as const },
      { name: "Menlo", languages: [] as const },
    ];
    const loadFonts = vi.fn(async () => ({
      status: "ok" as const,
      families: desktopFonts.map((f) => f.name),
      fonts: desktopFonts,
    }));
    const host = mount(
      <LocaleProvider locale={korean}>
        <FontFamilyRows installedSourceOverride="desktop" loadFontsOverride={loadFonts} />
      </LocaleProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });

    const trigger = byId<HTMLButtonElement>(host, "font-sans-picker");
    act(() => trigger.click());

    // Opening puts focus immediately in the search input.
    const searchInput = byId<HTMLInputElement>(document, "font-sans-search");
    expect(document.activeElement).toBe(searchInput);

    // 1) English query matches canonical English name + reverse alias on Korean font, flat group with count.
    setSearchInputValue(searchInput, "gothic");
    expect(document.querySelector('[data-testid="font-sans-group-language"]')).toBeNull();
    expect(document.querySelector('[data-testid="font-sans-group-installed"]')).toBeNull();
    const searchGroup = byId<HTMLElement>(document, "font-sans-group-search");
    expect(searchGroup.querySelector("[data-font-group-title]")?.textContent).toBe("찾은 글꼴");
    expect(searchGroup.querySelector("[data-font-group-count]")?.textContent).toBe("2");
    const englishHits = [...searchGroup.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(englishHits.map((el) => el.getAttribute("data-value"))).toEqual([
      "Apple SD Gothic Neo",
      "나눔고딕",
    ]);
    expect(englishHits[0]!.querySelector("mark[data-font-match]")?.textContent).toBe("Gothic");
    expect(englishHits[1]!.querySelector("[data-font-match-alias] mark[data-font-match]")?.textContent).toBe(
      "Gothic"
    );

    // 2) Korean query matches English-named font via system localizedName and highlights matched text.
    setSearchInputValue(searchInput, "주아");
    const juaHits = [
      ...byId<HTMLElement>(document, "font-sans-group-search").querySelectorAll<HTMLElement>(
        '[role="option"]'
      ),
    ];
    expect(juaHits.map((el) => el.getAttribute("data-value"))).toEqual(["BM Jua"]);
    expect(juaHits[0]!.querySelector("[data-font-match-alias] mark[data-font-match]")?.textContent).toBe(
      "주아"
    );

    // 3) Korean query matches English-named font via core alias table (Pretendard <-> 프리텐다드).
    setSearchInputValue(searchInput, "프리텐");
    const pretHits = [
      ...byId<HTMLElement>(document, "font-sans-group-search").querySelectorAll<HTMLElement>(
        '[role="option"]'
      ),
    ];
    expect(pretHits.map((el) => el.getAttribute("data-value"))).toEqual(["Pretendard"]);
    expect(pretHits[0]!.querySelector("[data-font-match-alias] mark[data-font-match]")?.textContent).toBe(
      "프리텐"
    );

    // 4) ArrowDown moves focus from search input to listbox; ArrowUp at first row returns to search input; ArrowDown + Enter selects.
    const listbox = byId<HTMLElement>(document, "font-sans-listbox");
    pressKey(searchInput, "ArrowDown");
    expect(document.activeElement).toBe(listbox);
    expect(activeOption(listbox)?.getAttribute("data-value")).toBe("Pretendard");

    pressKey(listbox, "ArrowUp");
    expect(document.activeElement).toBe(searchInput);

    pressKey(searchInput, "ArrowDown");
    expect(document.activeElement).toBe(listbox);
    pressKey(listbox, "Enter");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(getAppearance().fontSans).toBe("Pretendard");
    expect(document.activeElement).toBe(trigger);
  });

  it("only cancels IME composition on Esc during Korean composition (Chromium & WebKit sequences) and closes on subsequent Esc (F2)", async () => {
    const loadFonts = vi.fn(async () => ({
      status: "ok" as const,
      families: ["Apple SD Gothic Neo", "Menlo"],
      fonts: [
        { name: "Apple SD Gothic Neo", languages: ["ko"] as const },
        { name: "Menlo", languages: [] as const },
      ],
    }));
    const host = mount(
      <LocaleProvider locale={korean}>
        <FontFamilyRows installedSourceOverride="desktop" loadFontsOverride={loadFonts} />
      </LocaleProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });

    const trigger = byId<HTMLButtonElement>(host, "font-sans-picker");
    act(() => trigger.click());
    const searchInput = byId<HTMLInputElement>(document, "font-sans-search");
    expect(document.activeElement).toBe(searchInput);

    // Chromium/Gecko sequence: compositionstart -> keydown(Escape, isComposing=true) -> compositionend -> keyup
    act(() => {
      searchInput.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      const composingEsc = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(composingEsc, "isComposing", { value: true });
      searchInput.dispatchEvent(composingEsc);
      searchInput.dispatchEvent(new Event("compositionend", { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[data-testid="font-sans-search"]')).not.toBeNull();

    // WebKit (WKWebView) sequence: compositionstart -> compositionend -> keydown(Escape, isComposing=false) -> keyup
    act(() => {
      searchInput.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      searchInput.dispatchEvent(new Event("compositionend", { bubbles: true }));
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
      searchInput.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Plain Esc after composition ends closes the picker and returns focus to trigger.
    pressKey(searchInput, "Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("shows a single empty-state line on zero matches and scrolls the chosen row back into view when clearing search (F3)", async () => {
    const families = ["Apple SD Gothic Neo", "Menlo", "Target Selected Font"];
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        v: 2,
        scheme: "light",
        theme: "dawnsky",
        signal: null,
        density: "comfortable",
        fontSans: "Target Selected Font",
      })
    );
    reloadAppearanceForTest();

    const loadFonts = vi.fn(async () => ({
      status: "ok" as const,
      families,
      fonts: families.map((name) => ({
        name,
        languages: name === "Apple SD Gothic Neo" ? (["ko"] as const) : ([] as const),
      })),
    }));
    const host = mount(
      <LocaleProvider locale={korean}>
        <FontFamilyRows installedSourceOverride="desktop" loadFontsOverride={loadFonts} />
      </LocaleProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });

    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const searchInput = byId<HTMLInputElement>(document, "font-sans-search");
    const listbox = byId<HTMLElement>(document, "font-sans-listbox");

    // Zero matches -> single line status, no search group heading.
    setSearchInputValue(searchInput, "존재하지않는글꼴xyz");
    expect(document.querySelector('[data-testid="font-sans-group-search"]')).toBeNull();
    const emptyEl = byId<HTMLElement>(document, "font-sans-search-empty");
    expect(emptyEl.getAttribute("role")).toBe("status");
    expect(emptyEl.textContent).toBe("맞는 글꼴이 없어요.");

    // Clear search -> selected row becomes active again and scrollIntoView/container scroll reveals it.
    const scrollIntoViewSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    try {
      act(() => byId<HTMLButtonElement>(document, "font-sans-search-clear").click());
      expect(searchInput.value).toBe("");
      expect(document.querySelector('[data-testid="font-sans-search-empty"]')).toBeNull();
      expect(activeOption(listbox)?.getAttribute("data-value")).toBe("Target Selected Font");
      expect(scrollIntoViewSpy).toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });
});

describe("FontPicker #6871: 찾기 칸의 낭독 구조 — combobox · 펼침 · 가리키는 항목 · 목록 밖 빈 결과 알림", () => {
  it("찾기 칸은 목록을 거느리는 combobox이고, 빈 결과 알림은 listbox 밖의 status다", async () => {
    const families = ["Apple SD Gothic Neo", "Menlo", "Pretendard"];
    const loadFonts = vi.fn(async () => ({
      status: "ok" as const,
      families,
      fonts: families.map((name) => ({ name, languages: [] as const })),
    }));
    const host = mount(
      <LocaleProvider locale={korean}>
        <FontFamilyRows installedSourceOverride="desktop" loadFontsOverride={loadFonts} />
      </LocaleProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });

    act(() => byId<HTMLButtonElement>(host, "font-sans-picker").click());
    const searchInput = byId<HTMLInputElement>(document, "font-sans-search");
    const listbox = byId<HTMLElement>(document, "font-sans-listbox");

    // 역할 · 이름 · 펼침은 접근성 트리에서 읽는다(속성 글자 비교가 아니라 역할 질의).
    const combo = getByRole(document.body, "combobox", { name: "글꼴 이름 찾기", expanded: true });
    expect(combo).toBe(searchInput);
    expect(combo.getAttribute("aria-autocomplete")).toBe("list");
    // 거느리는 목록은 이 칸이 가리키는 listbox다.
    const controlled = document.getElementById(combo.getAttribute("aria-controls") ?? "");
    expect(controlled).toBe(listbox);
    expect(controlled?.getAttribute("role")).toBe("listbox");

    // 맞는 글꼴이 있으면 가리키는 항목은 그 listbox 안의 option이다.
    setSearchInputValue(searchInput, "pretend");
    const pointed = document.getElementById(combo.getAttribute("aria-activedescendant") ?? "");
    expect(pointed?.getAttribute("role")).toBe("option");
    expect(pointed?.getAttribute("data-value")).toBe("Pretendard");
    expect(listbox.contains(pointed)).toBe(true);

    // 맞는 글꼴이 없으면: 알림은 status 역할로 서되 listbox 안이 아니다. listbox 안에는 option · group 밖의 것이 없다.
    setSearchInputValue(searchInput, "존재하지않는글꼴xyz");
    const status = getByRole(document.body, "status");
    expect(status.textContent).toBe("맞는 글꼴이 없어요.");
    expect(status.closest('[role="listbox"]')).toBeNull();
    expect(listbox.contains(status)).toBe(false);
    expect(listbox.querySelector('[role="status"]')).toBeNull();
    expect(combo.getAttribute("aria-activedescendant")).toBeNull();
    // 알림은 찾기 칸과 같은 팝오버(목록의 스크롤 그릇) 안에 있다: 다른 데 서지 않는다.
    expect(listbox.parentElement?.contains(status)).toBe(true);
  });
});
