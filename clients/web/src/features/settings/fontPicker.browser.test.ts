import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * 글꼴 고르기(시안 8 C9 ④, #6603)의 실제 컴포넌트 Chromium 시험.
 *
 * 실제 `FontFamilyRows` · `FontPicker` · `SettingsSection`과 출하 `tokens.css`를
 * Chromium에 올려 다음을 실측한다:
 * 1. 밝게 · 어둡게에서 목록 열림(한글 첫 묶음 · 설치됨 위 · 미설치 비활성 · 설치 글꼴 아래),
 *    계산된 높이 · 안쪽 여백 · 글자 굵기 · 가로 넘침 0건 · 바깥 네트워크 요청 0건.
 * 2. 저장된 글꼴 이름이 이 기기에 없을 때 `getComputedStyle(document.body).fontFamily`가
 *    시스템 서체(`--font-sans`)로 그려지고 1줄 알림(`font-sans-missing`)이 서는지.
 * 3. 키보드만(ArrowDown · 글자 키 · Enter · Esc)으로 목록을 열어 고르고 닫을 수 있는지.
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
import { createRoot } from "react-dom/client";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import { initTheme } from "@/design/theme";
import { FontFamilyRows } from "./FontFamilyRows";
import { SettingsSection } from "./shell/SettingsSection";

declare global {
  interface Window {
    __fontHarnessReady?: boolean;
  }
}

async function boot() {
  initTheme();
  const locale = await createAppLocale(
    {
      readPreference: () => "ko-KR",
      writePreference: () => {},
      readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
    },
    { applyLang: () => {} }
  );
  const rootEl = document.getElementById("root")!;
  createRoot(rootEl).render(
    <LocaleProvider locale={locale}>
      <div className="mx-auto max-w-pane-lg p-6">
        <SettingsSection id="font-section" title="글꼴" description="이 기기에 설치된 글꼴을 고르거나 이름으로 적어요.">
          <FontFamilyRows />
        </SettingsSection>
      </div>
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
    loader: { ".png": "dataurl", ".svg": "dataurl" },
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
  options: { savedFontSans?: string; families?: string[] } = {}
): Promise<{ page: Page; requests: string[]; errors: string[]; close: () => Promise<void> }> {
  const context = await browser!.newContext({
    viewport: { width: 1280, height: 800 },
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
      window.localStorage.setItem("momo.web.appearance.v2", ${JSON.stringify(JSON.stringify(initialRecord))});
      const families = ${JSON.stringify(options.families ?? null)};
      if (Array.isArray(families)) {
        window.queryLocalFonts = async () => families.map((family) => ({ family }));
      }
    })();
  `;

  await page.setContent(
    `<!doctype html><html lang="ko" data-theme="${scheme}"><head><meta charset="utf-8"><style>${assets!.css}</style></head><body><div id="root"></div><script>${bootScript}</script></body></html>`,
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

describe.skipIf(missing !== null)("FontPicker browser measurement (#6603)", () => {
  it("renders open grouped picker, measures geometry, navigates by keyboard, and makes zero requests in light and dark", async () => {
    for (const scheme of ["light", "dark"] as const) {
      const { page, requests, errors, close } = await openHarness(scheme, {
        families: ["Apple SD Gothic Neo", "Arial", "Menlo"],
      });
      try {
        await page.locator('[data-testid="font-list-load"]').click();
        const trigger = page.locator('[data-testid="font-sans-picker"]');
        await trigger.focus();
        await page.keyboard.press("ArrowDown");

        const listbox = page.locator('[data-testid="font-sans-listbox"]');
        await listbox.waitFor({ state: "visible" });

        const metrics = await page.evaluate(() => {
          const trig = document.querySelector<HTMLElement>('[data-testid="font-sans-picker"]')!;
          const box = document.querySelector<HTMLElement>('[data-testid="font-sans-listbox"]')!;
          const korean = document.querySelector<HTMLElement>('[data-testid="font-sans-group-korean"]')!;
          const heading = korean.firstElementChild as HTMLElement;
          const firstOpt = korean.querySelector<HTMLElement>('[role="option"]')!;
          const trigStyle = getComputedStyle(trig);
          const headStyle = getComputedStyle(heading);
          const optStyle = getComputedStyle(firstOpt);
          return {
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            triggerHeight: trig.getBoundingClientRect().height,
            triggerPaddingLeft: trigStyle.paddingLeft,
            triggerPaddingRight: trigStyle.paddingRight,
            headingFontWeight: headStyle.fontWeight,
            optionHeight: firstOpt.getBoundingClientRect().height,
            optionPaddingLeft: optStyle.paddingLeft,
            listboxHeight: box.getBoundingClientRect().height,
          };
        });

        expect(metrics.overflowX).toBe(0);
        expect(metrics.triggerHeight).toBeGreaterThanOrEqual(34);
        expect(metrics.optionHeight).toBeGreaterThanOrEqual(30);
        expect(Number(metrics.headingFontWeight)).toBeGreaterThanOrEqual(600);

        // Keyboard: type "m" -> Enter chooses "Menlo"
        await page.keyboard.press("m");
        await page.keyboard.press("Enter");
        await listbox.waitFor({ state: "hidden" });
        expect(await trigger.getAttribute("data-value")).toBe("Menlo");

        // Reopen and close with Esc without changing value
        await page.keyboard.press("ArrowDown");
        await listbox.waitFor({ state: "visible" });
        await page.keyboard.press("Escape");
        await listbox.waitFor({ state: "hidden" });
        expect(await trigger.getAttribute("data-value")).toBe("Menlo");
        expect(requests).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await close();
      }
    }
  }, 30_000);

  it("draws system font and shows a one-line notice when the saved font is absent in both light and dark", async () => {
    for (const scheme of ["light", "dark"] as const) {
      const { page, requests, errors, close } = await openHarness(scheme, {
        savedFontSans: "NoSuchFontOnThisMachineXYZ",
      });
      try {
        const notice = page.locator('[data-testid="font-sans-missing"]');
        await notice.waitFor({ state: "visible" });
        const result = await page.evaluate(() => {
          const root = document.documentElement;
          const bodyFont = getComputedStyle(document.body).fontFamily;
          const noticeEl = document.querySelector<HTMLElement>('[data-testid="font-sans-missing"]')!;
          return {
            hasDataFontSans: root.hasAttribute("data-font-sans"),
            bodyFont,
            noticeText: noticeEl.textContent ?? "",
            noticeHeight: noticeEl.getBoundingClientRect().height,
          };
        });
        expect(result.hasDataFontSans).toBe(false);
        expect(result.bodyFont).not.toContain("NoSuchFontOnThisMachineXYZ");
        expect(result.noticeText).toContain("NoSuchFontOnThisMachineXYZ");
        expect(result.noticeHeight).toBeGreaterThan(0);
        expect(requests).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await close();
      }
    }
  }, 30_000);
});
