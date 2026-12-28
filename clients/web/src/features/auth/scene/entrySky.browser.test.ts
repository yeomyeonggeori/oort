import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContextOptions, Page } from "playwright";
import { ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";
import { captureShot } from "@/testing/screenshot";

// =============================================================================
// 로그인 전 장면의 하늘(별먼지 고리, #8126)을 실제 엔진에서 잰다. jsdom에는 캔버스도 미디어 질의도 그림 읽기도 없다.
//
//   · 첫 장은 그라데이션이고, 지금 테마의 그림만 받아 다 읽은 뒤에 두 층을 놓는다.
//   · 고리의 그림은 그라데이션에 빛만 더하고, 어떤 모양의 창에서든 바닥에 맞춰 선다. 먼지와 위성은 그 그림의 고리 위에 있다.
//   · 보이는 동안만 초당 30장쯤 돈다. 다른 탭 · 화면 밖에서는 멎고, 들어가서 장면이 사라지면 끝난다.
//   · 움직임 줄이기에서는 멈춘 한 장이고, 창 크기가 바뀌면 그 한 장을 다시 그린다. 대비 높이기에서는 그림을 받지도 않는다.
//   · 초점 밑줄은 배율이 소수인 화면에서도 칸 옆으로 새지 않고, 두꺼워져도 글이 움직이지 않는다.
//
// 엔진이 없으면 건너뛴다(다른 브라우저 시험과 같은 규약).
// =============================================================================

const rigs = new Map<EngineName, Browser>();
let server: ViteDevServer | null = null;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  if (ENGINES.length === 0) return;
  cacheDir = mkdtempSync(join(tmpdir(), "oort-entry-sky-vite-"));
  server = await createServer({
    cacheDir,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    plugins: [{ name: "entry-sky-fixture", configureServer(vite) {
      vite.middlewares.use("/__entry-sky", async (_req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml("/__entry-sky", `<!doctype html><html lang="ko"><head><style>html,body,#root{height:100%;margin:0}</style></head><body><div id="root"></div><script type="module">import {mountEntrySkyHarness} from '/measure/entrySky.harness.tsx';mountEntrySkyHarness();</script></body></html>`));
      });
    } }],
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("브라우저 시험 포트가 없어요");
  origin = `http://127.0.0.1:${address.port}`;
  const playwright = await import("playwright");
  for (const engine of ENGINES) rigs.set(engine, await playwright[engine].launch());
}, 180_000);

