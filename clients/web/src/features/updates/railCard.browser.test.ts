import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { TOOLTIP_CLASS, TOOLTIP_SIDE_CLASS } from "@/design/ui/tooltip";
import { acquireBrowser, serveStaticAssets, type StaticServerHandle } from "@/testing/browserRig";
import { pressEscapeWhenReady, waitForFocusSettle } from "@/testing/pressEscapeWhenReady";
import { waitForReactRender } from "@/testing/waitForSettle";

/**
 * 접힌 레일에서 저절로 열린 업데이트 카드는 입력창 독과 겹치지 않는다(#5661 수리 2회차 H2, planner 결정).
 *
 * 카드 자리는 Radix Popper(floating-ui)가 실제 배치로 정하므로 엔진에서 잰다. 시험대(`railCard.harness.tsx`)는 레일 바닥의 알약과
 * 대화 판 바닥의 입력창 독(`composer-dock` · `composer-card`)을 세우고 설치를 마친 업데이트를 심어 카드를 저절로 열게 한다.
 * 엔진(설치된 Chromium · WebKit) × 창(1280×800 · 720×480 · 640×400 @2x) × 카드(도는 작업 있음 · 없음)마다 카드 상자와 독 상자의
 * 겹친 넓이가 0이고 카드가 창 안에 있는지 본다. 사보타주: `UpdateButton.tsx`에서 레일 카드의 `collisionPadding`·`sticky`를 끄면
 * 모든 칸이 붉다. 엔진이 없으면 경고를 남기고 건너뛴다(다른 브라우저 시험과 같은 규약) — 건너뛴 칸은 통과가 아니다.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");
const HARNESS = join(HERE, "railCard.harness.tsx");

type Box = { x: number; y: number; width: number; height: number };

const WINDOWS = [
  { label: "1280", viewport: { width: 1280, height: 800 }, scale: 1 },
  { label: "720", viewport: { width: 720, height: 480 }, scale: 1 },
  { label: "640@2x", viewport: { width: 640, height: 400 }, scale: 2 },
] as const;

const MODES = ["busy", "clear"] as const;

function quotedClassTokens(source: string): string[] {
  const tokens: string[] = [];
  // 빈 문자열(`data-scroll-x=""`)도 한 쌍으로 센다(`*`): `+`면 그 자리에서 따옴표 짝이 하나 밀려 뒤의 클래스(`sticky -bottom-2`)를 못 읽는다(#8032).
  for (const match of source.matchAll(/["'`]([^"'`]*)["'`]/g)) {
    const chunk = match[1];
    if (chunk.includes("/") || chunk.includes("://") || chunk.includes(".tsx")) continue;
    for (const tok of chunk.split(/\s+/)) {
      // `&`: 단추의 그림 크기(`[&_svg]:size-4`). 빠지면 그림이 24로 서서 단추가 앱보다 8 넓다.
      if (tok && /^[A-Za-z0-9_:[\]&/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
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
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    loader: { ".png": "dataurl" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/rail-card-harness.js"),
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles[0]?.text;
  if (!js) throw new Error("esbuild produced no rail card harness");
  const sources = [
    "UpdateButton.tsx",
    "railCard.harness.tsx",
    "../../design/ui/popover.tsx",
    "../../design/ui/button.tsx",
    "../../design/ui/tooltip.tsx",
    "../settings/shell/SettingsNav.tsx",
  ];
  // 툴팁의 자리 클래스(`left-1/2`)는 `/`가 들어 위의 읽기가 건너뛴다. 빠지면 이름표가 흐름 안에 끼어들어 단추를 밀고(앱에서는 떠 있다)
  // 누르는 사이 단추가 움직여 클릭이 빗나간다.
  const tooltip = [TOOLTIP_CLASS, ...Object.values(TOOLTIP_SIDE_CLASS)].flatMap((chunk) => chunk.split(" ")).filter(Boolean);
  const css = await compileTokensCss([...sources.flatMap((file) => quotedClassTokens(readFileSync(join(HERE, file), "utf8"))), ...tooltip]);
  return { js, css };
}

let staticServer: StaticServerHandle | null = null;
const sceneHtml = new Map<string, string>();
let sceneNonce = 0;
const browsers = new Map<EngineName, Browser>();
const contexts = new Map<string, BrowserContext>();

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  const assets = await buildAssets();
  staticServer = await serveStaticAssets((pathname) => {
    if (pathname === "/harness.js") {
      return { body: assets.js, contentType: "application/javascript; charset=utf-8" };
    }
    if (pathname === "/styles.css") {
      return { body: assets.css, contentType: "text/css; charset=utf-8" };
    }
    const html = sceneHtml.get(pathname);
    if (html !== undefined) {
      return { body: html, contentType: "text/html; charset=utf-8" };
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
  sceneHtml.clear();
});

async function openHarness(
  engine: EngineName,
  win: { readonly viewport: { readonly width: number; readonly height: number }; readonly scale: number },
  mode: (typeof MODES)[number],
  placement: "rail" | "row" | "settings" = "rail",
  extraCss = "",
  news: { locale: "ko-KR" | "en-US"; notes: unknown } | null = null
): Promise<{ page: Page; close: () => Promise<void> }> {
  const browser = browsers.get(engine);
  if (!browser || !staticServer) throw new Error(`${engine} not launched`);
  const contextKey = `${engine}:${win.scale}`;
  let context = contexts.get(contextKey);
  if (!context) {
    context = await browser.newContext({ viewport: win.viewport, deviceScaleFactor: win.scale, locale: "ko-KR" });
    contexts.set(contextKey, context);
  }
  const page = await context.newPage();
  await page.setViewportSize(win.viewport);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const path = `/scene/${++sceneNonce}`;
  sceneHtml.set(
    path,
    `<!doctype html><html><head><link rel="stylesheet" href="/styles.css"><style>
html, body, #root { height: 100%; margin: 0; }
[data-testid="sidebar-column"] { inline-size: var(--w-sidebar-list); }
${extraCss}
</style></head><body><div id="root"></div>
<script>window.__railCardMode = ${JSON.stringify(mode)}; window.__railCardPlacement = ${JSON.stringify(placement)};${news ? ` window.__railCardNews = ${JSON.stringify(news)};` : ""}</script>
<script src="/harness.js"></script>
</body></html>`
  );
  try {
    await page.goto(`${staticServer.origin}${path}`, { waitUntil: "domcontentloaded" });
  } finally {
    sceneHtml.delete(path);
  }
  return { page, close: () => page.close() };
}

/** 카드가 열려 자리를 잡을 때까지(세 프레임 연달아 같은 상자). */
async function settledCard(page: Page): Promise<Box> {
  // 앞 카드에서 센 프레임을 이어 세면 새 카드가 뜬 첫 프레임에 돌아온다: 바깥 누름을 받는 처리가 걸리기 전이라 누름이 헛돈다.
  await page.evaluate(() => {
    const w = window as unknown as { __cardKey?: string; __cardStreak?: number };
    w.__cardKey = undefined;
    w.__cardStreak = 0;
  });
  await page.waitForFunction(
    () => {
      const card = document.querySelector('[data-testid="update-card"]');
      if (!(card instanceof HTMLElement)) return false;
      const r = card.getBoundingClientRect();
      const key = [r.x, r.y, r.width, r.height].join(",");
      const w = window as unknown as { __cardKey?: string; __cardStreak?: number };
      w.__cardStreak = r.width > 0 && w.__cardKey === key ? (w.__cardStreak ?? 0) + 1 : 0;
      w.__cardKey = key;
      return w.__cardStreak >= 3;
    },
    undefined,
    { timeout: 10_000, polling: "raf" }
  );
  return boxOf(page, '[data-testid="update-card"]');
}

