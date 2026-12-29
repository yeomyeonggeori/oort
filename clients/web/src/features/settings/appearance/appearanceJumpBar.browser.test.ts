import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, serveStaticAssets, setColorScheme, type StaticServerHandle } from "@/testing/browserRig";
import { APPEARANCE_SECTION_ID } from "./appearanceSections";

/**
 * 모양 설정 맨 위 건너뛰기 줄의 실제 컴포넌트 Chromium 시험(#6371 · #6412).
 *
 * 손으로 쓴 HTML/스크립트 모형이 아니라, 실제 제품 컴포넌트(`SettingsShell` · `SettingsPageHeader` ·
 * `AppearanceSection` · `AppearanceJumpBar` · 여섯 묶음 카드 · `LocaleProvider`)를 esbuild로 번들하고
 * 출하하는 `tokens.css`를 Tailwind로 컴파일해 실제 Chromium에 띄운다.
 *
 * 1. 밝게·어둡게 × 넓은 폭(1280)·중간 폭(720)·좁은 폭(390)에서 알약끼리 겹침 0건, 머리/첫 카드와
 *    겹침 0건, 뷰포트 이탈 0건, 가로 넘침 0건, 페이지 오류 0건을 잰다.
 * 2. 실제 자판(Tab · Shift+Tab · ArrowLeft/Right · Home · End · Enter)과 포인터 클릭으로 처음·마지막
 *    묶음에 도착해 대상 묶음 제목(h2)이 초점을 받고 스크롤 위치가 대상 묶음을 드러내는지 잰다.
 *    (`appearanceSections.ts`의 초점 옮기기 줄을 빼면 이 브라우저 시험이 바로 빨강이 된다.)
 * 3. 영어 화면(`en-US`)에서도 건너뛰기 줄 알약 이름과 실제 도착한 묶음 제목이 모두 같은지 잰다.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");

const HAS_CHROMIUM = ENGINES.includes("chromium");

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

function quotedClassTokens(source: string): string[] {
  const tokens: string[] = [];
  for (const match of source.matchAll(/["'`]([^"'`]+)["'`]/g)) {
    const chunk = match[1];
    if (chunk.includes("/") || chunk.includes("://") || chunk.includes(".tsx")) continue;
    for (const tok of chunk.split(/\s+/)) {
      if (tok && /^[A-Za-z0-9_:[\]/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
    }
  }
  return tokens;
}

const HARNESS_ENTRY = `
import { createRoot } from "react-dom/client";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import { SettingsShell } from "../shell/SettingsShell";
import { SettingsPageHeader } from "../shell/SettingsPageHeader";
import { AppearanceSection } from "../AppearanceSection";

declare global {
  interface Window {
    __appearanceJumpOpts?: { locale: "ko-KR" | "en-US" };
    __appearanceJumpReady?: boolean;
  }
}

async function boot() {
  const lang = window.__appearanceJumpOpts?.locale ?? "ko-KR";
  const locale = await createAppLocale(
    {
      readPreference: () => lang,
      writePreference: () => {},
      readDevice: () => ({ languages: [lang], timeZone: lang === "ko-KR" ? "Asia/Seoul" : "UTC" }),
    },
    { applyLang: () => {} }
  );
  const rootEl = document.getElementById("root")!;
  createRoot(rootEl).render(
    <LocaleProvider locale={locale}>
      <SettingsShell
        nav={
          <div className="settings-nav">
            <button type="button" data-testid="before-bar" className="sidebar-row text-ink">
              이전 요소
            </button>
          </div>
        }
      >
        <SettingsPageHeader title={lang === "ko-KR" ? "모양" : "Appearance"} />
        <AppearanceSection />
      </SettingsShell>
    </LocaleProvider>
  );
  window.__appearanceJumpReady = true;
}

void boot();
`;

type Assets = { js: string; css: string };
let staticServer: StaticServerHandle | null = null;
let browser: Browser | null = null;
let sharedContext: BrowserContext | null = null;

async function buildAssets(): Promise<Assets> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
      sourcefile: "appearanceJumpBar.harness.tsx",
    },
    bundle: true,
    minify: true,
    write: false,
    outfile: "appearance-jump-bar-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/appearance-jump-bar-harness.js"),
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
  if (!js) throw new Error("esbuild produced no appearance jump bar harness");

  const sources = [
    ...collectSourceFiles(join(SRC, "features/settings")),
    ...collectSourceFiles(join(SRC, "design")),
  ];
  const candidates = [
    "settings-layout",
    "settings-nav",
    "settings-pane",
    "settings-page",
    "settings-card",
    "sidebar-row",
    ...sources.flatMap((file) => quotedClassTokens(readFileSync(file, "utf8"))),
  ];
  const css = `${await compileTokensCss(candidates)}\n${extraCss}`;
  return { js, css };
}

function sceneHtml(theme: "light" | "dark", locale: "ko-KR" | "en-US"): string {
  const boot = JSON.stringify({ locale });
  return `<!doctype html>
    <html data-theme="${theme}">
    <head>
      <meta charset="utf-8">
      <link rel="stylesheet" href="/styles.css">
      <style>html,body,#root{margin:0;height:100%;overflow:hidden;font-family:-apple-system,sans-serif}#root{display:flex;flex-direction:column}</style>
    </head>
    <body>
      <div id="root"></div>
      <script>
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
          window.__appearanceJumpOpts = ${boot};
        })();
      </script>
      <script src="/harness.js"></script>
    </body>
    </html>`;
}

beforeAll(async () => {
  if (!HAS_CHROMIUM) return;
  const assets = await buildAssets();
  staticServer = await serveStaticAssets((pathname, url) => {
    if (pathname === "/harness.js") {
      return { body: assets.js, contentType: "application/javascript; charset=utf-8" };
    }
    if (pathname === "/styles.css") {
      return { body: assets.css, contentType: "text/css; charset=utf-8" };
    }
    if (pathname === "/") {
      const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
      const locale = url.searchParams.get("locale") === "en-US" ? "en-US" : "ko-KR";
      return { body: sceneHtml(theme, locale), contentType: "text/html; charset=utf-8" };
    }
    return null;
  });
  browser = await acquireBrowser("chromium");
  sharedContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
}, 120_000);

afterAll(async () => {
  await sharedContext?.close();
  sharedContext = null;
  await browser?.close();
  browser = null;
  await staticServer?.close();
  staticServer = null;
}, 30_000);

async function openScene(opts: {
  theme: "light" | "dark";
  locale: "ko-KR" | "en-US";
  viewport: { width: number; height: number };
}): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const page = await sharedContext!.newPage();
  await page.setViewportSize(opts.viewport);
  await page.emulateMedia({ colorScheme: opts.theme, reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err instanceof Error ? err.message : String(err)));
  await page.goto(`${staticServer!.origin}/?theme=${opts.theme}&locale=${opts.locale}`, { waitUntil: "domcontentloaded" });
  try {
    await page.waitForFunction(
      () => Boolean((window as unknown as { __appearanceJumpReady?: boolean }).__appearanceJumpReady),
      undefined,
      { timeout: 10_000 }
    );
  } catch (err) {
    await page.close();
    throw new Error(
      `appearance jump bar harness did not boot. pageerror=${JSON.stringify(errors)} ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (errors.length > 0) {
    await page.close();
    throw new Error(`appearance jump bar pageerror: ${errors.join("; ")}`);
  }
  // 지연 청크 카드(이 세팅 · 내 테마)의 실제 첫 컨트롤이 DOM에 설 때까지 기다린다.
  await page.locator('[data-testid="this-setting-export"]').waitFor({ timeout: 10_000 });
  await page.locator('[data-testid="my-themes-create"]').waitFor({ timeout: 10_000 });
  return { page, errors, close: () => page.close() };
}

describe.skipIf(!HAS_CHROMIUM)("모양 건너뛰기 줄 — 실제 컴포넌트(Chromium) 겹침 · 자판 · 포인터 · 영어 일치", () => {
  it("밝게·어둡게 × 넓은 폭(1280)·중간 폭(720)·좁은 폭(390)에서 겹침·가로 넘침 0건이고 자판·포인터로 처음/마지막 묶음에 도착한다", async () => {
    const { page, errors, close } = await openScene({
      theme: "light",
      locale: "ko-KR",
      viewport: { width: 1280, height: 800 },
    });
    try {
      for (const theme of ["light", "dark"] as const) {
        await setColorScheme(page, theme);
        for (const viewport of [
          { width: 1280, height: 800 },
          { width: 720, height: 640 },
          { width: 390, height: 844 },
        ]) {
          const label = `${theme}@${viewport.width}`;
          await page.setViewportSize(viewport);
          await page.evaluate(() => {
            (document.activeElement as HTMLElement | null)?.blur();
            const vp = document.querySelector<HTMLElement>("[data-settings-scroll-viewport]");
            if (vp) vp.scrollTop = 0;
            return new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            );
          });
          // 1. 실제 컴포넌트 배치 · 겹침 · 가로 넘침 검사
          const layout = await page.evaluate((firstSectionId) => {
            const vp = document.querySelector<HTMLElement>("[data-settings-scroll-viewport]")!;
            const header = document.querySelector<HTMLElement>("header")!;
            const nav = document.querySelector<HTMLElement>('[data-testid="appearance-jump-bar"]')!;
            const firstSection = document.getElementById(firstSectionId)!;
            const pills = [...nav.querySelectorAll("button")].map((b) => {
              const r = b.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            });
            const headerRect = header.getBoundingClientRect();
            const navRect = nav.getBoundingClientRect();
            const secRect = firstSection.getBoundingClientRect();
            let pillOverlaps = 0;
            for (let i = 0; i < pills.length; i++) {
              for (let j = i + 1; j < pills.length; j++) {
                const a = pills[i];
                const b = pills[j];
                const xOverlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                const yOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                if (xOverlap > 0.5 && yOverlap > 0.5) pillOverlaps++;
              }
            }
            const headerToNavOverlap = headerRect.bottom > navRect.top + 0.5 ? 1 : 0;
            const navToCardOverlap = navRect.bottom > secRect.top + 0.5 ? 1 : 0;
            const outOfViewport = pills.filter((p) => p.left < -0.5 || p.right > window.innerWidth + 0.5).length;
            const scrollOverflow = vp.scrollWidth > vp.clientWidth + 1 ? 1 : 0;
            return {
              pillCount: pills.length,
              pillOverlaps,
              headerToNavOverlap,
              navToCardOverlap,
              outOfViewport,
              scrollOverflow,
            };
          }, APPEARANCE_SECTION_ID.thisSetting);

          expect(layout, label).toEqual({
            pillCount: 7,
            pillOverlaps: 0,
            headerToNavOverlap: 0,
            navToCardOverlap: 0,
            outOfViewport: 0,
            scrollOverflow: 0,
          });

          // 2. 포인터 클릭: 마지막(myThemes) → 처음(thisSetting) 도착
          await page.click('[data-testid="appearance-jump-myThemes"]');
          const afterPointerLast = await page.evaluate((sectionId) => {
            const sec = document.getElementById(sectionId)!;
            const heading = sec.querySelector(":scope > div h2[tabindex]");
            const vp = document.querySelector<HTMLElement>("[data-settings-scroll-viewport]")!;
            return {
              focusedHeading: document.activeElement === heading,
              headingText: document.activeElement?.textContent ?? null,
              scrollTop: vp.scrollTop,
              current: document.querySelector('[data-testid="appearance-jump-myThemes"]')?.getAttribute("aria-current"),
            };
          }, APPEARANCE_SECTION_ID.myThemes);
          expect(afterPointerLast.focusedHeading, `${label} pointer last focus`).toBe(true);
          expect(afterPointerLast.headingText, `${label} pointer last text`).toBe("내 테마");
          expect(afterPointerLast.scrollTop, `${label} pointer last scroll`).toBeGreaterThan(0);
          expect(afterPointerLast.current).toBe("location");

          await page.click('[data-testid="appearance-jump-thisSetting"]');
          const afterPointerFirst = await page.evaluate((sectionId) => {
            const sec = document.getElementById(sectionId)!;
            const heading = sec.querySelector(":scope > div h2[tabindex]");
            return {
              focusedHeading: document.activeElement === heading,
              headingText: document.activeElement?.textContent ?? null,
              current: document.querySelector('[data-testid="appearance-jump-thisSetting"]')?.getAttribute("aria-current"),
            };
          }, APPEARANCE_SECTION_ID.thisSetting);
          expect(afterPointerFirst.focusedHeading, `${label} pointer first focus`).toBe(true);
          expect(afterPointerFirst.headingText, `${label} pointer first text`).toBe("이 세팅");
          expect(afterPointerFirst.current).toBe("location");

          // 3. 자판 경로: ArrowLeft/Right 경계 순환 · End → Enter → 마지막 제목 초점 → Tab → 마지막 카드 안 첫 컨트롤
          await page.focus('[data-testid="appearance-jump-thisSetting"]');
          await page.keyboard.press("ArrowLeft");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-myThemes"
          );
          await page.keyboard.press("ArrowRight");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-thisSetting"
          );
          await page.keyboard.press("End");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-myThemes"
          );
          await page.keyboard.press("Enter");
          expect(
            await page.evaluate((sectionId) => {
              const sec = document.getElementById(sectionId)!;
              return document.activeElement === sec.querySelector(":scope > div h2[tabindex]");
            }, APPEARANCE_SECTION_ID.myThemes),
            `${label} kbd End+Enter focus`
          ).toBe(true);
          await page.keyboard.press("Tab");
          expect(
            await page.evaluate((sectionId) => {
              const sec = document.getElementById(sectionId)!;
              const heading = sec.querySelector(":scope > div h2[tabindex]");
              return sec.contains(document.activeElement) && document.activeElement !== heading;
            }, APPEARANCE_SECTION_ID.myThemes),
            `${label} kbd Tab into myThemes`
          ).toBe(true);

          // 4. 자판 경로: Home → Shift+Tab(이전 요소) → Tab → Enter → 첫 제목 초점 → Tab → 첫 카드 안 첫 컨트롤
          await page.focus('[data-testid="appearance-jump-myThemes"]');
          await page.keyboard.press("Home");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-thisSetting"
          );
          await page.keyboard.press("Shift+Tab");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("before-bar");
          await page.keyboard.press("Tab");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-thisSetting"
          );
          await page.keyboard.press("Enter");
          expect(
            await page.evaluate((sectionId) => {
              const sec = document.getElementById(sectionId)!;
              return document.activeElement === sec.querySelector(":scope > div h2[tabindex]");
            }, APPEARANCE_SECTION_ID.thisSetting),
            `${label} kbd Home+Enter focus`
          ).toBe(true);
          await page.keyboard.press("Tab");
          expect(
            await page.evaluate((sectionId) => {
              const sec = document.getElementById(sectionId)!;
              const heading = sec.querySelector(":scope > div h2[tabindex]");
              return sec.contains(document.activeElement) && document.activeElement !== heading;
            }, APPEARANCE_SECTION_ID.thisSetting),
            `${label} kbd Tab into thisSetting`
          ).toBe(true);

          expect(errors, `${label} pageerror`).toEqual([]);
        }
      }
    } finally {
      await close();
    }
  }, 120_000);

  it("영어 화면에서 건너뛰기 줄 알약 이름과 실제 도착한 묶음 제목이 일곱 묶음 모두 같다", async () => {
    const { page, errors, close } = await openScene({
      theme: "light",
      locale: "en-US",
      viewport: { width: 1280, height: 800 },
    });
    try {
      const ids = ["thisSetting", "color", "backdrop", "font", "display", "componentShape", "myThemes"] as const;
      const pairs: Array<{ pill: string | null; arrived: string | null }> = [];
      for (const id of ids) {
        await page.click(`[data-testid="appearance-jump-${id}"]`);
        const pair = await page.evaluate(
          ({ jumpId, sectionId }) => {
            const pill = document.querySelector(`[data-testid="appearance-jump-${jumpId}"]`)?.textContent ?? null;
            const sec = document.getElementById(sectionId)!;
            const heading = sec.querySelector(":scope > div h2[tabindex]");
            return {
              pill,
              arrived: document.activeElement === heading ? heading?.textContent ?? null : null,
            };
          },
          { jumpId: id, sectionId: APPEARANCE_SECTION_ID[id] }
        );
        expect(pair.arrived, `en-US arrived heading for ${id}`).toBe(pair.pill);
        pairs.push(pair);
      }
      expect(pairs.map((p) => p.pill)).toEqual(["This setup", "Colors", "Background", "Font", "Display", "Component shape", "My themes"]);
      expect(errors, "en-US pageerror").toEqual([]);
    } finally {
      await close();
    }
  }, 60_000);
});
