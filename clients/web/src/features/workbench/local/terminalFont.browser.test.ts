import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { buildTerminalPage, launchTerminalBrowsers, openTerminalPage, terminalReady, type TerminalPage } from "@/testkit/terminalPage.browser";

// =============================================================================
// 터미널의 글꼴과 칸을 진짜 엔진에서 **그려진 대로** 잰다 (#8091). jsdom에는 글꼴도 글자의 폭도 없다.
//
//   (1) 어떤 글꼴이든 칸은 7.5 × 21이고, 글자 크기 설정의 배율을 따른다. 살아 있는 터미널도 바로 따라온다.
//   (2) █은 칸 하나, ▌은 반 칸을 칠하고, 세로줄 · 가로줄은 한 점도 끊기지 않는다.
//   (3) 설정에서 D2Coding을 골라도 기본과 점 하나까지 같다. 한글 한 글자는 라틴 두 글자다.
//   (4) 글꼴은 터미널을 처음 열 때 받고, 늦게 오면 온 뒤에 다시 잰다.
//
// 고른 글꼴은 담은 파일을 다른 이름으로 부른 것이다: 글꼴이 깔려 있지 않은 기기에서도 같은 것을 잰다. 맥에서는 진짜 Menlo도 잰다.
// 엔진이 없으면 건너뛴다(`compileTokensTestKit`와 같은 규약).
// =============================================================================

/** 화면의 점은 두 배다. */
const DOTS = 2;
const CELL = { width: 7.5, height: 21 };

interface Chosen {
  name: string;
  /** 라틴 한 글자의 폭(em). 이 값으로 나눠 칸에 맞춘 글자 크기를 셈한다. */
  em: number;
  /** 담은 D2Coding(폭 0.5em)에 곱하는 배율. 없으면 고르지 않은 기본이거나 이 기기의 글꼴이다. */
  scale?: string;
}

const DEFAULT: Chosen = { name: "Term D2", em: 0.5 };
const DEFAULT_SIZE = CELL.width / DEFAULT.em;
const HALF: Chosen = { name: "Test Half", em: 0.5, scale: "100%" };
const FONTS: Record<string, Chosen> = {
  "기본 글꼴": DEFAULT,
  "고른 D2Coding": HALF,
  "폭이 0.6인 글꼴": { name: "Test Wide", em: 0.6, scale: "120%" },
  ...(process.platform === "darwin" ? { Menlo: { name: "Menlo", em: 1233 / 2048 } } : {}),
};
/** 상자 글꼴 둘의 사이에 있는 폭. 칸은 같고, █은 이웃한 칸으로 조금 넘친다. */
const BETWEEN: Record<string, Chosen> = {
  "폭이 0.53인 글꼴": { name: "Test 53", em: 0.53, scale: "106%" },
  "폭이 0.55인 글꼴": { name: "Test 55", em: 0.55, scale: "110%" },
};
/** 글자 크기 설정과 그 칸. 줄은 1.4배를 px로 반올림한 값이다. */
const SIZES = { smaller: { width: 7, height: 20 }, larger: { width: 8, height: 22 } };

/** 한글과 라틴이 섞인 글과 그 칸 수(한글은 두 칸). */
const MIXED: Record<string, number> = { "굵은 한글과 Bold 0123": 21, " 보통 한글과 Regular 0123": 25 };

/** 엔진이 자리를 재는 한 눈금은 64분의 1px이다. 글 한 줄의 폭은 두 눈금까지 봐준다. */
const TICK = 2 / 64;