async function boxOf(page: Page, selector: string): Promise<Box> {
  const box = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, selector);
  if (box === null) throw new Error(`${selector} not found`);
  return box;
}

const overlapArea = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

const cells = ENGINES.flatMap((engine) => WINDOWS.flatMap((win) => MODES.map((mode) => ({ engine, win, mode }))));

describe.skipIf(ENGINES.length === 0)("접힌 레일에서 저절로 열린 업데이트 카드는 입력창 독과 겹치지 않는다 (#5661)", () => {
  it.each(cells)("$engine $win.label $mode", async (cell) => {
    const { page, close } = await openHarness(cell.engine, cell.win, cell.mode);
    try {
      const card = await settledCard(page);
      const dock = await boxOf(page, "[data-composer-shell]");
      const pill = await boxOf(page, '[data-testid="update-pill"]');
      // 잴 것이 비어 있으면 실패다(빈 상자끼리는 늘 겹침 0).
      expect(card.width).toBeGreaterThan(100);
      expect(dock.width).toBeGreaterThan(100);
      expect(dock.height).toBeGreaterThan(20);
      // 독은 카드가 닿는 가로 폭 안에 있다: 겹침 0이 「옆에 있어서」가 아니라 「위에 서서」임을 확인한다.
      expect(dock.x).toBeLessThan(card.x + card.width);
      expect(overlapArea(card, dock)).toBe(0);
      expect(card.y + card.height).toBeLessThanOrEqual(dock.y);
      expect(card.y).toBeGreaterThanOrEqual(0);
      expect(card.x).toBeGreaterThan(pill.x);
      expect(card.x + card.width).toBeLessThanOrEqual(cell.win.viewport.width);
    } finally {
      await close();
    }
  }, 30_000);
});

