import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, serveStaticAssets, type StaticServerHandle } from "@/testing/browserRig";
import { installSlowPage, slowDown, slowRate } from "../../../gates/slow-page.mjs";

/**
 * 옛 쪽 읽기가 실패한 뒤에도, 진입 직후 이미 맨 위에 닿아 있어도 옛 글을 다시 읽는다(#5662, #5641 검수 K2).
 *
 * 가상 목록(react-virtuoso 4.18)의 `startReached` 는 「첫 줄의 번호」가 바뀔 때만 다시 나간다(같은 번호는 한 번만). 번호는
 * 옛 쪽이 앞에 붙어야 바뀌므로 (가) 옛 쪽 읽기가 한 번 실패하면 그 대화에서 다시는 나가지 않았고, (나) 머리말 한 줄뿐인 빈 대화에서
 * 이미 한 번 나간 번호를 다음 대화가 같은 목록 인스턴스에서 물려받으면(첫 쪽이 한 프레임 안에 와 로딩 뼈대가 서지 않을 때) 그
 * 대화에서는 맨 위에 닿아도 나가지 않았다. 이 시험은 실제 `Timeline` + `useTimeline` 을 `ChatShell` 과 같은 선으로 이은
 * 시험대(`timelineOlder.harness.tsx`)를 엔진(설치된 Chromium · WebKit) × 폭(1280 · 900 · 390)에서 띄워 옛 쪽 읽기 요청을 센다.
 *
 * 셈은 시험대의 가짜 서버가 받은 `before=` 요청이다(화면이 아니라 망에 나간 것). 엔진이 없으면 경고를 남기고 건너뛴다(다른 브라우저
 * 시험과 같은 규약) — 건너뛴 칸은 통과가 아니다.
 *
 * 옛 쪽이 앞에 붙는 동안 보던 글이 제자리인지도(#5641) 같은 시험대의 말풍선 꼴로 잰다(아래 둘째 묶음).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");
const HARNESS = join(HERE, "timelineOlder.harness.tsx");

type ChannelName = "general" | "long" | "short" | "replies" | "turns" | "mixed" | "few";
type OlderRequest = { at: number; channel: ChannelName; before: number; outcome: "ok" | "failed" | "pending" };

const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 900, height: 800 },
  { width: 390, height: 844 },
] as const;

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

async function buildAssets(): Promise<{ js: string; css: string }> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    entryPoints: [HARNESS],
    bundle: true,
    minify: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    // 대화 줄의 얼굴이 기본 신원(코메토)의 K6 배지 래스터를 싣는다(#6826). 하네스는 움직임 · 초점을 재므로 data URL로 싣는다.
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/timeline-older-harness.js"),
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles[0]?.text;
  if (!js) throw new Error("esbuild produced no timeline older harness");
  const sources = ["Timeline.tsx", "MessageRow.tsx", "ChannelIntroBlock.tsx", "../common/States.tsx"];
  const css = await compileTokensCss([
    "h-full",
    "relative",
    "timeline-scroller",
    // 자리 잡기 전에는 그리지 않는다(`entryReveal.ts`). 아래 추출은 `&` 와 괄호가 든 이름을 놓친다.
    "[&:not([data-placed])]:invisible",
    // 실패 줄의 자리(떠 있는 한 줄). 따옴표 짝으로 읽는 아래 추출은 주석의 백틱과 어긋나 이 클래스들을 놓칠 수 있다 — 놓치면 줄이
    // 흐름 안에 서서 목록을 밀고, 보던 줄 이동 단정이 시험대 탓으로 깨진다.
    "layer-content-float",
    "absolute",
    "inset-x-0",
    "talk-fill",
    // 본문 줄 높이(24.375px, #5681). 아래 추출이 놓치면 줄이 다른 높이로 서서 아래 자리 단정이 시험대 탓으로 깨진다.
    "leading-relaxed",
    "talk-line-top",
    "bg-pane",
    ...sources.flatMap((file) => quotedClassTokens(readFileSync(join(HERE, file), "utf8"))),
  ]);
  return { js, css };
}

let staticServer: StaticServerHandle | null = null;
const browsers = new Map<EngineName, Browser>();
const contexts = new Map<string, BrowserContext>();

function harnessHtml(start: ChannelName, batchEntry: boolean, bubbles: boolean, slowable: boolean): string {
  return `<!doctype html><html><head><link rel="stylesheet" href="/styles.css"><style>
html, body, #root { height: 100%; margin: 0; }
</style></head><body><div id="root"></div>
<script>
(() => {
  const memory = () => {
    const store = new Map();
    return {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(String(key), String(value)); },
      removeItem: (key) => { store.delete(String(key)); },
      clear: () => { store.clear(); },
      key: (index) => [...store.keys()][index] ?? null,
      get length() { return store.size; },
    };
  };
  Object.defineProperty(window, "localStorage", { value: memory() });
  Object.defineProperty(window, "sessionStorage", { value: memory() });
  window.matchMedia = (query) => ({
    matches: false, media: query,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent() { return false; },
  });
  window.__timelineOlderStart = ${JSON.stringify(start)};
  window.__timelineOlderBatchEntry = ${JSON.stringify(batchEntry)};
  window.__timelineOlderBubbles = ${JSON.stringify(bubbles)};
})();
</script>
${slowable ? `<script>(${installSlowPage.toString()})();</script>` : ""}
<script src="/harness.js"></script>
</body></html>`;
}

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  const assets = await buildAssets();
  staticServer = await serveStaticAssets((pathname, url) => {
    if (pathname === "/harness.js") {
      return { body: assets.js, contentType: "application/javascript; charset=utf-8" };
    }
    if (pathname === "/styles.css") {
      return { body: assets.css, contentType: "text/css; charset=utf-8" };
    }
    if (pathname === "/") {
      const start = (url.searchParams.get("start") ?? "general") as ChannelName;
      const batchEntry = url.searchParams.get("batch") === "1";
      const bubbles = url.searchParams.get("bubbles") === "1";
      const slowable = url.searchParams.get("slow") === "1";
      return { body: harnessHtml(start, batchEntry, bubbles, slowable), contentType: "text/html; charset=utf-8" };
    }
    return null;
  });
  for (const name of ENGINES) browsers.set(name, await acquireBrowser(name));
}, 120_000);

afterAll(async () => {
  for (const context of contexts.values()) await context.close();
  contexts.clear();
  for (const browser of browsers.values()) await browser.close();
  browsers.clear();
  await staticServer?.close();
  staticServer = null;
});

const SCROLLER = "[data-testid='timeline-virtuoso']";

async function openHarness(
  engine: EngineName,
  viewport: { width: number; height: number },
  start: ChannelName,
  batchEntry = false,
  bubbles = false,
  userAgent?: string,
  slowable = false
): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const browser = browsers.get(engine);
  if (!browser || !staticServer) throw new Error(`${engine} not launched`);
  const contextKey = `${engine}\0${userAgent ?? ""}`;
  let context = contexts.get(contextKey);
  if (!context) {
    context = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: "ko-KR", userAgent });
    contexts.set(contextKey, context);
  }
  const page = await context.newPage();
  await page.setViewportSize(viewport);
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err instanceof Error ? err.message : String(err)));
  await page.emulateMedia({ reducedMotion: "reduce" });
  const params = new URLSearchParams({
    start,
    batch: batchEntry ? "1" : "0",
    bubbles: bubbles ? "1" : "0",
    slow: slowable ? "1" : "0",
  });
  await page.goto(`${staticServer.origin}/?${params.toString()}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.__timelineOlder), undefined, { timeout: 10_000 });
  return { page, errors, close: () => page.close() };
}

const requests = (page: Page): Promise<OlderRequest[]> => page.evaluate(() => window.__timelineOlder.requests());

/**
 * 목록이 바닥에 앉을 때까지(세 프레임 연달아 바닥 · 줄이 섬) + 진입 수렴이 끝날 600ms. 진입 직후 몇백 ms 동안은 목록이 스스로 바닥으로
 * 돌아가므로(사람이 그 사이 맨 위까지 올리지는 않는다) 그 뒤에 움직인다. 앉지 못하면 시험 시간 초과로 실패한다.
 */
