import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContextOptions, Page } from "playwright";
import { afterAll, describe, expect, it, vi } from "vitest";
import { COMETTO_LONG_AFTER_MS } from "@momo/core/features/cometto/doing";
import { COMETTO_LAP_MS, COMETTO_LINES, type ComettoMove } from "@momo/core/features/cometto/motion";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 일하는 코메토를 진짜 브라우저에서 돌려 잰다 (#8097).
//
//   칸의 차례와 시간대가 표와 같은가 · 한 화면에 움직임이 하나인가 · 끝나면 신남 한 번 뒤 원래 얼굴인가 · 실패하면 놀람인가 · 취소면 곧바로인가 ·
//   화면 밖과 다른 탭에서 멈추는가 · 움직임 줄이기에서 되풀이가 없는가 · 줄의 높이가 그대로인가 · 그림이 늦거나 오지 않아도 지금 하는 일에 맞는가
// =============================================================================

// 첫 시험이 묶음을 짓고 브라우저를 켠다. 바쁜 기계에서는 그것만 몇 초다.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "../..");
const CORE_SRC = join(SRC, "../../../packages/momo-core/src");

const HARNESS = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ComettoSpot } from "./ComettoSpot";
import { observeAgentProgress } from "./endedRuns";

const face = <i className="size-4" data-face="" />;
function App() {
  const [turns, setTurns] = useState({});
  window.turns = setTurns;
  window.end = (run_id, run_status) => observeAgentProgress({ type: "agent.status", v: 1, ts: 0, payload: { run_id, run_status, channel_id: "c", phase: run_status } });
  return (
    <>
      <div id="talk" className="flex h-6 items-center"><ComettoSpot place="talk" turn={turns.talk ?? null} face={face} /></div>
      <div id="list" className="flex items-center"><ComettoSpot place="list" turn={turns.list ?? null} face={face} /></div>
      <div id="between" />
      <div id="card"><ComettoSpot place="card" turn={turns.card ?? null} face={null} /></div>
    </>
  );
}
createRoot(document.getElementById("root")).render(<App />);
`;

let page_: Promise<string> | null = null;
const built = () =>
  (page_ ??= (async () => {
    const esbuild = await import("esbuild");
    const [css, js] = await Promise.all([
      compileTokensCss(["flex", "h-6", "items-center", "absolute", "inset-0", "size-4"]),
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
              build.onResolve({ filter: /\.webp\?no-inline$/ }, ({ path }) => ({ path: path.replace(/^.*\/motion\//, "").split("?")[0]!, namespace: "picture" }));
              build.onLoad({ filter: /.*/, namespace: "picture" }, ({ path }) => ({ contents: `export default "/art/${path}"`, loader: "js" }));
            },
          },
        ],
      }),
    ]);
    return `<!doctype html><html><head><meta charset="utf-8"><style>${css}\nbody{margin:60px}#between{height:3000px}</style></head><body><div id="root"></div><script>${js.outputFiles[0]!.text}</script></body></html>`;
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

async function open(engine: EngineName, options: BrowserContextOptions = {}): Promise<{ page: Page; asked: string[]; close: () => Promise<void> }> {
  const context = await (await launch(engine)).newContext({ viewport: { width: 600, height: 400 }, reducedMotion: "no-preference", ...options });
  const page = await context.newPage();
  const asked: string[] = [];
  const html = await built();
  await page.route("http://work.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/art/")) return route.fulfill({ contentType: "text/html", body: html });
    asked.push(path.slice(5));
    return route.fulfill({ contentType: "image/webp", body: readFileSync(join(SRC, "assets/brand/cometto/motion", path.slice(5))) });
  });
  await page.goto("http://work.test/");
  await page.waitForFunction("window.turns !== undefined");
  return { page, asked, close: () => context.close() };
}

const FACTS = { phase: "running", leaseState: "live", queuedAtMs: 0 };
const TALK = { state: "working", runId: "run" };
const HANDED = { state: "working", runId: "run", server: FACTS };
/** 차례를 기다린다: 쉬기로 선다. */
const QUEUED = { state: "queued", runId: "run" };
const turns = (page: Page, next: object) => page.evaluate((to) => (window as never as { turns: (to: object) => void }).turns(to), next);
const end = (page: Page, status: string) => page.evaluate((to) => (window as never as { end: (id: string, to: string) => void }).end("run", to), status);
const shown = (place: string, move: ComettoMove) => `#${place} .cometto-sprite-pane[data-move="${move}"][data-shown="true"] .cometto-sprite-sheet`;
const playing = (page: Page, place: string, move: ComettoMove) => page.waitForSelector(shown(place, move), { timeout: 8_000 });
/** 지금 도는 것의 수(자리마다). */
const running = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      ["talk", "list", "card"].map((id) => [
        id,
        document.getAnimations().filter((each) => {
          const target = (each.effect as KeyframeEffect).target;
          return each.playState === "running" && target !== null && document.getElementById(id)!.contains(target);
        }).length,
      ])
    )
  );