const relaunches = (page: Page) => page.evaluate(() => window.__railCard.relaunches());
const focusedTestId = (page: Page) =>
  page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName ?? null);

/** 저절로 열린 카드를 Esc로 닫고 입력창에 글을 써 둔 상태(초점 입력창)에서 시작한다. */
async function typingWithCardClosed(page: Page): Promise<void> {
  await settledCard(page);
  await pressEscapeWhenReady(page);
  await page.locator('[data-testid="update-card"]').waitFor({ state: "detached" });
  await page.locator('[data-testid="composer-input"]').click();
  await page.keyboard.type("오늘 배포 전에 확인할 것");
}

const focusCells = ENGINES.flatMap((engine) => (["rail", "row"] as const).map((placement) => ({ engine, placement })));

/**
 * 다시 시작을 실행하는 단추는 어떤 길로 카드가 열려도 첫 초점을 받지 않는다(#5661 수리 3회차 H1). 알약에 초점이 있을 때의 Enter·Space는
 * 카드를 열 뿐이고, 카드를 Esc · 입력창 누름 · 바깥 누름으로 닫은 뒤 이어 친 키 두 번도 다시 시작이 되지 않는다. 엔진 둘 × 펼침 · 레일.
 * 사보타주: `UpdateButton.tsx` `onOpenAutoFocus`가 알약으로 연 카드에서 기본 초점(첫 단추)을 두면 「알약 → Enter」와 「Esc」 칸이 붉다.
 */
describe.skipIf(ENGINES.length === 0)("업데이트 카드의 초점 길 넷 — 다시 시작 단추는 첫 초점을 받지 않는다 (#5661)", () => {
  it.each(focusCells)("$engine $placement: 알약 → Enter", async (cell) => {
    const { page, close } = await openHarness(cell.engine, WINDOWS[0], "busy", cell.placement);
    try {
      await typingWithCardClosed(page);
      await page.locator('[data-testid="update-pill"]').focus();
      await page.keyboard.press("Enter");
      await settledCard(page);
      expect(await focusedTestId(page)).toBe("update-card");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Space");
      await page.waitForTimeout(200);
      expect(await relaunches(page)).toBe(0);
    } finally {
      await close();
    }
  }, 30_000);

  it.each(focusCells)("$engine $placement: 알약 → 카드 → Esc → Enter 두 번 · Space 두 번", async (cell) => {
    const { page, close } = await openHarness(cell.engine, WINDOWS[0], "busy", cell.placement);
    try {
      await typingWithCardClosed(page);
      await page.locator('[data-testid="update-pill"]').click();
      await settledCard(page);
      expect(await focusedTestId(page)).not.toBe("update-card-now");
      await pressEscapeWhenReady(page);
      await page.locator('[data-testid="update-card"]').waitFor({ state: "detached" });
      await waitForFocusSettle(page);
      for (const key of ["Enter", "Enter", "Space", "Space"]) await page.keyboard.press(key);
      await page.waitForTimeout(200);
      expect(await relaunches(page)).toBe(0);
      expect(await page.locator('[data-testid="composer-input"]').inputValue()).toBe("오늘 배포 전에 확인할 것");
    } finally {
      await close();
    }
  }, 30_000);

  it.each(focusCells)("$engine $placement: 알약 → 카드 → 입력창 누름 → Enter 두 번", async (cell) => {
    const { page, close } = await openHarness(cell.engine, WINDOWS[0], "busy", cell.placement);
    try {
      await typingWithCardClosed(page);
      await page.locator('[data-testid="update-pill"]').click();
      await settledCard(page);
      await page.locator('[data-testid="composer-input"]').click();
      await page.locator('[data-testid="update-card"]').waitFor({ state: "detached" });
      await waitForFocusSettle(page);
      expect(await focusedTestId(page)).toBe("composer-input");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      expect(await relaunches(page)).toBe(0);
    } finally {
      await close();
    }
  }, 30_000);

  it.each(focusCells)("$engine $placement: 알약 → 카드 → 바깥(대화) 누름 → Space 두 번", async (cell) => {
    const { page, close } = await openHarness(cell.engine, WINDOWS[0], "busy", cell.placement);
    try {
      await typingWithCardClosed(page);
      await page.locator('[data-testid="update-pill"]').click();
      await settledCard(page);
      const talk = await boxOf(page, '[data-testid="conversation"]');
      await page.mouse.click(talk.x + talk.width / 2, talk.y + 40);
      await page.locator('[data-testid="update-card"]').waitFor({ state: "detached" });
      await waitForFocusSettle(page);
      expect(await focusedTestId(page)).not.toBe("update-pill");
      await page.keyboard.press("Space");
      await page.keyboard.press("Space");
      await page.waitForTimeout(200);
      expect(await relaunches(page)).toBe(0);
    } finally {
      await close();
    }
  }, 30_000);
});

