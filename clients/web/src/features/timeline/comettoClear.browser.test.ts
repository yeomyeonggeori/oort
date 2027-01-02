import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser } from "@/testing/browserRig";
import { waitForReactRender, waitForRectSettle } from "@/testing/waitForSettle";
import type { ComettoClearHarness, ComettoClearScene } from "../../../measure/comettoClear.harness";

// =============================================================================
// 입력창 위의 코메토와 대화가 함께 서는 자리 (#8126). 진짜 `Timeline` · `Composer` · 배포되는 그림을 두 엔진에서 잰다.
//
//   밟지 않는다      그려진 픽셀(모든 움직임의 모든 칸, 뛰어오른 꼭대기까지)이 바로 위 글의 글자 · 시각 · 말풍선 · 얼굴, 줄의 글자, 입력창 카드의
//                    테두리와 겹치는 넓이가 0이다. 폭 넷 · 말풍선과 줄 보기 · 1:1과 채널 · 짧은 글과 줄 폭 글과 여러 줄 글.
//                    위로 올려 읽는 동안에는 몸 뒤만 판 색으로 받친다: 글이 비치지 않고, 독의 판이 올라와 이동 알약을 자르지도 않는다.
//   받은 뒤에 선다   부르는 동안과 앞의 일을 기다리는 동안에는 줄도 몸도 없다(#8092). 낭독은 그때도 하나다.
//   한 번만 말한다   1:1과 두 사람 · 에이전트의 대화(#8097)에서 일하는 동안 지금을 말하는 줄은 입력창 위 줄 하나이고, 화면 읽기가 듣는 말도 하나다. 내 글 아래에는 빈 자리도 없다.
//   움직이지 않는다  위를 읽는 동안에도 맨 아래에서도, 시작 · 단계 바뀜에 읽던 글이 0px 움직인다. 끝날 때는 답과 함께 한 번이고 그 뒤로 0px다.
//   오른쪽 끝        내 글의 실패 줄은 말풍선과 같은 오른쪽 끝에 서고, 채널의 부탁 카드는 폭을 그대로 받는다.
// =============================================================================

const WIDTHS = [1440, 1280, 900, 390] as const;
/** 답이 대화에 바로 서는 곳 둘: 에이전트와의 1:1, 두 사람과 에이전트(#8097). */
const TALKS = ENGINES.flatMap((engine) => (["dm", "pair"] as const).map((room) => [engine, room] as const));
const CACHE = `${tmpdir()}/oort-cometto-clear-vite-${process.pid}`;
const engines = new Map<EngineName, Browser>();
const contexts = new Map<EngineName, BrowserContext>();
const warmed = new Set<EngineName>();
let server: ViteDevServer | null = null;
let url = "";

type Global = { comettoClear: ComettoClearHarness };

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  server = await createServer({
    cacheDir: CACHE,
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: "cometto-clear-browser-fixture",
        configureServer(vite) {
          // 읽기 전용 시험 동안 모듈·자산을 브라우저 캐시에 유지해 반복 열기 비용을 없앤다.
          vite.middlewares.use((req, res, next) => {
            if (req.url && !req.url.startsWith("/__cometto-clear")) {
              const origSetHeader = res.setHeader.bind(res);
              res.setHeader = ((name: string, value: number | string | readonly string[]) =>
                origSetHeader(name, name.toLowerCase() === "cache-control" ? "public, max-age=3600, immutable" : value)) as typeof res.setHeader;
            }
            next();
          });
          vite.middlewares.use("/__cometto-clear", async (_req, res) => {
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                "/__cometto-clear",
                `<!doctype html><html lang="ko"><head></head><body><div id="root"></div><script type="module">import {mountComettoClearHarness} from '/measure/comettoClear.harness.tsx';mountComettoClearHarness();</script></body></html>`
              )
            );
          });
        },
      },
    ],
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (address === null || typeof address === "string") throw new Error("port");
  url = `http://127.0.0.1:${address.port}/__cometto-clear`;
  for (const name of ENGINES) {
    const browser = await acquireBrowser(name);
    engines.set(name, browser);
    contexts.set(name, await browser.newContext({ viewport: { width: 1280, height: 760 }, reducedMotion: "no-preference" }));
  }
}, 120_000);

afterAll(async () => {
  for (const context of contexts.values()) await context.close();
  contexts.clear();
  for (const browser of engines.values()) await browser.close();
  engines.clear();
  await server?.close();
  await rm(CACHE, { recursive: true, force: true });
});

const sprite = '[data-cometto-spot="talk"][data-on] .cometto-sprite';

