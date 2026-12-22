import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * 카드 「부품 모양」 실제 컴포넌트 Chromium 시험(#7661, ADR-0186 증보 v10 C10-16, 시안 8 C15).
 *
 * 측정 항목:
 * 1. 카드 모서리 20px, 견본 상자 112×66 · 모서리 12px · 견본 사이 12px · 상자-이름 사이 6px · 이름 12px.
 * 2. 상자 안 보내기 단추 26×26, 고른 견본의 면색 2 + 잉크 2 겹 고리와 이름 굵기 600.
 * 3. 「처음 값으로」 버튼 높이 26px · 좌우 안쪽 9px · 글자 12px / 600.
 * 4. 밝게 · 어둡게 × 세 값 선택 시 즉시 적용 · 「처음 값으로」 뒤 저장 값 0개 · 알약 복원.
 * 5. 좁은 폭(400)에서 견본 셋이 화면 안에 서고 줄바꿈되어도 고리(4px)가 잘리지 않는다.
 */

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../../..");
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
if (missing !== null) console.warn(`button shape card browser test: Playwright chromium missing (${missing})`);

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
import { ButtonShapeCard } from "./ButtonShapeCard";

declare global {
  interface Window {
    __buttonShapeCardReady?: boolean;
  }
}

async function boot() {
  const locale = await createAppLocale(
    {
      readStoredLocale: () => "ko-KR",
      writeStoredLocale: () => {},
      readNavigatorLocales: () => ["ko-KR"],
    },
    "ko-KR"
  );
  createRoot(document.getElementById("root")!).render(
    <LocaleProvider locale={locale}>
      <div className="bg-sheet p-4">
        <ButtonShapeCard />
      </div>
    </LocaleProvider>
  );
  window.__buttonShapeCardReady = true;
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
      sourcefile: "buttonShapeCard.harness.tsx",
    },
    bundle: true,
    write: false,
    outfile: "button-shape-card-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/button-shape-card-harness.js"),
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
  if (!js) throw new Error("esbuild produced no button shape card harness");

  const sources = [
    ...collectSourceFiles(join(SRC, "features/settings/appearance")),
    ...collectSourceFiles(join(SRC, "features/settings/shell")),
    ...collectSourceFiles(join(SRC, "design")),
  ];
  const candidates = [
    "bg-sheet",
    "p-4",
    "settings-card",
    "settings-row",
    ...sources.flatMap((file) => quotedClassTokens(readFileSync(file, "utf8"))),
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

async function openScene(opts: {
  theme: "light" | "dark";
  viewport: { width: number; height: number };
}): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const context = await browser!.newContext({ viewport: opts.viewport, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err instanceof Error ? err.message : String(err)));
  await page.setContent(
    `<!doctype html>
    <html lang="ko" data-theme="${opts.theme}">
    <head>
      <meta charset="utf-8">
      <style>html,body,#root{margin:0;min-height:100%;font-family:-apple-system,sans-serif}${assets!.css}</style>
    </head>
    <body>
      <div id="root"></div>
      <script>
        (() => {
          const store = new Map();
          Object.defineProperty(window, "localStorage", {
            value: {
              getItem: (k) => (store.has(k) ? store.get(k) : null),
              setItem: (k, v) => { store.set(String(k), String(v)); },
              removeItem: (k) => { store.delete(k); },
              clear: () => { store.clear(); },
              key: (i) => [...store.keys()][i] ?? null,
              get length() { return store.size; },
            },
          });
          window.__viteGlob = () => ({});
        })();
      </script>
    </body>
    </html>`,
    { waitUntil: "domcontentloaded" }
  );
  await page.addScriptTag({ content: assets!.js });
  await page.waitForFunction(
    () => Boolean((window as unknown as { __buttonShapeCardReady?: boolean }).__buttonShapeCardReady),
    undefined,
    { timeout: 10_000 }
  );
  return { page, errors, close: () => context.close() };
}