/**
 * 접힌 레일의 카드는 초안이 자라 입력창 독이 커지면 곧바로(다음 그리기를 기다리지 않고) 다시 위로 선다(#5661 수리 3회차 M2).
 * 사보타주: `UpdateButton.tsx`의 독 크기 관찰을 빼면 붉다(이 시험대에는 카드를 다시 그리는 시계가 없다).
 */
describe.skipIf(ENGINES.length === 0)("접힌 레일 카드는 초안이 자라도 입력창 독과 겹치지 않는다 (#5661)", () => {
  it.each(ENGINES.flatMap((engine) => WINDOWS.map((win) => ({ engine, win }))))("$engine $win.label", async (cell) => {
    const { page, close } = await openHarness(cell.engine, cell.win, "busy", "rail");
    try {
      await settledCard(page);
      await page.evaluate(() => {
        const field = document.querySelector('[data-testid="composer-input"]');
        if (field instanceof HTMLTextAreaElement) field.rows = 8;
      });
      // 5초 판정 시계가 없는 시험대에서 크기 관찰이 곧바로 따라와야 한다(관찰이 없으면 그대로 겹친다).
      await waitForReactRender(page);
      const card = await settledCard(page);
      const dock = await boxOf(page, "[data-composer-shell]");
      expect(dock.height).toBeGreaterThan(100);
      expect(overlapArea(card, dock)).toBe(0);
      expect(card.y).toBeGreaterThanOrEqual(0);
      // 자리가 모자라면 바뀐 점 목록만 밀린다. 머리와 두 단추는 카드 안에 그대로 남는다(#8126).
      expect((await boxOf(page, '[data-testid="update-card-changes"]')).height).toBeGreaterThan(0);
      for (const id of ["update-card-title", "update-card-later", "update-card-now"]) {
        const part = await boxOf(page, `[data-testid="${id}"]`);
        expect(part.y, id).toBeGreaterThanOrEqual(card.y);
        expect(part.y + part.height, id).toBeLessThanOrEqual(card.y + card.height);
      }
    } finally {
      await close();
    }
  }, 30_000);
});

/**
 * 시험대의 셈이 실제로 움직이는지(위 「다시 시작 0번」 단정이 헛돌지 않는지)와, 단추에 닿는 길이 Tab이라는 것. 틀에 초점이 선 뒤
 * Tab 두 번 → 「지금 다시 시작」 → Enter면 다시 시작 1번(두 엔진, #5708부터 WebKit도 Tab으로).
 */
describe.skipIf(ENGINES.length === 0)("틀에서 Tab으로 단추에 닿고, 그때만 다시 시작한다 (#5661 수리 3회차)", () => {
  it.each(focusCells)("$engine $placement", async (cell) => {
    const { page, close } = await openHarness(cell.engine, WINDOWS[0], "busy", cell.placement);
    try {
      await typingWithCardClosed(page);
      await page.locator('[data-testid="update-pill"]').focus();
      await page.keyboard.press("Enter");
      await settledCard(page);
      expect(await focusedTestId(page)).toBe("update-card");
      // 두 엔진 모두 Tab으로 단추에 닿는다: 카드가 직접 옮기므로 WebKit 기본 설정(Tab이 단추에 서지 않음)에서도 같다(#5708).
      await page.keyboard.press("Tab");
      expect(await focusedTestId(page)).toBe("update-card-later");
      await page.keyboard.press("Tab");
      expect(await focusedTestId(page)).toBe("update-card-now");
      await page.keyboard.press("Enter");
      await expect.poll(() => relaunches(page), { timeout: 2_000 }).toBe(1);
    } finally {
      await close();
    }
  }, 30_000);
});

/**
 * 설정 전면의 알약은 목록 스크롤 바닥에 붙어, 창이 낮아 목록이 넘쳐도 알약 · 카드 · 두 단추가 창 안에 선다(#5661 수리 3회차
 * M1). 사보타주: `SettingsNav.tsx` 알약 묶음의 `sticky -bottom-2`를 빼면 720×480 · 1100×760 칸이 붉다.
 */
const SETTINGS_WINDOWS = [
  { label: "720x480", viewport: { width: 720, height: 480 }, scale: 1 },
  { label: "1100x760", viewport: { width: 1100, height: 760 }, scale: 1 },
  { label: "1280x800", viewport: { width: 1280, height: 800 }, scale: 1 },
] as const;

