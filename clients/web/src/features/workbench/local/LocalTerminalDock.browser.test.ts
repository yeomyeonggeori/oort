import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import { buildTerminalPage, launchTerminalBrowsers, openTerminalPage, PROMPT, terminalReady, type TerminalPage } from "@/testkit/terminalPage.browser";

// =============================================================================
// 대화 옆 터미널을 진짜 엔진에서 본다 (#8091).
//
// jsdom에는 배치도, 화면에 보이는지의 알림(IntersectionObserver)도, 누르면 초점이 옮겨 가는 일도 없다. 그래서 가짜로는 못 잡는 셋을
// 여기서 잰다. 하네스(`LocalTerminalHarness`)를 그대로 묶어 띄우므로 xterm · 크기 맞추기 · 탭 · 틀이 모두 진짜이고, PTY만 흉내다.
//
//   (1) 안 보이던 터미널이 더 낮은 칸에 돌아와도 맨 아래에 있고, 올려 보던 것은 그 자리에 있다.
//   (2) 탭을 마우스로 잡거나 그 메뉴를 닫은 뒤에도 캐럿은 터미널이다: Backspace가 세션을 끝내지 않는다.
//   (3) 세션이 하나일 때 폴더 이름이 잘리지 않는다.
//
// 엔진이 없으면 건너뛴다(`compileTokensTestKit`와 같은 규약).
// =============================================================================