afterAll(async () => {
  for (const browser of rigs.values()) await browser.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

/** 그림에 구운 고리(render.mjs의 웹 고리): 가운데 · 반지름 · 눕힌 정도 · 기운 각. */
const BAKED = (() => {
  const baker = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../../../../docs/brand/entry-sky/render.mjs"), "utf8");
  const found = /ring: \{ x: ([\d.]+), y: ([\d.]+), r: ([\d.]+), squash: ([\d.]+), tilt: (-?[\d.]+) \}/.exec(baker.slice(baker.indexOf("    web: {")));
  if (!found) throw new Error("render.mjs에서 웹 고리를 읽지 못했다");
  const [x, y, r, squash, tilt] = found.slice(1).map(Number) as [number, number, number, number, number];
  return { x, y, r, squash, tilt };
})();

type Counted = Window & { __paints: number };
/** 개발 서버가 처음 부품을 짓는 동안까지 기다린다. */
const SOON = { timeout: 20_000 };

/** 하늘을 연다. `art`는 받은 하늘 그림의 이름이고, `release`를 부르기 전에는 고리 그림이 오지 않는다(`hold`). */
async function openSky(engine: EngineName, options: BrowserContextOptions & { hold?: boolean; theme?: string } = {}) {
  const { hold = false, theme, ...rest } = options;
  const context = await rigs.get(engine)!.newContext({ viewport: { width: 1100, height: 760 }, colorScheme: "dark", locale: "ko-KR", ...rest });
  // 캔버스를 한 장 그릴 때마다 한 번 지운다.
  await context.addInitScript(() => {
    const counted = window as unknown as Counted;
    counted.__paints = 0;
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...box) {
      if (this.canvas instanceof HTMLCanvasElement && this.canvas.className === "entry-live") counted.__paints += 1;
      clear.apply(this, box);
    };
  });
  const art: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await context.route(/sky-(ring|moon)-(dark|light)[^/]*\.webp/, async (route) => {
    // 개발 서버는 그림의 주소를 담은 모듈도 같은 이름으로 준다. 그림을 읽는 요청만 센다.
    if (route.request().resourceType() !== "image") return route.continue();
    const name = /sky-(?:ring|moon)-(?:dark|light)/.exec(route.request().url())![0];
    art.push(name);
    if (hold && name.startsWith("sky-ring")) await held;
    await route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(`${origin}/__entry-sky${theme ? `?theme=${theme}` : ""}`);
  await page.locator(".entry-sky").waitFor();
  return { page, art: () => [...new Set(art)].sort(), release, close: () => context.close() };
}

const layers = (page: Page) => page.locator(".entry-sky > *").evaluateAll((all) => all.map((one) => one.className));
const laid = (page: Page, theme: "dark" | "light") => page.waitForFunction((name) => {
  const ring = document.querySelector<HTMLImageElement>(".entry-ring");
  return ring?.src.includes(`sky-ring-${name}`) && ring.nextElementSibling?.className === "entry-live";
}, theme);
async function paintsIn(page: Page, ms: number): Promise<number> {
  const count = () => page.evaluate(() => (window as unknown as Counted).__paints);
  const before = await count();
  await page.waitForTimeout(ms);
  return (await count()) - before;
}
/** 캔버스의 폭과, 위성(귤빛으로 꽉 찬 칸) · 빛을 띤 먼지와 별(푸른 기까지 밝은 칸)의 수. */
const still = (page: Page) => page.locator(".entry-live").evaluate((node) => {
  const canvas = node as HTMLCanvasElement;
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  let [moon, dust] = [0, 0];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! > 250 && data[i]! > 180 && data[i + 2]! < 150) moon += 1;
    if (data[i + 3]! > 60 && data[i]! > 150 && data[i + 2]! > 150) dust += 1;
  }
  return { width: canvas.width, moon, dust };
});

/**
 * 하늘만 남기고 찍어 고리의 그림을 화소로 읽는다: 그라데이션보다 가장 어두워진 만큼(`darkest`) · 밝아진 화소의 몫(`brighter`) ·
 * 그라데이션을 걷고 찍은 것과 놓여야 할 자리에 그린 그림의 평균 차이(`off`). 색 값은 0 ~ 255다.
 */
async function ringOnSky(page: Page) {
  const shoot = async (more: string) => {
    const style = await page.addStyleTag({ content: `.entry-scene > :not(.entry-art), .entry-art > :not(.entry-sky), .entry-live { visibility: hidden !important; } ${more}` });
    const shot = (await captureShot(page)).toString("base64");
    await style.evaluate((node) => (node as HTMLStyleElement).remove());
    return shot;
  };
  const shots = [await shoot(".entry-ring { visibility: hidden !important; }"), await shoot(""), await shoot(".entry-sky { background: none !important; }")];
  return page.evaluate(async (all) => {
    const { innerWidth: width, innerHeight: height } = window;
    const read = (draw: (pen: CanvasRenderingContext2D) => void) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const pen = canvas.getContext("2d")!;
      draw(pen);
      return pen.getImageData(0, 0, width, height).data;
    };
    const [gradient, lit, alone] = await Promise.all(all.map(async (shot) => {
      const image = new Image();
      image.src = `data:image/png;base64,${shot}`;
      await image.decode();
      return read((pen) => pen.drawImage(image, 0, 0));
    })) as [Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray];
    const ring = document.querySelector<HTMLImageElement>(".entry-ring")!;
    const scale = Math.max(width / 1000, height / 800);
    const want = read((pen) => {
      pen.fillRect(0, 0, width, height);
      pen.drawImage(ring, (width - 1000 * scale) / 2, height - 800 * scale, 1000 * scale, 800 * scale);
    });
    let [darkest, brighter, off] = [0, 0, 0];
    for (let i = 0; i < lit.length; i += 1) {
      darkest = Math.max(darkest, gradient[i]! - lit[i]!);
      if (lit[i]! - gradient[i]! > 12) brighter += 1;
      off += Math.abs(want[i]! - alone[i]!);
    }
    return { darkest, brighter: brighter / (width * height * 3), off: off / (width * height * 3) };
  }, shots);
}