describe.skipIf(ENGINES.length === 0)("설정 전면의 물음은 창 높이와 상관없이 창 안에 선다 (#5661)", () => {
  it.each(ENGINES.flatMap((engine) => SETTINGS_WINDOWS.map((win) => ({ engine, win }))))("$engine $win.label", async (cell) => {
    const { page, close } = await openHarness(cell.engine, cell.win, "clear", "settings");
    try {
      await settledCard(page);
      const inView = (b: Box) =>
        b.width > 0 && b.x >= 0 && b.y >= 0 && b.x + b.width <= cell.win.viewport.width && b.y + b.height <= cell.win.viewport.height;
      for (const selector of [
        '[data-testid="settings-update-pill"] [data-testid="update-pill"]',
        '[data-testid="update-card"]',
        '[data-testid="update-card-later"]',
        '[data-testid="update-card-now"]',
      ]) {
        const box = await boxOf(page, selector);
        expect(inView(box), `${selector} ${JSON.stringify(box)}`).toBe(true);
      }
    } finally {
      await close();
    }
  }, 30_000);
});

/**
 * 글이 넓어도 두 단추는 카드 안에 선다(#8126): 한 줄에 못 서면 두 줄로 접고, 단추 하나가 카드보다 넓으면 그 글이 접힌다. 앞 카드에서는 클라우드의 글꼴(영문이 넓은 리눅스
 * 서체)에서 「Later」가 창 왼쪽으로 4.4px 나가 있었다. 두 단추가 한 줄에 겨우 서는 폭이라 글꼴 · 글자 크기 · 낱말이 조금만 달라도 넘친다. 맥의 글꼴에서는 세 글자 크기 모두 한 줄이다.
 */
const LONG_NOW = "Redémarrer maintenant";
const WIDE_TEXT = [
  { label: "이 기계의 글꼴", css: "" },
  { label: "글자 크게", css: ":root { --type-scale: calc(16 / 15); }" },
  { label: "넓은 글꼴", css: ":root { --font-sans: Verdana, 'DejaVu Sans', sans-serif; } body { letter-spacing: 0.02em; }" },
  { label: "더 넓은 글꼴", css: "body { letter-spacing: 0.2em; }" },
  { label: "뿌리 글자 두 배", css: "html { font-size: 32px; }" },
  { label: "긴 낱말", css: "body { letter-spacing: 0.06em; }", now: LONG_NOW },
] as const;

describe.skipIf(ENGINES.length === 0)("업데이트 카드의 두 단추는 글이 넓어도 카드 안에 선다 (#8126)", () => {
  it.each(ENGINES.flatMap((engine) => WIDE_TEXT.map((text) => ({ engine, text, textLabel: text.label }))))("$engine $textLabel", async ({ engine, text }) => {
    const { page, close } = await openHarness(engine, WINDOWS[0], "clear", "row", text.css);
    try {
      await settledCard(page);
      const seen = await page.evaluate((now) => {
        const card = document.querySelector('[data-testid="update-card"]')!;
        const buttons = [...card.querySelectorAll<HTMLElement>("button")];
        if (now !== null) buttons.at(-1)!.querySelector("[data-longest] > span")!.textContent = now;
        const box = card.getBoundingClientRect();
        const at = buttons.map((el) => el.getBoundingClientRect());
        const row = buttons[0].parentElement!;
        const room = row.clientWidth - parseFloat(getComputedStyle(row).columnGap);
        // 오른쪽 단추는 나머지 폭을 다 쓰므로(#8126) 선 폭이 아니라 글이 바라는 폭으로 따진다.
        const wanted = buttons.map((el) => {
          const twin = el.cloneNode(true) as HTMLElement;
          Object.assign(twin.style, { position: "absolute", inlineSize: "max-content", maxInlineSize: "none" });
          row.append(twin);
          const { width } = twin.getBoundingClientRect();
          twin.remove();
          return width;
        });
        return {
          buttons: buttons.map((el, i) => ({
            id: el.dataset.testid,
            inside: at[i].left >= box.left + 4 && at[i].right <= box.right - 4 && at[i].bottom <= box.bottom - 4,
            cut: el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight,
          })),
          // 자리가 있으면 한 줄, 모자라면 두 줄이다.
          folded: at[1].top >= at[0].bottom,
          mustFold: wanted[0] + wanted[1] > room,
        };
      }, "now" in text ? text.now : null);
      expect(seen.buttons).toEqual([
        { id: "update-card-later", inside: true, cut: false },
        { id: "update-card-now", inside: true, cut: false },
      ]);
      expect(seen.folded).toBe(seen.mustFold);
    } finally {
      await close();
    }
  }, 30_000);
});

const tabCells = ENGINES.flatMap((engine) => (["rail", "row"] as const).map((placement) => ({ engine, placement })));