describe.skipIf(ENGINES.length === 0)("대화 옆 터미널, 진짜 엔진 (#8091)", () => {
  let built: TerminalPage;
  let browsers: Map<string, Browser>;
  beforeAll(async () => {
    built = await buildTerminalPage();
    browsers = await launchTerminalBrowsers();
  }, 60_000);
  afterAll(async () => {
    for (const browser of browsers.values()) await browser.close();
  });

  async function open(engine: string, query: string, width = 1440): Promise<Page> {
    const context = await browsers.get(engine)!.newContext({ viewport: { width, height: 860 }, locale: "en-US" });
    const page = await context.newPage();
    await openTerminalPage(page, built, query);
    await terminalReady(page);
    await page.locator("[data-pane-id][data-focused] .xterm-helper-textarea").focus();
    return page;
  }

  /** 바쁜 기기에서도 기다린다. */
  const until = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 10_000 });
  /** 지금 칸에 보이는 줄. */
  const lines = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll("[data-pane-id][data-focused] .xterm-rows > div")].map((row) => (row.textContent ?? "").replaceAll("\u00a0", " ").trimEnd()).filter(Boolean)
    );
  const lastLine = async (page: Page) => (await lines(page)).at(-1);
  /** 부드러운 스크롤과 크기 맞추기가 멎은 뒤의 마지막 줄. */
  async function settled(page: Page) {
    let last = await lastLine(page);
    for (let still = 0; still < 4; ) {
      await page.waitForTimeout(100);
      const now = await lastLine(page);
      still = now === last ? still + 1 : 0;
      last = now;
    }
    return last;
  }
  const tabs = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[role=tab]")].map((tab) => tab.dataset.session));
  const press = async (page: Page, ...keys: string[]) => {
    for (const key of keys) {
      await page.keyboard.press(key);
      await page.waitForTimeout(250);
    }
  };
  /** 한 화면을 넘게 채운다. 마지막 줄은 빈 프롬프트다. */
  async function fill(page: Page) {
    for (let i = 0; i < 60; i++) await page.keyboard.type(`n${i}\r`);
    await until(() => lines(page).then((all) => all.at(-2))).toBe(`${PROMPT} n59`);
  }
  /** 새 탭을 열어 나누고 첫 탭으로 돌아온다: 첫 터미널은 떠날 때의 절반쯤 되는 칸에 선다. */
  const awayAndBack = (page: Page) => press(page, "Control+Shift+KeyN", "Meta+KeyD", "Control+Digit1");

  const RETURNS: Record<string, (page: Page) => Promise<void>> = {
    "나눈 칸으로 돌아온다": awayAndBack,
    "아래로 옮긴 판으로 돌아온다": async (page) => {
      await press(page, "Control+Shift+KeyN");
      await page.locator("[data-testid=local-terminal-move]").click();
      await press(page, "Control+Digit1");
    },
    "숨긴 채 낮춘 창에서 다시 연다": async (page) => {
      await press(page, "Control+Backquote");
      await page.setViewportSize({ width: 1440, height: 620 });
      await press(page, "Control+Backquote");
    },
  };

  for (const engine of ENGINES) {
    for (const [name, away] of Object.entries(RETURNS)) {
      it(`${engine}: 맨 아래에 있던 터미널은 더 낮아져 돌아와도 맨 아래다 — ${name}`, async () => {
        const page = await open(engine, "");
        await fill(page);
        const before = (await lines(page)).length;
        await away(page);
        await until(async () => (await lines(page)).length).toBeLessThan(before);
        await until(() => lastLine(page)).toBe(PROMPT);
        // 새 글도 따라간다: 「사람이 올려 보는 중」으로 굳지 않았다.
        await page.keyboard.type("after\r");
        await until(async () => (await lines(page)).slice(-2)).toEqual([`${PROMPT} after`, PROMPT]);
        await page.context().close();
      }, 60_000);
    }

    it(`${engine}: 아래에 둔 터미널은 낮은 창(480)에서 150까지 낮아지고, 창을 키우면 돌아온다 (#8126)`, async () => {
      const page = await open(engine, "", 1100);
      const height = () => page.locator(".local-dock").evaluate((node) => Math.round(node.getBoundingClientRect().height));
      await page.setViewportSize({ width: 1100, height: 480 });
      await until(height).toBe(150);
      await page.setViewportSize({ width: 1100, height: 530 });
      await until(height).toBeGreaterThanOrEqual(170);
      await page.context().close();
    }, 60_000);

    it(`${engine}: 올려 보던 터미널은 돌아와도 보던 자리에 있다`, async () => {
      const page = await open(engine, "");
      await fill(page);
      await page.mouse.move(1200, 400);
      await page.mouse.wheel(0, -400);
      await until(() => lastLine(page)).not.toBe(PROMPT);
      const reading = await settled(page);
      await awayAndBack(page);
      expect(await settled(page)).toBe(reading);
      await page.context().close();
    }, 60_000);

    it(`${engine}: 마우스로 탭을 끌거나 그 메뉴를 닫은 뒤의 Backspace는 터미널로 간다`, async () => {
      // 쉬는 셸이다: 끝내기가 묻지 않는 때다.
      const page = await open(engine, "?sessions=2");
      const caret = () => page.evaluate(() => document.activeElement?.className);
      const box = (await page.locator("[role=tab][data-session=p1]").boundingBox())!;
      const at = { x: box.x + 30, y: box.y + box.height / 2 };
      const drag = async (x: number, y: number, end: () => Promise<void>) => {
        await page.mouse.move(at.x, at.y);
        await page.mouse.down();
        await page.mouse.move(x, y, { steps: 6 });
        await end();
        await until(caret).toBe("xterm-helper-textarea");
        await press(page, "Backspace");
        expect(await tabs(page)).toEqual(["p1", "p2"]);
      };
      const drop = () => page.mouse.up();
      await drag(at.x + 9, at.y + 4, drop);
      await drag(at.x - 60, at.y + 80, async () => {
        await page.keyboard.press("Escape"); // raw-escape: 층이 아니라 끌기를 그만둔다
        await page.mouse.up();
      });
      await page.mouse.click(at.x, at.y, { button: "right" });
      await page.waitForSelector("[data-testid=local-terminal-tab-menu]");
      await pressEscapeWhenReady(page);
      await until(caret).toBe("xterm-helper-textarea");
      await press(page, "Backspace");
      expect(await tabs(page)).toEqual(["p1", "p2"]);
      await drag(500, 760, drop);
      expect(await page.locator("[data-testid=local-terminal-dock]").getAttribute("data-at")).toBe("bottom");
      await page.context().close();
    }, 60_000);

    it(`${engine}: 세션이 하나면 폴더 이름을 다 보이고, 탭이 좁아질 때만 줄인다`, async () => {
      const cut = async (name: string) => {
        const page = await open(engine, `?folder=${name}`);
        const result = await page.evaluate(() => {
          const label = document.querySelector<HTMLElement>("[role=tab] .dock-tab-name")!;
          const head = document.querySelector("[data-testid=local-terminal-head]")!.getBoundingClientRect();
          const last = document.querySelector("[data-testid=local-terminal-dock-close]")!.getBoundingClientRect();
          return { text: label.textContent, cut: label.scrollWidth > label.clientWidth, spill: last.right > head.right };
        });
        await page.context().close();
        return result;
      };
      expect(await cut("morning-api")).toEqual({ text: "morning-api", cut: false, spill: false });
      expect(await cut("a-very-long-folder-name-that-cannot-fit-in-the-head-of-the-panel")).toMatchObject({ cut: true, spill: false });
    }, 60_000);

    it(`${engine}: 붙이기 칸의 이름이 길어도 머리의 단추는 칸 안에 있고, 이름은 경로가 비켜난 뒤에만 잘린다 (#8080)`, async () => {
      const long = "2026-holiday-delivery-landing-page-renewal";
      const heads: Record<string, unknown> = {};
      for (const width of [1440, 1180]) {
        const page = await open(engine, "", width);
        for (const folder of ["morning-app", long]) {
          await page.evaluate((name) => (window as unknown as { standGuest: (title: string, folder: string) => void }).standGuest(`Attach ${name}`, `~/projects/${name}`), folder);
          await page.waitForFunction((name) => document.querySelector("[data-testid=dock-guest-name]")?.textContent?.includes(name), folder);
          heads[`${width} ${folder}`] = await page.evaluate(() => {
            const head = document.querySelector("[data-testid=local-terminal-head]")!;
            // 자리가 48도 안 되면 경로는 다음 줄로 넘어가 보이지 않는다: 한 글자만 남아 얼룩처럼 보이지 않게. 이름은 늘 그림 곁에 있다.
            const see = (at: string) => {
              const [el, line] = [head.querySelector<HTMLElement>(at)!, head.querySelector(".dock-guest-name")!.getBoundingClientRect()];
              return el.getBoundingClientRect().bottom > line.bottom + 1 || el.clientWidth === 0 ? "gone" : el.scrollWidth <= el.clientWidth ? "whole" : el.clientWidth < 48 ? "speck" : "cut";
            };
            return { name: see(".dock-tab-name"), path: see(".dock-folder"), inside: [...head.querySelectorAll("button")].map((one) => one.getBoundingClientRect().right <= head.getBoundingClientRect().right) };
          });
        }
        await page.context().close();
      }
      const inside = [true, true, true];
      expect(heads).toEqual({
        "1440 morning-app": { name: "whole", path: "whole", inside },
        // 글꼴에 따라 이름이 조금 잘리거나 경로가 조금 남는다. 얼룩만은 안 된다.
        [`1440 ${long}`]: { name: expect.stringMatching(/^(whole|cut)$/), path: expect.stringMatching(/^(gone|cut)$/), inside },
        "1180 morning-app": { name: "whole", path: expect.stringMatching(/^(whole|cut)$/), inside },
        [`1180 ${long}`]: { name: "cut", path: "gone", inside },
      });
    }, 60_000);
  }
});