describe.skipIf(ENGINES.length === 0)("일하는 코메토", () => {
  describe.each(ENGINES)("%s", (engine) => {
    it.each(["tap", "roll"] as const)("%s의 칸이 표의 차례와 시간대로 넘어간다", async (move) => {
      const { page, asked, close } = await open(engine);
      try {
        await turns(page, { talk: move === "tap" ? TALK : HANDED });
        await playing(page, "talk", move);
        const read = (at: number) =>
          page.evaluate(
            ({ ms, selector }) => {
              const sheet = document.querySelector(selector)!;
              for (const each of document.getAnimations()) {
                each.pause();
                if ((each.effect as KeyframeEffect).target === sheet) each.currentTime = ms;
              }
              const box = sheet.parentElement!.getBoundingClientRect();
              const now = sheet.getBoundingClientRect();
              return Math.round((box.x - now.x) / box.width) + 4 * Math.round((box.y - now.y) / box.height);
            },
            { ms: at, selector: shown("talk", move) }
          );
        const seen: number[] = [];
        let at = 0;
        for (const { ms } of COMETTO_LINES[move]) {
          const early = await read(at + 4);
          expect(await read(at + ms - 4)).toBe(early);
          seen.push(early);
          at += ms;
        }
        expect(at).toBe(COMETTO_LAP_MS[move]);
        expect(seen).toEqual(COMETTO_LINES[move].map(({ frame }) => frame));
        // 이 자리의 크기로 뜬 그림만 받는다.
        expect(asked.every((path) => /^work\/\w+-96\.webp$/.test(path))).toBe(true);
      } finally {
        await close();
      }
    });

    it("긴 답은 20초가 되는 때에 굴리기로 넘어가고, 톡톡이 그 앞에 선다", async () => {
      const { page, close } = await open(engine);
      try {
        await turns(page, { talk: { ...TALK, startedAtMs: Date.now() - COMETTO_LONG_AFTER_MS + 1_500 } });
        await playing(page, "talk", "tap");
        expect(await page.locator(shown("talk", "roll")).count()).toBe(0);
        await playing(page, "talk", "roll");
      } finally {
        await close();
      }
    });

    it("한 화면에 움직임은 하나다: 대화가 서면 목록은 멈추고, 대화가 지면 목록이 돈다", async () => {
      const { page, close } = await open(engine);
      try {
        await turns(page, { talk: TALK, list: TALK });
        await playing(page, "talk", "tap");
        await playing(page, "list", "tap");
        const both = await running(page);
        expect(both.talk).toBeGreaterThan(0);
        expect(both.list).toBe(0);
        await turns(page, { list: TALK });
        await expect.poll(async () => (await running(page)).list).toBeGreaterThan(0);
        expect((await running(page)).talk).toBe(0);
      } finally {
        await close();
      }
    });

    it("줄에 정해 둔 높이가 없어도 몸이 줄을 키우지 않고, 화면 밖의 앞선 자리가 보이는 자리를 멈추지 않는다", async () => {
      const { page, close } = await open(engine);
      const height = () => page.evaluate(() => document.getElementById("list")!.getBoundingClientRect().height);
      try {
        const before = await height();
        await turns(page, { card: HANDED, list: TALK });
        await playing(page, "list", "tap");
        expect(await height()).toBe(before);
        await expect.poll(async () => (await running(page)).list).toBeGreaterThan(0);
        expect((await running(page)).card).toBe(0);
      } finally {
        await close();
      }
    });

    it("끝나면 신남 한 번 뒤 원래 얼굴로 돌아가고, 줄의 높이는 내내 24다", async () => {
      const { page, close } = await open(engine);
      const height = () => page.evaluate(() => document.getElementById("talk")!.getBoundingClientRect().height);
      try {
        await turns(page, { talk: TALK });
        await playing(page, "talk", "tap");
        expect(await height()).toBe(24);
        await end(page, "succeeded");
        await turns(page, {});
        await playing(page, "talk", "excited");
        expect(await height()).toBe(24);
        await page.waitForSelector("#talk .cometto-at-work", { state: "detached", timeout: COMETTO_LAP_MS.excited + 1_500 });
        expect(await page.evaluate(() => getComputedStyle(document.querySelector("#talk [data-face]")!).visibility)).toBe("visible");
        expect((await running(page)).talk).toBe(0);
      } finally {
        await close();
      }
    });

    it("실패하면 놀라고, 취소하면 곧바로 원래 얼굴이다", async () => {
      for (const [status, move] of [["failed", "surprised"], ["cancelled", null]] as const) {
        const { page, close } = await open(engine);
        try {
          await turns(page, { talk: TALK });
          await playing(page, "talk", "tap");
          await end(page, status);
          await turns(page, {});
          if (move) await playing(page, "talk", move);
          // 마지막 모습이 있으면 한 바퀴(1.8초)를 돈다. 그 절반 안에 걷히면 곧바로다.
          else await page.waitForSelector("#talk .cometto-at-work", { state: "detached", timeout: COMETTO_LAP_MS.surprised / 2 });
        } finally {
          await close();
        }
      }
    });

    it("첫 그림이 풀리기 전에 일하기 시작하면 쉬지 않고 바로 톡톡이다", async () => {
      const { page, close } = await open(engine);
      let give = () => {};
      const given = new Promise<void>((done) => (give = done));
      try {
        await page.route("**/art/work/idle-96.webp", async (route) => {
          await given;
          await route.fallback();
        });
        // 쉬기 그림을 받으러 간 다음에 바뀌어야 한다.
        await Promise.all([page.waitForRequest(/idle-96/), turns(page, { talk: QUEUED })]);
        await turns(page, { talk: TALK });
        give();
        await playing(page, "talk", "tap");
        expect(await page.locator(shown("talk", "idle")).count()).toBe(0);
      } finally {
        await close();
      }
    });

    it.each([
      ["끊긴 신남", "succeeded", "excited", "abort", 0],
      ["끊긴 놀람", "failed", "surprised", "abort", 0],
      ["오지 않는 신남", "succeeded", "excited", "hang", 0],
      // 놀람까지는 하고, 남은 쉬기는 기다리지 않는다.
      ["끊긴 쉬기", "failed", "idle", "abort", COMETTO_LAP_MS.surprised],
    ] as const)("끝났는데 그림을 못 받으면 하던 일을 이어 하지 않고 원래 얼굴로 돌아간다: %s", async (_, status, move, how, first) => {
      const { page, close } = await open(engine);
      try {
        await page.route(`**/art/work/${move}-96.webp`, (route) => (how === "abort" ? route.abort() : undefined));
        await turns(page, { talk: TALK });
        await playing(page, "talk", "tap");
        await end(page, status);
        await turns(page, {});
        if (first > 0) await playing(page, "talk", "surprised");
        await page.waitForSelector("#talk .cometto-at-work", { state: "detached", timeout: first + 2_000 });
        expect(await page.evaluate(() => getComputedStyle(document.querySelector("#talk [data-face]")!).visibility)).toBe("visible");
      } finally {
        await close();
      }
    });

    it("못 받은 그림은 대본이 바뀔 때 다시 받는다", async () => {
      const { page, asked, close } = await open(engine);
      try {
        await turns(page, { talk: QUEUED });
        await playing(page, "talk", "idle");
        let missed = 0;
        await page.route("**/art/work/tap-96.webp", (route) => (missed++ === 0 ? route.abort() : route.fallback()));
        await turns(page, { talk: { ...TALK, startedAtMs: Date.now() - COMETTO_LONG_AFTER_MS + 1_500 } });
        await expect.poll(() => missed).toBe(1);
        expect(asked).not.toContain("work/tap-96.webp");
        await playing(page, "talk", "tap");
      } finally {
        await close();
      }
    });

    it("승인을 기다리며 쉬다가 실패해도 놀람 한 번 뒤 쉬고 원래 얼굴로 돌아간다", async () => {
      const { page, close } = await open(engine);
      try {
        await turns(page, { talk: { ...TALK, state: "awaiting_approval" } });
        await playing(page, "talk", "curious");
        await playing(page, "talk", "idle");
        await end(page, "failed");
        await turns(page, {});
        await playing(page, "talk", "surprised");
        await playing(page, "talk", "idle");
        await page.waitForSelector("#talk .cometto-at-work", { state: "detached", timeout: COMETTO_LAP_MS.idle * 3 + 1_500 });
      } finally {
        await close();
      }
    });

    it("화면 밖과 다른 탭에서는 도는 것이 없다", async () => {
      const { page, close } = await open(engine);
      try {
        await turns(page, { card: HANDED });
        await page.waitForSelector(shown("card", "tap"), { state: "attached" });
        await expect.poll(async () => (await running(page)).card).toBe(0);
        await page.evaluate(() => document.getElementById("card")!.scrollIntoView());
        await expect.poll(async () => (await running(page)).card).toBeGreaterThan(0);
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        expect((await running(page)).card).toBe(0);
      } finally {
        await close();
      }
    });

    it("움직임 줄이기에서는 멈춘 그림 하나이고, 끝나면 곧바로 원래 얼굴이다", async () => {
      const { page, close } = await open(engine, { reducedMotion: "reduce" });
      try {
        await turns(page, { talk: HANDED });
        await page.waitForSelector("#talk .cometto-at-work .cometto-sprite-sheet");
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
        await end(page, "succeeded");
        await turns(page, {});
        await page.waitForSelector("#talk .cometto-at-work", { state: "detached" });
      } finally {
        await close();
      }
    });
  });
});
