import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 단축키 창의 모양 · 가리킴 · 조합 중 Esc · Esc 뒤 초점 복원 (#6081, #6127)
//
// 한 번 쓰고 내려간 `capture-6081.mjs`가 재던 계약(창 폭 640 · 두 열/한 열 · 선 0 · 가로 넘침 0 ·
// 글자 200% 잘림 0 · 가리킨 줄만 바탕 · Esc 뒤 초점이 연 자리로)을 상시 브라우저 시험으로 옮긴다.
// 야간 실제 엔진 러너(`scripts/run-web-engine-nightly.mjs`)가 `src/**/*.browser.test.ts`를 자동으로
// 찾아 돌린다. 브라우저가 없는 PR CI 환경에서는 `ENGINES.length === 0`으로 건너뛴다.
// =============================================================================

type Rig = { engine: EngineName; browser: Browser; origin: string };
const rigs: Rig[] = [];
let server: ViteDevServer | null = null;
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-shortcut-help-vite-"));
  server = await createServer({
    cacheDir,
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: "shortcut-help-fixture",
        configureServer(vite) {
          vite.middlewares.use("/__shortcut-help", async (_req, res) => {
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                "/__shortcut-help",
                `<!doctype html><html lang="ko"><head><style>html,body{margin:0;height:100%}</style></head><body class="bg-surface text-ink"><div id="root"></div><script type="module">import {mountShortcutHelpHarness} from '/measure/shortcutHelp.harness.tsx';mountShortcutHelpHarness();</script></body></html>`
              )
            );
          });
        },
      },
    ],
  });
  await server.listen();
  console.info(`shortcut help: real engines = ${ENGINES.join(", ")}`);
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

interface DialogGeometry {
  width: number;
  columns: number;
  rows: number;
  lines: string[];
  clipped: string[];
  offscreen: number;
  dialogOverflowX: number;
  docOverflowX: number;
  focus: string | null;
}