async function settleBottom(page: Page, minRows: number): Promise<void> {
  await page.waitForFunction(
    ({ selector, rows }) => {
      const scroller = document.querySelector(selector);
      if (!(scroller instanceof HTMLElement)) return false;
      const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const ok = scroller.querySelectorAll("[data-testid='timeline-message']").length >= rows && gap <= 4;
      const w = window as unknown as { __settleStreak?: number };
      w.__settleStreak = ok ? (w.__settleStreak ?? 0) + 1 : 0;
      return w.__settleStreak >= 3;
    },
    { selector: SCROLLER, rows: minRows },
    { timeout: 10_000, polling: "raf" }
  );
  await page.waitForTimeout(600);
}

const setTop = (page: Page, value: number) =>
  page.evaluate(
    ({ selector, value: top }) => {
      const scroller = document.querySelector(selector);
      if (scroller instanceof HTMLElement) scroller.scrollTop = top;
    },
    { selector: SCROLLER, value }
  );

const wait = (page: Page, ms: number) => page.waitForTimeout(ms);

/** 빈 대화에 머문 시간. 그려지기를 기다리는 것이 아니라 「머문 뒤 옮겨 간다」는 장면의 조건이다. */
const STAYED_MS = 400;

/** 「long <seq>」 줄(실패 줄이 서기 전 맨 위 줄 — 옛 쪽을 `n` 번 읽었으면 `251 - 50n`)의 화면 위치(px, 창 기준 — 스크롤러째 밀려도 잡는다). 없으면 null. */
const rowTop = (page: Page, seq: number): Promise<number | null> =>
  page.evaluate(
    ({ selector, text }) => {
      const scroller = document.querySelector(selector);
      if (!(scroller instanceof HTMLElement)) return null;
      for (const item of scroller.querySelectorAll("[data-index]")) {
        if (new RegExp(`${text}(?!\\d)`).test(item.textContent ?? "")) {
          return item.getBoundingClientRect().top;
        }
      }
      return null;
    },
    { selector: SCROLLER, text: `long ${seq}` }
  );

/** 옛 쪽 요청이 `count` 개가 되고 마지막 것이 끝날 때까지(최대 `ms`). 넘으면 그대로 돌려준다 — 단정은 부른 쪽이 한다. */
async function waitRequests(page: Page, count: number, ms: number): Promise<OlderRequest[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const list = await requests(page);
    if (list.length >= count && list.every((entry) => entry.outcome !== "pending")) return list;
    if (Date.now() > deadline) return list;
    await wait(page, 20);
  }
}

const cells = ENGINES.flatMap((engine) => VIEWPORTS.map((viewport) => ({ engine, viewport })));
const label = (cell: (typeof cells)[number]) => `${cell.engine} ${cell.viewport.width}`;

