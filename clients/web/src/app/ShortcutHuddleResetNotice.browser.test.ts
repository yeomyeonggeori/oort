import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import {
  SHORTCUT_HUDDLE_RESET_NOTICE_KEY,
  SHORTCUT_STORAGE_KEY,
} from "@/app/shortcutBindings";

// =============================================================================
// #6545 Acceptance 2 · 4 — 실제 브라우저(WebKit · Chromium) 두 페이지 동기화 및 영어 화면 한글 0.
//
// 단위 시험(jsdom)은 `window.dispatchEvent(new StorageEvent(...))`로 두 창 이벤트를 흉내 낸다.
// 이 시험은 같은 `BrowserContext`에 실제 페이지 둘(`pageA` · `pageB`)을 열고,
// 한 페이지에서 복귀 안내의 「닫기」를 클릭했을 때 브라우저가 네이티브 `storage` 이벤트로
// 다른 페이지의 안내를 새로고침 없이 걷어 내는지 잠근다.
// 또한 영어 화면(`en-US`)에서 복귀 안내와 설정 › 단축키 행 이름에 한글이 0자임을 잠근다.
// =============================================================================

type Rig = { engine: EngineName; browser: Browser; origin: string };
const rigs: Rig[] = [];
let server: ViteDevServer | null = null;
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-shortcut-reset-notice-vite-"));
  server = await createServer({
    cacheDir,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: "shortcut-reset-notice-fixture",
        configureServer(vite) {
          vite.middlewares.use("/__blank", (_req, res) => {
            res.setHeader("Content-Type", "text/html");
            res.end("<!doctype html><html><body></body></html>");
          });
          vite.middlewares.use("/__shortcut-reset-notice", async (_req, res) => {
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                "/__shortcut-reset-notice",
                `<!doctype html><html lang="ko"><head><style>html,body{margin:0;height:100%}</style></head><body class="bg-surface text-ink"><div id="root"></div><script type="module">import {mountShortcutResetNoticeHarness} from '/measure/shortcutResetNotice.harness.tsx';mountShortcutResetNoticeHarness();</script></body></html>`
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

describe("단축키 복귀 안내 두 창 실제 브라우저 동기화 및 영어 화면 (#6545)", () => {
  it.skipIf(ENGINES.length === 0)(
    "두 페이지에서 같은 안내가 뜬 뒤 한 페이지에서 닫으면 네이티브 storage 이벤트로 다른 페이지의 안내도 즉시 걷힌다",
    async () => {
      for (const rig of rigs) {
        const context = await rig.browser.newContext({
          viewport: { width: 1024, height: 760 },
          colorScheme: "light",
          locale: "ko-KR",
          reducedMotion: "reduce",
        });
        const errors: string[] = [];
        try {
          const pageA = await context.newPage();
          const pageB = await context.newPage();
          pageA.on("pageerror", (error) => errors.push(`A:${error.message}`));
          pageB.on("pageerror", (error) => errors.push(`B:${error.message}`));

          // 같은 출처의 실제 localStorage에 허들 예약 키와 겹치는 저장 조합을 미리 심는다.
          await pageA.goto(`${rig.origin}/__blank`);
          await pageA.evaluate(
            ({ storageKey }) => {
              localStorage.clear();
              localStorage.setItem(
                storageKey,
                JSON.stringify({
                  version: 1,
                  bindings: {
                    "open-inbox": { code: "KeyH", shift: true, alt: false },
                    "open-settings": { code: "Space", shift: true, alt: false },
                  },
                })
              );
            },
            { storageKey: SHORTCUT_STORAGE_KEY }
          );

          const url = `${rig.origin}/__shortcut-reset-notice?lang=ko-KR`;
          await pageA.goto(url);
          await pageB.goto(url);

          const bannerA = pageA.getByTestId("huddle-shortcut-reset-notice");
          const bannerB = pageB.getByTestId("huddle-shortcut-reset-notice");
          await bannerA.waitFor({ state: "visible" });
          await bannerB.waitFor({ state: "visible" });

          const tag = `[${rig.engine}]`;
          const textA = (await bannerA.textContent()) ?? "";
          const textB = (await bannerB.textContent()) ?? "";
          expect(textA, `${tag} pageA notice`).toContain("인박스 열기");
          expect(textA, `${tag} pageA notice`).toContain("설정 열기");
          expect(textB, `${tag} pageB notice`).toContain("인박스 열기");
          expect(textB, `${tag} pageB notice`).toContain("설정 열기");

          // 음성 대조: 무관한 키를 pageA에서 써도 pageB의 안내는 걷히지 않는다.
          await pageA.evaluate(() => {
            localStorage.setItem("oort.unrelated.syncCheck", "1");
          });
          await frames(pageB, 3);
          expect(await bannerB.count(), `${tag} unrelated key must not dismiss pageB`).toBe(1);

          // 양성 대조: pageA에서 닫기 단추를 클릭하면 pageA와 pageB 둘 다 안내가 걷힌다(합성 StorageEvent 없음).
          await bannerA.locator("button").click();
          await bannerA.waitFor({ state: "detached" });
          await bannerB.waitFor({ state: "detached", timeout: 5_000 });

          const storedNotice = await pageB.evaluate(
            (key) => localStorage.getItem(key),
            SHORTCUT_HUDDLE_RESET_NOTICE_KEY
          );
          expect(storedNotice, `${tag} notice key removed`).toBeNull();

          // 세 번째 페이지를 새로 열어도 닫힌 안내가 다시 뜨지 않는다.
          const pageC = await context.newPage();
          pageC.on("pageerror", (error) => errors.push(`C:${error.message}`));
          await pageC.goto(url);
          await pageC.getByTestId("shortcuts-page").waitFor({ state: "visible" });
          expect(
            await pageC.getByTestId("huddle-shortcut-reset-notice").count(),
            `${tag} pageC stays dismissed`
          ).toBe(0);

          expect(errors, `${tag} pageerror`).toEqual([]);
        } finally {
          await context.close();
        }
      }
    },
    180_000
  );

  it.skipIf(ENGINES.length === 0)(
    "영어 화면(en-US)에서는 단축키 복귀 안내와 목록 행 이름이 영어로 서고 한글이 0자다",
    async () => {
      const captureDir = process.env.HUDDLE_CAPTURE_DIR;
      if (captureDir) mkdirSync(captureDir, { recursive: true });

      for (const rig of rigs) {
        const context = await rig.browser.newContext({
          viewport: { width: 1024, height: 760 },
          colorScheme: "light",
          locale: "en-US",
          reducedMotion: "reduce",
        });
        const errors: string[] = [];
        try {
          const page = await context.newPage();
          page.on("pageerror", (error) => errors.push(error.message));

          await page.goto(`${rig.origin}/__blank`);
          await page.evaluate(
            ({ storageKey }) => {
              localStorage.clear();
              localStorage.setItem(
                storageKey,
                JSON.stringify({
                  version: 1,
                  bindings: {
                    "open-inbox": { code: "KeyH", shift: true, alt: false },
                    "open-settings": { code: "Space", shift: true, alt: false },
                  },
                })
              );
            },
            { storageKey: SHORTCUT_STORAGE_KEY }
          );

          await page.goto(`${rig.origin}/__shortcut-reset-notice?lang=en-US&scheme=light`);
          const banner = page.getByTestId("huddle-shortcut-reset-notice");
          await banner.waitFor({ state: "visible" });

          const tag = `[${rig.engine} en-US]`;
          const noticeText = (await banner.textContent()) ?? "";
          expect(noticeText, `${tag} notice`).toContain("Open inbox");
          expect(noticeText, `${tag} notice`).toContain("Open settings");
          expect(noticeText, `${tag} notice`).toContain(
            "were reset to their defaults because they overlapped a huddle shortcut."
          );
          expect(noticeText, `${tag} no Hangul in notice`).not.toMatch(/[가-힣]/);

          const inboxRowLabel =
            (await page
              .locator('[data-shortcut-row="open-inbox"] .settings-row .text-body')
              .textContent()) ?? "";
          expect(inboxRowLabel, `${tag} open-inbox row`).toBe("Open inbox");
          expect(inboxRowLabel, `${tag} no Hangul in row`).not.toMatch(/[가-힣]/);

          const pageText = (await page.getByTestId("shortcuts-page").textContent()) ?? "";
          expect(pageText, `${tag} no Hangul in entire shortcuts page`).not.toMatch(/[가-힣]/);

          if (captureDir && rig.engine === "chromium") {
            await frames(page, 2);
            await page.screenshot({ path: join(captureDir, "shortcuts-reset-en-light.png") });
          }

          expect(errors, `${tag} pageerror`).toEqual([]);
        } finally {
          await context.close();
        }
      }
    },
    180_000
  );

  it.skipIf(ENGINES.length === 0)(
    "프랑스어 · 스페인어 화면에서 폭 480 포함 설정 › 단축키의 가장 긴 행이 잘리지 않고 한글이 0자다 (#6608)",
    async () => {
      const captureDir = process.env.HUDDLE_CAPTURE_DIR;
      if (captureDir) mkdirSync(captureDir, { recursive: true });

      for (const rig of rigs) {
        for (const lang of ["fr-FR", "es-419"] as const) {
          for (const width of [480, 1024] as const) {
            const context = await rig.browser.newContext({
              viewport: { width, height: 800 },
              colorScheme: "light",
              locale: lang,
              reducedMotion: "reduce",
            });
            const errors: string[] = [];
            try {
              const page = await context.newPage();
              page.on("pageerror", (error) => errors.push(error.message));

              await page.goto(`${rig.origin}/__shortcut-reset-notice?lang=${lang}&scheme=light`);
              await page.getByTestId("shortcuts-page").waitFor({ state: "visible" });
              await frames(page, 2);

              const tag = `[${rig.engine} ${lang} w=${width}]`;
              const pageText = (await page.getByTestId("shortcuts-page").textContent()) ?? "";
              expect(pageText, `${tag} no Hangul`).not.toMatch(/[가-힣]/);

              const metrics = await page.getByTestId("shortcuts-page").evaluate((root) => {
                const clipped = [...root.querySelectorAll("p, h2, h3, button, kbd, .text-body, .text-meta")]
                  .filter(
                    (el) =>
                      !el.classList.contains("sr-only") &&
                      el.getClientRects().length > 0 &&
                      el.scrollWidth > el.clientWidth + 1 &&
                      getComputedStyle(el).overflowX !== "visible"
                  )
                  .map((el) => el.textContent?.trim().slice(0, 40) ?? "");
                const rowRects = [...root.querySelectorAll("[data-shortcut-row], [data-testid='terminal-shortcut-row']")]
                  .map((el) => el.getBoundingClientRect());
                const offscreen = rowRects.filter(
                  (b) => b.right > window.innerWidth + 1 || b.left < -1
                ).length;
                return {
                  clipped,
                  offscreen,
                  docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                };
              });

              expect(metrics.clipped, `${tag} clipped`).toEqual([]);
              expect(metrics.offscreen, `${tag} offscreen`).toBe(0);
              expect(metrics.docOverflowX, `${tag} docOverflowX`).toBeLessThanOrEqual(1);

              if (captureDir && rig.engine === "chromium" && width === 480) {
                await page.screenshot({
                  path: join(captureDir, `shortcuts-${lang}-w480.png`),
                  fullPage: true,
                });
              }
              expect(errors, `${tag} pageerror`).toEqual([]);
            } finally {
              await context.close();
            }
          }
        }
      }
    },
    180_000
  );
});
