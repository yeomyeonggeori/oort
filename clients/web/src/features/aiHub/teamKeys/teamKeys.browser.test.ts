import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, serveStaticAssets, type StaticServerHandle } from "@/testing/browserRig";
import { captureShot } from "@/testing/screenshot";
import { waitForReactRender } from "@/testing/waitForSettle";

// =============================================================================
// 팀 AI 키와 모델(#8099, 시안 A)을 실제 엔진에서 잰다. 크로미엄 · WebKit × 360 · 402 · 1280 × 밝게 · 어둡게.
//   · 가로로 넘치지 않는다. 좁으면 「키 바꾸기」가 이름 아래로 가고, 넓으면 같은 줄에 선다.
//   · 손가락으로 누르는 폭에서 보이는 단추는 44px보다 낮지 않다.
//   · 고르는 창은 화면 안에 선다.
// `TEAM_KEYS_SHOT_DIR`이 있으면 장면마다 사진을 남긴다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../../..");
const SRC = join(WEB_ROOT, "src");
const SHOT_DIR = process.env.TEAM_KEYS_SHOT_DIR?.trim() || null;
const WIDTHS = [360, 402, 1280] as const;

let site: StaticServerHandle;

beforeAll(async () => {
  const esbuild = await import("esbuild");
  const built = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    entryPoints: [join(HERE, "teamKeys.harness.tsx")],
    bundle: true,
    minify: true,
    write: false,
    metafile: true,
    outdir: "out",
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    loader: { ".png": "dataurl", ".svg": "dataurl", ".webp": "dataurl", ".woff2": "empty" },
    alias: { "@": SRC, "@momo/core": join(WEB_ROOT, "../../packages/momo-core/src") },
    banner: { js: "globalThis.__emptyGlob = () => ({});" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.glob": "globalThis.__emptyGlob",
    },
    logLevel: "silent",
  });
  const out = (end: string) => built.outputFiles.find((file) => file.path.endsWith(end))?.text ?? "";
  // 이 화면이 실제로 싣는 소스의 낱말을 모두 넣는다. 빠진 클래스가 사진과 수를 바꾸지 않게.
  const words = Object.keys(built.metafile.inputs)
    .filter((path) => /clients\/web\/src|^src\//.test(path) && /\.tsx?$/.test(path))
    .flatMap((path) => readFileSync(join(WEB_ROOT, path), "utf8").split(/["'`\s]+/))
    .filter((word) => /^[a-z@[&-][^<>{}();,]*$/.test(word));
  const css = (await compileTokensCss(words)) + out(".css");
  const page = (scheme: string) =>
    `<!doctype html><html lang="ko" data-theme="${scheme}" data-palette="dawn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/styles.css"></head><body class="bg-canvas text-ink"><main class="bg-pane mx-auto flex max-w-4xl flex-col p-4" id="root"></main><script type="module" src="/harness.js"></script></body></html>`;
  site = await serveStaticAssets((pathname, url) => {
    if (pathname === "/harness.js") return { body: out(".js"), contentType: "application/javascript; charset=utf-8" };
    if (pathname === "/styles.css") return { body: css, contentType: "text/css; charset=utf-8" };
    return pathname === "/" ? { body: page(url.searchParams.get("scheme") ?? "light"), contentType: "text/html; charset=utf-8" } : null;
  });
}, 120_000);
afterAll(() => site?.close());

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

describe.skipIf(ENGINES.length === 0)("팀 AI 키와 모델 실측", () => {
  for (const engine of ENGINES) {
    it(`${engine}: 폭 · 밝기 · 장면`, async () => {
      const browser = await acquireBrowser(engine);
      const context = await browser.newContext({ locale: "ko-KR", deviceScaleFactor: SHOT_DIR ? 2 : 1 });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(String(error.stack ?? error)));
      page.on("console", (line) => line.type() === "error" && errors.push(line.text()));
      const open = async (width: number, query: string, ready: string) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${site.origin}/?${query}`);
        await page.getByTestId(ready).first().waitFor({ timeout: 10_000 }).catch(async (error: unknown) => {
          throw new Error([String(error), ...errors, (await page.evaluate(() => document.body.innerText)).slice(0, 1500)].join("\n"));
        });
        await waitForReactRender(page);
      };
      const shot = async (name: string) => {
        if (!SHOT_DIR) return;
        mkdirSync(SHOT_DIR, { recursive: true });
        await captureShot(page, { path: join(SHOT_DIR, `${engine}-${name}.png`), fullPage: true });
      };
      try {
        for (const width of WIDTHS) {
          for (const scheme of ["light", "dark"]) {
            for (const scene of ["one", "two", "rejected", "many"]) {
              await open(width, `scene=${scene}&scheme=${scheme}&relay=${scene === "rejected" ? 1 : 0}`, "team-model-planner");
              const at = `${engine} ${width} ${scheme} ${scene}`;
              expect(await overflow(page), at).toBeLessThanOrEqual(0);
              const seen = await page.evaluate(() => {
                const box = (el: Element) => el.getBoundingClientRect();
                const row = document.querySelector('[data-testid="team-key-row"]')!;
                const card = document.querySelector('[data-testid="ai-hub-pane-teamKeys"]')!;
                return {
                  below: box(row.querySelector('[data-part="change"]')!).top >= box(row.querySelector("b")!).bottom,
                  low: [...card.querySelectorAll("button, a")].filter((el) => box(el).height > 0 && box(el).height < 43.5).map((el) => el.textContent ?? ""),
                  add: box(card.querySelector('[data-part="add"]')!).width / card.clientWidth,
                };
              });
              expect(seen.below, at).toBe(width < 600);
              if (width < 600) expect(seen.low, at).toEqual([]);
              expect(seen.add, at).toBeGreaterThan(0.85);
              await shot(`${width}-${scheme}-${scene}`);
            }
          }
          await open(width, "scene=two", "team-model-planner");
          await page.getByTestId("team-key-add").click();
          await page.getByTestId("team-key-company-other").check({ force: true });
          expect(await overflow(page), `${engine} ${width} add`).toBeLessThanOrEqual(0);
          await shot(`${width}-add`);
          await page.getByTestId("team-key-cancel").click();
          await page.getByTestId("team-model-planner-pick").click();
          const panel = page.locator(".picker-panel");
          await panel.waitFor();
          // 창의 열림 움직임이 끝난 자리를 잰다.
          await page.waitForTimeout(300);
          const box = (await panel.boundingBox())!;
          expect(box.x, `${engine} ${width} panel`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width, `${engine} ${width} panel`).toBeLessThanOrEqual(width);
          expect(box.y + box.height, `${engine} ${width} panel`).toBeLessThanOrEqual(900);
          await shot(`${width}-models`);
        }
        for (const [scene, ready] of [["empty", "team-key-add"], ["broken", "ai-team-keys-error"], ["slow", "ai-hub-pane-teamKeys"], ["two&offline=1", "team-keys-offline"]] as const) {
          for (const width of WIDTHS) {
            for (const scheme of ["light", "dark"]) {
              await open(width, `scene=${scene}&scheme=${scheme}`, ready);
              expect(await overflow(page), `${engine} ${width} ${scheme} ${scene}`).toBeLessThanOrEqual(0);
              await shot(`${width}-${scheme}-state-${scene.replace("two&offline=1", "offline")}`);
            }
          }
        }
        for (const locale of ["en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"]) {
          await open(360, `scene=many&locale=${locale}`, "team-model-planner");
          expect(await overflow(page), `${engine} ${locale}`).toBeLessThanOrEqual(0);
          await shot(`360-lang-${locale}`);
        }
        expect(errors).toEqual([]);
      } finally {
        await context.close();
        await browser.close();
      }
    }, 240_000);
  }
});