/**
 * Tab이 카드를 닫지 않고 카드 안 단추로 간다(#5708). 틀 → Tab → 첫 단추(「나중에」) → Tab → 마지막 단추(「지금 다시 시작」) → Tab →
 * 첫 단추(돈다). Shift+Tab은 틀에서 마지막 단추, 첫 단추에서 마지막 단추. 두 엔진 모두 카드가 열린 채여야 한다(WebKit 기본 설정은 브라우저
 * 순서에 맡기면 초점이 `body`로 나가 카드가 닫혔다). 사보타주: `UpdateButton.tsx`의 `moveCardFocus`(카드의 `onKeyDown`)를 빼면 WebKit 칸이 붉다.
 */
describe.skipIf(ENGINES.length === 0)("카드의 Tab은 카드가 직접 단추로 옮기고 끝에서 돈다 (#5708)", () => {
  it.each(tabCells)("$engine $placement: Tab · Shift+Tab", async (cell) => {
    const { page, close } = await openHarness(cell.engine, WINDOWS[0], "clear", cell.placement);
    try {
      // 카드는 단추가 둘이다(「나중에」 · 「지금 다시 시작」). 저절로 열린 카드는 초점이 없으니 틀에 초점을 둔다.
      await settledCard(page);
      await page.locator('[data-testid="update-card"]').focus();
      expect(await focusedTestId(page)).toBe("update-card");
      const seen: Array<string | null> = [];
      for (const key of ["Tab", "Tab", "Tab", "Tab"]) {
        await page.keyboard.press(key);
        seen.push(await focusedTestId(page));
      }
      expect(seen).toEqual(["update-card-later", "update-card-now", "update-card-later", "update-card-now"]);
      expect(await page.locator('[data-testid="update-card"]').count()).toBe(1);
      await page.keyboard.press("Shift+Tab");
      expect(await focusedTestId(page)).toBe("update-card-later");
      await page.keyboard.press("Shift+Tab");
      expect(await focusedTestId(page)).toBe("update-card-now");
      // 틀로 되돌아와 Shift+Tab: 마지막 단추.
      await page.locator('[data-testid="update-card"]').focus();
      await page.keyboard.press("Shift+Tab");
      expect(await focusedTestId(page)).toBe("update-card-now");
      await page.waitForTimeout(200);
      expect(await relaunches(page)).toBe(0);
    } finally {
      await close();
    }
  }, 30_000);
});

/**
 * 키보드로 연 카드 틀에는 보이는 초점 고리(디자인 시스템의 `focus-ring`, 2px 인셋)가 서고, 마우스로 열면 서지 않는다(#5708).
 * 사보타주: `UpdateButton.tsx` 카드의 `focus-visible:focus-ring`을 빼면 키보드 칸이 붉고, 알약 `onPill`의 `applyKeyboardModality`를 빼면
 * 역시 키보드 칸이 붉다.
 */
describe.skipIf(ENGINES.length === 0)("카드 틀의 초점 고리: 키보드로 열면 서고 마우스로 열면 서지 않는다 (#5708)", () => {
  const ring = (page: Page) =>
    page.evaluate(() => {
      const card = document.querySelector('[data-testid="update-card"]');
      if (!(card instanceof HTMLElement)) return null;
      const style = getComputedStyle(card);
      return { focused: document.activeElement === card, style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
    });

  it.each(tabCells)("$engine $placement", async (cell) => {
    const keyboard = await openHarness(cell.engine, WINDOWS[0], "busy", cell.placement);
    try {
      const { page } = keyboard;
      await settledCard(page);
      await pressEscapeWhenReady(page);
      await page.locator('[data-testid="update-card"]').waitFor({ state: "detached" });
      // 닫힌 카드가 초점을 알약으로 돌려주는 것은 조금 뒤(약 15ms)다. 그 전에 Enter 를 누르면 뒤늦은
      // 돌려주기가 새 카드에서 초점을 빼앗아 카드가 닫힌다 — 초점이 돌아온 것을 보고 누른다.
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "update-pill");
      await page.keyboard.press("Enter");
      await settledCard(page);
      expect(await ring(page)).toEqual({ focused: true, style: "solid", width: 2 });
    } finally {
      await keyboard.close();
    }
    const mouse = await openHarness(cell.engine, WINDOWS[0], "busy", cell.placement);
    try {
      const { page } = mouse;
      await settledCard(page);
      await pressEscapeWhenReady(page);
      await page.locator('[data-testid="update-card"]').waitFor({ state: "detached" });
      await page.locator('[data-testid="update-pill"]').click();
      await settledCard(page);
      const mouseRing = await ring(page);
      expect(mouseRing?.focused).toBe(true);
      expect(mouseRing?.style === "none" || mouseRing?.width === 0).toBe(true);
    } finally {
      await mouse.close();
    }
  }, 30_000);
});

