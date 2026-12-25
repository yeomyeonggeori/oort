import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";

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

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../../..");
const ORIGIN = "http://side-terminal.test/";
const PROMPT = "~/momo $";

const ENTRY = `
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { LocalTerminalHarness } from "./LocalTerminalHarness";
createRoot(document.getElementById("root")!).render(
  <MemoryRouter initialEntries={["/" + window.location.search]}><LocalTerminalHarness /></MemoryRouter>
);
`;

/** 소스에 적힌 글자 가운데 클래스 이름일 수 있는 것. */
function classTokens(source: string): string[] {
  return [...source.matchAll(/"([^"\n]+)"/g)]
    .flatMap((match) => match[1]!.split(/\s+/))
    .filter((token) => /^[a-z0-9@[\]&*_:/.()=%>-]+$/i.test(token));
}

async function buildPage(): Promise<string> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: { contents: ENTRY, resolveDir: HERE, loader: "tsx", sourcefile: "side-terminal.harness.tsx" },
    bundle: true,
    write: false,
    outdir: "side-terminal",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": join(WEB_ROOT, "src"), "@momo/core": join(WEB_ROOT, "../../packages/momo-core/src") },
    banner: { js: "var __glob = () => ({});" },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "design", SSR: false }),
      "import.meta.glob": "__glob",
      "process.env.NODE_ENV": '"production"',
    },
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".woff2": "dataurl" },
    logLevel: "silent",
  });
  const part = (ext: string) => bundled.outputFiles.find((file) => file.path.endsWith(ext))?.text ?? "";
  const sources = [HERE, join(WEB_ROOT, "src/design/ui")].flatMap((dir) =>
    readdirSync(dir).filter((name) => name.endsWith(".tsx") && !name.includes(".test.")).map((name) => readFileSync(join(dir, name), "utf8"))
  );
  const css = await compileTokensCss(sources.flatMap(classTokens));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${css}</style><style>${part(".css")}</style>
<style>html, body, #root { margin: 0; height: 100%; }</style></head><body><div id="root"></div><script>${part(".js").replaceAll("</script", "<\\/script")}</script></body></html>`;
}

describe.skipIf(ENGINES.length === 0)("대화 옆 터미널, 진짜 엔진 (#8091)", () => {
  let html = "";
  const browsers = new Map<string, Browser>();
  beforeAll(async () => {
    html = await buildPage();
    const playwright = await import("playwright");
    for (const engine of ENGINES) browsers.set(engine, await playwright[engine].launch());
  }, 60_000);
  afterAll(async () => {
    for (const browser of browsers.values()) await browser.close();
  });

  async function open(engine: string, query: string): Promise<Page> {
    const context = await browsers.get(engine)!.newContext({ viewport: { width: 1440, height: 860 }, locale: "en-US" });
    const page = await context.newPage();
    await page.route(ORIGIN + "**", (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(ORIGIN + query);
    await page.waitForFunction((prompt) => document.querySelector("[data-pane-id][data-focused] .xterm-rows")?.textContent?.includes(prompt), PROMPT);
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
      // 지금 세션의 도구는 턴을 끝냈다: 끝내기가 묻지 않는 때다.
      const page = await open(engine, "?sessions=2&tools=1&done=1");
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
          const label = document.querySelector<HTMLElement>("[role=tab] .dock-folder")!;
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
  }
});