interface Picture {
  width: number;
  height: number;
  /** 바탕에서 얼마나 먼 색인가(0~1). 줄마다 이어 붙였다. */
  ink: number[];
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

describe.skipIf(ENGINES.length === 0)("터미널의 글꼴과 칸, 진짜 엔진 (#8091)", () => {
  let built: TerminalPage;
  let browsers: Map<string, Browser>;
  beforeAll(async () => {
    built = await buildTerminalPage();
    browsers = await launchTerminalBrowsers();
  }, 60_000);
  afterAll(async () => {
    for (const [name, browser] of browsers) {
      const from = Date.now();
      const pages = browser.contexts().reduce((sum, context) => sum + context.pages().length, 0);
      await browser.close();
      console.log(`[n3 terminalFont] ${name} 닫기 ${Date.now() - from}ms · 열려 있던 쪽 ${pages}`);
    }
  });

  const until = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 10_000 });

  async function blank(engine: string): Promise<Page> {
    const context = await browsers.get(engine)!.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: DOTS, locale: "en-US" });
    return context.newPage();
  }

  /** 글꼴 장면을 열고, 그 글꼴로 칸이 설 때까지 기다린다. 맥은 획을 반 점쯤 굵게 다듬는다. 여기서는 그림의 폭을 재므로 끈다. */
  async function open(engine: string, chosen: Chosen, size?: keyof typeof SIZES): Promise<Page> {
    const page = await blank(engine);
    await openTerminalPage(page, built, "?scene=type");
    await terminalReady(page);
    await page.addStyleTag({ content: ".term-type { -webkit-font-smoothing: antialiased !important; }" });
    if (chosen !== DEFAULT) await choose(page, chosen);
    if (size) await page.evaluate((value) => document.documentElement.setAttribute("data-font-size", value), size);
    // 칸만 봐서는 고른 글꼴이 통째로 무시돼도 모른다: 어떤 글꼴이든 칸은 같다. 그려진 글꼴의 이름과 크기를 함께 본다.
    const width = size ? SIZES[size].width : CELL.width;
    await until(() => type(page)).toEqual({ name: chosen.name, size: Number((width / chosen.em).toFixed(2)) });
    // 보통 글꼴만 와도 여기까지 온다. 굵은 글꼴과 상자 글꼴도 마저 온 뒤의 화면을 잰다.
    await page.evaluate(() => document.fonts.ready);
    await drawn(page);
    return page;
  }

  /** 글자를 그리는 글꼴(상자 글꼴 바로 뒤)의 이름과 크기. */
  function type(page: Page) {
    return page.locator(".xterm-rows").evaluate((rows) => {
      const { fontFamily, fontSize } = getComputedStyle(rows);
      return { name: fontFamily.split(",")[1]!.trim().replaceAll('"', ""), size: Number(Number.parseFloat(fontSize).toFixed(2)) };
    });
  }

  /** 줄이 다시 그려지기를 기다린다. xterm은 글꼴을 먼저 바꾸고 줄은 다음 프레임에 그린다: 그 사이에 자리를 읽고 사진을 찍으면 글자가 옮겨 간 뒤다. */
  function drawn(page: Page): Promise<void> {
    return page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  }

  /** 살아 있는 터미널 옆에서 설정의 고정폭 글꼴을 고른다. */
  async function choose(page: Page, { name, scale }: Chosen) {
    if (scale !== undefined) {
      const files = ["Regular", "Bold"].map((face) => [...built.fonts.keys()].find((file) => file.startsWith(`D2Coding-${face}`))!);
      const face = (file: string, weight: number) => `@font-face { font-family: "${name}"; src: url("${file}"); font-weight: ${weight}; size-adjust: ${scale}; }`; // design-preflight-allow: 담은 파일
      await page.addStyleTag({ content: face(files[0]!, 400) + face(files[1]!, 700) });
    }
    await page.evaluate((font) => (window as unknown as { chooseMono(name: string): void }).chooseMono(font), name);
  }

  /** 이 글로 시작하는 줄에서 `text`가 든 덩어리(xterm은 폭과 꾸밈이 같은 글자를 한 덩어리로 그린다). `spread`는 글자마다 뒤에 넣은 틈이다. */
  function find(page: Page, line: string, text = line): Promise<{ row: Box; run: Box; x: number; spread: number }> {
    return page.evaluate(
      ({ line, text }) => {
        const box = ({ x, y, width, height }: DOMRect) => ({ x, y, width, height });
        const row = [...document.querySelectorAll(".xterm-rows > div")].find((div) => div.textContent!.replaceAll("\u00a0", " ").startsWith(line))!;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const at = node.textContent!.replaceAll("\u00a0", " ").indexOf(text);
          if (at < 0) continue;
          const range = document.createRange();
          range.setStart(node, at);
          const run = node.parentElement!;
          const spread = Number.parseFloat(getComputedStyle(run).letterSpacing) || 0;
          return { row: box(row.getBoundingClientRect()), run: box(run.getBoundingClientRect()), x: range.getBoundingClientRect().x, spread };
        }
        throw new Error(`글을 못 찾았어요: ${line} / ${text}`);
      },
      { line, text }
    );
  }

  /** 글자 하나가 선 칸: 라틴 열한 글자로 된 줄을 재서 나눈다. */
  async function cell(page: Page) {
    const { row, run, spread } = await find(page, "morning-app");
    return { width: Number((run.width / "morning-app".length).toFixed(2)), height: row.height, spread };
  }

  /** 화면에 그려진 것을 점마다 읽는다. 첫 점은 바탕이어야 한다. */
  async function picture(page: Page, clip: Box): Promise<Picture> {
    const shot = (await page.screenshot({ clip })).toString("base64");
    return page.evaluate(async (source) => {
      const image = new Image();
      image.src = `data:image/png;base64,${source}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const pen = canvas.getContext("2d")!;
      pen.drawImage(image, 0, 0);
      const { data } = pen.getImageData(0, 0, image.width, image.height);
      const light = (at: number) => (data[at]! + data[at + 1]! + data[at + 2]!) / 765;
      return { width: image.width, height: image.height, ink: Array.from({ length: data.length / 4 }, (_, i) => Math.abs(light(i * 4) - light(0))) };
    }, shot);
  }

  /** 가로 한 줄에서 칠해진 폭(px). 반보다 옅은 점은 다듬은 가장자리다. */
  async function painted(page: Page, line: string, glyph: string) {
    await drawn(page);
    const { row, x } = await find(page, line, glyph);
    const { width, height, ink } = await picture(page, { x: x - 5, y: row.y, width: 18, height: row.height });
    const middle = ink.slice(Math.floor(height / 2) * width, (Math.floor(height / 2) + 1) * width);
    return middle.filter((value) => value > Math.max(...ink) / 2).length / DOTS;
  }

  /** 가장 옅은 곳의 짙기를 한가운데 값으로 나눈 것. 선이 끊긴 곳이 있으면 0에 가깝다. */
  function weakest(strokes: number[]) {
    const sorted = [...strokes].sort((a, b) => a - b);
    return sorted[0]! / sorted[Math.floor(sorted.length / 2)]!;
  }

  /** 표의 바깥 세로줄 하나: 첫 줄의 가운데부터 끝 줄의 가운데까지 여섯 줄. */
  async function vertical(page: Page, corner: "┌" | "┐") {
    const top = await find(page, "┌─", corner);
    const bottom = await find(page, "└────");
    const y = top.row.y + top.row.height / 2 + 1;
    const { width, height, ink } = await picture(page, { x: top.x - 1, y, width: 9, height: bottom.row.y + bottom.row.height / 2 - 1 - y });
    return weakest(Array.from({ length: height }, (_, row) => Math.max(...ink.slice(row * width, (row + 1) * width))));
  }

  /** 표의 오른쪽 세로줄의 바깥 가장자리가 선 곳(점). 줄이 곧으면 하나뿐이다. */
  async function edges(page: Page) {
    await drawn(page);
    const top = await find(page, "┌─", "┐");
    const bottom = await find(page, "└────");
    const y = top.row.y + top.row.height / 2 + 1;
    const { width, height, ink } = await picture(page, { x: top.x - 1, y, width: 9, height: bottom.row.y + bottom.row.height / 2 - 1 - y });
    const stroke = Math.max(...ink) / 4;
    return [...new Set(Array.from({ length: height }, (_, row) => ink.slice(row * width, (row + 1) * width).map((value) => value > stroke).lastIndexOf(true)))];
  }

  /** 표의 윗줄: 왼쪽 모서리의 가운데부터 오른쪽 모서리의 가운데까지 마흔 칸. */
  async function horizontal(page: Page) {
    const from = await find(page, "┌─", "┌");
    const to = await find(page, "┌─", "┐");
    const x = from.x + CELL.width / 2 + 1;
    const { width, height, ink } = await picture(page, { x, y: from.row.y, width: to.x + CELL.width / 2 - 1 - x, height: from.row.height / 2 + 2 });
    return weakest(Array.from({ length: width }, (_, column) => Math.max(...Array.from({ length: height }, (_, row) => ink[row * width + column]!))));
  }

  /** 선이 한 점도 끊기지 않는다. */
  async function joined(page: Page) {
    await drawn(page);
    const strokes = [await vertical(page, "┌"), await vertical(page, "┐"), await horizontal(page)];
    expect(Math.min(...strokes)).toBeGreaterThan(0.9);
  }

  const near = (value: number, target: number, by: number) => {
    expect(value).toBeGreaterThanOrEqual(target - by);
    expect(value).toBeLessThanOrEqual(target + by);
  };

  for (const engine of ENGINES) {
    for (const [name, chosen] of Object.entries(FONTS)) {
      it(`${engine}: ${name}도 칸은 7.5 × 21이고 █은 칸을 채우고 선은 이어진다`, async () => {
        const page = await open(engine, chosen);
        await until(() => cell(page)).toEqual({ ...CELL, spread: 0 });
        near(await painted(page, "조각 ", "█"), CELL.width, 0.5);
        near(await painted(page, "조각 ", "▌"), CELL.width / 2, 0.5);
        await joined(page);
        await page.context().close();
      }, 60_000);

      it(`${engine}: ${name} — 글자 크기를 키우면 칸도 같은 배율로 커진다`, async () => {
        const page = await open(engine, chosen, "larger");
        await until(() => cell(page)).toEqual({ ...SIZES.larger, spread: 0 });
        near(await painted(page, "조각 ", "█"), SIZES.larger.width, 0.5);
        await joined(page);
        await page.context().close();
      }, 60_000);
    }

    for (const [name, chosen] of Object.entries(BETWEEN)) {
      it(`${engine}: ${name} — 칸은 같고, 상자 글꼴에 틈이 없다`, async () => {
        const page = await open(engine, chosen);
        await until(() => cell(page)).toEqual({ ...CELL, spread: 0 });
        near(await painted(page, "조각 ", "█"), CELL.width + 0.75, 0.75);
        await joined(page);
        await page.context().close();
      }, 60_000);
    }

    it(`${engine}: 설정에서 D2Coding을 골라도 기본과 점 하나까지 같다`, async () => {
      const shots = await Promise.all(
        [DEFAULT, HALF].map(async (chosen) => {
          const page = await open(engine, chosen);
          await until(() => cell(page)).toEqual({ ...CELL, spread: 0 });
          await drawn(page);
          const shot = (await page.locator(".xterm-screen").screenshot()).toString("base64");
          await page.context().close();
          return shot;
        })
      );
      expect(shots[1] === shots[0]).toBe(true);
    }, 60_000);

    it(`${engine}: 한글 한 글자는 보통도 굵은 것도 라틴 두 글자의 폭이고, 사이를 벌리지 않는다`, async () => {
      const page = await open(engine, DEFAULT);
      await until(() => cell(page)).toEqual({ ...CELL, spread: 0 });
      // 한글과 라틴이 섞인 글이 한 덩어리로 서고, 그 폭이 칸 수만큼이다. 폭이 맞지 않는 글자가 있으면 xterm이 덩어리를 나누고 사이를 벌린다.
      for (const [text, columns] of Object.entries(MIXED)) {
        const { run, spread } = await find(page, "굵은 한글과", text);
        expect({ width: Number((run.width / columns).toFixed(2)), spread }).toEqual({ width: CELL.width, spread: 0 });
      }
      await page.context().close();
    }, 60_000);

    it(`${engine}: 자리의 폭이 얼마든 칸은 딱 7.5이고 표의 세로줄이 곧다`, async () => {
      const page = await blank(engine);
      await openTerminalPage(page, built, "?scene=type&max=1");
      await terminalReady(page);
      const seen = new Set<number>();
      // 8px씩 줄이면 들어가는 칸이 하나씩 준다: 홀수 칸이 들어가는 폭이 꼭 끼어 있다.
      for (const width of [1440, 1432, 1424]) {
        await page.setViewportSize({ width, height: 860 });
        const room = await page.locator(".term-host").evaluate((host) => host.clientWidth - 14); // xterm이 스크롤 막대 몫으로 비우는 14
        const columns = Math.floor(room / CELL.width / 2) * 2;
        await until(() => page.locator(".xterm-rows").evaluate((rows) => rows.getBoundingClientRect().width)).toBe(columns * CELL.width);
        await until(() => cell(page)).toEqual({ ...CELL, spread: 0 });
        expect(await edges(page)).toHaveLength(1);
        seen.add(columns);
      }
      expect(seen.size).toBeGreaterThan(1);
      await page.context().close();
    }, 60_000);

    it(`${engine}: xterm은 글자를 그려서 잰다(캔버스는 설치한 글꼴을 못 찾는다)`, async () => {
      const page = await open(engine, DEFAULT);
      expect(await page.locator(".xterm-helpers > .xterm-char-measure-element").count()).toBe(1);
      expect(await page.evaluate(() => typeof OffscreenCanvas)).toBe("function");
      await page.context().close();
    }, 60_000);

    it(`${engine}: 글꼴은 터미널을 처음 열 때 한 번씩만 받는다`, async () => {
      const page = await blank(engine);
      const asked: string[] = [];
      await openTerminalPage(page, built, "?scene=type&closed=1", (font) => void asked.push(font));
      await page.waitForSelector("[data-testid=local-terminal-harness]");
      await page.waitForTimeout(500);
      expect(asked).toEqual([]);
      await page.keyboard.press("Control+Backquote");
      await terminalReady(page);
      await until(() => [...asked].sort()).toEqual([...built.fonts.keys()].sort());
      await page.context().close();
    }, 60_000);

    it(`${engine}: 글꼴이 늦게 와도 먼저 열리고, 온 뒤에 다시 잰다`, async () => {
      const page = await blank(engine);
      let deliver = () => undefined as void;
      const held = new Promise<void>((done) => (deliver = done));
      await openTerminalPage(page, built, "?scene=type", () => held);
      await terminalReady(page);
      const loaded = () => page.evaluate(() => [...document.fonts].some((face) => face.family.includes("Term D2") && face.status === "loaded"));
      expect(await loaded()).toBe(false);
      // 이 기기의 글꼴로 먼저 그려도 칸은 같다: 글꼴이 와도 줄 수와 칸 수가 바뀌지 않아, 도는 프로그램에 알릴 것이 없다.
      const grid = () =>
        page.evaluate(() => {
          const rows = document.querySelector(".xterm-rows")!;
          return [rows.childElementCount, rows.firstElementChild!.getBoundingClientRect().width];
        });
      const first = await grid();
      // 이 기기의 글꼴은 글자 크기가 소수라(12.46px) 칸을 64분의 1px로 재는 엔진에서 0.01쯤 모자란다.
      const early = await cell(page);
      near(early.width, CELL.width, 0.02);
      expect(early).toEqual({ ...CELL, width: early.width, spread: 0 });
      deliver();
      await until(loaded).toBe(true);
      const mixed = " 보통 한글과 Regular 0123";
      await until(async () => Math.abs((await find(page, "굵은 한글과", mixed)).run.width - CELL.width * MIXED[mixed]!) < TICK).toBe(true);
      expect(await cell(page)).toEqual({ ...CELL, spread: 0 });
      expect(await grid()).toEqual(first);
      await joined(page);
      await page.context().close();
    }, 60_000);

    for (const stuck of ["D2Coding-Bold", "TermBox"]) {
      it(`${engine}: ${stuck} 파일이 끝내 오지 않아도, 늦게 온 보통 글꼴로 칸을 다시 잰다`, async () => {
        const page = await blank(engine);
        const never = new Promise<void>(() => undefined);
        let deliver = () => undefined as void;
        const held = new Promise<void>((done) => (deliver = done));
        await openTerminalPage(page, built, "?scene=type", (font) => (font.startsWith(stuck) ? never : held));
        await terminalReady(page);
        // 이 기기의 글꼴로 먼저 열렸다.
        expect((await type(page)).size).toBeLessThan(DEFAULT_SIZE);
        deliver();
        await until(() => type(page)).toEqual({ name: DEFAULT.name, size: DEFAULT_SIZE });
        await until(() => cell(page)).toEqual({ ...CELL, spread: 0 });
        await page.context().close();
      }, 60_000);
    }

    // 줄이 반 px로 끝나면(19.5 · 22.5) xterm이 전체 높이를 반올림한 뒤 나누므로, 열다섯 줄이 꼭 맞는 자리에서 줄 수가 14와 15를 오간다.
    for (const [size, tight] of [["smaller", 293], ["larger", 338]] as const) {
      it(`${engine}: 글자 크기 ${size} — 자리의 폭만 바뀌면 줄 수는 그대로다`, async () => {
        const page = await blank(engine);
        await openTerminalPage(page, built, "?scene=type&max=1");
        await terminalReady(page);
        await page.evaluate((value) => document.documentElement.setAttribute("data-font-size", value), size);
        const { width, height } = SIZES[size];
        await until(async () => (await cell(page)).width).toBe(width);
        const host = page.locator(".term-host");
        const chrome = 860 - (await host.evaluate((box) => box.clientHeight));
        for (const room of [tight, height * 15]) {
          const rows: number[] = [];
          for (let step = 0; step < 8; step++) {
            await page.setViewportSize({ width: 1440 - step * 3, height: chrome + room });
            await until(() => host.evaluate((box) => [innerWidth, box.clientHeight])).toEqual([1440 - step * 3, room]);
            await drawn(page);
            rows.push(await page.locator(".xterm-rows").evaluate((box) => box.childElementCount));
          }
          expect(new Set(rows)).toEqual(new Set([Math.floor(room / height)]));
        }
        await page.context().close();
      }, 60_000);
    }

    it(`${engine}: 굵은 글꼴만 늦게 와도 온 뒤에 굵은 글의 폭을 다시 잰다`, async () => {
      const page = await blank(engine);
      let deliver = () => undefined as void;
      const held = new Promise<void>((done) => (deliver = done));
      await openTerminalPage(page, built, "?scene=type", (font) => (font.includes("Bold") ? held : undefined));
      await terminalReady(page);
      // 글꼴의 이름과 크기는 이미 맞다. xterm이 기억한 굵은 글자의 폭만 이 기기의 글꼴 것이다.
      expect((await cell(page)).width).toBe(CELL.width);
      expect((await find(page, "굵은 한글과", "Bold")).spread).not.toBe(0);
      deliver();
      const text = "굵은 한글과 Bold 0123";
      await until(async () => (await find(page, "굵은 한글과", "Bold")).spread).toBe(0);
      near((await find(page, text)).run.width, CELL.width * MIXED[text]!, TICK);
      await page.context().close();
    }, 60_000);
  }
});