async function openPage(
  rig: Rig,
  options: { width: number; height: number; scheme: "light" | "dark"; text?: string; lang?: string }
): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const lang = options.lang ?? "ko-KR";
  const context = await rig.browser.newContext({
    viewport: { width: options.width, height: options.height },
    colorScheme: options.scheme,
    locale: lang,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${rig.origin}/__shortcut-help?lang=${lang}`);
  await page.locator('[data-testid="shortcut-help-trigger"]').waitFor();
  const rootFont = options.text ? `html{font-size:${options.text} !important}` : "";
  await page.addStyleTag({
    content: `${rootFont} *,*::before,*::after{animation:none!important;transition:none!important}`,
  });
  await frames(page, 2);
  return { page, errors, close: () => context.close() };
}

async function settleFocus(page: Page, testId: string): Promise<void> {
  await page
    .waitForFunction(
      (id) => document.activeElement?.getAttribute("data-testid") === id,
      testId,
      { timeout: 2000 }
    )
    .catch(() => undefined);
}

async function measureDialog(page: Page): Promise<DialogGeometry> {
  return page.getByTestId("shortcut-help-dialog").evaluate((dlg) => {
    const box = dlg.getBoundingClientRect();
    const rows = [...dlg.querySelectorAll("[data-shortcut-id]")].filter(
      (el) => el.getClientRects().length > 0
    );
    const xs = [...new Set(rows.map((el) => Math.round(el.getBoundingClientRect().left)))];
    const lines = [...dlg.querySelectorAll("*")]
      .filter((el) => {
        if (el.tagName === "INPUT") return false;
        const cs = getComputedStyle(el);
        const top = parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none";
        const bottom = parseFloat(cs.borderBottomWidth) > 0 && cs.borderBottomStyle !== "none";
        return (top || bottom) && el.getClientRects().length > 0;
      })
      .map(
        (el) =>
          el.getAttribute("data-testid") ||
          el.getAttribute("data-shortcut-id") ||
          el.tagName.toLowerCase()
      );
    const clipped = [...dlg.querySelectorAll("dt, dd, h2, h3, span, p, kbd, button, label")]
      .filter(
        (el) =>
          !el.classList.contains("sr-only") &&
          el.getClientRects().length > 0 &&
          el.scrollWidth > el.clientWidth + 1 &&
          getComputedStyle(el).overflowX !== "visible"
      )
      .map((el) => el.textContent?.trim().slice(0, 30) ?? "");
    const offscreen = rows.filter((el) => {
      const b = el.getBoundingClientRect();
      return b.right > box.right + 0.5 || b.left < box.left - 0.5;
    }).length;
    return {
      width: Math.round(box.width * 100) / 100,
      columns: xs.length,
      rows: rows.length,
      lines,
      clipped,
      offscreen,
      dialogOverflowX: dlg.scrollWidth - dlg.clientWidth,
      docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      focus:
        document.activeElement?.getAttribute("data-testid") ??
        document.activeElement?.tagName ??
        null,
    };
  });
}

describe("단축키 창 모양 · Esc 초점 · 조합 중 Esc (#6081, #6127)", () => {
  it.skipIf(ENGINES.length === 0)(
    "폭 1280·720은 창 폭 640·두 열, 390·글자 200%는 한 열이며, 선·가로 넘침·200% 잘림이 0이다",
    async () => {
      const cases = [
        { label: "1280", width: 1280, height: 820, expectWidth640: true, expectColumns: 2 },
        { label: "720", width: 720, height: 720, expectWidth640: true, expectColumns: 2 },
        { label: "390", width: 390, height: 800, expectWidth640: false, expectColumns: 1 },
        {
          label: "text200",
          width: 1280,
          height: 820,
          text: "200%",
          expectWidth640: true,
          expectColumns: 1,
        },
      ] as const;

      for (const rig of rigs) {
        for (const scheme of ["light", "dark"] as const) {
          for (const item of cases) {
            const { page, errors, close } = await openPage(rig, {
              width: item.width,
              height: item.height,
              scheme,
              ...("text" in item ? { text: item.text } : {}),
            });
            try {
              await page.getByTestId("shortcut-help-trigger").click();
              await page.getByTestId("shortcut-help-dialog").waitFor();
              await frames(page, 2);
              const g = await measureDialog(page);
              const tag = `[${rig.engine} ${scheme} ${item.label}]`;

              if (item.expectWidth640) {
                expect(Math.abs(g.width - 640), `${tag} width=${g.width}`).toBeLessThan(1);
              }
              expect(g.columns, `${tag} columns`).toBe(item.expectColumns);
              expect(g.dialogOverflowX, `${tag} dialogOverflowX`).toBeLessThanOrEqual(0);
              expect(g.docOverflowX, `${tag} docOverflowX`).toBeLessThanOrEqual(0);
              expect(g.offscreen, `${tag} offscreen`).toBe(0);
              expect(g.lines, `${tag} separator lines`).toEqual([]);
              if ("text" in item) {
                expect(g.clipped, `${tag} clipped at 200%`).toEqual([]);
              }
              expect(errors, `${tag} pageerror`).toEqual([]);
            } finally {
              await close();
            }
          }
        }
      }
    },
    180_000
  );

  it.skipIf(ENGINES.length === 0)(
    "가리킨 줄만 바탕이 바뀌고, 조합 중 Esc는 창을 닫지 않으며, Esc 뒤 초점이 연 자리로 돌아간다",
    async () => {
      for (const rig of rigs) {
        const { page, errors, close } = await openPage(rig, {
          width: 1280,
          height: 820,
          scheme: "light",
        });
        try {
          const tag = `[${rig.engine}]`;

          // 1. 단추로 열면 찾기 칸에 초점이 서고, 가리킨 줄 하나만 바탕이 바뀐다.
          await page.getByTestId("shortcut-help-trigger").click();
          await page.getByTestId("shortcut-help-dialog").waitFor();
          await frames(page, 2);
          const opened = await measureDialog(page);
          expect(opened.focus, `${tag} initial focus`).toBe("shortcut-help-search");

          const rows = page.locator('[data-testid="shortcut-help-dialog"] [data-shortcut-id]');
          const beforeBg = await rows.evaluateAll((els) =>
            els.map((el) => getComputedStyle(el).backgroundColor)
          );
          await rows.nth(1).hover();
          await frames(page, 2);
          const afterBg = await rows.evaluateAll((els) =>
            els.map((el) => getComputedStyle(el).backgroundColor)
          );
          const changed = afterBg
            .map((bg, index) => (bg !== beforeBg[index] ? index : -1))
            .filter((index) => index >= 0);
          expect(changed, `${tag} hover row background`).toEqual([1]);
          await page.mouse.move(2, 2);

          // 2. 찾기 결과 수와 0건 문장이 role="status" 라이브 리전에 실린다.
          const status = page.getByTestId("shortcut-help-status");
          expect(await status.getAttribute("role"), `${tag} status role`).toBe("status");
          expect(await status.textContent(), `${tag} initial status`).toBe("");

          await page.getByTestId("shortcut-help-search").fill("설정");
          expect(await status.textContent(), `${tag} filtered status`).toBe("단축키 1개");

          await page.getByTestId("shortcut-help-search").fill("없는낱말");
          expect(await page.getByTestId("shortcut-help-empty").textContent(), `${tag} empty`).toBe(
            "맞는 단축키가 없어요"
          );
          expect(await status.textContent(), `${tag} empty status`).toBe("맞는 단축키가 없어요");
          await page.getByTestId("shortcut-help-search").fill("");

          // 3. 찾기 칸에서 한글 조합 중 Esc는 창을 닫지 않는다(Chromium · WebKit 순서 모두).
          await page.getByTestId("shortcut-help-search").evaluate((el) => {
            el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
            el.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "Escape",
                isComposing: true,
                bubbles: true,
                cancelable: true,
              })
            );
          });
          await frames(page, 2);
          expect(
            await page.getByTestId("shortcut-help-dialog").count(),
            `${tag} stays open on composing Escape (Chromium order)`
          ).toBe(1);

          await page.getByTestId("shortcut-help-search").evaluate((el) => {
            el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "탐" }));
            el.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
          });

          await page.getByTestId("shortcut-help-search").evaluate((el) => {
            el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
            el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "탐" }));
            el.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "Escape",
                isComposing: false,
                bubbles: true,
                cancelable: true,
              })
            );
          });
          await frames(page, 2);
          expect(
            await page.getByTestId("shortcut-help-dialog").count(),
            `${tag} stays open on post-compositionend Escape (WebKit order)`
          ).toBe(1);

          await page.getByTestId("shortcut-help-search").evaluate((el) => {
            el.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
          });

          if (rig.engine === "chromium") {
            const cdp = await page.context().newCDPSession(page);
            await cdp.send("Input.imeSetComposition", {
              text: "탐",
              selectionStart: 1,
              selectionEnd: 1,
            });
            await page.keyboard.press("Escape"); // raw-escape: 조합 중 Esc가 창을 닫지 않는지 보는 자리
            await frames(page, 2);
            expect(
              await page.getByTestId("shortcut-help-dialog").count(),
              `${tag} stays open on CDP IME composition Escape`
            ).toBe(1);
            await cdp.send("Input.imeSetComposition", {
              text: "",
              selectionStart: 0,
              selectionEnd: 0,
            });
            await cdp.detach();
          }

          // 4. 조합이 끝난 뒤 Esc는 창을 닫고 연 단추로 초점을 돌려준다.
          await pressEscapeWhenReady(page);
          await page.getByTestId("shortcut-help-dialog").waitFor({ state: "detached" });
          // Radix는 창이 내려간 뒤 한 틱 늦게 닫힘 자동 초점(onCloseAutoFocus)을 부른다. 「창이 없다」와 「초점이 돌아왔다」는
          // 같은 순간이 아니므로, 초점이 돌아올 때까지 기다리되 끝내 안 오면 그 자리의 값으로 실패한다.
          await settleFocus(page, "shortcut-help-trigger");
          const focusAfterTrigger = await page.evaluate(() =>
            document.activeElement?.getAttribute("data-testid")
          );
          expect(focusAfterTrigger, `${tag} focus returns to trigger`).toBe(
            "shortcut-help-trigger"
          );

          // 5. 다른 단추에 초점이 있을 때 「?」로 열고 Esc로 닫아도 그 자리로 초점이 돌아간다.
          await page.getByTestId("shortcut-help-other-opener").focus();
          await page.keyboard.press("Shift+Slash");
          await page.getByTestId("shortcut-help-dialog").waitFor();
          await frames(page, 2);
          await pressEscapeWhenReady(page);
          await page.getByTestId("shortcut-help-dialog").waitFor({ state: "detached" });
          await settleFocus(page, "shortcut-help-other-opener");
          const focusAfterKey = await page.evaluate(() =>
            document.activeElement?.getAttribute("data-testid")
          );
          expect(focusAfterKey, `${tag} focus returns to ? opener`).toBe(
            "shortcut-help-other-opener"
          );

          expect(errors, `${tag} pageerror`).toEqual([]);
        } finally {
          await close();
        }
      }
    },
    180_000
  );

  it.skipIf(ENGINES.length === 0)(
    "프랑스어 · 스페인어 화면에서 폭 480 포함 단축키 도움말의 가장 긴 행이 잘리지 않고 한글이 0자다 (#6608)",
    async () => {
      for (const rig of rigs) {
        for (const lang of ["fr-FR", "es-419"] as const) {
          for (const width of [480, 1024] as const) {
            const { page, errors, close } = await openPage(rig, {
              width,
              height: 800,
              scheme: "light",
              lang,
            });
            try {
              const tag = `[${rig.engine} ${lang} w=${width}]`;
              await page.getByTestId("shortcut-help-trigger").click();
              await page.getByTestId("shortcut-help-dialog").waitFor({ state: "visible" });
              await frames(page, 2);

              const geom = await measureDialog(page);
              expect(geom.clipped, `${tag} clipped`).toEqual([]);
              expect(geom.offscreen, `${tag} offscreen`).toBe(0);
              expect(geom.dialogOverflowX, `${tag} dialogOverflowX`).toBeLessThanOrEqual(1);
              expect(geom.docOverflowX, `${tag} docOverflowX`).toBeLessThanOrEqual(1);

              const dialogText = (await page.getByTestId("shortcut-help-dialog").textContent()) ?? "";
              expect(dialogText, `${tag} no Hangul`).not.toMatch(/[가-힣]/);
              expect(errors, `${tag} pageerror`).toEqual([]);
            } finally {
              await close();
            }
          }
        }
      }
    },
    180_000
  );
});