/**
 * 움직이는 층의 위성(`moon`)과 먼지(`low` ~ `high`)가 구운 고리의 어디에 있는지, 그림이 놓이는 자리(1000 × 800을 바닥에 맞춰
 * 넘치게)로 되돌려 잰다. 값은 고리의 가운데에서의 거리를 반지름으로 나눈 것이다. `blue`는 푸른 기를 띤 화소의 수.
 */
const onBakedRing = (page: Page) => page.locator(".entry-live").evaluate((node, ring) => {
  const canvas = node as HTMLCanvasElement;
  const { width, height } = canvas;
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, width, height);
  const scale = Math.max(width / 1000, height / 800);
  /** 고리의 가운데에서의 거리(반지름에 대한 비율). */
  const reach = (px: number, py: number) => {
    const [dx, dy] = [(px - (width - 1000 * scale) / 2) / scale - ring.x, (py - (height - 800 * scale)) / scale - ring.y];
    const [cos, sin] = [Math.cos(ring.tilt), Math.sin(ring.tilt)];
    return Math.hypot(dx * cos + dy * sin, (dy * cos - dx * sin) / ring.squash) / ring.r;
  };
  let [mx, my, moon] = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < 250 || data[i]! - data[i + 2]! < 60) continue;
    mx += ((i / 4) % width) + 0.5;
    my += Math.floor(i / 4 / width) + 0.5;
    moon += 1;
  }
  [mx, my] = [mx / moon, my / moon];
  let [low, high, blue, grains] = [Infinity, 0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < 110) continue;
    const [px, py] = [((i / 4) % width) + 0.5, Math.floor(i / 4 / width) + 0.5];
    if (Math.hypot(px - mx, py - my) < 16 * scale) continue;
    const at = reach(px, py);
    low = Math.min(low, at);
    high = Math.max(high, at);
    if (data[i + 2]! - data[i]! > 25) blue += 1;
    grains += 1;
  }
  return { moon: reach(mx, my), low, high, blue, grains };
}, BAKED);

/** 넓은 창은 그림의 위를, 세로로 긴 창은 좌우를 자른다. */
const WINDOWS = [{ width: 1440, height: 900 }, { width: 700, height: 1000 }] as const;