async function open(engine: EngineName, width: number): Promise<Page> {
  const page = await contexts.get(engine)!.newPage();
  await page.setViewportSize({ width, height: 760 });
  page.setDefaultTimeout(15_000);
  await page.goto(url, { timeout: warmed.has(engine) ? 15_000 : 60_000 });
  await page.waitForFunction(() => "comettoClear" in window && document.querySelector("[data-placed]") !== null, undefined, { timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  // #8461: 대화가 선 뒤 첫 턴에서야 ComettoSpot이 재생기를 받는다. 엔진별 첫 문서에서만
  // 실제 턴으로 재생기까지 세웠다가 내린다. 이후 장면의 15초 제한은 그대로 둔다.
  if (!warmed.has(engine)) {
    await run(page, "running");
    await page.waitForSelector(sprite, { timeout: 60_000 });
    await run(page, null);
    await page.waitForSelector(sprite, { state: "detached" });
    warmed.add(engine);
  }
  return page;
}

/** React 커밋과 프레임 그리기가 끝날 때까지 기다린다. */
const settle = (page: Page) => waitForReactRender(page);
const scene = async (page: Page, next: ComettoClearScene) => {
  await page.evaluate((to) => (window as never as Global).comettoClear.show(to), next);
  await page.waitForSelector("[data-placed]");
  await settle(page);
};
const run = async (page: Page, phase: Parameters<ComettoClearHarness["run"]>[0], over: Parameters<ComettoClearHarness["run"]>[1] = {}) => {
  await page.evaluate(([to, more]) => (window as never as Global).comettoClear.run(to, more), [phase, over] as const);
  await settle(page);
};
const standing = (page: Page) => page.waitForSelector(sprite);
const saying = (page: Page) => page.evaluate(() => (window as never as Global).comettoClear.saying());
const aloud = (page: Page) => page.evaluate(() => (window as never as Global).comettoClear.aloud());

describe.skipIf(ENGINES.length === 0)("입력창 위의 코메토와 대화 (#8126)", () => {
  it.each(ENGINES)("%s: 서 있는 코메토가 글자 · 시각 · 말풍선 · 얼굴 · 입력창 테두리를 밟지 않는다", async (engine) => {
    const page = await open(engine, 1440);
    const [latestStage, above] = await page.evaluate(() => [(window as never as Global).comettoClear.filler(6), (window as never as Global).comettoClear.above]);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 760 });
      for (const room of ["dm", "channel"] as const) {
        await run(page, "running", { latestStage, ...(room === "channel" ? { triggerMessageId: above } : {}) });
        for (const layout of ["bubble", "row"] as const)
          for (const last of [1, width < 600 ? 14 : 34, 160])
            for (const answered of [false, true]) {
              const where = [width, room, layout, last, answered].join(" ");
              await scene(page, { room, layout, last, answered });
              await standing(page).catch((cause: unknown) => {
                throw new Error(`${where}: 코메토가 서지 않았다`, { cause });
              });
              expect([where, await page.evaluate(() => (window as never as Global).comettoClear.trodden())]).toEqual([where, {}]);
            }
      }
    }
    await page.close();
  }, 180_000);

  it.each(ENGINES)("%s: 위로 올려 읽는 동안에도 몸은 제 받침 안에 서고, 이동 알약은 독의 판에 잘리지 않는다", async (engine) => {
    const page = await open(engine, 1280);
    await scene(page, { room: "dm", layout: "bubble", last: 4 });
    await run(page, "running");
    await standing(page);
    await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('[data-testid="timeline-virtuoso"]')!;
      box.scrollTop -= 260;
    });
    await page.waitForSelector(".talk-pill-bottom");
    // 일하는 동안, 그리고 줄이 진 뒤 마지막 모습을 하는 동안(빈 작업 띠라 알약이 내려온다).
    for (const phase of ["running", "failed"] as const) {
      await run(page, phase);
      await standing(page);
      await waitForRectSettle(page, ".talk-pill-bottom");
      const at = await page.evaluate(() => (window as never as Global).comettoClear.behind());
      expect([phase, at.pill !== null && at.pill <= at.pane + 0.5]).toEqual([phase, true]);
      expect([phase, at.out <= 0.5]).toEqual([phase, true]);
    }
    await page.close();
  }, 60_000);

  it.each(TALKS)("%s · %s: 입력창 위 줄 하나가 한 번만 말하고, 읽던 글이 움직이지 않는다", async (engine, room) => {
    const page = await open(engine, 1280);
    try {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 760 });
        await run(page, null);
        await scene(page, { room, layout: "bubble", last: 4 });
        for (const up of [0, 260]) {
          await run(page, null);
          await page.evaluate((by) => {
            const box = document.querySelector<HTMLElement>('[data-testid="timeline-virtuoso"]')!;
            box.scrollTop = box.scrollHeight - box.clientHeight - by;
          }, up);
          await settle(page);
          const tops = () => page.evaluate(() => (window as never as Global).comettoClear.tops());
          const before = await tops();
          const kept = async (what: string) => {
            const now = await tops();
            const moved = Object.entries(before).filter(([id, top]) => id in now && Math.abs(now[id]! - top) > 0.5).length;
            expect([width, up, what, moved]).toEqual([width, up, what, 0]);
          };
          const words = await page.evaluate(() => [6, 9].map((each) => (window as never as Global).comettoClear.filler(each)));
          for (const [phase, over] of [["queued", { turnsAhead: 2 }], ["queued", { turnsAhead: 1 }], ["running", {}], ["running", { latestStage: words[0] }], ["running", { latestStage: words[1] }]] as const) {
            await run(page, phase, over as never);
            const stands = phase === "running";
            if (stands) await page.waitForSelector('[data-testid="composer-working-text"]');
            await kept(`${phase} ${JSON.stringify(over).length}`);
            expect(await saying(page)).toEqual(stands ? ["composer-working-text"] : []);
            if (!stands) expect(await page.locator('[data-cometto-spot="talk"] .cometto-sprite').count()).toBe(0);
            expect(await aloud(page)).toHaveLength(1);
            expect(await page.locator('[data-testid="request-thought-reserved"]').count()).toBe(0);
          }
        }
      }
    } finally {
      await page.close();
    }
  }, 120_000);

  it.each(TALKS.flatMap(([engine, room]) => (room === "dm" ? [2, 0] : [2]).map((searched) => [engine, room, searched] as const)))("%s · %s · 찾기 %i: 끝나면 답과 함께 한 번 움직인다. 끝난 한 줄은 한 일이 있는 1:1에만 서고, 사람들의 대화에서는 선 답이 끝을 말한다", async (engine, room, searched) => {
    const line = room === "dm" && searched > 0;
    const page = await open(engine, 1280);
    await page.evaluate((count) => (window as never as Global).comettoClear.worked(count), searched);
    await scene(page, { room, layout: "bubble", last: 4 });
    await run(page, "running");
    await standing(page);
    await scene(page, { room, layout: "bubble", last: 4, answered: true });
    const tops = () => page.evaluate(() => (window as never as Global).comettoClear.tops());
    const landed = await tops();
    await run(page, "succeeded");
    if (line) await page.waitForSelector('[data-testid="request-thought-line"]');
    await page.waitForSelector('[data-testid="composer-working-text"]', { state: "detached" });
    const after = await tops();
    for (const [id, top] of Object.entries(landed)) expect([id, Math.abs((after[id] ?? top) - top) <= 0.5]).toEqual([id, true]);
    expect(await saying(page)).toEqual(line ? ["request-thought-line"] : []);
    // 답과 함께 비운 칸은 줄이 물려받거나, 한 일이 없으면 빈 채로 남는다(접으면 글이 한 번 더 움직인다).
    expect(await page.locator('[data-testid="request-thought-line"], [data-testid="request-thought-reserved"]').count()).toBe(room === "dm" ? 1 : 0);
    if (line) expect(await page.locator('[data-testid="request-thought-line"]').textContent()).toMatch(/ 2$/);
    // 끝은 늘 서 있는 입력창 위의 낭독 자리가 말한다(막 선 줄의 낭독은 놓치는 화면 읽기가 있다).
    expect(await aloud(page)).toHaveLength(1);
    expect(await page.locator('[data-testid="request-thought-slot"] [role="status"]').count()).toBe(0);
    // 온몸은 입력창 위에서만 마지막 모습을 마친다.
    expect(await page.locator(".talk-bleed [data-cometto-at-work]").count()).toBe(0);
    await page.close();
  }, 60_000);

  it.each(ENGINES)("%s: 내 글의 실패 줄은 말풍선의 오른쪽 끝에 서고, 채널의 부탁 카드는 폭을 그대로 받는다", async (engine) => {
    const page = await open(engine, 1280);
    try {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 760 });
        await scene(page, { room: "dm", layout: "bubble", last: 4 });
        await run(page, "failed");
        const line = page.locator('[data-testid="run-exception"]');
        await line.waitFor();
        const ends = await line.evaluate((node) => {
          const row = node.closest(".bubble-row")!;
          const inner = document.createRange();
          inner.selectNodeContents(node);
          return { line: node.getBoundingClientRect().right, ink: inner.getBoundingClientRect().right, bubble: row.querySelector(".bubble-shape")!.getBoundingClientRect().right };
        });
        expect(Math.abs(ends.line - ends.bubble)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(ends.ink - ends.bubble)).toBeLessThanOrEqual(1);
        await scene(page, { room: "channel", layout: "bubble", last: 1 });
        await run(page, "running");
        const card = page.locator('[data-testid="request-card"]');
        await card.waitFor();
        const widths = await card.evaluate((node) => [node.getBoundingClientRect().width, node.closest("[data-row-body]")!.getBoundingClientRect().width]);
        expect(widths[0]).toBeGreaterThan(240);
        expect(widths[0]).toBeLessThanOrEqual(widths[1]! + 0.5);
      }
    } finally {
      await page.close();
    }
  }, 60_000);
});