/** 피드가 실어 온 소식 세 줄. 영어의 두 줄은 카드에서 두 줄로 접힌다. */
const NEWS = {
  v: 1,
  ko: ["터미널이 대화 옆에 나란히 서요", "초대에 QR이 함께 서요", "불편한 글을 신고할 수 있어요"],
  en: ["Terminals open side by side with chat", "Invites come with a QR code", "You can report messages that bother you"],
  icons: ["square-terminal", "qr-code", "flag"],
};
type Step = Parameters<Window["__railCard"]["set"]>;
type Move = { label: string; state: Step[0]; cut?: Step[1] };
const MOVES: readonly Move[] = [
  { label: "크기 모름", state: { kind: "installing", downloaded: 0, total: null } },
  { label: "0%", state: { kind: "installing", downloaded: 0, total: 16_700_000 } },
  { label: "42%", state: { kind: "installing", downloaded: 7_014_000, total: 16_700_000 } },
  { label: "100%", state: { kind: "installing", downloaded: 16_700_000, total: 16_700_000 } },
  { label: "다 받음", state: { kind: "installed" } },
  { label: "터미널", state: { kind: "installed" }, cut: { kind: "busy", panes: 12, sessions: 0, unknown: false } },
  { label: "작업 세션", state: { kind: "installed" }, cut: { kind: "busy", panes: 0, sessions: 2, unknown: false } },
  { label: "섞임", state: { kind: "installed" }, cut: { kind: "busy", panes: 2, sessions: 1, unknown: false } },
  { label: "더 있을 수 있음", state: { kind: "installed" }, cut: { kind: "busy", panes: 2, sessions: 1, unknown: true } },
  { label: "모름", state: { kind: "installed" }, cut: { kind: "busy", panes: 0, sessions: 0, unknown: true } },
];
const move = (page: Page, { state, cut = null }: Move) => page.evaluate(([next, stops]) => window.__railCard.set(next, stops), [state, cut] as const);

/**
 * 카드는 받는 중부터 다시 시작까지 하나다(#8126, 확정 시안 A 「창 하나로」). 열린 카드 하나를 끝까지 걷게 하면서 카드와 두 단추의 상자를 잰다: 모두 한 값이어야 한다.
 * 낱말의 폭이 저마다 달라도(닫기 → 나중에, 받는 중 9% → 100% → 다시 시작) 단추가 흔들리지 않고, 머리의 한 줄은 끊길 것을 말할 때도 한 줄이다.
 * 사보타주: `tokens.css` `update-fit`의 `::after`를 빼면 단추 칸이, `model.ts` `cardChanges`가 다 받은 뒤 빈 목록을 주면 카드 칸이 붉다.
 */