for (const engine of ["webkit", "chromium"] as const) describe.skipIf(!ENGINES.includes(engine))(`로그인 전 장면의 하늘 (#8126, ${engine})`, () => {
  it("그라데이션이 먼저 서고, 지금 테마의 그림만 받아 다 읽은 뒤에 놓는다", async () => {
    const { page, art, release, close } = await openSky(engine, { hold: true });
    try {
      await expect.poll(art, SOON).toEqual(["sky-moon-dark", "sky-ring-dark"]);
      await page.waitForTimeout(200);
      expect(await layers(page)).toEqual([]);
      expect(await page.locator(".entry-sky").evaluate((sky) => getComputedStyle(sky).backgroundImage)).toContain("gradient");
      release();
      await laid(page, "dark");
      expect(await layers(page)).toEqual(["entry-ring", "entry-live"]);

      // 기기가 낮으로 바뀌면 낮의 그림으로 다시 놓는다.
      await page.emulateMedia({ colorScheme: "light" });
      await laid(page, "light");
      expect(await layers(page)).toEqual(["entry-ring", "entry-live"]);
    } finally { await close(); }
  }, 60_000);

  // 얹는 방식(screen)이 빠지면 까만 바탕에 구운 그림이 하늘을 통째로 덮고, 맞추는 끝이 바뀌면 고리가 글자와 코메토의 뒤를 떠난다.
  it.each(["dark", "light"] as const)("고리의 그림은 하늘에 빛만 더하고, 어떤 모양의 창에서든 바닥에 맞춰 선다 (%s)", async (colorScheme) => {
    for (const viewport of WINDOWS) {
      const { page, close } = await openSky(engine, { colorScheme, viewport, reducedMotion: "reduce" });
      try {
        await laid(page, colorScheme);
        const { darkest, brighter, off } = await ringOnSky(page);
        expect(darkest, "그라데이션보다 어두워진 화소는 없다").toBeLessThanOrEqual(2);
        expect(brighter, "고리가 보인다").toBeGreaterThan(0.05);
        // 자리가 맞으면 0.7 아래이고, 위나 가운데에 맞추면 27을 넘는다.
        expect(off, `${viewport.width} × ${viewport.height}: 놓여야 할 자리에 그린 그림과의 차이`).toBeLessThan(3);
      } finally { await close(); }
    }
  }, 90_000);

  it("먼지는 구운 고리의 띠 위에, 위성은 두 띠 사이의 빈틈에 있다", async () => {
    for (const viewport of WINDOWS) {
      const { page, close } = await openSky(engine, { colorScheme: "light", viewport, reducedMotion: "reduce" });
      try {
        await laid(page, "light");
        const { moon, low, high, grains } = await onBakedRing(page);
        const where = `${viewport.width} × ${viewport.height}`;
        // 그림의 두 띠는 0.83에서 끝나고 0.866에서 다시 시작한다. 낮에는 별이 없어 남은 점이 모두 먼지다.
        expect(moon, where).toBeGreaterThan(0.83);
        expect(moon, where).toBeLessThan(0.866);
        expect(grains, where).toBeGreaterThan(40);
        expect(low, where).toBeGreaterThan(0.53);
        expect(low, where).toBeLessThan(0.57);
        expect(high, where).toBeGreaterThan(0.95);
        expect(high, where).toBeLessThan(1.01);
      } finally { await close(); }
    }
  }, 60_000);

  it("낮의 먼지는 흰 가루이고 밤의 먼지는 색을 띤 빛이다", async () => {
    const blue: Record<string, number> = {};
    for (const colorScheme of ["dark", "light"] as const) {
      const { page, close } = await openSky(engine, { colorScheme, viewport: WINDOWS[0], reducedMotion: "reduce" });
      try {
        await laid(page, colorScheme);
        blue[colorScheme] = (await onBakedRing(page)).blue;
      } finally { await close(); }
    }
    expect(blue.light).toBe(0);
    expect(blue.dark).toBeGreaterThan(10);
  }, 60_000);

  it("앱에서 고정한 테마가 기기와 다르면 고정한 쪽의 그림만 받는다", async () => {
    const { page, art, close } = await openSky(engine, { colorScheme: "light", theme: "dark" });
    try {
      await laid(page, "dark");
      expect(art()).toEqual(["sky-moon-dark", "sky-ring-dark"]);
    } finally { await close(); }
  }, 60_000);

  it("보이는 동안만 초당 30장쯤 돌고, 다른 탭에서는 멎고, 장면이 사라지면 끝난다", async () => {
    const { page, close } = await openSky(engine);
    const hide = (hidden: boolean) => page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    try {
      await laid(page, "dark");
      const running = await paintsIn(page, 1000);
      expect(running).toBeGreaterThan(2);
      expect(running).toBeLessThan(40);
      await hide(true);
      expect(await paintsIn(page, 400)).toBe(0);
      await hide(false);
      await expect.poll(() => paintsIn(page, 200), SOON).toBeGreaterThan(0);
      await page.evaluate(() => (window as unknown as { leaveEntry: () => void }).leaveEntry());
      expect(await paintsIn(page, 400)).toBe(0);
    } finally { await close(); }
  }, 60_000);

  it("좁은 창에서 아래로 밀어 하늘이 화면 밖으로 나가면 멎고, 돌아오면 다시 돈다", async () => {
    const { page, close } = await openSky(engine, { viewport: { width: 390, height: 500 } });
    const scrollTo = (end: "top" | "bottom") => page.locator(".entry-scene").evaluate((scene, to) => {
      scene.scrollTop = to === "top" ? 0 : scene.scrollHeight;
      return scene.querySelector(".entry-sky")!.getBoundingClientRect().bottom;
    }, end);
    try {
      await laid(page, "dark");
      await page.addStyleTag({ content: ".entry-stage { min-block-size: 200vh; }" });
      expect(await scrollTo("bottom"), "하늘이 다 밀려 나가야 잴 수 있다").toBeLessThan(0);
      await expect.poll(() => paintsIn(page, 300), SOON).toBe(0);
      expect(await scrollTo("top")).toBeGreaterThan(0);
      await expect.poll(() => paintsIn(page, 300), SOON).toBeGreaterThan(0);
    } finally { await close(); }
  }, 60_000);

  it("움직임 줄이기에서는 멈춘 한 장이고, 창 크기를 바꾸면 그 한 장을 다시 그린다", async () => {
    const { page, close } = await openSky(engine, { reducedMotion: "reduce" });
    try {
      await laid(page, "dark");
      expect(await paintsIn(page, 400)).toBe(0);
      const before = await still(page);
      expect(before.moon).toBeGreaterThan(20);
      expect(before.dust, "먼지와 별이 토큰의 색을 띤다").toBeGreaterThan(200);
      await page.setViewportSize({ width: 900, height: 700 });
      await expect.poll(async () => (await still(page)).width, SOON).toBeLessThan(before.width);
      expect((await still(page)).moon).toBeGreaterThan(20);
    } finally { await close(); }
  }, 60_000);

  // 도는 화면의 배율을 바꾸는 길은 크로미엄의 개발자 도구에만 있다. 그 길은 창의 크기도 함께 바꿔야 배율이 바뀐 것을 페이지에 알리므로, 장면의
  // 크기를 못 박아 상자는 그대로이고 배율만 달라진 때를 만든다.
  it.skipIf(engine !== "chromium")("배율이 다른 모니터로 창을 옮기면 그 배율로 다시 그리고, 돌아와도 그렇다", async () => {
    const { page, close } = await openSky(engine, { reducedMotion: "reduce" });
    try {
      await laid(page, "dark");
      await page.addStyleTag({ content: ".entry-scene { inline-size: 1000px; block-size: 700px; }" });
      await expect.poll(async () => (await still(page)).width, SOON).toBe(1000);
      const tools = await page.context().newCDPSession(page);
      for (const [n, deviceScaleFactor] of [2, 1, 1.5].entries()) {
        await tools.send("Emulation.setDeviceMetricsOverride", { width: 1110 + n * 10, height: 760, deviceScaleFactor, mobile: false });
        await expect.poll(async () => (await still(page)).width, { timeout: 5_000 }).toBe(1000 * deviceScaleFactor);
        expect((await still(page)).moon, "다시 그린 한 장이 서 있다").toBeGreaterThan(20);
      }
    } finally { await close(); }
  }, 60_000);

  it.skipIf(engine !== "chromium")("걸터앉은 코메토도 옮겨 간 모니터의 배율로 다시 그린다", async () => {
    const { page, close } = await openSky(engine);
    try {
      await page.addStyleTag({ content: ".entry-scene { inline-size: 1000px; block-size: 700px; }" });
      await page.locator(".entry-cometto[data-live]").waitFor();
      /** 그리는 칸의 폭을 화면에 놓인 폭으로 나눈 것이 배율이다. */
      const density = () => page.locator(".entry-cometto-stage").evaluate((node) => Math.round(((node as HTMLCanvasElement).width / node.clientWidth) * 10) / 10);
      await expect.poll(density, SOON).toBe(1);
      const tools = await page.context().newCDPSession(page);
      for (const [n, deviceScaleFactor] of [2, 1, 1.5].entries()) {
        await tools.send("Emulation.setDeviceMetricsOverride", { width: 1110 + n * 10, height: 760, deviceScaleFactor, mobile: false });
        await expect.poll(density, { timeout: 5_000 }).toBe(deviceScaleFactor);
      }
    } finally { await close(); }
  }, 60_000);

  it("좁고 낮은 창에서 코메토가 「뒤로」 자리를 덮지 않고 위로 잘리지도 않는다. 보통 높이에서는 제 크기다", async () => {
    const { page, close } = await openSky(engine, { reducedMotion: "reduce", viewport: { width: 390, height: 844 } });
    // 640 아래에서 「뒤로」가 서는 자리(왼쪽 위, 이름표가 더 긴 영어 「Back」으로 잰 값). 하네스에는 머리 줄이 없다.
    const back = { right: 105, bottom: 50 };
    const box = () => page.locator(".entry-cometto").evaluate((node) => {
      const { left, top, height } = node.getBoundingClientRect();
      return { left, top, height };
    });
    try {
      expect((await box()).height, "장면 높이의 절반").toBeCloseTo((844 * 0.36) / 2, 0);
      for (const [width, height] of [[360, 560], [390, 640], [390, 480], [430, 480], [520, 560], [639, 640], [639, 480]] as const) {
        await page.setViewportSize({ width, height });
        const at = await box();
        expect(at.left >= back.right || at.top >= back.bottom - 0.5, `${width}×${height}: ${JSON.stringify(at)}`).toBe(true);
        expect(at.top, `${width}×${height}`).toBeGreaterThanOrEqual(0);
        expect(at.height, `${width}×${height}`).toBeGreaterThan(30);
      }
    } finally { await close(); }
  }, 60_000);

  it("대비 높이기에서는 그림을 받지도 놓지도 않고, 되돌리면 놓는다", async () => {
    const { page, art, close } = await openSky(engine, { contrast: "more" });
    try {
      // 움직이는 코메토가 섰으면 하늘을 받을 때도 지났다.
      await page.locator(".entry-cometto[data-live]").waitFor();
      await page.waitForTimeout(300);
      expect(await layers(page)).toEqual([]);
      expect(art()).toEqual([]);
      await page.emulateMedia({ contrast: "no-preference" });
      await laid(page, "dark");
      await page.emulateMedia({ contrast: "more" });
      await expect.poll(() => layers(page), SOON).toEqual([]);
    } finally { await close(); }
  }, 60_000);

  it("초점 밑줄은 1.25 · 1.5배 화면에서도 칸 옆으로 새지 않고, 글도 움직이지 않는다", async () => {
    for (const deviceScaleFactor of [1.25, 1.5]) {
      const { page, close } = await openSky(engine, { deviceScaleFactor, reducedMotion: "reduce", viewport: { width: 1440, height: 900 } });
      try {
        const field = page.locator(".onboarding-field");
        const read = () => field.evaluate((node) => {
          const style = getComputedStyle(node);
          const text = node.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
          return { text, line: parseFloat(style.borderBottomWidth), color: style.borderBottomColor };
        });
        const resting = await read();
        await field.focus();
        const focused = await read();
        expect(focused.line).toBeGreaterThan(resting.line);
        expect(focused.text).toBe(resting.text);

        // 글보다 위쪽 띠(칸의 위에서 2 ~ 6칸)를 칸의 좌우 끝을 넘겨 떠서, 바탕에 신호색이 얼마나 섞였는지 본다.
        const box = (await field.boundingBox())!;
        const clip = { x: Math.floor(box.x) - 4, y: Math.ceil(box.y) + 2, width: Math.ceil(box.width) + 8, height: 4 };
        expect(box.x % 1, "칸이 소수점 자리에 서야 잴 수 있다").not.toBe(0);
        const shot = (await captureShot(page, { clip })).toString("base64");
        const leak = await page.evaluate(async ({ shot, color }) => {
          const image = new Image();
          image.src = `data:image/png;base64,${shot}`;
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const pen = canvas.getContext("2d")!;
          pen.drawImage(image, 0, 0);
          const { data } = pen.getImageData(0, 0, canvas.width, canvas.height);
          const line = color.match(/\d+/g)!.slice(0, 3).map(Number);
          const span = line.map((value, i) => value - data[i]!);
          const length = span.reduce((sum, value) => sum + value * value, 0);
          let worst = 0;
          for (let i = 0; i < data.length; i += 4) worst = Math.max(worst, span.reduce((sum, value, c) => sum + (data[i + c]! - data[c]!) * value, 0) / length);
          return worst;
        }, { shot, color: focused.color });
        expect(leak, `${deviceScaleFactor}배: 칸 옆에 섞인 신호색의 비율`).toBeLessThan(0.03);
      } finally { await close(); }
    }
  }, 90_000);
});