describe.skipIf(ENGINES.length === 0)("옛 쪽 읽기 — 실패 뒤 · 진입 직후 맨 위 (#5662)", () => {
  // 지키는 것 (가): 옛 쪽 읽기가 망 오류로 한 번 실패한 뒤 내렸다가 다시 맨 위에 닿으면 다시 읽는다 — 닿을 때 한 번.
  // `priorReads`: 실패를 흉내 내기 전에 사람이 먼저 옛 쪽을 `n` 번 읽어 둔 경우(기록이 `n` 줄에서 시작 — 진입 중 읽기가 낀 기계와 같은 모양).
  const failRetry = async (cell: (typeof cells)[number], priorReads: number): Promise<void> => {
    const { page, close, errors } = await openHarness(cell.engine, cell.viewport, "long");
    try {
      await settleBottom(page, 10);
      for (let n = 0; n < priorReads; n += 1) {
        await setTop(page, 0);
        await waitRequests(page, n + 1, 3_000);
        await wait(page, 600);
        await setTop(page, 1_500);
        await wait(page, 400);
      }
      // 이 단계에서 센 읽기만 본다: 진입 수렴 중의 읽기는 다음 시험이 지킨다(「긴 대화 진입은 옛 쪽을 읽지 않는다」). 여기서 그것을 세면
      // 늦은 기계에서 진입 읽기 하나가 「첫 읽기」 자리를 차지해 실패를 흉내 낼 읽기가 한 칸 밀린다(#7347).
      // 떠 있는 읽기가 끝난 뒤에 센다 — 끝나기 전에 실패 카운터를 걸면 그 읽기가 먼저 소비한다.
      const before = (await waitRequests(page, 0, 3_000)).length;
      if (priorReads > 0) expect(before, `${label(cell)} 앞선 읽기 수`).toBeGreaterThanOrEqual(priorReads);
      const anchor = 251 - 50 * before;
      await page.evaluate(() => window.__timelineOlder.failNextOlder(1));
      await setTop(page, 0);
      const first = (await waitRequests(page, before + 1, 3_000)).slice(before);
      expect(first.map((entry) => entry.outcome), `${label(cell)} 첫 읽기 ${JSON.stringify(await requests(page))}`).toEqual(["failed"]);
      // 실패를 말한다: 목록 위 한 줄과 「다시 시도」(단정은 다시 닿기를 잰 뒤 — 읽기 수가 먼저다).
      const lineShown = await page
        .getByTestId("timeline-older-error")
        .waitFor({ state: "visible", timeout: 1_000 })
        .then(() => true, () => false);
      const topWithLine = await rowTop(page, anchor);
      // 연속 실패 간격(첫 실패 뒤 1초)을 넘긴 뒤 사람이 조금 내렸다가 다시 올린다.
      await wait(page, 1_100);
      await setTop(page, 1_500);
      await wait(page, 400);
      await setTop(page, 0);
      await waitRequests(page, before + 2, 3_000);
      await wait(page, 600);
      const settled = (await requests(page)).slice(before);
      expect(settled.length, `${label(cell)} 다시 닿은 뒤 읽기 수`).toBeGreaterThanOrEqual(2);
      expect(settled[1]?.outcome, `${label(cell)} 둘째 읽기`).toBe("ok");
      // 닿을 때 한 번: 둘째 읽기가 붙은 뒤 셋째가 겹쳐 나가지 않는다(붙은 쪽이 보던 자리를 맨 위에서 떼어 놓는다).
      expect(settled.length, `${label(cell)} 읽기 총수`).toBe(2);
      expect(lineShown, `${label(cell)} 실패 줄`).toBe(true);
      await page.getByTestId("timeline-older-error").waitFor({ state: "detached", timeout: 2_000 });
      // 실패 줄이 뜨고 진 것 · 옛 쪽이 붙은 것으로 보던 줄이 밀리지 않는다(떠 있는 한 줄 + 앞붙이기 보정, ≤ 2px).
      const topAfter = await rowTop(page, anchor);
      expect(topWithLine, `${label(cell)} 실패 줄이 선 동안 보던 줄`).not.toBeNull();
      expect(Math.abs((topAfter ?? Number.NaN) - (topWithLine ?? Number.NaN)), `${label(cell)} 보던 줄 이동 px`).toBeLessThanOrEqual(2);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  };
  it.each(cells)("(가) 실패 뒤 다시 맨 위에 닿으면 다시 읽는다 — $engine $viewport.width", (cell) => failRetry(cell, 0), 30_000);
  // 앞선 읽기가 이미 있던 경우(`before >= 1`)도 같은 약속이다 — 기준 줄이 옛 쪽만큼 밀린 자리에서 잰다(#7347).
  it.each(cells.filter((cell) => cell.viewport.width === 390))(
    "(가') 앞서 옛 쪽을 읽어 둔 뒤에도 실패 뒤 다시 읽는다 — $engine $viewport.width",
    (cell) => failRetry(cell, 1),
    40_000
  );

  // 지키는 것 (나): 빈 대화(머리말 한 줄)에 머문 뒤 첫 쪽이 한 프레임 안에 오는 긴 대화로 가면, 그 대화의 맨 위에서도 읽는다.
  it.each(cells)("(나) 빈 대화 → 긴 대화: 맨 위에 닿으면 읽는다 — $engine $viewport.width", async (cell) => {
    const { page, close, errors } = await openHarness(cell.engine, cell.viewport, "general", true);
    try {
      await page.locator(`${SCROLLER} [data-index]`).first().waitFor({ state: "attached", timeout: 5_000 });
      await wait(page, STAYED_MS);
      await page.evaluate(() => window.__timelineOlder.open("long"));
      await settleBottom(page, 10);
      expect(await requests(page), `${label(cell)} 진입 중 읽기`).toEqual([]);
      await setTop(page, 0);
      const list = await waitRequests(page, 1, 3_000);
      await wait(page, 600);
      expect(list.length, `${label(cell)} 맨 위에서 읽기 수`).toBe(1);
      expect((await requests(page)).length, `${label(cell)} 읽기 총수`).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);

  // 지키는 것 (나'): 빈 대화 뒤에 연 대화가 진입 직후 이미 맨 위에 닿아 있으면(첫 쪽이 짧고 더 옛 글이 있음) 스크롤 없이 읽는다.
  it.each(cells)("(나') 빈 대화 → 짧은 대화: 진입 직후 맨 위면 스스로 읽는다 — $engine $viewport.width", async (cell) => {
    const { page, close, errors } = await openHarness(cell.engine, cell.viewport, "general", true);
    try {
      await page.locator(`${SCROLLER} [data-index]`).first().waitFor({ state: "attached", timeout: 5_000 });
      await wait(page, STAYED_MS);
      await page.evaluate(() => window.__timelineOlder.open("short"));
      const list = await waitRequests(page, 1, 3_000);
      expect(list.length, `${label(cell)} 진입 뒤 읽기 수`).toBeGreaterThanOrEqual(1);
      expect(list[0]?.channel).toBe("short");
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);

  // 지키는 것 (나''): 옛 쪽이 본류에 줄을 하나도 더하지 않으면(스레드 답글뿐) 목록은 그대로 맨 위다 — 그래도 다음 쪽을 이어 읽는다.
  // 곧장 들어가도(새 목록), 빈 대화를 거쳐도(같은 목록).
  it.each(cells)("(나'') 답글뿐인 옛 쪽 뒤에도 맨 위면 이어 읽는다 — $engine $viewport.width", async (cell) => {
    for (const via of [false, true]) {
      const { page, close, errors } = await openHarness(cell.engine, cell.viewport, via ? "general" : "replies", via);
      try {
        if (via) {
          await page.locator(`${SCROLLER} [data-index]`).first().waitFor({ state: "attached", timeout: 5_000 });
          await wait(page, STAYED_MS);
          await page.evaluate(() => window.__timelineOlder.open("replies"));
        }
        const list = await waitRequests(page, 2, 4_000);
        expect(
          list.map((entry) => entry.before),
          `${label(cell)} ${via ? "빈 대화를 거쳐" : "곧장"}: 읽은 쪽 ${JSON.stringify(list)}`
        ).toEqual(expect.arrayContaining([151, 101]));
        expect(errors).toEqual([]);
      } finally {
        await close();
      }
    }
  }, 30_000);

  // 지키는 것 (다): 스스로 읽는 길(빈 대화를 거친 짧은 대화 진입 · 답글뿐인 쪽 이어 읽기)의 옛 쪽 읽기가 떠 있는 동안 긴 대화로 바꾸면,
  // 늦게 온 앞 대화의 쪽이 지금 대화에 섞이지 않고(섞인 줄 0), 지금 대화의 첫 옛 쪽 읽기가 자기 가장 옛 줄(251)에서 나간다(건너뛴 줄 0).
  // 검수 1회차 H1. 폭은 1280 만(경주는 폭과 무관하다).
  const switchScenes: { name: string; start: ChannelName; via: boolean; from: "short" | "replies"; delay: number; inFlight: number }[] = [
    { name: "빈 대화 → 짧은 대화 → 긴 대화", start: "general", via: true, from: "short", delay: 700, inFlight: 1 },
    { name: "답글뿐인 쪽 이어 읽기 → 긴 대화", start: "replies", via: false, from: "replies", delay: 500, inFlight: 2 },
  ];
  it.each(
    cells
      .filter((cell) => cell.viewport.width === 1280)
      .flatMap((cell) => switchScenes.map((scene) => ({ ...cell, scene, sceneName: scene.name })))
  )(
    "(다) 읽기가 떠 있는 동안 대화를 바꿔도 앞 대화 글이 섞이지 않는다 — $sceneName · $engine $viewport.width",
    async (cell) => {
      const scene = cell.scene;
      {
        const { page, close, errors } = await openHarness(cell.engine, cell.viewport, scene.start, scene.via);
        try {
          if (scene.via) {
            await page.locator(`${SCROLLER} [data-index]`).first().waitFor({ state: "attached", timeout: 5_000 });
            await wait(page, STAYED_MS);
          }
          await page.evaluate((older) => window.__timelineOlder.setDelays({ older }), scene.delay);
          if (scene.via) await page.evaluate((name) => window.__timelineOlder.open(name), scene.from);
          // 앞 대화의 `inFlight` 번째 옛 쪽 읽기가 나가 떠 있는 동안 긴 대화로 바꾼다.
          const deadline = Date.now() + 5_000;
          while ((await requests(page)).length < scene.inFlight && Date.now() < deadline) await wait(page, 20);
          await page.evaluate(() => window.__timelineOlder.open("long"));
          const atSwitch = await requests(page);
          const where = `${label(cell)} ${scene.name}`;
          expect(atSwitch.length, `${where}: 바꿀 때 읽기 수`).toBe(scene.inFlight);
          expect(atSwitch[scene.inFlight - 1], `${where}: 바꿀 때 떠 있는 읽기`).toMatchObject({ channel: scene.from, outcome: "pending" });
          // 늦은 응답이 실제로 왔다(오지 않으면 섞임 0 은 헛돈다).
          const late = (await waitRequests(page, scene.inFlight, 3_000))[scene.inFlight - 1];
          expect(late, `${where}: 늦은 응답`).toMatchObject({ channel: scene.from, outcome: "ok" });
          await settleBottom(page, 10);
          await setTop(page, 0);
          const afterTop = await waitRequests(page, scene.inFlight + 1, 4_000);
          expect(afterTop.length, `${where}: 맨 위에서 긴 대화 읽기 ${JSON.stringify(afterTop)}`).toBeGreaterThan(scene.inFlight);
          await wait(page, 400);
          const rendered = await page.evaluate((selector) => {
            const texts = [...document.querySelectorAll(`${selector} [data-index]`)].map((el) => el.textContent ?? "");
            const count = (name: string) => texts.filter((text) => new RegExp(`${name} \\d+`).test(text)).length;
            return { foreign: count("short") + count("replies") + count("general"), long: count("long") };
          }, SCROLLER);
          expect(rendered.foreign, `${where}: 섞인 앞 대화 줄`).toBe(0);
          expect(rendered.long, `${where}: 긴 대화 줄`).toBeGreaterThan(0);
          const longReads = (await requests(page)).filter((entry) => entry.channel === "long").map((entry) => entry.before);
          expect(longReads[0], `${where}: 긴 대화의 첫 옛 쪽(251 이 아니면 그 위를 건너뜀)`).toBe(251);
          expect(errors).toEqual([]);
        } finally {
          await close();
        }
      }
    },
    40_000
  );

  // 지키는 것: 긴 대화에 들어가는 동안(바닥으로 가는 첫 몇 프레임에 맨 위가 잠깐 보여도) 옛 쪽을 읽지 않는다 — 곧장 들어가도, 빈 대화를 거쳐도.
  it.each(cells)("긴 대화 진입은 옛 쪽을 읽지 않는다 — $engine $viewport.width", async (cell) => {
    const direct = await openHarness(cell.engine, cell.viewport, "long");
    try {
      await settleBottom(direct.page, 10);
      await wait(direct.page, 400);
      expect(await requests(direct.page), `${label(cell)} 곧장`).toEqual([]);
    } finally {
      await direct.close();
    }
    const via = await openHarness(cell.engine, cell.viewport, "general", true);
    try {
      await via.page.locator(`${SCROLLER} [data-index]`).first().waitFor({ state: "attached", timeout: 5_000 });
      await wait(via.page, STAYED_MS);
      await via.page.evaluate(() => window.__timelineOlder.open("long"));
      await settleBottom(via.page, 10);
      await wait(via.page, 400);
      expect(await requests(via.page), `${label(cell)} 빈 대화를 거쳐`).toEqual([]);
    } finally {
      await via.close();
    }
  }, 30_000);

  // 지키는 것(#8183): 줄이 서자마자 다른 글로 이동하면(메시지 링크 · 검색 결과 · 알림에서 온 글) 진입이 바닥으로 데려가지 않는다.
  it.each(cells)("들어가는 중의 메시지로 이동은 그 글에 선다 — $engine $viewport.width", async (cell) => {
    const { page, close } = await openHarness(cell.engine, cell.viewport, "long");
    try {
      await page.waitForFunction(() => window.__timelineOlder.jump(276), undefined, { timeout: 5_000, polling: 1 });
      await wait(page, 1_200);
      const seen = await page.evaluate((selector) => {
        const scroller = document.querySelector(selector) as HTMLElement;
        const box = scroller.getBoundingClientRect();
        const row = [...scroller.querySelectorAll("[data-index]")].find((el) => /long 276(?!\d)/.test(el.textContent ?? ""));
        const at = row?.getBoundingClientRect();
        return {
          visible: at !== undefined && at.top >= box.top && at.bottom <= box.bottom,
          gap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        };
      }, SCROLLER);
      expect(seen.visible, `${label(cell)} 그 글이 보인다 ${JSON.stringify(seen)}`).toBe(true);
      expect(seen.gap, `${label(cell)} 바닥이 아니다`).toBeGreaterThan(200);
    } finally {
      await close();
    }
  }, 30_000);

  // 지키는 것(#8183): 메시지 링크 · 검색 결과 · 알림으로 들어온 대화는 처음 보이는 그림부터 그 글에 서고, 바닥으로 끌려가지 않는다. 첫 쪽(251~300)의
  // 맨 위 가까운 글은 첫 그림(맨 위)의 화면 안에 있어, 도착으로 친 뒤 목록이 바닥으로 가 버렸다(두 엔진 모두 늘).
  it.each(cells.filter((cell) => cell.viewport.width === 1280))(
    "메시지 링크로 들어온 대화는 처음부터 그 글에 선다 — $engine $viewport.width",
    async (cell) => {
      const { page, close, errors } = await openHarness(cell.engine, cell.viewport, "general");
      try {
        for (const seq of [251, 252, 255, 260, 264, 299]) {
          await page.evaluate(() => window.__timelineOlder.open("general"));
          await page.waitForFunction((selector) => !/long \d/.test(document.querySelector(selector)?.textContent ?? ""), SCROLLER);
          const seen = await page.evaluate(
            async ({ selector, target }) => {
              const wanted = new RegExp(`long ${target}(?!\\d)`);
              const read = () => {
                const scroller = document.querySelector<HTMLElement>(selector);
                if (!scroller || !/long \d/.test(scroller.textContent ?? "")) return null;
                if (getComputedStyle(scroller).visibility === "hidden") return null;
                const box = scroller.getBoundingClientRect();
                const row = [...scroller.querySelectorAll("[data-index]")].find((el) => wanted.test(el.textContent ?? ""));
                const at = row?.getBoundingClientRect();
                return {
                  shown: at !== undefined && at.top >= box.top - 1 && at.bottom <= box.bottom + 1,
                  offCentre: at === undefined ? null : Math.round(Math.abs(at.top + at.height / 2 - box.top - box.height / 2)),
                  height: box.height,
                };
              };
              // 그리기 직전에 읽는다: 새 관찰자는 목록과 자리 지키기가 바로잡은 뒤에 돈다. 프레임 콜백에서 읽으면 옛 쪽이 막 앞에 붙어 아직 밀려 있는, 그려지지 않을 모양을
              // 본다(#8126 — 느린 기계에서는 그때가 마지막으로 읽는 1.3초와 겹쳤다).
              const painted = () =>
                new Promise<ReturnType<typeof read>>((done) => {
                  requestAnimationFrame(() => {
                    const last = new ResizeObserver(() => {
                      last.disconnect();
                      done(read());
                    });
                    last.observe(document.body);
                  });
                });
              window.__timelineOlder.openAt("long", target);
              let first: ReturnType<typeof read> = null;
              let last: ReturnType<typeof read> = null;
              /** 그 글이 다 보이지 않는 채 그려진 장의 수. */
              let astray = 0;
              let tinted = false;
              const end = performance.now() + 1_300;
              while (performance.now() < end) {
                last = await painted();
                first ??= last;
                if (last !== null && !last.shown) astray += 1;
                tinted ||= wanted.test(document.querySelector(".landed-surface")?.textContent ?? "");
              }
              return { first, last, astray, tinted };
            },
            { selector: SCROLLER, target: seq }
          );
          const where = `${label(cell)} ${seq}번 ${JSON.stringify(seen)}`;
          expect(seen.last?.shown, `${where}: 그 글이 보인다`).toBe(true);
          expect(seen.first?.shown, `${where}: 처음 보이는 그림부터`).toBe(true);
          expect(seen.astray, `${where}: 그려진 그림마다`).toBe(0);
          expect(seen.tinted, `${where}: 도착 표시`).toBe(true);
          // 앞뒤로 밀 데가 있는 글은 가운데쯤에 선다.
          if (seq >= 260 && seq < 290) expect(seen.last?.offCentre ?? Infinity, `${where}: 가운데`).toBeLessThan((seen.last?.height ?? 0) / 4);
        }
        expect(errors).toEqual([]);
      } finally {
        await close();
      }
    },
    60_000
  );
});

// 지키는 것(#8126): 기계가 느려도, 한 화면을 조금 넘는 짧은 대화는 처음 보이는 그림부터 바닥이고 「최신 메시지로 이동」이 서지 않는다. 앉은 바로 그 프레임에 자리
// 지키기가 뒤이어 돌아 붙을 때의 맨 위 줄로 되돌렸다: 옛 글이 0.5초쯤 보이다가 바닥으로 튀었다(클라우드의 야간 검사, 두 엔진).
describe.skipIf(ENGINES.length === 0)("느린 기계에서 짧은 대화에 들어간다 (#8126)", () => {
  it.each(cells)("처음 보이는 그림부터 바닥이다 — $engine $viewport.width", async (cell) => {
    const { page, close, errors } = await openHarness(cell.engine, cell.viewport, "general", false, true, undefined, true);
    try {
      await page.locator(`${SCROLLER} [data-index]`).first().waitFor({ state: "attached", timeout: 5_000 });
      await wait(page, STAYED_MS);
      const rate = slowRate(8);
      await slowDown(page, rate);
      const seen = await page.evaluate(async (selector) => {
        window.__timelineOlder.open("few");
        const gaps: number[] = [];
        let pills = 0;
        let until = Number.POSITIVE_INFINITY;
        // 보인 뒤 1.5초, 그리고 적어도 12장: 이미 느린 기계를 더 늦춰도 판정할 만큼 본다.
        while (performance.now() < until || gaps.length < 12) {
          await new Promise<void>((done) => {
            requestAnimationFrame(() => {
              // 그리기 직전에 읽는다: 새 관찰자는 목록과 자리 지키기가 바로잡은 뒤에 돈다.
              const last = new ResizeObserver(() => {
                last.disconnect();
                const scroller = document.querySelector<HTMLElement>(selector);
                if (scroller && /few \d/.test(scroller.textContent ?? "") && getComputedStyle(scroller).visibility !== "hidden") {
                  if (gaps.length === 0) until = performance.now() + 1_500;
                  gaps.push(Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight));
                  if (document.querySelector("[data-testid='jump-latest']")) pills += 1;
                }
                done();
              });
              last.observe(document.body);
            });
          });
        }
        const scroller = document.querySelector<HTMLElement>(selector)!;
        return { off: gaps.filter((gap) => gap > 1).length, worst: Math.max(...gaps), frames: gaps.length, pills, overflow: scroller.scrollHeight - scroller.clientHeight };
      }, SCROLLER);
      const where = `${label(cell)} ${rate.toFixed(1)}배 ${JSON.stringify(seen)}`;
      // 넘치지 않으면 맨 위가 곧 바닥이라 잴 것이 없다.
      expect(seen.overflow, where).toBeGreaterThan(100);
      expect({ off: seen.off, pills: seen.pills }, where).toEqual({ off: 0, pills: 0 });
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 40_000);
});

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

type HoldFrame = { foot: number; hand: number; height: number };

/** 맨 위에 온전히 보이는 글과 그 모양(위 여백 · 이름 줄). `seq` 를 주면 그 글. */
const bubbleAt = (page: Page, name: ChannelName, seq?: number) =>
  page.evaluate(
    ({ selector, name, seq }) => {
      const scroller = document.querySelector(selector) as HTMLElement;
      const edge = scroller.getBoundingClientRect().top;
      const rows = [...scroller.querySelectorAll<HTMLElement>("[data-testid='timeline-message']")];
      const row = rows.find((el) => (seq === undefined ? el.getBoundingClientRect().top >= edge : el.dataset.seq === String(seq)));
      return {
        seq: Number(row?.dataset.seq),
        said: row?.textContent?.includes(`${name} ${row.dataset.seq}`) ?? false,
        pad: row ? getComputedStyle(row).paddingTop : null,
        name: row?.querySelector("[data-testid='bubble-name']") != null,
      };
    },
    { selector: SCROLLER, name, seq }
  );

/**
 * `frames` 프레임 동안 그 글이 든 줄의 아래 끝을 **그리기 직전**에 적는다(새 ResizeObserver 는 관찰자 목록의 맨 끝이라 가상 목록과 `scrollHold` 가 바로잡은
 * 뒤에 돈다). `step` 이 있으면 그 사이 사람이 프레임마다 그만큼 위로 굴린다: 진짜 휠처럼 프레임과 프레임 사이에 온다.
 */
const watchFoot = (page: Page, seq: number, frames: number, step = 0): Promise<HoldFrame[]> =>
  page.evaluate(
    async ({ selector, seq, frames, step }) => {
      const scroller = document.querySelector(selector) as HTMLElement;
      const painted: HoldFrame[] = [];
      let hand = 0;
      for (let i = 0; i < frames; i += 1) {
        await new Promise<void>((done) => {
          requestAnimationFrame(() => {
            const last = new ResizeObserver(() => {
              last.disconnect();
              const row = scroller.querySelector(`[data-testid='timeline-message'][data-seq="${seq}"]`)?.closest("[data-item-index]");
              painted.push({ foot: row?.getBoundingClientRect().bottom ?? Number.NaN, hand, height: scroller.scrollHeight });
              done();
            });
            last.observe(scroller);
          });
        });
        await new Promise((done) => setTimeout(done, 0));
        if (step > 0 && i < frames - 30) {
          scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -step }));
          scroller.scrollTop -= step;
          hand += step;
        }
      }
      return painted;
    },
    { selector: SCROLLER, seq, frames, step }
  );

/** 옛 쪽이 붙은 프레임(목록 높이가 한 번에 자란 곳). 없으면 -1. */
const attachedAt = (painted: HoldFrame[]) => painted.findIndex((frame, i) => i > 0 && frame.height - painted[i - 1].height > 500);
/** 그 글이 목록에 있던 프레임. */
const shown = (painted: HoldFrame[]) => painted.filter((frame) => !Number.isNaN(frame.foot));
/** 손이 옮긴 만큼을 뺀, 처음 자리에서 가장 멀리 벗어난 거리(px). */
const strayed = (painted: HoldFrame[]) => Math.max(...shown(painted).map((frame) => Math.abs(frame.foot - painted[0].foot - frame.hand)));

/**
 * 올리는 동안에 쓰는 같은 거리. 옛 쪽이 붙는 때(앞뒤 여섯 프레임)는 한 프레임도 봐주지 않고, 그 밖에서는 **두 프레임을 이어** 벗어난 것만 센다: 처음 그리는
 * 줄은 어림한 높이로 섰다가 다음 프레임에 잰 높이로 바로잡힌다. 빠른 기계에서는 한 프레임 안의 일이라 보이지 않고, CPU 를 8배 늦추거나 CI 가 느리면
 * 한 프레임(28px) 보였다가 돌아온다(#8126 정리 90). 그것은 붙는 일과 무관하고 이 시험이 지키는 것이 아니다.
 */
const strayedWhileClimbing = (painted: HoldFrame[], attached: number) => {
  const off = painted.map((frame) => (Number.isNaN(frame.foot) ? 0 : Math.abs(frame.foot - painted[0].foot - frame.hand)));
  return Math.max(...off.map((far, i) => (Math.abs(i - attached) <= 6 || i === off.length - 1 ? far : Math.min(far, off[i + 1]))));
};

describe.skipIf(ENGINES.length === 0)("옛 쪽이 앞에 붙는 동안 보던 글 (#5641)", () => {
  // 맨 위에 있던 글은 앞에 글이 생기면 모양이 바뀐다. 사람이 바뀌면 위 여백이 서고(0 → 16), 같은 사람이면 이어지는 말풍선이 되어 이름 줄이 사라진다(위 여백 2).
  // 수리 전에는 그만큼(16 · 18px) 한 프레임 밀렸다가 돌아오고, WebKit 은 화면 아래 줄의 몫까지 섞여 어긋난 채 남기도 했다.
  // 긴 글이 섞이면(`mixed`) 폰 폭에서 목록이 한 프레임 그 글을 빼고 그린다. 그 사이 붙들던 글을 놓쳐 쪽마다 16px 올라간 채 남았다.
  const scenes = [
    { name: "turns", before: { pad: "0px", name: true }, after: { pad: "16px", name: true }, gone: 0, widths: [1280, 390] },
    { name: "long", before: { pad: "0px", name: true }, after: { pad: "2px", name: false }, gone: 0, widths: [1280, 390] },
    { name: "mixed", before: { pad: "0px", name: true }, after: { pad: "16px", name: true }, gone: 3, widths: [390] },
  ] as const;
  const holdCells = cells.flatMap((cell) =>
    scenes.filter((scene) => scene.widths.some((width) => width === cell.viewport.width)).map((scene) => ({ ...cell, scene, talk: scene.name }))
  );

  it.each(holdCells)("맨 위에서 기다리면 어느 프레임에도 제자리다 — $talk · $engine $viewport.width", async (cell) => {
    const { name, before, after, gone } = cell.scene;
    const { page, close, errors } = await openHarness(cell.engine, cell.viewport, name, false, true);
    try {
      await settleBottom(page, 10);
      await page.evaluate(() => window.__timelineOlder.setDelays({ older: 500 }));
      // 두 쪽을 이어 불러온다: 어긋남이 쌓이지 않는다.
      for (let round = 1; round <= 2; round += 1) {
        await setTop(page, 0);
        await wait(page, 200);
        const top = await bubbleAt(page, name);
        expect(top, `${label(cell)} ${round}쪽 전`).toEqual({ seq: 301 - 50 * round, said: true, ...before });
        const painted = await watchFoot(page, top.seq, 90);
        expect(attachedAt(painted), `${label(cell)} ${round}쪽이 재는 동안 붙었다 ${JSON.stringify(await requests(page))}`).toBeGreaterThan(0);
        expect(await bubbleAt(page, name, top.seq), `${label(cell)} ${round}쪽 뒤`).toEqual({ seq: top.seq, said: true, ...after });
        expect(strayed(painted), `${label(cell)} ${round}쪽: 보던 글이 벗어난 거리`).toBeLessThanOrEqual(1);
        expect(painted.length - shown(painted).length, `${label(cell)} ${round}쪽: 보던 글이 목록에 없던 프레임`).toBeLessThanOrEqual(gone);
      }
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 40_000);

  /** 사람이 프레임마다 4px 씩 올리는 중에 옛 쪽이 붙는다. 마지막 30프레임은 손을 뗀 뒤다. */
  const climbWhileAttaching = async (page: Page, name: ChannelName, at: string): Promise<HoldFrame[]> => {
    await settleBottom(page, 10);
    await page.evaluate(() => window.__timelineOlder.setDelays({ older: 900 }));
    // 옛 쪽을 부를 때까지 올라간다. 그때는 맨 위까지의 줄이 모두 그려져 있다.
    for (let i = 0; i < 60 && (await requests(page)).length === 0; i += 1) {
      await page.evaluate((selector) => {
        (document.querySelector(selector) as HTMLElement).scrollTop -= 150;
      }, SCROLLER);
      await wait(page, 40);
    }
    await setTop(page, 500);
    await wait(page, 200);
    const top = await bubbleAt(page, name);
    const painted = await watchFoot(page, top.seq, 130, 4);
    const attached = attachedAt(painted);
    // 붙기 앞의 프레임이 하나는 있어야 견준다. 느린 기계에서는 부른 뒤 몇 프레임 만에 붙는다(CPU 8배에서 다섯째).
    expect(attached, `${at} 올리는 중에 붙었다`).toBeGreaterThan(0);
    expect(attached, `${at} 올리는 중에 붙었다`).toBeLessThan(90);
    return painted;
  };

  it.each(cells.filter((cell) => cell.viewport.width === 1280))("위로 올리는 중에 붙어도 손이 옮긴 만큼만 움직인다 — $engine $viewport.width", async (cell) => {
    const { page, close, errors } = await openHarness(cell.engine, cell.viewport, "turns", false, true);
    try {
      const painted = await climbWhileAttaching(page, "turns", label(cell));
      expect(strayedWhileClimbing(painted, attachedAt(painted)), `${label(cell)} 손과 어긋난 거리`).toBeLessThanOrEqual(2);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);

  // 아이폰의 목록은 메울 높이를 여백에 모아 두었다가 손이 멎은 뒤 한꺼번에 스크롤로 옮긴다. 그것을 사람의 스크롤로 세면 같은 거리를 또 옮겨 보던 글이 사라졌다.
  // 거기서는 붙들지 않으므로(`settlesLater`) 맨 위 글의 여백 · 이름 줄이 바뀐 만큼은 남는다.
  it.skipIf(!ENGINES.includes("webkit"))("아이폰: 위로 올리는 중에 붙어도 손을 뗀 뒤 보던 글이 뛰지 않는다 — webkit 390", async () => {
    const { page, close, errors } = await openHarness("webkit", { width: 390, height: 844 }, "mixed", false, true, IPHONE);
    try {
      const painted = await climbWhileAttaching(page, "mixed", "아이폰");
      const last = painted[painted.length - 1];
      const rested = painted.filter((frame) => frame.hand === last.hand);
      expect(rested.length, "손을 뗀 뒤의 프레임").toBeGreaterThan(20);
      expect(Math.max(...rested.map((frame) => Math.abs(frame.foot - rested[0].foot))), "손을 뗀 뒤 보던 글이 움직인 거리").toBeLessThanOrEqual(2);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);
});