describe.skipIf(ENGINES.length === 0)("받는 중부터 다시 시작까지 카드의 자리 · 높이 · 두 단추의 상자가 그대로다 (#8126)", () => {
  const cells = ENGINES.flatMap((engine) =>
    (["rail", "row"] as const).flatMap((placement) =>
      (["ko-KR", "en-US"] as const).flatMap((locale) =>
        [
          { size: "기본", css: "" },
          { size: "글자 크게", css: ":root { --type-scale: calc(16 / 15); }" },
        ].map((text) => ({ engine, placement, locale, ...text }))
      )
    )
  );
  it.each(cells)("$engine $placement $locale $size", async ({ engine, placement, locale, css }) => {
    const { page, close } = await openHarness(engine, WINDOWS[0], "clear", placement, css, { locale, notes: NEWS });
    try {
      await settledCard(page);
      const walked = [];
      for (const step of MOVES) {
        await move(page, step);
        await page.waitForFunction((kind) => document.querySelector('[data-testid="update-card"]')?.getAttribute("data-update-state") === kind, step.state.kind);
        const card = await settledCard(page);
        const inner = await page.evaluate(() => {
          const box = (el: Element) => {
            const r = el.getBoundingClientRect();
            return [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10);
          };
          const of = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
          const line = of("update-card-subline");
          return {
            buttons: [...of("update-card-later").parentElement!.children].map(box),
            news: document.querySelectorAll('[data-testid="update-card-changes"] > li').length,
            line: line.offsetHeight,
            leading: parseFloat(getComputedStyle(line).lineHeight),
          };
        });
        walked.push({ label: step.label, card, ...inner });
      }
      const [first] = walked;
      const rounded = (values: number[]) => values.map((v) => Math.round(v * 10) / 10);
      const drift = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - (b[i] ?? Number.POSITIVE_INFINITY))));
      for (const { label, card, buttons, news, line } of walked) {
        // 맥의 글꼴에서는 머리의 한 줄이 늘 한 줄이라 0이다. 글이 더 넓은 글꼴에서는 경고가 잘리지 않고 접히며, 꼭 그만큼만 위로 자란다.
        const folded = line - first.line;
        if (process.platform === "darwin") expect(folded, label).toBe(0);
        const got = { label, card: rounded([card.x, card.y + folded, card.width, card.height - folded]), buttons, news };
        const want = { label, card: rounded([first.card.x, first.card.y, first.card.width, first.card.height]), buttons: first.buttons, news: 3 };
        if (process.platform === "darwin") {
          expect(got).toEqual(want);
          continue;
        }
        // 리눅스 글꼴에서는 접힌 줄의 높이가 소수점으로 떨어져 아래 끝에서 위로 자란 카드의 자리가 1px 안에서 갈린다. 단추가 흔들리거나 카드가 바뀌면 그보다 훨씬 크다.
        expect([label, got.news, buttons.length]).toEqual([label, 3, first.buttons.length]);
        expect(drift(got.card, want.card), `${label}: 카드 ${got.card} / ${want.card}`).toBeLessThanOrEqual(1);
        expect(drift(buttons.flat(), first.buttons.flat()), `${label}: 단추 ${buttons} / ${first.buttons}`).toBeLessThanOrEqual(1);
      }
      expect(first.buttons).toHaveLength(2);
      if (process.platform === "darwin") expect([first.line, ...first.buttons.map((b) => b[3])]).toEqual([Math.round(first.leading), 36, 36]);
      const pill = await boxOf(page, '[data-testid="update-pill"]');
      if (placement === "rail") expect(first.card.width).toBe(272);
      // 펼친 메뉴에서는 「업데이트」 줄의 양 끝에 맞는다.
      else expect([first.card.x, first.card.width]).toEqual([pill.x, pill.width]);
    } finally {
      await close();
    }
  }, 60_000);
});

/**
 * 「받는 중」이던 단추가 그 자리에서 「다시 시작」이 된다(#8126). 그 단추를 누르고 있던 손과 초점이 다시 시작이 되지 않는다: 초점은 카드 틀로 옮기고, 바뀐 직후의
 * 누름은 버린다. Tab은 「받는 중」에 서지 않는다. 사보타주: `UpdateButton.tsx`에서 초점을 옮기는 줄 · `RESTART_SETTLE` 판정 · `moveCardFocus`의
 * `aria-disabled`를 하나씩 빼면 하나씩 붉다.
 */
describe.skipIf(ENGINES.length === 0)("「받는 중」이 「다시 시작」으로 바뀌는 순간의 누름과 초점 (#8126)", () => {
  it.each(focusCells)("$engine $placement", async (cell) => {
    const { page, close } = await openHarness(cell.engine, WINDOWS[0], "clear", cell.placement, "", { locale: "ko-KR", notes: NEWS });
    try {
      await settledCard(page);
      await move(page, MOVES[2]);
      const wait = page.locator('[data-testid="update-card-wait"]');
      await wait.waitFor();
      await page.locator('[data-testid="update-card"]').focus();
      const stops = [];
      for (let i = 0; i < 3; i++) {
        await page.keyboard.press("Tab");
        stops.push(await focusedTestId(page));
      }
      expect(stops).toEqual(["update-card-see-all", "update-card-later", "update-card-see-all"]);

      // 초점이 그 단추에 있는 채로 바뀐다 → Enter · Space.
      await wait.focus();
      expect(await focusedTestId(page)).toBe("update-card-wait");
      await move(page, MOVES[4]);
      await page.locator('[data-testid="update-card-now"]').waitFor();
      expect(await focusedTestId(page)).toBe("update-card");
      await page.waitForTimeout(500);
      await page.keyboard.press("Enter");
      await page.keyboard.press("Space");
      expect(await relaunches(page)).toBe(0);

      // 바뀐 직후의 누름은 앞 단추를 누른 것이다. 조금 뒤의 누름은 다시 시작이다.
      await move(page, MOVES[3]);
      await wait.waitFor();
      await page.evaluate(() => {
        window.__railCard.set({ kind: "installed" });
        return new Promise<void>((done) => {
          const look = () => {
            const now = document.querySelector<HTMLElement>('[data-testid="update-card-now"]');
            if (now === null) return void requestAnimationFrame(look);
            now.click();
            done();
          };
          look();
        });
      });
      await page.waitForTimeout(100);
      expect(await relaunches(page)).toBe(0);
      await page.waitForTimeout(500);
      await page.locator('[data-testid="update-card-now"]').click();
      await expect.poll(() => relaunches(page)).toBe(1);
    } finally {
      await close();
    }
  }, 30_000);
});
