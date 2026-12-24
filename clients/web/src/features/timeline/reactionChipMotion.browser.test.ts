import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 반응 칩의 움직임 (#6847, 장면 R-1 ~ R-4) — 실제 엔진(설치된 WebKit · Chromium 전부)이 그린 칩의 움직임을 숫자로 잰다.
//
// 하네스(`measure/reactionMotion.harness.tsx`)는 진짜 `ReactionChips` 와, 대화 목록이 반응 지도를 바꾸는 바로 그 문
// (`ingestReactionChange`)을 쓴다. 움직임은 벽시계로 표본을 뜨지 않는다: 요소의 애니메이션을 멈추고 `currentTime` 을 옮겨 가며
// 계산된 변형 · 불투명도를 읽는다(부하에 흔들리지 않는다). 엔진이 하나도 없으면 건너뛴다(다른 브라우저 시험과 같은 규약).
// =============================================================================

type Rig = { engine: EngineName; browser: Browser; origin: string };
const rigs: Rig[] = [];
let server: ViteDevServer | null = null;
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-reaction-motion-vite-"));
  server = await createServer({
    cacheDir,
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    plugins: [{ name: "reaction-motion-fixture", configureServer(vite) {
      vite.middlewares.use("/__reaction-motion", async (_req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml("/__reaction-motion", `<!doctype html><html lang="ko"><head><style>
          html,body{margin:0}#root{margin:24px}
          #scroller{height:480px;overflow-y:auto;width:560px}
          [data-testid="message-row"]{padding:4px 8px}[data-testid="message-row"] p{margin:0}
          </style></head><body><div id="root"></div><script type="module">import '/measure/reactionMotion.harness.tsx';</script></body></html>`));
      });
    } }],
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("browser test port missing");
  const playwright = await import("playwright");
  for (const engine of ENGINES) rigs.push({ engine, browser: await playwright[engine].launch({ headless: true }), origin: `http://127.0.0.1:${address.port}` });
}, 180_000);

