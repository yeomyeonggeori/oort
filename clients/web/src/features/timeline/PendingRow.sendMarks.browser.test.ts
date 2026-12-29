import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { acquireBrowser, serveStaticAssets, type StaticServerHandle } from "@/testing/browserRig";
import type { HarnessRow, HarnessState } from "./sendMarks.harness";

/**
 * 보내기 표시의 자리와 줄 높이 — 실제 Chromium에서 px로 잰다 (#6852, 보내기 시안 12-10 3판 · owner 확정 2026-12-11).
 *
 * 진짜 `PendingRow`(재는 훅 포함)를 묶은 시험대(`sendMarks.harness.tsx`)를 창 폭 340 · 560(좁은 창, 누르는 면 44) · 1000(넓은 창, 24)에서
 * 띄우고, 이름 줄 · 이어지는 줄 × 짧은 글 · 마지막 줄이 꽉 찬 글 · 시계만 옆에 들어가는 글 × 평소 → 시계 → 점 → 오프라인 → 실패 → 거절로 바꾸며 잰다.
 *
 *   자리   글 끝 ↔ 첫 아이콘 16 · 아이콘 사이 28 · 아이콘 16이 면(24 · 44)의 한가운데 · 세로는 마지막 글줄의 가운데 · 시계 가운데 = 다시 보내기
 *          가운데 · 점은 시계 오른쪽 4 · 점 3 · 사이 2.
 *   아래   모자라면 글의 마지막 줄 아래 오른쪽 끝: 표시의 위 끝이 마지막 글줄의 아래 끝보다 아래, 왼쪽 끝이 본문 칸의 왼쪽 끝보다 오른쪽(왼쪽 칸 0).
 *   높이   글 옆: 평소 → 시계 → 점 → 실패 변화 0. 아이콘만 아래: 실패 때 +22(넓은 창) · +44(좁은 창). 시계도 아래: 시계가 설 때 +22 · +44,
 *          그 뒤 변화 0. 좁은 창에서 잇단 실패 줄은 둘째 줄부터 +10(면끼리 겹침 0).
 *
 * 자(재는 쪽)는 시험이 따로 쥔다: 마지막 글줄은 본문 글자의 Range 조각으로 재고, 표시는 그려진 그림(svg)의 상자로 잰다. 엔진이 없으면 경고를
 * 남기고 건너뛴다(다른 브라우저 시험과 같은 규약) — 건너뛴 칸은 통과가 아니다.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");
const HARNESS = join(HERE, "sendMarks.harness.tsx");

const HAS_CHROMIUM = ENGINES.includes("chromium");

/** 큰따옴표 한 줄 안의 클래스 낱말. 주석의 백틱 · 홑따옴표와 짝이 어긋나 클래스를 놓치지 않게 큰따옴표만 읽는다. */
function quotedClassTokens(source: string): string[] {
  const tokens: string[] = [];
  for (const match of source.matchAll(/"([^"\n]+)"/g)) {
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
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/send-marks-harness.js"),
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles[0]?.text;
  if (!js) throw new Error("esbuild produced no send marks harness");
  const sources = ["PendingRow.tsx", "SendFailureActions.tsx", "MessageRow.tsx", "MessageBody.tsx", "spacing.ts", "../../design/ui/tooltip.tsx"];
  const css = await compileTokensCss(sources.flatMap((file) => quotedClassTokens(readFileSync(join(HERE, file), "utf8"))));
  return { js, css };
}

let staticServer: StaticServerHandle | null = null;
let browser: Browser | null = null;
let sharedContext: BrowserContext | null = null;
const pooledPages = new Map<string, { page: Page; errors: string[] }>();

function harnessHtml(offline: boolean): string {
  return `<!doctype html><html lang="ko"><head><link rel="stylesheet" href="/styles.css"><style>
html, body { margin: 0; }
</style></head><body class="bg-pane text-ink"><div id="root"></div>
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
  ${offline ? 'Object.defineProperty(Navigator.prototype, "onLine", { get: () => false });' : ""}
})();
</script>
<script src="/harness.js"></script>
</body></html>`;
}

