import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { TOOLTIP_DELAY_MS } from "@/design/motion";

// =============================================================================
// #6545 Acceptance 1 — 허들 머리 시작 단추가 다시 읽는 동안(느린 응답)
//   (1) 같은 자리 · 같은 크기(34×34px · 0px 이동)를 유지하고,
//   (2) 가리킴(:hover) · 눌림(:active) 표시가 「눌린다」고 말하지 않으며(배경 투명 유지 · 축소 없음 · cursor default),
//   (3) 툴팁과 aria-label이 「허들 다시 확인 중」(en: Checking huddle again) 까닭을 전한다.
//   대조군(refreshing=false)에서는 가리킴 배경과 눌림 축소가 정상 동작해, 규칙이 깨지면 즉시 빨개진다.
// =============================================================================

type Rig = { engine: EngineName; browser: Browser; origin: string };
const rigs: Rig[] = [];
let server: ViteDevServer | null = null;
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-huddle-header-refreshing-vite-"));
  server = await createServer({
    cacheDir,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: "huddle-header-refreshing-fixture",
        configureServer(vite) {
          vite.middlewares.use("/__huddle-header-refreshing", async (_req, res) => {
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                "/__huddle-header-refreshing",
                `<!doctype html><html lang="ko"><head><style>html,body{margin:0;height:100%}</style></head><body class="bg-surface text-ink"><div id="root"></div><script type="module">import {mountHuddleHeaderRefreshingHarness} from '/measure/huddleHeaderRefreshing.harness.tsx';mountHuddleHeaderRefreshingHarness();</script></body></html>`
              )
            );
          });
        },
      },
    ],
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("브라우저 시험 포트가 없어요");
  const playwright = await import("playwright");
  for (const engine of ENGINES) {
    rigs.push({
      engine,
      browser: await playwright[engine].launch({ headless: true }),
      origin: `http://127.0.0.1:${address.port}`,
    });
  }
}, 300_000);

afterAll(async () => {
  for (const rig of rigs) await rig.browser.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
}, 120_000);