afterAll(async () => {
  for (const rig of rigs) await rig.browser.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

// 페이지 안의 잼 도구. 문자열로 심는다(시험 파일의 함수는 페이지로 넘어가지 않는다).
const PROBE = `
window.probe = {
  chip(row, emoji) { return document.querySelector('[data-row="' + row + '"] [data-testid="reaction-chip"][data-emoji="' + emoji + '"]'); },
  glyph(row, emoji) { const c = window.probe.chip(row, emoji); return c && c.firstElementChild; },
  rollIn(row, emoji) { const c = window.probe.chip(row, emoji); return c && c.querySelector('[data-count-roll="in"]'); },
  rollOut(row, emoji) { const c = window.probe.chip(row, emoji); return c && c.querySelector('[data-count-roll="out"]'); },
  ghost(row, emoji) { return document.querySelector('[data-row="' + row + '"] [data-testid="reaction-chip-leaving"][data-emoji="' + emoji + '"]'); },
  add(row) { return document.querySelector('[data-row="' + row + '"] [data-testid="reaction-add"]'); },
  rowBox(row) { return document.querySelector('[data-row="' + row + '"] [data-testid="reaction-chips"]'); },
  anims(el) { return el ? el.getAnimations() : []; },
  info(el) {
    return window.probe.anims(el).filter((a) => a.constructor.name === 'CSSAnimation').map((a) => {
      const t = a.effect.getTiming();
      const props = new Set();
      for (const k of a.effect.getKeyframes()) for (const p of Object.keys(k)) if (!['offset', 'computedOffset', 'easing', 'composite'].includes(p)) props.add(p);
      return { duration: Number(t.duration), delay: Number(t.delay), props: [...props].sort() };
    });
  },
  at(el, t) {
    for (const a of el.getAnimations()) { a.pause(); a.currentTime = t; }
    const cs = getComputedStyle(el);
    const m = new DOMMatrixReadOnly(cs.transform === 'none' ? undefined : cs.transform);
    return { scale: m.a, ty: m.f, opacity: Number(cs.opacity) };
  },
  sweep(el, from, to, step) { const out = []; for (let t = from; t <= to + 0.001; t += step) out.push({ t, ...window.probe.at(el, t) }); return out; },
  finishAll() { for (const a of document.getAnimations()) a.finish(); },
  props() { const s = new Set(); for (const el of document.querySelectorAll('[data-testid="reaction-chips"], [data-testid="reaction-chips"] *')) for (const i of window.probe.info(el)) for (const p of i.props) s.add(p); return [...s].sort(); },
  // 칩 줄 안의 모든 움직임(전이 포함)이 건드리는 속성 가운데 자리 · 크기를 바꾸는 것.
  layoutProps() {
    const layout = /^(width|height|min|max|margin|padding|top|left|right|bottom|inset|gap|flex|grid|font|lineHeight|letterSpacing|border(Top|Right|Bottom|Left)?Width)/;
    const s = new Set();
    for (const el of document.querySelectorAll('[data-testid="reaction-chips"], [data-testid="reaction-chips"] *'))
      for (const a of el.getAnimations()) for (const k of a.effect.getKeyframes()) for (const p of Object.keys(k)) if (layout.test(p)) s.add(p);
    return [...s].sort();
  },
  animatedChips(row) { return [...document.querySelectorAll('[data-row="' + row + '"] [data-testid="reaction-chip"]')].filter((el) => el.getAnimations().length > 0).map((el) => el.getAttribute('data-emoji')); },
  delays(row) { return [...document.querySelectorAll('[data-row="' + row + '"] [data-testid="reaction-chip"]')].filter((el) => el.getAnimations().length > 0).map((el) => Math.max(...el.getAnimations().map((a) => Number(a.effect.getTiming().delay)))); },
  top(sel) { const el = document.querySelector(sel); return el ? el.getBoundingClientRect().top : null; },
  box(el) { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; },
  settledEverywhere() { return document.getAnimations().length; },
};`;

async function open(rig: Rig, options: { reducedMotion?: "reduce" | "no-preference" } = {}): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const context = await rig.browser.newContext({ viewport: { width: 900, height: 700 }, locale: "ko-KR", reducedMotion: options.reducedMotion ?? "no-preference" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${rig.origin}/__reaction-motion`);
  await page.waitForFunction(() => (window as unknown as { rx?: { ready: boolean } }).rx?.ready === true);
  await page.addScriptTag({ content: PROBE });
  return { page, errors, close: () => context.close() };
}

type Sample = { scale: number; ty: number; opacity: number };
type Info = { duration: number; delay: number; props: string[] };
type Box = { x: number; y: number; w: number; h: number };
/** 페이지 안의 `window.probe`(위 PROBE) 와 `window.rx`(하네스) 의 모양. */
interface Probe {
  chip(row: number, emoji: string): HTMLElement | null;
  glyph(row: number, emoji: string): HTMLElement | null;
  rollIn(row: number, emoji: string): HTMLElement | null;
  rollOut(row: number, emoji: string): HTMLElement | null;
  ghost(row: number, emoji: string): HTMLElement | null;
  add(row: number): HTMLElement | null;
  rowBox(row: number): HTMLElement | null;
  info(el: Element | null): Info[];
  at(el: Element | null, t: number): Sample;
  sweep(el: Element | null, from: number, to: number, step: number): Array<Sample & { t: number }>;
  finishAll(): void;
  props(): string[];
  layoutProps(): string[];
  animatedChips(row: number): string[];
  delays(row: number): number[];
  top(selector: string): number | null;
  box(el: Element | null): Box;
  settledEverywhere(): number;
}
interface Rx {
  apply(changes: Array<Record<string, unknown>>): void;
  load(changes: Array<Record<string, unknown>>): void;
  toggle(row: number, emoji: string): void;
  remount(): void;
}
type P = { probe: Probe; rx: Rx };
/** 페이지에서 `fn` 을 돌린다(`window.probe` · `window.rx` 를 받는다). */
function inPage<T>(page: Page, fn: (w: P, arg: unknown) => T, arg?: unknown): Promise<T> {
  return page.evaluate(([source, value]) => {
    const run = new Function("w", "arg", `return (${source})(w, arg);`) as (w: unknown, arg: unknown) => T;
    return run(window, value);
  }, [fn.toString(), arg] as const);
}

const near = (value: number, want: number, tol: number) => Math.abs(value - want) <= tol;

const each = async (body: (rig: Rig) => Promise<void>) => {
  for (const rig of rigs) await body(rig);
};

describe("반응 칩의 움직임 — 실제 엔진 (#6847)", () => {
  it.skipIf(ENGINES.length === 0)("R-1 내가 닮(첫 칩): 60% → 105 ~ 107% → 100%(240ms), 불투명도 120ms, 아래 글은 첫 프레임에 최종 자리, 「+」는 180ms 불투명도", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        // 내 손으로 단 반응은 그 행 위의 포인터에서 온다: 행을 올린 채로 잰다(숨은 「+」는 움직이지 않는다 — 아래 M-3).
        await page.hover('[data-row="0"] p');
        const result = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          const belowBefore = p.top('[data-row="1"]');
          rx.toggle(0, "👍");
          const belowFirst = p.top('[data-row="1"]');
          const chip = p.chip(0, "👍");
          const info = p.info(chip);
          const plusInfo = p.info(p.add(0));
          // 불투명도(120ms)를 먼저 잰다: 끝난 움직임은 목록에서 빠져 되감을 수 없다.
          const fadeAt0 = p.at(chip, 0).opacity;
          const fadeAt120 = p.at(chip, 120).opacity;
          const sweep = p.sweep(chip, 0, 240, 4);
          p.finishAll();
          const belowFinal = p.top('[data-row="1"]');
          return { belowBefore, belowFirst, belowFinal, info, plusInfo, sweep, fadeAt0, fadeAt120 };
        });
        expect(result.info.map((i) => i.duration).sort(), `${at} 칩 움직임 길이`).toEqual([120, 240]);
        expect(near(result.sweep[0].scale, 0.6, 0.005), `${at} 출발 ${result.sweep[0].scale}`).toBe(true);
        const peak = Math.max(...result.sweep.map((s) => s.scale));
        expect(peak, `${at} 꼭대기`).toBeGreaterThanOrEqual(1.05);
        expect(peak, `${at} 꼭대기`).toBeLessThanOrEqual(1.07);
        expect(near(result.sweep[result.sweep.length - 1].scale, 1, 0.001), `${at} 끝`).toBe(true);
        expect(result.fadeAt0, `${at} 불투명도 출발`).toBeLessThan(0.05);
        expect(result.fadeAt120, `${at} 불투명도 120ms`).toBeGreaterThan(0.99);
        expect(result.belowFirst, `${at} 줄이 자랐다`).toBeGreaterThan(result.belowBefore as number);
        expect(result.belowFirst, `${at} 아래 글은 첫 프레임에 최종 자리`).toBe(result.belowFinal);
        expect(result.plusInfo, `${at} 「+」 옅게 따라 뜸`).toEqual([{ duration: 180, delay: 0, props: ["opacity"] }]);
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("(M-3) 줄 보기 · 올리지 않은 행에 첫 반응이 실시간으로 들어와도 숨은 「+」는 떠오르지 않고, 올리면 보인다", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        // 포인터는 다른 행(5) 위: 행 0은 올리지 않았고 행 안에 초점도 없다.
        await page.hover('[data-row="5"] p');
        const hidden = await inPage(page, (w) => {
          const p = w.probe;
          w.rx.apply([{ row: 0, emoji: "👍", action: "added", member: 1, source: "live" }]);
          const add = p.add(0);
          const chipMoves = p.info(p.chip(0, "👍")).length;
          const info = p.info(add);
          // 등장 움직임 길이(180ms)의 가운데 · 끝에서 엔진이 계산한 불투명도.
          const mid = p.at(add, 90).opacity;
          const end = p.at(add, 179).opacity;
          return { info, mid, end, chipMoves, events: getComputedStyle(add!).pointerEvents };
        });
        expect(hidden.chipMoves, `${at} 칩은 실시간 등장 움직임을 탄다(장면이 실제로 돌았다)`).toBeGreaterThan(0);
        expect(hidden.info, `${at} 숨은 「+」에 걸린 움직임`).toEqual([]);
        expect([hidden.mid, hidden.end], `${at} 숨은 「+」의 불투명도`).toEqual([0, 0]);
        expect(hidden.events, `${at} 숨은 「+」는 눌리지 않는다`).toBe("none");
        await page.hover('[data-row="0"] p');
        await page.waitForTimeout(400);
        const shown = await inPage(page, (w) => {
          const add = w.probe.add(0)!;
          return { opacity: Number(getComputedStyle(add).opacity), events: getComputedStyle(add).pointerEvents };
        });
        expect(shown.opacity, `${at} 올린 행의 「+」 불투명도`).toBeGreaterThan(0.99);
        expect(shown.events, `${at} 올린 행의 「+」는 눌린다`).not.toBe("none");
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("R-2 숫자 오름(내 손): 칩 상자 · 이웃 이동 0px, 이모지 122%(±2) 240ms, 숫자는 아래에서 한 칸 180ms. 자릿수가 바뀌면 폭은 첫 프레임에 바뀐다", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        // 처음 불러온 것처럼(움직임 0): 👍 3 · 🎉 1, 그리고 9 명이 단 👀.
        await inPage(page, (w) => {
          const rx = w.rx;
          const changes = [];
          for (const n of [1, 2, 3]) changes.push({ row: 0, emoji: "👍", action: "added", member: n, source: "initial" });
          changes.push({ row: 0, emoji: "🎉", action: "added", member: 1, source: "initial" });
          for (let n = 1; n <= 9; n += 1) changes.push({ row: 0, emoji: "👀", action: "added", member: n, source: "initial" });
          rx.apply(changes);
        });
        const result = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          const quietBefore = p.settledEverywhere();
          const chip = p.chip(0, "👍");
          const before = p.box(chip);
          const neighbourBefore = p.box(p.chip(0, "🎉"));
          rx.toggle(0, "👍");
          const glyphInfo = p.info(p.glyph(0, "👍"));
          const inInfo = p.info(p.rollIn(0, "👍"));
          const glyphSweep = p.sweep(p.glyph(0, "👍"), 0, 240, 2);
          const inAt0 = p.at(p.rollIn(0, "👍"), 0);
          const inHeight = p.rollIn(0, "👍")!.getBoundingClientRect().height;
          const outAt180 = p.at(p.rollOut(0, "👍"), 180);
          const mid = p.box(p.chip(0, "👍"));
          const neighbourMid = p.box(p.chip(0, "🎉"));
          const chipAnims = p.info(p.chip(0, "👍")).length;
          p.finishAll();
          // 9 → 10: 자릿수가 바뀐다.
          const eyesBefore = p.box(p.chip(0, "👀"));
          rx.toggle(0, "👀");
          const eyesFirst = p.box(p.chip(0, "👀"));
          p.finishAll();
          const eyesFinal = p.box(p.chip(0, "👀"));
          return { quietBefore, before, neighbourBefore, glyphInfo, inInfo, glyphSweep, inAt0, inHeight, outAt180, mid, neighbourMid, chipAnims, eyesBefore, eyesFirst, eyesFinal };
        });
        expect(result.quietBefore, `${at} 처음 불러오기는 움직이지 않는다`).toBe(0);
        // 숫자 한 칸(180ms)이 먼저 끝나도 이모지 튐(240ms)은 끊기지 않는다: 튐을 멈춰 두고 숫자 한 칸만 끝낸다.
        await inPage(page, (w) => {
          const rx = w.rx;
          rx.apply([{ row: 0, emoji: "🎉", action: "added", member: 2, source: "initial" }]);
          rx.toggle(0, "🎉");
          const p = w.probe;
          for (const a of p.glyph(0, "🎉")!.getAnimations()) a.pause();
          for (const a of p.rollOut(0, "🎉")!.getAnimations()) a.finish();
          for (const a of p.rollIn(0, "🎉")!.getAnimations()) a.finish();
        });
        await page.waitForFunction(() => document.querySelector('[data-row="0"] [data-emoji="🎉"] [data-count-roll]') === null);
        const bumpKept = await inPage(page, (w) => w.probe.info(w.probe.glyph(0, "🎉")).map((i) => i.duration));
        expect(bumpKept, `${at} 숫자 한 칸이 끝난 뒤에도 이모지 튐이 남아 있다`).toEqual([240]);
        expect(result.mid.w, `${at} 칩 폭`).toBe(result.before.w);
        expect(result.mid.h, `${at} 칩 높이`).toBe(result.before.h);
        expect(result.neighbourMid.x, `${at} 이웃 칩`).toBe(result.neighbourBefore.x);
        expect(result.chipAnims, `${at} 칩 상자는 움직이지 않는다`).toBe(0);
        expect(result.glyphInfo.map((i) => i.duration), `${at} 이모지 튐 길이`).toEqual([240]);
        const peak = Math.max(...result.glyphSweep.map((s) => s.scale));
        expect(near(peak, 1.22, 0.02), `${at} 이모지 꼭대기 ${peak}`).toBe(true);
        expect(result.inInfo.map((i) => i.duration), `${at} 숫자 한 칸 길이`).toEqual([180]);
        expect(near(result.inAt0.ty, result.inHeight, 0.5), `${at} 새 숫자는 자기 높이만큼 아래에서 ${result.inAt0.ty}/${result.inHeight}`).toBe(true);
        expect(result.inAt0.opacity, `${at} 새 숫자 출발 불투명도`).toBeLessThan(0.05);
        expect(result.outAt180.ty, `${at} 옛 숫자는 위로`).toBeLessThan(0);
        expect(result.eyesFirst.w, `${at} 자릿수가 바뀌면 폭은 첫 프레임에 최종값`).toBe(result.eyesFinal.w);
        expect(result.eyesFinal.w, `${at} 두 자리가 더 넓다`).toBeGreaterThan(result.eyesBefore.w);
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("R-3 뗌: 숫자는 위에서 한 칸 180ms, 마지막 칩은 90%로 줄며 옅어지고 120ms 뒤 자리가 닫힌다(「+」도 같이), 넘침 0", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        await inPage(page, (w) => {
          const rx = w.rx;
          // 수는 2부터 보인다(2판 R-1 · R-4, #6974): 숫자 한 칸은 3 → 2로 잰다(1 ↔ 2는 숫자 칸이 서거나 빠져 한 칸 넘김이 없다).
          rx.apply([
            { row: 0, emoji: "👍", action: "added", member: "me", source: "initial" },
            { row: 0, emoji: "👍", action: "added", member: 1, source: "initial" },
            { row: 0, emoji: "👍", action: "added", member: 2, source: "initial" },
            { row: 2, emoji: "🙏", action: "added", member: "me", source: "initial" },
          ]);
        });
        const down = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          rx.toggle(0, "👍");
          const inAt0 = p.at(p.rollIn(0, "👍"), 0);
          const height = p.rollIn(0, "👍")!.getBoundingClientRect().height;
          const info = p.info(p.rollIn(0, "👍"));
          const glyph = p.info(p.glyph(0, "👍")).length;
          return { inAt0, height, info, glyph };
        });
        expect(near(down.inAt0.ty, -down.height, 0.5), `${at} 새 숫자는 위에서 ${down.inAt0.ty}`).toBe(true);
        expect(down.info.map((i) => i.duration), `${at} 숫자 한 칸 길이`).toEqual([180]);
        expect(down.glyph, `${at} 뗌에는 이모지가 튀지 않는다`).toBe(0);
        const gone = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          const belowBefore = p.top('[data-row="3"]');
          rx.toggle(2, "🙏");
          const ghost = p.ghost(2, "🙏");
          const chipLeft = p.chip(2, "🙏") !== null;
          const info = p.info(ghost);
          const sweep = p.sweep(ghost, 0, 120, 4);
          const plusDuring = p.add(2) !== null;
          const belowDuring = p.top('[data-row="3"]');
          return { chipLeft, ghostAria: ghost?.getAttribute("aria-hidden") ?? null, info, sweep, plusDuring, belowBefore, belowDuring };
        });
        expect(gone.chipLeft, `${at} 칩 단추는 바로 빠진다(누름 · 낭독 0)`).toBe(false);
        expect(gone.ghostAria, `${at} 그림자는 낭독 밖`).toBe("true");
        expect(gone.info.map((i) => i.duration), `${at} 사라짐 길이`).toEqual([120]);
        expect(Math.max(...gone.sweep.map((s) => s.scale)), `${at} 넘침 0`).toBeLessThanOrEqual(1.0001);
        const end = gone.sweep[gone.sweep.length - 1];
        expect(near(end.scale, 0.9, 0.001) && end.opacity < 0.01, `${at} 끝 ${end.scale}/${end.opacity}`).toBe(true);
        expect(gone.plusDuring, `${at} 「+」는 그림자와 함께 남는다`).toBe(true);
        expect(gone.belowDuring, `${at} 그 사이 자리는 그대로`).toBe(gone.belowBefore);
        await inPage(page, (w) => { for (const a of document.getAnimations()) a.play(); void w; });
        await page.waitForFunction(() => document.querySelector('[data-row="2"] [data-testid="reaction-chips"]') === null);
        await page.waitForTimeout(300);
        const after = await inPage(page, (w) => {
          const p = w.probe;
          return { plus: p.add(2) !== null, below: p.top('[data-row="3"]'), anims: p.settledEverywhere() };
        });
        expect(after.plus, `${at} 「+」도 같이 빠진다`).toBe(false);
        expect(after.below, `${at} 자리가 닫혔다`).toBeLessThan(gone.belowBefore as number);
        expect(after.anims, `${at} 끝난 뒤 남은 움직임`).toBe(0);
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("R-4 남의 반응: 새 칩 90% → 100% · 옅게 180ms, 최댓값 100% 이하. 숫자만 오를 때 이모지는 그대로", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        const r = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          rx.apply([{ row: 0, emoji: "🎉", action: "added", member: 1, source: "live" }]);
          const chip = p.chip(0, "🎉");
          const info = p.info(chip);
          const sweep = p.sweep(chip, 0, 180, 4);
          p.finishAll();
          // 1 → 2는 숫자 칸이 바로 선다(2판: 수는 2부터, #6974). 한 칸 넘김은 2 → 3으로 잰다.
          rx.apply([{ row: 0, emoji: "🎉", action: "added", member: 2, source: "live" }]);
          const boundary = p.info(p.rollIn(0, "🎉")).length;
          p.finishAll();
          rx.apply([{ row: 0, emoji: "🎉", action: "added", member: 3, source: "live" }]);
          const glyph = p.info(p.glyph(0, "🎉")).length;
          const roll = p.info(p.rollIn(0, "🎉")).map((i: { duration: number }) => i.duration);
          const box = p.info(p.chip(0, "🎉")).length;
          return { info, sweep, glyph, roll, box, boundary };
        });
        expect(r.boundary, `${at} 1 → 2는 한 칸 넘김 없이 숫자 칸이 선다`).toBe(0);
        expect(r.info, `${at} 조용히 뜸`).toEqual([{ duration: 180, delay: 0, props: ["opacity", "transform"] }]);
        expect(near(r.sweep[0].scale, 0.9, 0.001) && r.sweep[0].opacity < 0.01, `${at} 출발`).toBe(true);
        expect(Math.max(...r.sweep.map((s) => s.scale)), `${at} 넘침 0`).toBeLessThanOrEqual(1.0001);
        expect(r.glyph, `${at} 남이 올린 숫자에 이모지는 움직이지 않는다`).toBe(0);
        expect(r.box, `${at} 칩 상자도 그대로`).toBe(0);
        expect(r.roll, `${at} 숫자만 한 칸`).toEqual([180]);
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("동시 상한: 8개가 한꺼번에 오면 움직이는 칩은 정확히 3개(0 · 40 · 80ms), 나머지 5개는 움직임 0", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        const r = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          const emojis = ["👍", "✅", "🙏", "🎉", "👀", "😄", "🔥", "💯"];
          rx.apply(emojis.map((emoji, n) => ({ row: 1, emoji, action: "added", member: n + 1, source: "live" })));
          return { animated: p.animatedChips(1), delays: p.delays(1), total: document.querySelectorAll('[data-row="1"] [data-testid="reaction-chip"]').length };
        });
        expect(r.total, `${at} 칩 8개가 모두 섰다`).toBe(8);
        expect(r.animated, `${at} 움직이는 칩`).toEqual(["👍", "✅", "🙏"]);
        expect(r.delays, `${at} 차례 간격`).toEqual([0, 40, 80]);
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("한 번만: 내 누름 + 되돌아온 같은 변화 = 1번, 처음 불러오기 · 다시 그리기 · 1초 지난 변화 = 0번", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        const r = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          rx.toggle(0, "👍");
          const first = p.animatedChips(0).length;
          p.finishAll();
          // 서버가 되돌려 보낸 같은 변화.
          rx.apply([{ row: 0, emoji: "👍", action: "added", member: "me", source: "live" }]);
          const echo = p.settledEverywhere();
          rx.apply([{ row: 1, emoji: "🎉", action: "added", member: 1, source: "initial" }, { row: 1, emoji: "🙏", action: "added", member: 2, source: "backfill" }]);
          const initial = p.settledEverywhere();
          // 대화를 열 때 · 다시 맞출 때: 스냅숏이 지도를 문 밖에서 통째로 바꾼다(새 칩 · 숫자 오름 · 사라짐).
          rx.load([
            { row: 6, emoji: "👍", action: "added", member: 1 },
            { row: 0, emoji: "👍", action: "added", member: 2 },
            { row: 1, emoji: "🎉", action: "removed", member: 1 },
          ]);
          const opened = p.settledEverywhere() + (p.ghost(1, "🎉") === null ? 0 : 1);
          rx.apply([{ row: 3, emoji: "✅", action: "added", member: 1, source: "live" }]);
          rx.remount();
          const remount = p.settledEverywhere();
          rx.apply([{ row: 4, emoji: "✅", action: "added", member: 1, source: "live", ageMs: 1500 }]);
          const stale = p.settledEverywhere();
          rx.apply([{ row: 5, emoji: "✅", action: "added", member: 1, source: "live", ageMs: 200 }]);
          const fresh = p.animatedChips(5).length;
          return { first, echo, initial, opened, remount, stale, fresh };
        });
        expect(r.first, `${at} 내 누름`).toBe(1);
        expect(r.echo, `${at} 되돌아온 같은 변화`).toBe(0);
        expect(r.initial, `${at} 처음 불러오기 · 올려 읽기`).toBe(0);
        expect(r.opened, `${at} 스냅숏 · 다시 맞추기(문 밖에서 지도가 바뀜)`).toBe(0);
        expect(r.remount, `${at} 줄이 다시 그려질 때`).toBe(0);
        expect(r.stale, `${at} 1초 지난 변화`).toBe(0);
        expect(r.fresh, `${at} 대조: 0.2초 된 변화는 움직인다`).toBe(1);
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("스크롤 중 · 화면 밖은 0. 바닥에서 첫 칩이 줄을 키운 바로 뒤의 도착은 움직인다", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        const offscreen = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          rx.apply([{ row: 29, emoji: "👍", action: "added", member: 1, source: "live" }]);
          return { shown: p.chip(29, "👍") !== null, anims: p.settledEverywhere() };
        });
        expect(offscreen.shown, `${at} 화면 밖 줄에도 칩은 선다`).toBe(true);
        expect(offscreen.anims, `${at} 화면 밖 줄은 움직이지 않는다`).toBe(0);
        // 스크롤과 도착을 페이지 안에서 잇는다. 밖에서 기다렸다가 부르면 느린 기계에서 「스크롤 중」 창(150ms)이 먼저 닫힌다.
        const during = await inPage(page, async (w) => {
          const p = w.probe;
          const rx = w.rx;
          const scroller = document.getElementById("scroller")!;
          const scrolled = new Promise((done) => scroller.addEventListener("scroll", () => done(null), { once: true }));
          scroller.scrollTop = 40;
          await scrolled;
          rx.apply([{ row: 3, emoji: "🎉", action: "added", member: 1, source: "live" }]);
          return { shown: p.chip(3, "🎉") !== null, anims: p.settledEverywhere() };
        });
        expect(during.shown, `${at} 스크롤 중에도 칩은 선다`).toBe(true);
        expect(during.anims, `${at} 스크롤 중 도착은 바로 선다`).toBe(0);
        await page.waitForTimeout(400);
        const quiet = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          rx.apply([{ row: 4, emoji: "🎉", action: "added", member: 1, source: "live" }]);
          return p.animatedChips(4).length;
        });
        expect(quiet, `${at} 대조: 스크롤이 멎은 뒤 도착은 움직인다`).toBe(1);
        // 바닥: 마지막 줄에 첫 칩이 생기면 줄이 자라고 바닥 붙이기가 스크롤을 옮긴다. 그 직후 같은 줄의 다음 도착도 움직여야 한다.
        await page.evaluate(() => { const s = document.getElementById("scroller")!; s.scrollTop = s.scrollHeight; });
        await page.waitForTimeout(400);
        await inPage(page, (w) => { w.rx.apply([{ row: 28, emoji: "👍", action: "added", member: 1, source: "live" }]); });
        await page.waitForTimeout(40);
        const bottom = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          const s = document.getElementById("scroller")!;
          const atBottom = s.scrollHeight - s.scrollTop - s.clientHeight;
          rx.apply([{ row: 28, emoji: "🎉", action: "added", member: 2, source: "live" }]);
          return { atBottom, anims: p.animatedChips(28) };
        });
        expect(bottom.atBottom, `${at} 바닥 붙이기가 바닥을 지켰다`).toBeLessThanOrEqual(1);
        expect(bottom.anims, `${at} 바닥 붙이기는 스크롤 중이 아니다`).toContain("🎉");
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("끊을 수 있어요: 달았다 바로 떼면 앞의 움직임이 끊기고 끝 상태가 맞다. 끝난 뒤 남은 움직임 0. 움직이는 속성은 변형 · 불투명도뿐", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig);
      const at = `[${rig.engine}]`;
      try {
        const r = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          rx.apply([{ row: 1, emoji: "🙏", action: "added", member: 1, source: "initial" }]);
          rx.toggle(0, "👍");
          rx.toggle(1, "🙏");
          const props = new Set<string>(p.props());
          const layout = new Set<string>(p.layoutProps());
          rx.toggle(0, "👍");
          rx.toggle(1, "🙏");
          for (const x of p.props()) props.add(x);
          for (const x of p.layoutProps()) layout.add(x);
          return { layout: [...layout], chip0: p.chip(0, "👍") !== null, ghost0: p.ghost(0, "👍") !== null, text1: p.chip(1, "🙏")?.getAttribute("data-mine"), props: [...props].sort() };
        });
        expect(r.chip0, `${at} 뗀 칩은 단추가 아니다`).toBe(false);
        expect(r.ghost0, `${at} 떼는 움직임으로 바뀌었다`).toBe(true);
        expect(r.text1, `${at} 끝 상태(내 것 아님)`).toBe("false");
        expect(r.props, `${at} 이 칸이 붙인 움직임의 속성`).toEqual(["opacity", "transform"]);
        expect(r.layout, `${at} 자리 · 크기를 움직이는 것(전이 포함)`).toEqual([]);
        await page.waitForTimeout(1_200);
        const after = await inPage(page, (w) => {
          const p = w.probe;
          return { anims: p.settledEverywhere(), ghost: p.ghost(0, "👍") !== null, row0: p.rowBox(0) !== null, count: p.chip(1, "🙏")?.textContent };
        });
        // 수는 2부터(2판 R-4, #6974): 하나뿐인 🙏은 숫자 없이 이모지만.
        expect(after, `${at} 끝난 뒤`).toEqual({ anims: 0, ghost: false, row0: false, count: "🙏" });
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("동작 줄이기: 움직임 0, 상태는 바로 선다(마지막 칩을 떼면 그림자 없이 자리가 닫힌다)", async () => {
    await each(async (rig) => {
      const { page, errors, close } = await open(rig, { reducedMotion: "reduce" });
      const at = `[${rig.engine}]`;
      try {
        const r = await inPage(page, (w) => {
          const p = w.probe;
          const rx = w.rx;
          rx.toggle(0, "👍");
          const added = { shown: p.chip(0, "👍") !== null, anims: p.settledEverywhere() };
          rx.apply([{ row: 0, emoji: "👍", action: "added", member: 1, source: "live" }, { row: 1, emoji: "🎉", action: "added", member: 1, source: "live" }]);
          const others = p.settledEverywhere();
          rx.toggle(1, "🎉");
          const bumped = p.settledEverywhere();
          rx.apply([{ row: 1, emoji: "🎉", action: "removed", member: 1, source: "live" }, { row: 1, emoji: "🎉", action: "removed", member: "me", source: "live" }]);
          return { added, others, bumped, row1: p.rowBox(1) !== null, ghost: p.ghost(1, "🎉") !== null };
        });
        expect(r, `${at} 동작 줄이기`).toEqual({ added: { shown: true, anims: 0 }, others: 0, bumped: 0, row1: false, ghost: false });
        expect(errors, `${at} 페이지 오류`).toEqual([]);
      } finally { await close(); }
    });
  }, 120_000);
});
