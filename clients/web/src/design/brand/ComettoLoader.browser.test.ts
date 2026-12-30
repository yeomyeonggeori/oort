import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Browser, BrowserContextOptions, Page } from "playwright";
import { afterAll, describe, expect, it, vi } from "vitest";
import { COMETTO_LAP_MS, COMETTO_LINES } from "@momo/core/features/cometto/motion";
import { WAIT_LEAVE_MS, WAIT_PLAY_MS, WAIT_SHOW_MS } from "@momo/core/features/waiting/ladder";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { InlineBanner } from "@/features/common/States";
import { ComettoMini } from "./ComettoMini";

// =============================================================================
// 기다리는 코메토를 진짜 브라우저에서 돌려 잰다 (#8097). jsdom 은 애니메이션도 레이아웃도 없어 이 가운데 아무것도 재지 못한다.
//
//   칸이 제 차례와 시간대로 넘어가는가 · 0.3초까지 그림을 받으러 가지도 않는가 · 준비되면 0.3초 안에 사라지고 그동안 누르는 것을 막지 않는가 ·
//   움직임 줄이기에서 옮겨 다니는 것이 없는가 · 다른 탭에서 모두 멈추는가 · 띠의 줄 높이를 키우지 않는가
//
// 움직임은 시계를 기다리지 않고 애니메이션의 시각을 직접 세워 읽는다.
// =============================================================================

// 첫 시험이 묶음을 짓고 브라우저를 켠다. 바쁜 기계에서는 그것만 몇 초다.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "../..");
const CORE_SRC = join(SRC, "../../../packages/momo-core/src");

const HARNESS = `
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { RestoringScreen } from "@/app/RestoringScreen";
import { WaitLayer } from "@/app/WaitLayer";

// 앱을 붙이는 데 오래 걸리는 기계: React 는 5ms 를 넘기면 뒤따르는 효과를 다음 일로 미룬다.
const slowly = (node) => {
  const until = performance.now() + (node ? 30 : 0);
  while (performance.now() < until);
};
function App() {
  const [ready, setReady] = useState(false);
  const [taps, setTaps] = useState(0);
  window.finish = () => setReady(true);
  // 쪽 안에서 끝낸다: 앱이 붙은 때부터 세므로, 바깥에서 부르는 사이에 기계가 늦어도 언제나 먼저 끝난다.
  useEffect(() => {
    if (location.hash !== "#soon") return;
    const soon = setTimeout(() => setReady(true), ${WAIT_SHOW_MS - 100});
    return () => clearTimeout(soon);
  }, []);
  return (
    <>
      {ready ? <button id="app" ref={slowly} className="fixed inset-0" onClick={() => setTaps(taps + 1)}>{taps}</button> : <RestoringScreen />}
      <WaitLayer />
    </>
  );
}
void koreanLocale().then((locale) => {
  window.began = performance.now();
  createRoot(document.getElementById("root")).render(<LocaleProvider locale={locale}><App /></LocaleProvider>);
});
`;

const CLASSES = ["size-6", "size-control-lg", "size-loader-hero", "-my-loader-bleed", "fixed", "inset-0", "absolute", "relative", "grid"]
  .concat(["place-content-center", "place-items-center", "pointer-events-none", "layer-content-float", "sr-only", "p-6", "mt-1"])
  .concat(["text-heading", "text-label", "font-semibold", "text-ink", "text-ink-muted", "w-pane-lg", "w-pane-sm"]);