describe.skipIf(missing !== null)("카드 「부품 모양」 — 실제 컴포넌트(Chromium) 치수 · 고리 · 좁은 폭", () => {
  it("밝게 · 어둡게에서 치수 · 선택 겹 고리 · 이름 600 · 「처음 값으로」가 규격과 일치한다", async () => {
    for (const theme of ["light", "dark"] as const) {
      const { page, errors, close } = await openScene({ theme, viewport: { width: 720, height: 600 } });
      try {
        const metrics = await page.evaluate(() => {
          const card = document.querySelector<HTMLElement>('[data-testid="button-shape-card"] .settings-card')!;
          const options = document.querySelector<HTMLElement>('[data-testid="button-shape-options"]')!;
          const optionPill = document.querySelector<HTMLElement>('[data-testid="button-shape-option-pill"]')!;
          const boxPill = document.querySelector<HTMLElement>('[data-testid="button-shape-box-pill"]')!;
          const namePill = document.querySelector<HTMLElement>('[data-testid="button-shape-name-pill"]')!;
          const nameRounded = document.querySelector<HTMLElement>('[data-testid="button-shape-name-rounded"]')!;
          const sendPill = boxPill.querySelector<HTMLElement>(".button-shape-sample-send")!;
          const resetBtn = document.querySelector<HTMLElement>('[data-testid="button-shape-reset"]')!;

          const boxRect = boxPill.getBoundingClientRect();
          const sendRect = sendPill.getBoundingClientRect();
          const resetRect = resetBtn.getBoundingClientRect();
          const resetStyle = getComputedStyle(resetBtn);
          const boxStyle = getComputedStyle(boxPill);

          return {
            cardRadius: getComputedStyle(card).borderTopLeftRadius,
            optionsGap: getComputedStyle(options).columnGap,
            optionGap: getComputedStyle(optionPill).rowGap,
            boxWidth: Math.round(boxRect.width),
            boxHeight: Math.round(boxRect.height),
            boxRadius: boxStyle.borderTopLeftRadius,
            boxShadow: boxStyle.boxShadow,
            sendWidth: Math.round(sendRect.width),
            sendHeight: Math.round(sendRect.height),
            selectedNameSize: getComputedStyle(namePill).fontSize,
            selectedNameWeight: getComputedStyle(namePill).fontWeight,
            unselectedNameWeight: getComputedStyle(nameRounded).fontWeight,
            resetHeight: Math.round(resetRect.height),
            resetPaddingLeft: resetStyle.paddingLeft,
            resetPaddingRight: resetStyle.paddingRight,
            resetFontSize: resetStyle.fontSize,
            resetFontWeight: resetStyle.fontWeight,
          };
        });

        expect(metrics.cardRadius, theme).toBe("20px");
        expect(metrics.optionsGap, theme).toBe("12px");
        expect(metrics.optionGap, theme).toBe("6px");
        expect([metrics.boxWidth, metrics.boxHeight], theme).toEqual([112, 66]);
        expect(metrics.boxRadius, theme).toBe("12px");
        expect(metrics.boxShadow, `${theme} 겹 고리`).toMatch(/0px 0px 0px 2px.*0px 0px 0px 4px/);
        expect([metrics.sendWidth, metrics.sendHeight], theme).toEqual([26, 26]);
        expect(metrics.selectedNameSize, theme).toBe("12px");
        expect(metrics.selectedNameWeight, theme).toBe("600");
        expect(metrics.unselectedNameWeight, theme).toBe("400");
        expect(metrics.resetHeight, theme).toBe(26);
        expect([metrics.resetPaddingLeft, metrics.resetPaddingRight], theme).toEqual(["9px", "9px"]);
        expect(metrics.resetFontSize, theme).toBe("12px");
        expect(metrics.resetFontWeight, theme).toBe("600");

        // 클릭으로 둥근 네모 → 각진 → 「처음 값으로」 전환
        await page.click('[data-testid="button-shape-option-rounded"]');
        expect(await page.evaluate(() => document.documentElement.getAttribute("data-button-shape"))).toBe("rounded");
        await page.click('[data-testid="button-shape-option-square"]');
        expect(await page.evaluate(() => document.documentElement.getAttribute("data-button-shape"))).toBe("square");
        await page.click('[data-testid="button-shape-reset"]');
        expect(
          await page.evaluate(() => [
            document.documentElement.getAttribute("data-button-shape"),
            localStorage.getItem("momo.web.buttonShape.v1"),
          ])
        ).toEqual([null, null]);

        expect(errors, theme).toEqual([]);
      } finally {
        await close();
      }
    }
  }, 60_000);

  it("좁은 폭(400)에서 견본 셋이 화면 안에 서고 줄바꿈되어도 고리가 잘리지 않는다", async () => {
    const { page, errors, close } = await openScene({ theme: "light", viewport: { width: 400, height: 700 } });
    try {
      await page.click('[data-testid="button-shape-option-square"]');
      const fit = await page.evaluate(() => {
        const card = document.querySelector<HTMLElement>('[data-testid="button-shape-card"] .settings-card')!;
        const cardRect = card.getBoundingClientRect();
        const boxes = [...document.querySelectorAll<HTMLElement>('[data-testid^="button-shape-box-"]')].map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        const ring = 4;
        const clipped = boxes.filter(
          (b) => b.left - ring < cardRect.left - 0.5 || b.right + ring > cardRect.right + 0.5
        ).length;
        const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1 ? 1 : 0;
        return { count: boxes.length, clipped, overflowX };
      });

      expect(fit).toEqual({ count: 3, clipped: 0, overflowX: 0 });
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 60_000);
});