beforeAll(async () => {
  if (!HAS_CHROMIUM) return;
  const assets = await buildAssets();
  staticServer = await serveStaticAssets((pathname, url) => {
    if (pathname === "/harness.js") {
      return { body: assets.js, contentType: "application/javascript; charset=utf-8" };
    }
    if (pathname === "/styles.css") {
      return { body: assets.css, contentType: "text/css; charset=utf-8" };
    }
    if (pathname === "/") {
      return { body: harnessHtml(url.searchParams.get("offline") === "1"), contentType: "text/html; charset=utf-8" };
    }
    return null;
  });
  browser = await acquireBrowser("chromium");
  sharedContext = await browser.newContext({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1, locale: "ko-KR" });
}, 120_000);

afterAll(async () => {
  pooledPages.clear();
  await sharedContext?.close();
  sharedContext = null;
  await browser?.close();
  browser = null;
  await staticServer?.close();
  staticServer = null;
});

async function open(width: number, offline = false, motion = false): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  if (!sharedContext || !staticServer) throw new Error("chromium not launched");
  if (!motion) {
    const key = offline ? "offline" : "online";
    let entry = pooledPages.get(key);
    if (!entry) {
      const page = await sharedContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(err instanceof Error ? err.message : String(err)));
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${staticServer.origin}/?offline=${offline ? "1" : "0"}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => Boolean(window.__sendMarks), undefined, { timeout: 10_000 });
      entry = { page, errors };
      pooledPages.set(key, entry);
    } else {
      entry.errors.length = 0;
      await entry.page.setViewportSize({ width, height: 900 });
    }
    return { page: entry.page, errors: entry.errors, close: async () => {} };
  }

  const page = await sharedContext.newPage();
  await page.setViewportSize({ width, height: 900 });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err instanceof Error ? err.message : String(err)));
  await page.goto(`${staticServer.origin}/?offline=${offline ? "1" : "0"}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.__sendMarks), undefined, { timeout: 10_000 });
  return { page, errors, close: () => page.close() };
}

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
interface RowGeometry {
  row: Box;
  col: Box;
  gutter: Box;
  last: Box | null;
  time: Box | null;
  clock: Box | null;
  clockOpacity: number | null;
  dots: Box[];
  first: Box | null;
  firstIcon: Box | null;
  discard: Box | null;
  discardIcon: Box | null;
  firstName: string | null;
}

async function frames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function show(page: Page, rows: HarnessRow[]): Promise<RowGeometry[]> {
  await page.evaluate((next) => window.__sendMarks.set(next), rows);
  await frames(page);
  await frames(page);
  return page.evaluate(() => {
    const box = (el: Element | null | undefined) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    /** 자: 본문 글자의 마지막 조각(제품의 재는 함수를 쓰지 않는다). */
    const lastLine = (body: Element) => {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let last: Node | null = null;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n.textContent ?? "").trim() !== "") last = n;
      if (!last) return null;
      const range = document.createRange();
      range.selectNodeContents(last);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0);
      const r = rects[rects.length - 1];
      return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : null;
    };
    return [...document.querySelectorAll('[data-testid="timeline-pending"]')].map((row) => {
      const clockMark = row.querySelector('[data-testid="pending-slow"]');
      const first = row.querySelector('[data-testid="pending-resend"], [data-testid="pending-pencil"]');
      const discard = row.querySelector('[data-testid="pending-discard"]');
      const group = clockMark?.closest("[data-send-pending]");
      return {
        row: box(row)!,
        col: box(row.children[1])!,
        gutter: box(row.children[0])!,
        last: lastLine(row.querySelector("[data-send-body]")!),
        time: box(row.querySelector('[data-testid="pending-time"]')),
        clock: box(clockMark?.querySelector("svg")),
        clockOpacity: group ? Number(getComputedStyle(group).opacity) : null,
        dots: [...row.querySelectorAll('[data-testid="pending-dots"] > i')].map((dot) => box(dot)!),
        first: box(first),
        firstIcon: box(first?.querySelector("svg")),
        discard: box(discard),
        discardIcon: box(discard?.querySelector("svg")),
        firstName: first?.getAttribute("data-testid") ?? null,
      };
    });
  });
}

const roomBodyCache = new Map<string, string>();

/** 마지막 줄 끝에서 줄 안쪽 끝까지 남는 자리가 `[min, max)`인 글을 찾는다(복제한 줄에 글을 바꿔 가며 잰다 — 화면의 줄은 건드리지 않는다). */
async function bodyWithRoom(page: Page, width: number, startsGroup: boolean, min: number, max: number): Promise<string> {
  const cacheKey = `${width}:${startsGroup ? 1 : 0}:${min}:${max}`;
  const cached = roomBodyCache.get(cacheKey);
  if (cached !== undefined) return cached;
  await show(page, [{ body: "가", startsGroup, state: "none" }]);
  const found = await page.evaluate(
    ({ min: lo, max: hi }) => {
      const row = document.querySelector('[data-testid="timeline-pending"]');
      if (!row) return null;
      const clone = row.cloneNode(true) as HTMLElement;
      row.parentElement!.append(clone);
      const paragraph = clone.querySelector("[data-send-body] p");
      if (!paragraph) return null;
      const syllables = "회의록을올렸어요배포순서만한번더봐주세요";
      const makeText = (n: number) => Array.from({ length: n }, (_, i) => syllables[i % syllables.length]).join("");
      const measure = (n: number) => {
        const text = makeText(n);
        paragraph.textContent = text;
        const range = document.createRange();
        range.selectNodeContents(paragraph.firstChild!);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0);
        const last = rects[rects.length - 1];
        return { text, lines: rects.length, room: last ? clone.getBoundingClientRect().right - last.right : Number.POSITIVE_INFINITY };
      };
      try {
        // 이분 탐색으로 두 번째 줄이 처음 시작하는 글자 수를 찾는다.
        let low = 2;
        let high = 399;
        while (low < high) {
          const mid = (low + high) >> 1;
          if (measure(mid).lines >= 2) high = mid;
          else low = mid + 1;
        }
        const line2Start = low;
        // 두 번째 줄 안에서는 길이가 늘수록 남는 자리가 단조 감소하므로 이분 탐색으로 목표 구간을 찾는다.
        let left = line2Start;
        let right = Math.min(399, line2Start + 120);
        while (left <= right) {
          const mid = (left + right) >> 1;
          const m = measure(mid);
          if (m.lines >= 2 && m.room >= lo && m.room < hi) return m.text;
          if (m.lines > 2 || m.room < lo) right = mid - 1;
          else left = mid + 1;
        }
        // 드물게 두 번째 줄 경계에 딱 맞는 폭이 없으면 이후 구간을 순차 확인한다.
        for (let n = line2Start; n < 400; n++) {
          const m = measure(n);
          if (m.lines >= 2 && m.room >= lo && m.room < hi) return m.text;
        }
        return null;
      } finally {
        clone.remove();
      }
    },
    { min, max }
  );
  if (found === null) throw new Error(`no body with room in [${min}, ${max})`);
  roomBodyCache.set(cacheKey, found);
  return found;
}

const NEAR = 0.6;
const near = (actual: number, expected: number, what: string) => expect(Math.abs(actual - expected), `${what}: ${actual} ≠ ${expected}`).toBeLessThanOrEqual(NEAR);
const centerX = (b: Box) => (b.left + b.right) / 2;
const centerY = (b: Box) => (b.top + b.bottom) / 2;

const WIDTHS = [340, 560, 1000] as const;
const narrowOf = (width: number) => width < 600;
const SHORT = "회의록 올렸어요.";
const ORDER: HarnessState[] = ["none", "clock", "dots", "failed", "rejected"];

const cells = WIDTHS.flatMap((width) => [true, false].map((startsGroup) => ({ width, startsGroup })));
const label = (cell: { width: number; startsGroup: boolean }) => `${cell.width} ${cell.startsGroup ? "이름 줄" : "이어지는 줄"}`;

describe.skipIf(!HAS_CHROMIUM)("보내기 표시의 자리 (#6852)", () => {
  // 지키는 것: 글 옆 — 글 끝 ↔ 첫 아이콘 16, 아이콘 사이 28, 면의 한가운데, 세로는 마지막 글줄의 가운데, 시계는 다시 보내기 자리, 점은 시계 오른쪽 4.
  it.each(cells)("짧은 글: 표시가 글 오른쪽에 서고 간격이 시안 값이다 — $width $startsGroup", async (cell) => {
    const { page, close, errors } = await open(cell.width);
    try {
      const at: Partial<Record<HarnessState, RowGeometry>> = {};
      for (const state of ORDER) {
        const [g] = await show(page, [{ body: SHORT, startsGroup: cell.startsGroup, state }]);
        at[state] = g!;
      }
      const hit = narrowOf(cell.width) ? 44 : 24;
      const clock = at.clock!;
      const textEnd = clock.last!.right;
      near(clock.clock!.left - textEnd, 16, `${label(cell)} 글 끝 ↔ 시계`);
      near(centerY(clock.clock!), centerY(clock.last!), `${label(cell)} 시계 세로`);
      expect(clock.clockOpacity, label(cell)).toBe(1);
      expect(clock.dots, `${label(cell)} 시계만`).toHaveLength(0);
      const dots = at.dots!;
      expect(dots.dots).toHaveLength(3);
      near(dots.dots[0]!.left - dots.clock!.right, 4, `${label(cell)} 시계 ↔ 점`);
      for (const dot of dots.dots) {
        near(dot.width, 3, `${label(cell)} 점 폭`);
        near(centerY(dot), centerY(dots.clock!), `${label(cell)} 점 세로`);
      }
      near(dots.dots[1]!.left - dots.dots[0]!.right, 2, `${label(cell)} 점 사이`);
      near(dots.dots[2]!.right - dots.dots[0]!.left, 13, `${label(cell)} 점 셋의 폭`);
      for (const state of ["failed", "rejected"] as const) {
        const g = at[state]!;
        near(g.firstIcon!.left - g.last!.right, 16, `${label(cell)} ${state} 글 끝 ↔ 첫 아이콘`);
        near(g.discardIcon!.left - g.firstIcon!.right, 28, `${label(cell)} ${state} 아이콘 사이`);
        near(centerX(g.discardIcon!) - centerX(g.firstIcon!), 44, `${label(cell)} ${state} 가운데끼리`);
        near(g.firstIcon!.width, 16, `${label(cell)} 아이콘 16`);
        for (const [face, icon] of [
          [g.first!, g.firstIcon!],
          [g.discard!, g.discardIcon!],
        ] as const) {
          near(face.width, hit, `${label(cell)} ${state} 면 폭`);
          near(face.height, hit, `${label(cell)} ${state} 면 높이`);
          near(centerX(icon), centerX(face), `${label(cell)} 아이콘이 면의 가운데(가로)`);
          near(centerY(icon), centerY(face), `${label(cell)} 아이콘이 면의 가운데(세로)`);
        }
        near(centerY(g.firstIcon!), centerY(g.last!), `${label(cell)} ${state} 세로는 마지막 글줄의 가운데`);
        // 시계는 다시 보내기 아이콘이 설 바로 그 자리다(가운데가 같다).
        near(centerX(g.firstIcon!), centerX(clock.clock!), `${label(cell)} 시계 가운데 = 다시 보내기 가운데`);
      }
      // 같은 자리에 서는 첫 아이콘: 실패는 다시 보내기, 거절은 연필(입력창으로).
      expect(at.failed!.firstName).toBe("pending-resend");
      expect(at.rejected!.firstName).toBe("pending-pencil");
      // 줄 높이: 평소 → 시계 → 점 → 실패 → 거절 변화 0.
      for (const state of ORDER) near(at[state]!.row.height, at.none!.row.height, `${label(cell)} ${state} 줄 높이`);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });

  // 지키는 것: 마지막 줄이 꽉 찬 글 — 시계 · 점 · 실패 아이콘 모두 글 아래 오른쪽 끝, 왼쪽 칸 · 시각 옆 0. 시계가 설 때 +22 · +44, 그 뒤 변화 0.
  it.each(cells)("꽉 찬 글: 표시가 글 아래 오른쪽 끝에 서고 왼쪽 칸 · 시각 옆에는 서지 않는다 — $width $startsGroup", async (cell) => {
    const { page, close, errors } = await open(cell.width);
    try {
      const body = await bodyWithRoom(page, cell.width, cell.startsGroup, 0, 30);
      const at: Partial<Record<HarnessState, RowGeometry>> = {};
      for (const state of ORDER) {
        const [g] = await show(page, [{ body, startsGroup: cell.startsGroup, state }]);
        at[state] = g!;
      }
      const grow = narrowOf(cell.width) ? 44 : 22;
      near(at.clock!.row.height - at.none!.row.height, grow, `${label(cell)} 시계가 설 때`);
      for (const state of ["dots", "failed", "rejected"] as const) near(at[state]!.row.height, at.clock!.row.height, `${label(cell)} 시계 → ${state}`);
      for (const state of ["clock", "dots", "failed", "rejected"] as const) {
        const g = at[state]!;
        const marks = [g.clock, g.firstIcon, g.discardIcon, ...g.dots].filter((b): b is Box => b !== null);
        expect(marks.length, `${label(cell)} ${state} 표시가 선다`).toBeGreaterThan(0);
        for (const mark of marks) {
          expect(mark.left, `${label(cell)} ${state} 왼쪽 칸 0`).toBeGreaterThan(g.col.left);
          expect(mark.top, `${label(cell)} ${state} 글 아래`).toBeGreaterThanOrEqual(g.last!.bottom - NEAR);
          expect(mark.right, `${label(cell)} ${state} 줄 안`).toBeLessThanOrEqual(g.row.right);
          if (g.time !== null) expect(mark.top, `${label(cell)} ${state} 시각 옆 0`).toBeGreaterThan(g.time.bottom);
        }
      }
      // 아래로 내려간 시계의 가운데 = 실패 때 다시 보내기 아이콘의 가운데.
      near(centerX(at.clock!.clock!), centerX(at.failed!.firstIcon!), `${label(cell)} 아래 시계 가운데(가로)`);
      near(centerY(at.clock!.clock!), centerY(at.failed!.firstIcon!), `${label(cell)} 아래 시계 가운데(세로)`);
      near(at.failed!.discardIcon!.left - at.failed!.firstIcon!.right, 28, `${label(cell)} 아래 아이콘 사이`);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });

  // 지키는 것: 시계 + 점(49)은 들어가고 아이콘 둘(80 · 90)은 안 들어가는 글 — 시계는 옆, 실패 때만 아이콘이 아래로(+22 · +44).
  it.each(cells)("시계만 옆에 들어가는 글: 실패로 바뀔 때만 줄이 는다 — $width $startsGroup", async (cell) => {
    const { page, close } = await open(cell.width);
    try {
      const body = await bodyWithRoom(page, cell.width, cell.startsGroup, 52, narrowOf(cell.width) ? 86 : 76);
      const at: Partial<Record<HarnessState, RowGeometry>> = {};
      for (const state of ORDER) {
        const [g] = await show(page, [{ body, startsGroup: cell.startsGroup, state }]);
        at[state] = g!;
      }
      near(at.clock!.clock!.left - at.clock!.last!.right, 16, `${label(cell)} 시계는 옆`);
      near(at.dots!.row.height, at.none!.row.height, `${label(cell)} 점까지 변화 0`);
      const grow = narrowOf(cell.width) ? 44 : 22;
      near(at.failed!.row.height - at.dots!.row.height, grow, `${label(cell)} 실패 때`);
      expect(at.failed!.firstIcon!.top).toBeGreaterThanOrEqual(at.failed!.last!.bottom - NEAR);
    } finally {
      await close();
    }
  });

  // 지키는 것: 오프라인이면 시계만(점 0), 자리는 시계와 같다. 꽉 찬 글이면 글 아래 오른쪽 끝(왼쪽 칸 · 시각 옆 0).
  it.each(cells)("오프라인: 시계만 서고 점은 없다 — $width $startsGroup", async (cell) => {
    const { page, close } = await open(cell.width, true);
    try {
      const [g] = await show(page, [{ body: SHORT, startsGroup: cell.startsGroup, state: "dots" }]);
      expect(g!.clock).not.toBeNull();
      expect(g!.dots).toHaveLength(0);
      near(g!.clock!.left - g!.last!.right, 16, `${label(cell)} 오프라인 시계`);
      const full = await bodyWithRoom(page, cell.width, cell.startsGroup, 0, 30);
      const [none] = await show(page, [{ body: full, startsGroup: cell.startsGroup, state: "none" }]);
      const [f] = await show(page, [{ body: full, startsGroup: cell.startsGroup, state: "offline" }]);
      expect(f!.dots).toHaveLength(0);
      expect(f!.clock!.left, `${label(cell)} 오프라인 왼쪽 칸 0`).toBeGreaterThan(f!.col.left);
      expect(f!.clock!.top, `${label(cell)} 오프라인 글 아래`).toBeGreaterThanOrEqual(f!.last!.bottom - NEAR);
      if (f!.time !== null) expect(f!.clock!.top).toBeGreaterThan(f!.time.bottom);
      near(f!.row.height - none!.row.height, narrowOf(cell.width) ? 44 : 22, `${label(cell)} 오프라인 시계가 설 때`);
    } finally {
      await close();
    }
  });

  // 지키는 것: 동작 줄이기에서는 점 셋이 가만히 서 있다(움직임 0, 셋 다 보인다).
  it("동작 줄이기: 점 셋이 가만히 다 보인다", async () => {
    const { page, close } = await open(1000);
    try {
      await show(page, [{ body: SHORT, startsGroup: true, state: "dots" }]);
      const dots = await page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="pending-dots"] > i')].map((dot) => {
          const style = getComputedStyle(dot);
          return { animation: style.animationName, opacity: Number(style.opacity) };
        })
      );
      expect(dots).toEqual([
        { animation: "none", opacity: 1 },
        { animation: "none", opacity: 1 },
        { animation: "none", opacity: 1 },
      ]);
    } finally {
      await close();
    }
  });

  // 지키는 것: 움직임이 있을 때 점은 1.2초 한 바퀴로 하나씩 차오른다(시계 쪽 점부터).
  it("움직임: 점마다 한 바퀴 1.2초의 차오름이고 시계 쪽 점부터 켜진다", async () => {
    const { page, close } = await open(1000, false, true);
    try {
      await show(page, [{ body: SHORT, startsGroup: true, state: "dots" }]);
      const dots = await page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="pending-dots"] > i')].map((dot) => {
          const style = getComputedStyle(dot);
          return { animation: style.animationName, duration: style.animationDuration, left: dot.getBoundingClientRect().left };
        })
      );
      expect(dots.map((dot) => [dot.animation, dot.duration])).toEqual([
        ["send-dot-fill-1", "1.2s"],
        ["send-dot-fill-2", "1.2s"],
        ["send-dot-fill-3", "1.2s"],
      ]);
      // 먼저 켜지는 점이 시계 쪽(왼쪽)이다.
      expect(dots[0]!.left).toBeLessThan(dots[1]!.left);
      expect(dots[1]!.left).toBeLessThan(dots[2]!.left);
    } finally {
      await close();
    }
  });

  // 지키는 것: 좁은 창에서 실패한 줄이 잇달아 있으면 둘째 줄부터 +10, 누르는 면끼리 위아래로 겹치지 않는다. 넓은 창은 그대로.
  // 어느 줄이 받는지는 시험이 손으로 넘기지 않는다(#6920): 시험대가 대화 화면과 같은 판정(`stackedFailedIds`)으로 정한다 — 이름 줄은 그대로.
  it.each(WIDTHS)("잇단 실패 줄: 좁은 창은 둘째 줄부터 +10이고 면이 겹치지 않는다 — %s", async (width) => {
    const { page, close } = await open(width);
    try {
      const rows: HarnessRow[] = [
        { body: SHORT, startsGroup: true, state: "failed" },
        { body: "링크는 스레드에 둘게요.", startsGroup: false, state: "failed" },
        { body: "확인 부탁드려요.", startsGroup: false, state: "failed" },
      ];
      const plain = await show(page, rows.map((row) => ({ ...row, stacked: false })));
      const stacked = await show(page, rows);
      const add = narrowOf(width) ? 10 : 0;
      near(stacked[0]!.row.height, plain[0]!.row.height, `${width} 이름 줄은 그대로`);
      near(stacked[1]!.row.height - plain[1]!.row.height, add, `${width} 둘째 줄의 위 여백`);
      near(stacked[2]!.row.height - plain[2]!.row.height, add, `${width} 셋째 줄의 위 여백`);
      expect(stacked[1]!.first!.top, `${width} 면 겹침 0(첫째 ↔ 둘째)`).toBeGreaterThanOrEqual(stacked[0]!.first!.bottom - NEAR);
      expect(stacked[2]!.first!.top, `${width} 면 겹침 0`).toBeGreaterThanOrEqual(stacked[1]!.first!.bottom - NEAR);
    } finally {
      await close();
    }
  });

  // 지키는 것: 보내지면 시계 · 점이 같은 화면 자리에서 `--motion-fast`(180ms)에 걸쳐 사라진다 — 줄이 바뀌는 순간 곧바로 걷히지 않는다.
  it("보내지면 시계가 제자리에서 흐리게 사라지고, 잠시 뒤 흔적이 없다", async () => {
    const { page, close, errors } = await open(1000, false, true);
    try {
      const [g] = await show(page, [{ body: SHORT, startsGroup: true, state: "dots" }]);
      const before = await page.evaluate(() => {
        const r = document.querySelector('[data-testid="pending-mark"]')!.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width };
      });
      await page.evaluate(() => window.__sendMarks.confirm(0));
      const ghost = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>("[data-send-fade]");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return { left: r.left, top: r.top, width: r.width, animation: style.animationName, duration: style.animationDuration };
      });
      expect(g!.clock).not.toBeNull();
      expect(ghost, "흐림이 선다").not.toBeNull();
      near(ghost!.left, before.left, "흐림 가로 자리");
      near(ghost!.top, before.top, "흐림 세로 자리");
      near(ghost!.width, before.width, "흐림 폭(시계 + 점)");
      expect(ghost!.animation).toBe("motion-fade-out");
      expect(ghost!.duration).toBe("0.18s");
      expect(await page.locator('[data-testid="timeline-pending"]').count()).toBe(0);
      await page.locator("[data-send-fade]").waitFor({ state: "detached", timeout: 2_000 });
      expect(await page.locator("[data-send-fade]").count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });
});