async function frames(page: Page, count: number) {
  await page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        let left = n;
        const tick = () => {
          left -= 1;
          if (left <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count
  );
}

interface ButtonStyleProbe {
  /** 단추의 면 위에 얹힌 상태 겹(#8126: 머리 단추의 바탕은 늘 유리다). */
  bg: string;
  transform: string;
  cursor: string;
  width: number;
  height: number;
  x: number;
  menuX: number;
}

async function probeButton(page: Page): Promise<ButtonStyleProbe> {
  return page.evaluate(() => {
    const start = document.querySelector<HTMLElement>('[data-testid="huddle-start"]')!;
    const menu = document.querySelector<HTMLElement>('[data-testid="neighbor-menu"]')!;
    const cs = getComputedStyle(start);
    const box = start.getBoundingClientRect();
    const menuBox = menu.getBoundingClientRect();
    return {
      bg: cs.backgroundImage,
      transform: cs.transform,
      cursor: cs.cursor,
      width: Math.round(box.width * 10) / 10,
      height: Math.round(box.height * 10) / 10,
      x: Math.round(box.x * 10) / 10,
      menuX: Math.round(menuBox.x * 10) / 10,
    };
  });
}

describe("허들 머리 다시 읽는 동안 막힘 표시와 툴팁 까닭 (#6545)", () => {
  it.skipIf(ENGINES.length === 0)(
    "refreshing=true 동안 가리킴 · 눌림 표시가 꺼지고, 툴팁 · aria-label이 까닭을 전하며, 자리 이동이 0px이다",
    async () => {
      const captureDir = process.env.HUDDLE_CAPTURE_DIR;
      if (captureDir) mkdirSync(captureDir, { recursive: true });

      for (const rig of rigs) {
        for (const scheme of ["light", "dark"] as const) {
          const context = await rig.browser.newContext({
            viewport: { width: 720, height: 260 },
            colorScheme: scheme,
            locale: "ko-KR",
            reducedMotion: "reduce",
          });
          const errors: string[] = [];
          try {
            const page = await context.newPage();
            page.on("pageerror", (error) => errors.push(error.message));

            await page.goto(
              `${rig.origin}/__huddle-header-refreshing?lang=ko-KR&scheme=${scheme}&refreshing=0`
            );
            const start = page.getByTestId("huddle-start");
            await start.waitFor({ state: "visible" });
            await page.addStyleTag({
              content: "*,*::before,*::after{transition-duration:0s!important;animation-duration:0s!important}",
            });
            await frames(page, 2);

            const tag = `[${rig.engine} ${scheme}]`;

            // 1) 양성 대조(refreshing=false): rest는 투명한 겹, hover는 --surface-hover 겹, active는 축소.
            const settledRest = await probeButton(page);
            expect(settledRest.bg, `${tag} settled rest bg`).toMatch(/^linear-gradient\((rgba\(0, 0, 0, 0\)), \1\)$/); // design-preflight-allow: 계산된 겹이 투명한지 재는 단정(색 정의가 아니다)

            await start.hover();
            await frames(page, 2);
            const settledHover = await probeButton(page);
            expect(settledHover.bg, `${tag} settled hover bg paints`).not.toBe(settledRest.bg);

            const box = await start.boundingBox();
            expect(box).not.toBeNull();
            await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
            await page.mouse.down();
            await frames(page, 2);
            const settledActive = await probeButton(page);
            expect(settledActive.transform, `${tag} settled active scales`).not.toBe("none");
            await page.mouse.up();
            await page.mouse.move(4, 4);
            await frames(page, 2);
            expect(await page.getByTestId("start-clicks").textContent(), `${tag} settled click`).toBe("1");

            // 2) 다시 읽는 중(refreshing=true)으로 전환: 자리·크기·옆 ⋮ x좌표 0px 이동.
            await page.getByTestId("toggle-refreshing").click();
            await frames(page, 2);
            const refreshingRest = await probeButton(page);
            expect(refreshingRest.width, `${tag} width unchanged`).toBe(settledRest.width);
            expect(refreshingRest.height, `${tag} height unchanged`).toBe(settledRest.height);
            expect(refreshingRest.x, `${tag} x unchanged`).toBe(settledRest.x);
            expect(refreshingRest.menuX, `${tag} menu x unchanged`).toBe(settledRest.menuX);
            expect(await start.getAttribute("aria-disabled"), `${tag} aria-disabled`).toBe("true");
            expect(await start.getAttribute("aria-busy"), `${tag} aria-busy`).toBe("true");
            expect(await start.getAttribute("aria-label"), `${tag} aria-label`).toBe(
              "허들 다시 확인 중"
            );

            if (captureDir && rig.engine === "chromium") {
              await page.screenshot({ path: join(captureDir, `hdr-refreshing-${scheme}-rest.png`) });
            }

            // 3) refreshing=true 가리킴: 배경이 투명 그대로이고(hover 채움 없음), 지연 뒤 툴팁이 까닭을 말한다.
            await start.hover();
            await frames(page, 2);
            const refreshingHover = await probeButton(page);
            expect(refreshingHover.bg, `${tag} refreshing hover stays transparent`).toBe(
              refreshingRest.bg
            );
            expect(refreshingHover.cursor, `${tag} refreshing cursor default`).toBe("default");

            await page.waitForTimeout(TOOLTIP_DELAY_MS + 120);
            const tooltip = page.getByTestId("tooltip");
            await tooltip.waitFor({ state: "visible" });
            expect(await tooltip.textContent(), `${tag} tooltip reason`).toBe(
              "허들 다시 확인 중"
            );
            expect(await tooltip.getAttribute("data-side"), `${tag} tooltip side`).toBe("bottom");

            if (captureDir && rig.engine === "chromium") {
              await page.screenshot({
                path: join(captureDir, `hdr-refreshing-${scheme}-hover-tooltip.png`),
              });
            }

            // 4) refreshing=true 눌림: 배경 채움 없음 · transform none · 클릭 0회 증가.
            await page.mouse.down();
            await frames(page, 2);
            const refreshingActive = await probeButton(page);
            expect(refreshingActive.bg, `${tag} refreshing active stays transparent`).toBe(
              refreshingRest.bg
            );
            expect(refreshingActive.transform, `${tag} refreshing active no scale`).toBe("none");
            await page.mouse.up();
            await frames(page, 2);
            expect(
              await page.getByTestId("start-clicks").textContent(),
              `${tag} click blocked while refreshing`
            ).toBe("1");

            expect(errors, `${tag} pageerror`).toEqual([]);
          } finally {
            await context.close();
          }
        }
      }
    },
    180_000
  );
});
