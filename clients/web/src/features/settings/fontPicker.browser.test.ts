import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import type { Browser, Page } from "playwright";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * 글꼴 고르기(시안 8 C9 ④ #6603 · 시안 12-10 F1~F4 #6703)의 실제 컴포넌트 Chromium 시험.
 *
 * 실제 `FontFamilyRows` · `FontPicker` · `ListboxSelect` · `SettingsSection`과 출하 `tokens.css`를
 * Chromium에 올려 다음을 실측한다:
 * 1. 밝게 · 어둡게 · 좁은 폭에서 시안 치수(줄 높이 36 · 견본 칸 96 · 묶음 머리 12/18 굵기 600 ·
 *    묶음 머리 오른쪽 끝 옅은 글꼴 수 · 「· N」 0 · 왼쪽 체크 자리 · 가로 넘침 0 · 바깥 요청 0건).
 * 2. [Blocker 회귀] 긴 목록(220줄)의 끝 쪽 줄을 고른 뒤 마우스 · 키보드로 다시 열었을 때
 *    활성 줄의 윗변 · 아랫변이 목록 창 안에 서는지(`FontPicker` + 공용 `ListboxSelect`).
 * 3. [High 회귀] 줄마다 그 글꼴로 앱 언어 견본이 그려지고, 화면 밖 줄은 지연 적용되며,
 *    견본 적용 전후 줄 높이 · 폭이 0px 변하는지.
 * 4. 목록 맨 위 찾기 칸(F2 · F3): 열면 바로 입력 가능, ↓로 목록 이동, 찾는 중 평면 「찾은 글꼴 n」 +
 *    `<mark>` 강조(한·영 검색), 0건 한 줄 안내, 찾기를 지우면 고른 줄이 다시 창 안에 서는지.
 * 5. 앱 언어에 따라 묶음 차례가 바뀌는지(한국어 · 일본어 · 중국어는 언어 묶음 우선, 영어는 언어 묶음 없음,
 *    영어 화면 한글 0) 및 「이름으로 적기」 입력 칸이 없는지.
 * 6. 열린 목록에서 Tab은 닫고 여는 단추 다음 초점 대상으로, Shift+Tab은 앞 초점 대상으로 가는지.
 * 7. 저장된 글꼴 이름이 이 기기에 없을 때 시스템 서체로 그려지고 1줄 알림과 목록 안
 *    「이 기기에 없음」 한 줄(견본 없음, opacity 1, 글 색 흐림)이 서는지.
 */

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");

function chromiumMissing(): string | null {
  const blocked = browserLaunchBlocked();
  if (blocked !== null) return blocked;
  try {
    const exe = (require_("playwright") as typeof import("playwright")).chromium.executablePath();
    return existsSync(exe) ? null : exe;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const missing = chromiumMissing();
if (missing !== null) console.warn(`font picker browser test: Playwright chromium missing (${missing})`);

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "__mocks__" || entry.name === "fixtures") continue;
      out.push(...collectSourceFiles(full));
    } else if (/\.[jt]sx?$/.test(entry.name) && !/\.(?:test|spec|stories)\.[jt]sx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function quotedClassTokens(source: string, fileName = "source.tsx"): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const tokens: string[] = [];
  const pushChunk = (chunk: string) => {
    if (chunk.includes("://") || chunk.includes(".tsx")) return;
    for (const tok of chunk.split(/\s+/)) {
      if (tok && /^[A-Za-z0-9_:[\]()/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
    }
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      pushChunk(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tokens;
}

const HARNESS_ENTRY = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  createLocaleService,
  loadMessageCatalog,
  resolveLocaleContext,
  type SupportedLocale,
} from "@momo/core/i18n";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale, LocaleSnapshot } from "@/i18n/localeStore";
import { initTheme } from "@/design/theme";
import { Button } from "@/design/ui/button";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { FontFamilyRows } from "./FontFamilyRows";
import { SettingsSection } from "./shell/SettingsSection";

declare global {
  interface Window {
    __fontHarnessReady?: boolean;
    __fontHarnessLocale?: SupportedLocale;
  }
}

const LONG_LISTBOX_OPTIONS = Array.from({ length: 220 }, (_, i) => ({
  value: \`item-\${String(i + 1).padStart(3, "0")}\`,
  label: \`Choice \${String(i + 1).padStart(3, "0")}\`,
}));

function HarnessApp() {
  const [sharedVal, setSharedVal] = useState("item-215");
  return (
    <div className="mx-auto max-w-pane-lg p-6 flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <Button type="button" variant="secondary" size="sm" data-testid="before-picker-btn">
          이전 단추
        </Button>
      </div>
      <SettingsSection id="font-section" title="글꼴" description="이 기기에 설치된 글꼴을 목록에서 고릅니다.">
        <FontFamilyRows />
      </SettingsSection>
      <div className="flex items-center gap-2">
        <Button type="button" variant="secondary" size="sm" data-testid="shared-before-btn">
          공용 앞 단추
        </Button>
        <div className="w-pane">
          <ListboxSelect
            aria-label="긴 공용 선택"
            value={sharedVal}
            placeholder="고르세요"
            options={LONG_LISTBOX_OPTIONS}
            onValueChange={setSharedVal}
            data-testid="shared-long-listbox"
          />
        </div>
        <Button type="button" variant="secondary" size="sm" data-testid="shared-after-btn">
          공용 뒤 단추
        </Button>
      </div>
    </div>
  );
}

async function boot() {
  initTheme();
  const targetLocale: SupportedLocale = window.__fontHarnessLocale ?? "ko-KR";
  const catalog = await loadMessageCatalog(targetLocale);
  const ctx = resolveLocaleContext(targetLocale, { languages: [targetLocale], timeZone: "Asia/Seoul" });
  const service = createLocaleService({ ...ctx, catalog });
  const snapshot: LocaleSnapshot = {
    preference: targetLocale,
    context: service.context,
    status: "ready",
    hasError: false,
    needsReload: false,
  };
  const locale: AppLocale = {
    service,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    setPreference: async () => {},
    retry: async () => {},
    refresh: async () => {},
  };
  const rootEl = document.getElementById("root")!;
  createRoot(rootEl).render(
    <LocaleProvider locale={locale}>
      <HarnessApp />
    </LocaleProvider>
  );
  window.__fontHarnessReady = true;
}

void boot();
`;

type Assets = { js: string; css: string };
let assets: Assets | null = null;
let browser: Browser | null = null;

async function buildAssets(): Promise<Assets> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
      sourcefile: "fontPicker.harness.tsx",
    },
    bundle: true,
    write: false,
    outfile: "font-picker-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/font-picker-harness.js"),
      "import.meta.glob": "__viteGlob",
    },
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  const extraCss = bundled.outputFiles
    .filter((file) => file.path.endsWith(".css"))
    .map((file) => file.text)
    .join("\n");
  if (!js) throw new Error("esbuild produced no font picker harness");

  const sources = [
    ...collectSourceFiles(join(SRC, "features/settings")),
    ...collectSourceFiles(join(SRC, "design")),
  ];
  const candidates = [
    "settings-card",
    "settings-row",
    ...quotedClassTokens(HARNESS_ENTRY, "fontPicker.harness.tsx"),
    ...sources.flatMap((file) => quotedClassTokens(readFileSync(file, "utf8"), file)),
  ];
  const css = `${await compileTokensCss(candidates)}\n${extraCss}`;
  return { js, css };
}

beforeAll(async () => {
  if (missing !== null) return;
  assets = await buildAssets();
  const playwright = await import("playwright");
  browser = await playwright.chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  browser = null;
}, 30_000);

async function openHarness(
  scheme: "light" | "dark",
  options: {
    locale?: string;
    savedFontSans?: string;
    families?: string[];
    viewport?: { width: number; height: number };
    topOffsetPx?: number;
  } = {}
): Promise<{ page: Page; requests: string[]; errors: string[]; close: () => Promise<void> }> {
  const context = await browser!.newContext({
    viewport: options.viewport ?? { width: 1280, height: 800 },
    colorScheme: scheme,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const requests: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err instanceof Error ? err.message : String(err)));
  page.on("request", (req) => {
    const url = req.url();
    if (!url.startsWith("data:") && !url.startsWith("about:")) requests.push(url);
  });

  const initialRecord: Record<string, unknown> = {
    v: 2,
    scheme,
    theme: "dawnsky",
    signal: null,
    density: "comfortable",
  };
  if (options.savedFontSans) initialRecord.fontSans = options.savedFontSans;

  const bootScript = `
    (() => {
      const memory = () => {
        const store = new Map();
        return {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => { store.set(String(k), String(v)); },
          removeItem: (k) => { store.delete(k); },
          clear: () => { store.clear(); },
          key: (i) => [...store.keys()][i] ?? null,
          get length() { return store.size; },
        };
      };
      Object.defineProperty(window, "localStorage", { value: memory() });
      Object.defineProperty(window, "sessionStorage", { value: memory() });
      window.__viteGlob = () => ({});
      window.__fontHarnessLocale = ${JSON.stringify(options.locale ?? "ko-KR")};
      window.localStorage.setItem("momo.web.appearance.v2", ${JSON.stringify(JSON.stringify(initialRecord))});
      const families = ${JSON.stringify(options.families ?? null)};
      if (Array.isArray(families)) {
        window.queryLocalFonts = async () => families.map((family) => ({ family }));
      }
    })();
  `;

  const extraOffsetCss =
    options.topOffsetPx !== undefined ? `\n#root { padding-top: ${options.topOffsetPx}px; }` : "";
  await page.setContent(
    `<!doctype html><html lang="ko" data-theme="${scheme}"><head><meta charset="utf-8"><style>${assets!.css}${extraOffsetCss}</style></head><body><div id="root"></div><script>${bootScript}</script></body></html>`,
    { waitUntil: "domcontentloaded" }
  );
  await page.addScriptTag({ content: assets!.js });
  await page.waitForFunction(
    () => Boolean((window as unknown as { __fontHarnessReady?: boolean }).__fontHarnessReady),
    undefined,
    { timeout: 10_000 }
  );
  if (errors.length > 0) {
    await context.close();
    throw new Error(`font picker harness pageerror: ${errors.join("; ")}`);
  }
  return { page, requests, errors, close: () => context.close() };
}

function makeLongFamilies(): string[] {
  const list = ["Apple SD Gothic Neo", "Arial", "Menlo"];
  for (let i = 1; i <= 220; i += 1) {
    list.push(`Sample Font ${String(i).padStart(3, "0")}`);
  }
  return list;
}

describe.skipIf(missing !== null)("FontPicker browser measurement (#6603)", () => {
  it("matches spec 8 C9 ④ geometry, renders per-row samples lazily with 0px shift, and makes zero requests in light and dark", async () => {
    for (const scheme of ["light", "dark"] as const) {
      const { page, requests, errors, close } = await openHarness(scheme, {
        families: makeLongFamilies(),
      });
      try {
        await page.locator('[data-testid="font-list-load"]').click();
        const trigger = page.locator('[data-testid="font-sans-picker"]');
        await trigger.focus();
        await page.keyboard.press("ArrowDown");

        const listbox = page.locator('[data-testid="font-sans-listbox"]');
        await listbox.waitFor({ state: "visible" });
        // Allow IntersectionObserver & layout frames to settle.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const metrics = await page.evaluate(() => {
          const trig = document.querySelector<HTMLElement>('[data-testid="font-sans-picker"]')!;
          const box = document.querySelector<HTMLElement>('[data-testid="font-sans-listbox"]')!;
          const languageGroup = document.querySelector<HTMLElement>('[data-testid="font-sans-group-language"]')!;
          const installed = document.querySelector<HTMLElement>('[data-testid="font-sans-group-installed"]')!;
          const heading = languageGroup.firstElementChild as HTMLElement;
          const installedHeading = installed.firstElementChild as HTMLElement;
          const installedTitle = installedHeading.querySelector<HTMLElement>("[data-font-group-title]")!;
          const installedCount = installedHeading.querySelector<HTMLElement>("[data-font-group-count]")!;
          const sysOpt = box.querySelector<HTMLElement>('[role="option"][data-value=""]')!;
          const sampleOpt = languageGroup.querySelector<HTMLElement>('[role="option"][data-value="Apple SD Gothic Neo"]')!;
          const sampleEl = sampleOpt.querySelector<HTMLElement>("[data-font-sample]")!;
          const farSampleEl = installed.querySelector<HTMLElement>('[data-font-sample="Sample Font 215"]')!;
          const headStyle = getComputedStyle(heading);
          const countStyle = getComputedStyle(installedCount);
          const optRectBefore = sampleOpt.getBoundingClientRect();
          const sampleRect = sampleEl.getBoundingClientRect();
          const sampleStyle = getComputedStyle(sampleEl);
          // Compare row dimensions against an option with system font only (no custom font-family applied).
          const farOpt = farSampleEl.closest<HTMLElement>('[role="option"]')!;
          const farRect = farOpt.getBoundingClientRect();
          return {
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            hasManualToggle: Boolean(document.querySelector('[data-testid="font-sans-manual-toggle"]')),
            hasManualInput: Boolean(document.querySelector('[data-testid="font-sans-input"]')),
            triggerHeight: trig.getBoundingClientRect().height,
            headingFontSize: headStyle.fontSize,
            headingLineHeight: headStyle.lineHeight,
            headingFontWeight: headStyle.fontWeight,
            installedTitleText: installedTitle.textContent ?? "",
            installedCountText: installedCount.textContent ?? "",
            installedHeadingText: installedHeading.textContent ?? "",
            installedCountWeight: countStyle.fontWeight,
            installedTitleRight: installedTitle.getBoundingClientRect().right,
            installedCountLeft: installedCount.getBoundingClientRect().left,
            sysOptionHeight: sysOpt.getBoundingClientRect().height,
            sampleOptionHeight: optRectBefore.height,
            sampleOptionWidth: optRectBefore.width,
            sampleBoxWidth: sampleRect.width,
            farOptionHeight: farRect.height,
            farOptionWidth: farRect.width,
            sampleFontFamily: sampleStyle.fontFamily,
            sampleApplied: sampleEl.getAttribute("data-font-sample-applied"),
            farSampleApplied: farSampleEl.getAttribute("data-font-sample-applied"),
            listboxHeight: box.getBoundingClientRect().height,
          };
        });

        expect(metrics.overflowX).toBe(0);
        expect(metrics.hasManualToggle).toBe(false);
        expect(metrics.hasManualInput).toBe(false);
        expect(metrics.triggerHeight).toBeGreaterThanOrEqual(34);
        // Spec 8 C9 ④ + 12-10 F1: row height 36px, sample slot 96px, heading 12/18 weight 600,
        // trailing dimmed count on right edge with zero "· N" inline count.
        expect(metrics.sysOptionHeight).toBeGreaterThanOrEqual(35);
        expect(metrics.sysOptionHeight).toBeLessThanOrEqual(37);
        expect(metrics.sampleOptionHeight).toBeGreaterThanOrEqual(35);
        expect(metrics.sampleOptionHeight).toBeLessThanOrEqual(37);
        expect(metrics.sampleBoxWidth).toBeGreaterThanOrEqual(95);
        expect(metrics.sampleBoxWidth).toBeLessThanOrEqual(97);
        expect(metrics.sampleOptionHeight - metrics.farOptionHeight).toBe(0);
        expect(metrics.sampleOptionWidth - metrics.farOptionWidth).toBe(0);
        expect(metrics.headingFontSize).toBe("12px");
        expect(metrics.headingLineHeight).toBe("18px");
        expect(Number(metrics.headingFontWeight)).toBeGreaterThanOrEqual(600);
        expect(metrics.installedHeadingText).not.toContain("·");
        expect(metrics.installedCountText).toBe("222");
        expect(metrics.installedCountLeft).toBeGreaterThanOrEqual(metrics.installedTitleRight);
        expect(Number(metrics.installedCountWeight)).toBeLessThan(Number(metrics.headingFontWeight));
        // Visible row sample applied with its own font; off-screen far row deferred.
        expect(metrics.sampleApplied).toBe("true");
        expect(metrics.sampleFontFamily).toContain("Apple SD Gothic Neo");
        expect(metrics.farSampleApplied).toBeNull();

        expect(requests).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await close();
      }
    }
  }, 30_000);

  it("reveals an active option near the end of a 220-row list inside the scroll viewport on mouse and keyboard reopen (#6603 Blocker)", async () => {
    const { page, requests, errors, close } = await openHarness("light", {
      families: makeLongFamilies(),
      savedFontSans: "Sample Font 215",
    });
    try {
      await page.locator('[data-testid="font-list-load"]').click();
      const trigger = page.locator('[data-testid="font-sans-picker"]');
      const listbox = page.locator('[data-testid="font-sans-listbox"]');

      const assertActiveInsideViewport = async (listSelector: string) => {
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const pos = await page.evaluate((sel) => {
          const box = document.querySelector<HTMLElement>(sel)!;
          const scroller = box.parentElement!;
          const activeId = box.getAttribute("aria-activedescendant");
          const activeEl = activeId ? document.getElementById(activeId) : null;
          if (!activeEl) return null;
          const cRect = scroller.getBoundingClientRect();
          const viewTop = cRect.top + scroller.clientTop;
          const viewBottom = viewTop + scroller.clientHeight;
          const oRect = activeEl.getBoundingClientRect();
          return {
            activeValue: activeEl.getAttribute("data-value"),
            scrollTop: scroller.scrollTop,
            top: oRect.top,
            bottom: oRect.bottom,
            viewTop,
            viewBottom,
          };
        }, listSelector);
        expect(pos).not.toBeNull();
        expect(pos!.scrollTop).toBeGreaterThan(0);
        expect(pos!.top).toBeGreaterThanOrEqual(pos!.viewTop - 1);
        expect(pos!.bottom).toBeLessThanOrEqual(pos!.viewBottom + 1);
        return pos!;
      };

      // 1) Mouse reopen on FontPicker
      await trigger.click();
      await listbox.waitFor({ state: "visible" });
      const mousePos = await assertActiveInsideViewport('[data-testid="font-sans-listbox"]');
      expect(mousePos.activeValue).toBe("Sample Font 215");
      await pressEscapeWhenReady(page);
      await listbox.waitFor({ state: "hidden" });

      // 2) Keyboard reopen on FontPicker
      await trigger.focus();
      await page.keyboard.press("ArrowDown");
      await listbox.waitFor({ state: "visible" });
      const keyPos = await assertActiveInsideViewport('[data-testid="font-sans-listbox"]');
      expect(keyPos.activeValue).toBe("Sample Font 215");
      await pressEscapeWhenReady(page);
      await listbox.waitFor({ state: "hidden" });

      // 3) Shared ListboxSelect mouse & keyboard reopen on a 220-row list
      const sharedTrigger = page.locator('[data-testid="shared-long-listbox"]');
      await sharedTrigger.click();
      await page.locator('[role="listbox"]').waitFor({ state: "visible" });
      const sharedMouse = await assertActiveInsideViewport('[role="listbox"]');
      expect(sharedMouse.activeValue).toBe("item-215");
      await pressEscapeWhenReady(page);
      await page.locator('[role="listbox"]').waitFor({ state: "hidden" });

      await sharedTrigger.focus();
      await page.keyboard.press("ArrowDown");
      await page.locator('[role="listbox"]').waitFor({ state: "visible" });
      const sharedKey = await assertActiveInsideViewport('[role="listbox"]');
      expect(sharedKey.activeValue).toBe("item-215");
      await pressEscapeWhenReady(page);

      expect(requests).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);

  it("keeps active row top and bottom inside viewport on Home and End with first group heading visible", async () => {
    // Fractional offset + compact viewport forces a fractional available-height popover
    // so subpixel height rounding cannot accumulate across 220+ rows on Home/End jumps.
    const { page, requests, errors, close } = await openHarness("light", {
      families: makeLongFamilies(),
      viewport: { width: 1280, height: 640 },
      topOffsetPx: 18.4,
    });
    try {
      await page.locator('[data-testid="font-list-load"]').click();
      const trigger = page.locator('[data-testid="font-sans-picker"]');
      const listbox = page.locator('[data-testid="font-sans-listbox"]');

      await trigger.click();
      await listbox.waitFor({ state: "visible" });

      const measure = async () => {
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        return page.evaluate(() => {
          const box = document.querySelector<HTMLElement>('[data-testid="font-sans-listbox"]')!;
          const scroller = box.parentElement!;
          const style = getComputedStyle(scroller);
          const padTop = parseFloat(style.paddingTop) || 0;
          const padBottom = parseFloat(style.paddingBottom) || 0;
          const activeId = box.getAttribute("aria-activedescendant");
          const activeEl = activeId ? document.getElementById(activeId) : null;
          const languageGroup = document.querySelector<HTMLElement>('[data-testid="font-sans-group-language"]')!;
          const heading = languageGroup.firstElementChild as HTMLElement;
          const cRect = scroller.getBoundingClientRect();
          const viewTop = cRect.top + scroller.clientTop;
          const viewBottom = viewTop + scroller.clientHeight;
          const oRect = activeEl!.getBoundingClientRect();
          const hRect = heading.getBoundingClientRect();
          return {
            activeValue: activeEl!.getAttribute("data-value"),
            scrollTop: scroller.scrollTop,
            maxScrollTop: scroller.scrollHeight - scroller.clientHeight,
            top: oRect.top,
            bottom: oRect.bottom,
            headingTop: hRect.top,
            headingBottom: hRect.bottom,
            viewTop,
            viewBottom,
            innerTop: viewTop + padTop,
            innerBottom: viewBottom - padBottom,
          };
        });
      };

      // End: jumps to the very last row; active row top & bottom stay inside the viewport with 0px clipping.
      await page.keyboard.press("End");
      const endPos = await measure();
      expect(endPos.activeValue).toBe("Sample Font 220");
      expect(endPos.maxScrollTop).toBeGreaterThan(0);
      expect(endPos.top).toBeGreaterThanOrEqual(endPos.innerTop - 1);
      expect(endPos.bottom).toBeLessThanOrEqual(endPos.innerBottom + 1);
      expect(endPos.bottom).toBeLessThanOrEqual(endPos.viewBottom);

      // Home: jumps back to the first row; active row and first group heading stay completely inside the viewport.
      await page.keyboard.press("Home");
      const homePos = await measure();
      expect(homePos.activeValue).toBe("");
      expect(homePos.scrollTop).toBe(0);
      expect(homePos.top).toBeGreaterThanOrEqual(homePos.innerTop - 1);
      expect(homePos.bottom).toBeLessThanOrEqual(homePos.innerBottom + 1);
      expect(homePos.headingTop).toBeGreaterThanOrEqual(homePos.innerTop - 1);
      expect(homePos.headingTop).toBeGreaterThanOrEqual(homePos.viewTop);

      await pressEscapeWhenReady(page);
      expect(requests).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);

  it("moves focus to the next control on Tab and previous control on Shift+Tab instead of dropping to body", async () => {
    const { page, requests, errors, close } = await openHarness("light", {
      families: ["Apple SD Gothic Neo", "Arial", "Menlo"],
    });
    try {
      await page.locator('[data-testid="font-list-load"]').click();
      const trigger = page.locator('[data-testid="font-sans-picker"]');
      const listbox = page.locator('[data-testid="font-sans-listbox"]');

      // Tab from open FontPicker -> closes and lands on font-mono-picker (no manual toggle)
      await trigger.click();
      await listbox.waitFor({ state: "visible" });
      await page.keyboard.press("Tab");
      await listbox.waitFor({ state: "hidden" });
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
        "font-mono-picker"
      );

      // Shift+Tab from open FontPicker -> closes and lands on before-picker-btn
      await trigger.click();
      await listbox.waitFor({ state: "visible" });
      await page.keyboard.press("Shift+Tab");
      await listbox.waitFor({ state: "hidden" });
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
        "before-picker-btn"
      );

      // Same contract on shared ListboxSelect
      const sharedTrigger = page.locator('[data-testid="shared-long-listbox"]');
      await sharedTrigger.click();
      await page.locator('[role="listbox"]').waitFor({ state: "visible" });
      await page.keyboard.press("Tab");
      await page.locator('[role="listbox"]').waitFor({ state: "hidden" });
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
        "shared-after-btn"
      );

      await sharedTrigger.click();
      await page.locator('[role="listbox"]').waitFor({ state: "visible" });
      await page.keyboard.press("Shift+Tab");
      await page.locator('[role="listbox"]').waitFor({ state: "hidden" });
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
        "shared-before-btn"
      );

      expect(requests).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);

  it("draws system font, shows a one-line notice, and renders a single non-translucent missing row in both light and dark", async () => {
    for (const scheme of ["light", "dark"] as const) {
      const { page, requests, errors, close } = await openHarness(scheme, {
        savedFontSans: "NoSuchFontOnThisMachineXYZ",
      });
      try {
        const notice = page.locator('[data-testid="font-sans-missing"]');
        await notice.waitFor({ state: "visible" });
        await page.locator('[data-testid="font-sans-picker"]').click();
        await page.locator('[data-testid="font-sans-listbox"]').waitFor({ state: "visible" });

        const result = await page.evaluate(() => {
          const root = document.documentElement;
          const bodyFont = getComputedStyle(document.body).fontFamily;
          const noticeEl = document.querySelector<HTMLElement>('[data-testid="font-sans-missing"]')!;
          const missingRows = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-testid="font-sans-listbox"] [role="option"][aria-disabled="true"]'
            ),
          ];
          return {
            hasDataFontSans: root.hasAttribute("data-font-sans"),
            bodyFont,
            noticeText: noticeEl.textContent ?? "",
            noticeHeight: noticeEl.getBoundingClientRect().height,
            missingRowCount: missingRows.length,
            missingRowHasSample: Boolean(missingRows[0]?.querySelector("[data-font-sample]")),
            missingRowOpacity: missingRows[0] ? getComputedStyle(missingRows[0]).opacity : null,
          };
        });
        expect(result.hasDataFontSans).toBe(false);
        expect(result.bodyFont).not.toContain("NoSuchFontOnThisMachineXYZ");
        expect(result.noticeText).toContain("NoSuchFontOnThisMachineXYZ");
        expect(result.noticeHeight).toBeGreaterThan(0);
        expect(result.missingRowCount).toBe(1);
        expect(result.missingRowHasSample).toBe(false);
        expect(result.missingRowOpacity).toBe("1");
        expect(requests).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await close();
      }
    }
  }, 30_000);

  it("orders language group by app locale in Chromium (ja-JP shows Japanese group, en-US skips language group) with localized samples", async () => {
    const families = ["Apple SD Gothic Neo", "Arial", "Hiragino Sans", "Menlo", "PingFang SC"];

    // Japanese locale -> Japanese group first below System font, Japanese sample text
    const ja = await openHarness("light", { locale: "ja-JP", families });
    try {
      await ja.page.locator('[data-testid="font-list-load"]').click();
      await ja.page.locator('[data-testid="font-sans-picker"]').click();
      await ja.page.locator('[data-testid="font-sans-listbox"]').waitFor({ state: "visible" });
      await ja.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const jaResult = await ja.page.evaluate(() => {
        const box = document.querySelector<HTMLElement>('[data-testid="font-sans-listbox"]')!;
        const groups = [...box.querySelectorAll<HTMLElement>('[role="group"]')];
        const lang = box.querySelector<HTMLElement>('[data-testid="font-sans-group-language"]');
        const sample = lang?.querySelector<HTMLElement>("[data-font-sample]");
        return {
          groupTypes: groups.map((g) => g.getAttribute("data-font-group")),
          languageId: lang?.getAttribute("data-font-language"),
          headingText: lang?.querySelector("[data-font-group-title]")?.textContent,
          firstValue: lang?.querySelector('[role="option"]')?.getAttribute("data-value"),
          sampleText: sample?.textContent,
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(jaResult.groupTypes).toEqual(["language", "installed"]);
      expect(jaResult.languageId).toBe("ja");
      expect(jaResult.headingText).toBe("日本語フォント");
      expect(jaResult.firstValue).toBe("Hiragino Sans");
      expect(jaResult.sampleText).toBe("あいう Aa 123");
      expect(jaResult.overflowX).toBe(0);
      expect(ja.requests).toEqual([]);
      expect(ja.errors).toEqual([]);
    } finally {
      await ja.close();
    }

    // English locale -> no language group, installed group immediately after System font
    const en = await openHarness("light", { locale: "en-US", families });
    try {
      await en.page.locator('[data-testid="font-list-load"]').click();
      await en.page.locator('[data-testid="font-sans-picker"]').click();
      await en.page.locator('[data-testid="font-sans-listbox"]').waitFor({ state: "visible" });
      await en.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const enResult = await en.page.evaluate(() => {
        const box = document.querySelector<HTMLElement>('[data-testid="font-sans-listbox"]')!;
        const groups = [...box.querySelectorAll<HTMLElement>('[role="group"]')];
        const installed = box.querySelector<HTMLElement>('[data-testid="font-sans-group-installed"]');
        const sample = installed?.querySelector<HTMLElement>("[data-font-sample]");
        return {
          groupTypes: groups.map((g) => g.getAttribute("data-font-group")),
          installedCount: installed?.querySelectorAll('[role="option"]').length ?? 0,
          sampleText: sample?.textContent,
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(enResult.groupTypes).toEqual(["installed"]);
      expect(enResult.installedCount).toBe(families.length);
      expect(enResult.sampleText).toBe("Aa Bb 123");
      expect(enResult.overflowX).toBe(0);
      expect(en.requests).toEqual([]);
      expect(en.errors).toEqual([]);
    } finally {
      await en.close();
    }
  }, 30_000);

  it("supports top in-list search (F2), empty line + scroll restore on clear (F3), and stays 0px overflow across light, dark, and narrow 390px viewports (#6703)", async () => {
    const viewports: Array<{
      label: string;
      scheme: "light" | "dark";
      viewport: { width: number; height: number };
    }> = [
      { label: "light-wide", scheme: "light", viewport: { width: 1280, height: 800 } },
      { label: "dark-wide", scheme: "dark", viewport: { width: 1280, height: 800 } },
      { label: "light-narrow", scheme: "light", viewport: { width: 390, height: 800 } },
    ];

    for (const cfg of viewports) {
      const { page, requests, errors, close } = await openHarness(cfg.scheme, {
        families: makeLongFamilies(),
        savedFontSans: "Sample Font 215",
        viewport: cfg.viewport,
      });
      try {
        await page.locator('[data-testid="font-list-load"]').click();
        await page.locator('[data-testid="font-sans-picker"]').click();
        const search = page.locator('[data-testid="font-sans-search"]');
        await search.waitFor({ state: "visible" });

        // Focus starts directly in the search input.
        expect(
          await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
          cfg.label
        ).toBe("font-sans-search");

        // Korean alias search matches English-named Apple SD Gothic Neo with <mark> highlight and flat group.
        await page.keyboard.type("산돌");
        await page.locator('[data-testid="font-sans-group-search"]').waitFor({ state: "visible" });
        const koSearch = await page.evaluate(() => {
          const group = document.querySelector<HTMLElement>('[data-testid="font-sans-group-search"]')!;
          const opt = group.querySelector<HTMLElement>('[role="option"]')!;
          const mark = opt.querySelector<HTMLElement>("mark[data-font-match]");
          const sample = opt.querySelector<HTMLElement>("[data-font-sample]");
          return {
            title: group.querySelector("[data-font-group-title]")?.textContent,
            count: group.querySelector("[data-font-group-count]")?.textContent,
            value: opt.getAttribute("data-value"),
            markText: mark?.textContent,
            optHeight: opt.getBoundingClientRect().height,
            sampleWidth: sample?.getBoundingClientRect().width ?? 0,
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(koSearch.title, cfg.label).toBe("찾은 글꼴");
        expect(koSearch.count, cfg.label).toBe("1");
        expect(koSearch.value, cfg.label).toBe("Apple SD Gothic Neo");
        expect(koSearch.markText, cfg.label).toBe("산돌");
        expect(koSearch.optHeight, cfg.label).toBeGreaterThanOrEqual(35);
        expect(koSearch.optHeight, cfg.label).toBeLessThanOrEqual(cfg.viewport.width < 600 ? 45 : 37);
        expect(koSearch.sampleWidth, cfg.label).toBeGreaterThanOrEqual(95);
        expect(koSearch.sampleWidth, cfg.label).toBeLessThanOrEqual(97);
        expect(koSearch.overflowX, cfg.label).toBe(0);

        // Zero matches -> single-line empty notice (F3).
        await search.fill("zzzz-no-such-font");
        const emptyLine = page.locator('[data-testid="font-sans-search-empty"]');
        await emptyLine.waitFor({ state: "visible" });
        expect(await emptyLine.textContent(), cfg.label).toBe("맞는 글꼴이 없어요.");
        // #6871: 빈 결과 알림은 listbox 밖에 서지만 자리는 옛 자리(목록 맨 위)와 같다 — 빈 listbox는 높이 0.
        const emptyPlace = await page.evaluate(() => {
          const box = document.querySelector<HTMLElement>('[data-testid="font-sans-listbox"]')!;
          const line = document.querySelector<HTMLElement>('[data-testid="font-sans-search-empty"]')!;
          return {
            inside: box.contains(line),
            boxHeight: box.getBoundingClientRect().height,
            topGap: line.getBoundingClientRect().top - box.getBoundingClientRect().top,
            leftGap: line.getBoundingClientRect().left - box.getBoundingClientRect().left,
          };
        });
        expect(emptyPlace, cfg.label).toEqual({ inside: false, boxHeight: 0, topGap: 0, leftGap: 0 });

        // Clear search -> previously chosen row ("Sample Font 215") scrolls back inside viewport (F3).
        await page.locator('[data-testid="font-sans-search-clear"]').click();
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const restored = await page.evaluate(() => {
          const box = document.querySelector<HTMLElement>('[data-testid="font-sans-listbox"]')!;
          const scroller = box.parentElement!;
          const activeId = box.getAttribute("aria-activedescendant");
          const activeEl = activeId ? document.getElementById(activeId) : null;
          if (!activeEl) return null;
          const cRect = scroller.getBoundingClientRect();
          const viewTop = cRect.top + scroller.clientTop;
          const viewBottom = viewTop + scroller.clientHeight;
          const oRect = activeEl.getBoundingClientRect();
          return {
            activeValue: activeEl.getAttribute("data-value"),
            scrollTop: scroller.scrollTop,
            top: oRect.top,
            bottom: oRect.bottom,
            viewTop,
            viewBottom,
          };
        });
        expect(restored, cfg.label).not.toBeNull();
        expect(restored!.activeValue, cfg.label).toBe("Sample Font 215");
        expect(restored!.scrollTop, cfg.label).toBeGreaterThan(0);
        expect(restored!.top, cfg.label).toBeGreaterThanOrEqual(restored!.viewTop - 1);
        expect(restored!.bottom, cfg.label).toBeLessThanOrEqual(restored!.viewBottom + 1);

        // ArrowDown moves focus from search input to listbox, then Escape closes cleanly.
        await page.keyboard.press("ArrowDown");
        expect(
          await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
          cfg.label
        ).toBe("font-sans-listbox");
        await pressEscapeWhenReady(page);
        await page.locator('[data-testid="font-sans-listbox"]').waitFor({ state: "hidden" });

        expect(requests, cfg.label).toEqual([]);
        expect(errors, cfg.label).toEqual([]);
      } finally {
        await close();
      }
    }
  }, 45_000);
});
