import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TOOLTIP_CLASS, TOOLTIP_SIDE_CLASS } from "@/design/ui/tooltip";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * 접힌 레일에서 저절로 열린 업데이트 카드는 입력창 독과 겹치지 않는다(#5661 수리 2회차 H2, planner 결정).
 *
 * 카드 자리는 Radix Popper(floating-ui)가 실제 배치로 정하므로 엔진에서 잰다. 시험대(`railCard.harness.tsx`)는 레일 바닥의 알약과
 * 대화 판 바닥의 입력창 독(`composer-dock` · `composer-card`)을 세우고 설치를 마친 업데이트를 심어 카드를 저절로 열게 한다.
 * 엔진(설치된 Chromium · WebKit) × 창(1280×800 · 720×480 · 640×400 @2x) × 카드(도는 작업 있음 · 없음)마다 카드 상자와 독 상자의
 * 겹친 넓이가 0이고 카드가 창 안에 있는지 본다. 사보타주: `UpdateButton.tsx`에서 레일 카드의 `collisionPadding`·`sticky`를 끄면
 * 모든 칸이 붉다. 엔진이 없으면 경고를 남기고 건너뛴다(다른 브라우저 시험과 같은 규약) — 건너뛴 칸은 통과가 아니다.
 */

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");
const HARNESS = join(HERE, "railCard.harness.tsx");

type EngineName = "chromium" | "webkit";
type Box = { x: number; y: number; width: number; height: number };

function engineMissing(name: EngineName): string | null {
  const blocked = browserLaunchBlocked();
  if (blocked !== null) return blocked;
  try {
    const playwright = require_("playwright") as typeof import("playwright");
    const exe = playwright[name].executablePath();
    return existsSync(exe) ? null : exe;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const ENGINES: EngineName[] = (["chromium", "webkit"] as const).filter((name) => {
  const missing = engineMissing(name);
  if (missing !== null) console.warn(`rail update card browser test: Playwright ${name} missing (${missing})`);
  return missing === null;
});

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
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/rail-card-harness.js"),
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles[0]?.text;
  if (!js) throw new Error("esbuild produced no rail card harness");
  const tokensPath = join(HERE, "../../design/tokens.css");
  const compiler = await compile(readFileSync(tokensPath, "utf8"), {
    base: dirname(tokensPath),
    loadStylesheet: async (id: string, base: string) => {
      const path =
        id === "tailwindcss" || id.endsWith("tailwindcss/index.css")
          ? require_.resolve("tailwindcss/index.css")
          : id.startsWith(".") || id.startsWith("/")
            ? `${base}/${id}`
            : id;
      return { path, base: dirname(path), content: readFileSync(path, "utf8") };
    },
  });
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
  const css = compiler.build([...new Set([...sources.flatMap((file) => quotedClassTokens(readFileSync(join(HERE, file), "utf8"))), ...tooltip])]);
  return { js, css };
}

let assets: { js: string; css: string } | null = null;
const browsers = new Map<EngineName, Browser>();

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  assets = await buildAssets();
  const playwright = await import("playwright");
  for (const name of ENGINES) browsers.set(name, await playwright[name].launch());
}, 120_000);

afterAll(async () => {
  for (const browser of browsers.values()) await browser.close();
  browsers.clear();
});

async function openHarness(
  engine: EngineName,
  win: { readonly viewport: { readonly width: number; readonly height: number }; readonly scale: number },
  mode: (typeof MODES)[number],
  placement: "rail" | "row" | "settings" = "rail",
  extraCss = ""
): Promise<{ page: Page; close: () => Promise<void> }> {
  const browser = browsers.get(engine);
  if (!browser || !assets) throw new Error(`${engine} not launched`);
  const context = await browser.newContext({ viewport: win.viewport, deviceScaleFactor: win.scale, locale: "ko-KR" });
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setContent(
    `<!doctype html><html><head><style>
html, body, #root { height: 100%; margin: 0; }
${assets.css}
${extraCss}
</style></head><body><div id="root"></div>
<script>window.__railCardMode = ${JSON.stringify(mode)}; window.__railCardPlacement = ${JSON.stringify(placement)};</script>
<script>${assets.js}</script>
</body></html>`,
    { waitUntil: "domcontentloaded" }
  );
  return { page, close: () => context.close() };
}

/** 카드가 열려 자리를 잡을 때까지(세 프레임 연달아 같은 상자). */
async function settledCard(page: Page): Promise<Box> {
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
      await page.waitForTimeout(300);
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
      await page.waitForTimeout(400);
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
      await page.waitForTimeout(400);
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
        // 앞에서 잡은 「같은 상자 세 프레임」을 지운다: 자란 뒤의 자리를 새로 잡게.
        const w = window as unknown as { __cardKey?: string; __cardStreak?: number };
        w.__cardKey = undefined;
        w.__cardStreak = 0;
      });
      // 5초 판정 시계가 없는 시험대에서 300ms 안에 따라와야 한다(크기 관찰이 없으면 그대로 겹친다).
      await page.waitForTimeout(300);
      const card = await settledCard(page);
      const dock = await boxOf(page, "[data-composer-shell]");
      expect(dock.height).toBeGreaterThan(100);
      expect(overlapArea(card, dock)).toBe(0);
      expect(card.y).toBeGreaterThanOrEqual(0);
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
      await page.waitForTimeout(200);
      expect(await relaunches(page)).toBe(1);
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
 * 글이 넓어도 두 단추는 카드 안에 선다(#8126): 한 줄에 못 서면 두 줄로 접고, 단추 하나가 카드보다 넓으면 그 글이 접힌다. 클라우드의 글꼴(영문이 넓은 리눅스 서체)에서
 * 「Later」가 창 왼쪽으로 4.4px 나가 있었다. 두 단추가 겨우 한 줄에 서는 폭이라, 글꼴 · 글자 크기 · 낱말이 조금만 달라도 넘친다. 맥의 글꼴에서는 세 글자 크기 모두 한 줄이다.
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
        if (now !== null) buttons.at(-1)!.lastChild!.textContent = now;
        const box = card.getBoundingClientRect();
        const at = buttons.map((el) => el.getBoundingClientRect());
        const row = buttons[0].parentElement!;
        const room = row.clientWidth - parseFloat(getComputedStyle(row).columnGap);
        return {
          buttons: buttons.map((el, i) => ({
            id: el.dataset.testid,
            inside: at[i].left >= box.left + 4 && at[i].right <= box.right - 4 && at[i].bottom <= box.bottom - 4,
            cut: el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight,
          })),
          // 자리가 있으면 한 줄, 모자라면 두 줄이다.
          folded: at[1].top >= at[0].bottom,
          mustFold: at[0].width + at[1].width > room,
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