let page_: Promise<{ html: string; css: string }> | null = null;
const built = () =>
  (page_ ??= (async () => {
    const esbuild = await import("esbuild");
    const [css, js] = await Promise.all([
      compileTokensCss(CLASSES),
      esbuild.build({
        stdin: { contents: HARNESS, resolveDir: HERE, loader: "tsx" },
        bundle: true,
        format: "iife",
        write: false,
        jsx: "automatic",
        alias: { "@": SRC, "@momo/core": CORE_SRC },
        define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
        plugins: [
          {
            name: "pictures",
            setup(build) {
              // 그림은 따로 받는 것으로 둔다: 언제 받으러 가는지를 잰다.
              build.onResolve({ filter: /\.webp\?no-inline$/ }, ({ path }) => ({ path: path.replace(/^.*\//, "").split("?")[0]!, namespace: "picture" }));
              build.onLoad({ filter: /.*/, namespace: "picture" }, ({ path }) => ({ contents: `export default "/art/${path}"`, loader: "js" }));
            },
          },
        ],
      }),
    ]);
    return {
      css,
      html: `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>${css}\nbody{margin:0}</style></head><body><div id="root"></div><script>${js.outputFiles[0]!.text}</script></body></html>`,
    };
  })());

const browsers = new Map<EngineName, Promise<Browser>>();
const launch = (engine: EngineName) => {
  const known = browsers.get(engine);
  if (known) return known;
  const next = import("playwright").then((playwright) => playwright[engine].launch());
  browsers.set(engine, next);
  return next;
};
afterAll(async () => {
  for (const each of browsers.values()) await (await each).close();
});

async function open(engine: EngineName, options: BrowserContextOptions = {}, hash = ""): Promise<{ page: Page; asked: string[]; close: () => Promise<void> }> {
  const context = await (await launch(engine)).newContext({ viewport: { width: 900, height: 600 }, reducedMotion: "no-preference", ...options });
  const page = await context.newPage();
  const asked: string[] = [];
  const { html } = await built();
  await page.route("http://wait.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/art/")) return route.fulfill({ contentType: "text/html", body: html });
    asked.push(path.slice(5));
    return route.fulfill({
      contentType: "image/webp",
      body: readFileSync(join(SRC, "assets/brand/cometto/motion", path.slice(5))),
    });
  });
  await page.goto(`http://wait.test/${hash}`);
  return { page, asked, close: () => context.close() };
}

const LOADER = "[data-cometto-loader]";
const rolling = (page: Page) => page.waitForSelector(`${LOADER}[data-shown="true"] .cometto-sprite-pane[data-shown="true"] .cometto-sprite-sheet`);

describe.skipIf(ENGINES.length === 0)("기다리는 코메토", () => {
  describe.each(ENGINES)("%s", (engine) => {
    it("0.3초까지는 아무것도 없고 그림을 받으러 가지도 않는다. 그 안에 끝나면 끝까지 없다", async () => {
      const { page, asked, close } = await open(engine, {}, "#soon");
      try {
        await page.waitForSelector("#app", { state: "attached" });
        await page.waitForTimeout(WAIT_SHOW_MS + 400);
        expect(await page.locator("[data-testid=boot-wait]").count()).toBe(0);
        expect(asked).toEqual([]);
      } finally {
        await close();
      }
    });

    it("칸이 표의 차례와 시간대로 넘어가고, 별을 굴리지 않는 칸에서는 바닥이 멎는다", async () => {
      const { page, close } = await open(engine);
      try {
        await rolling(page);
        const read = (at: number) =>
          page.evaluate((ms) => {
            for (const each of document.getAnimations()) {
              each.pause();
              each.currentTime = ms;
            }
            const sheet = document.querySelector('.cometto-sprite-pane[data-shown="true"] .cometto-sprite-sheet')!;
            const box = sheet.parentElement!.getBoundingClientRect();
            const at = sheet.getBoundingClientRect();
            const dash = document.querySelectorAll(".cometto-dash")[2]!.getBoundingClientRect();
            return { frame: Math.round((box.x - at.x) / box.width) + 4 * Math.round((box.y - at.y) / box.height), dash: dash.x };
          }, at);
        let at = 0;
        const order: number[] = [];
        const dashes: number[] = [];
        for (const { ms } of COMETTO_LINES.roll) {
          const [early, late] = [await read(at + 4), await read(at + ms - 4)];
          expect(early.frame).toBe(late.frame);
          order.push(early.frame);
          dashes.push(Math.abs(late.dash - early.dash));
          at += ms;
        }
        expect(at).toBe(COMETTO_LAP_MS.roll);
        expect(order).toEqual(COMETTO_LINES.roll.map(({ frame }) => frame));
        expect(Math.max(...dashes.slice(6, 9))).toBeLessThan(0.5);
        expect(Math.min(...dashes.slice(0, 5))).toBeGreaterThan(5);
      } finally {
        await close();
      }
    });

    it("준비되면 앱이 곧바로 서고, 코메토는 그 위에서 0.3초 안에 사라지며 누르는 것을 막지 않는다", async () => {
      const { page, close } = await open(engine);
      try {
        await rolling(page);
        const { gone, still } = await page.evaluate(async () => {
          (window as never as { finish: () => void }).finish();
          const from = performance.now();
          const frame = () => new Promise((done) => requestAnimationFrame(done));
          while (!document.getElementById("app")) await frame();
          const still = document.querySelector<HTMLElement>("[data-testid=boot-wait]")?.dataset.act;
          while (document.querySelector("[data-testid=boot-wait]")) await frame();
          return { gone: performance.now() - from, still };
        });
        expect(still).toBe("leave");
        expect(gone).toBeLessThan(WAIT_LEAVE_MS + 300);
      } finally {
        await close();
      }
      const second = await open(engine);
      try {
        await rolling(second.page);
        // 앱이 붙은 그 일이 끝나는 자리에서(다음 일도 다음 프레임도 기다리지 않고) 묻는다: 물러남이 한 박자 늦으면 그동안 가운데의 누름을 코메토가 받는다(#8126).
        const { target, act } = await second.page.evaluate(async () => {
          const mounted = new Promise<void>((done) =>
            new MutationObserver((_, watch) => {
              if (!document.getElementById("app")) return;
              watch.disconnect();
              done();
            }).observe(document.getElementById("root")!, { childList: true, subtree: true })
          );
          (window as never as { finish: () => void }).finish();
          await mounted;
          for (let i = 0; i < 20; i += 1) await Promise.resolve();
          return {
            target: document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.id,
            act: document.querySelector<HTMLElement>("[data-testid=boot-wait]")?.dataset.act,
          };
        });
        expect(act).toBe("leave");
        expect(target).toBe("app");
      } finally {
        await second.close();
      }
    });

    it("느린 망에서 놀 차례가 먼저 와도, 먼저 온 굴리기 그림으로 연다", async () => {
      const { page, close } = await open(engine);
      let give = () => {};
      const given = new Promise<void>((done) => (give = done));
      try {
        await page.route("**/art/roll*.webp", async (route) => {
          await given;
          await route.fallback();
        });
        // 놀이의 첫 그림은 오지 않는다.
        await page.route("**/art/curious*.webp", () => undefined);
        await page.waitForSelector("[data-testid=boot-wait][data-act=play]", { timeout: WAIT_SHOW_MS + WAIT_PLAY_MS + 3_000 });
        give();
        await rolling(page);
      } finally {
        await close();
      }
    });

    it("움직임 줄이기에서는 멈춘 첫 칸이 옅어졌다 돌아올 뿐이다", async () => {
      const { page, close } = await open(engine, { reducedMotion: "reduce" });
      try {
        await rolling(page);
        await page.waitForTimeout(400);
        const all = await page.evaluate(() =>
          document.getAnimations().map((each) => {
            const effect = each.effect as KeyframeEffect;
            return { state: each.playState, props: effect.getKeyframes().flatMap((frame) => Object.keys(frame)) };
          })
        );
        const moving = all.filter(({ state }) => state === "running");
        expect(moving).toHaveLength(1);
        expect(all.flatMap(({ props }) => props)).not.toContain("transform");
      } finally {
        await close();
      }
    });

    it("다른 탭으로 가면 모두 멈추고, 돌아오면 그 자리에서 잇는다", async () => {
      const { page, close } = await open(engine);
      try {
        await rolling(page);
        const hide = (hidden: boolean) =>
          page.evaluate((to) => {
            Object.defineProperty(document, "hidden", { configurable: true, get: () => to });
            document.dispatchEvent(new Event("visibilitychange"));
            return document.getAnimations().filter((each) => (each.effect as KeyframeEffect).getComputedTiming().iterations === Infinity).map((each) => each.playState);
          }, hidden);
        const away = await hide(true);
        expect(away.length).toBeGreaterThanOrEqual(5);
        expect(new Set(away)).toEqual(new Set(["paused"]));
        expect(new Set(await hide(false))).toEqual(new Set(["running"]));
      } finally {
        await close();
      }
    });

    it("띠 안의 작은 얼굴은 문장 줄을 키우지 않고 첫 줄의 가운데에 선다", async () => {
      const { page, close } = await open(engine);
      try {
        const { css } = await built();
        const message = "실시간 연결을 아직 맺지 못했습니다. 새 메시지는 채널을 다시 열어야 도착합니다.";
        const banner = (id: string, pane: string, icon: boolean) =>
          renderToStaticMarkup(
            createElement(
              "div",
              { className: pane },
              createElement(InlineBanner, {
                tone: "neutral",
                message,
                messageId: `${id}-line`,
                testId: id,
                ...(icon && { icon: createElement(ComettoMini, { inline: true, still: true }) }),
              }),
            ),
          );
        const markup = banner("with", "w-pane-lg", true) + banner("without", "w-pane-lg", false) + banner("narrow", "w-pane-sm", true);
        const used = [...markup.matchAll(/class="([^"]*)"/g)].flatMap(([, value]) => (value ?? "").split(/\s+/));
        await page.setContent(`<style>${css}${await compileTokensCss([...CLASSES, ...used])}\nbody{margin:0}</style>${markup}`);
        const read = await page.evaluate(() =>
          ["with", "without", "narrow"].map((id) => {
            const box = document.querySelector(`[data-testid=${id}]`)!;
            const face = box.querySelector("[data-cometto-mini]")?.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(document.getElementById(`${id}-line`)!);
            const lines = [...range.getClientRects()];
            const first = lines[0]!;
            return {
              height: box.getBoundingClientRect().height,
              off: face ? Math.abs(face.y + face.height / 2 - (first.y + first.height / 2)) : 0,
              lines: new Set(lines.map(({ y }) => Math.round(y))).size,
            };
          })
        );
        const [withFace, without, narrow] = read;
        expect(withFace!.height).toBe(without!.height);
        expect(withFace!.off).toBeLessThanOrEqual(0.5);
        expect(narrow!.lines).toBeGreaterThan(1);
        expect(narrow!.off).toBeLessThanOrEqual(0.5);
      } finally {
        await close();
      }
    });
  });
});
