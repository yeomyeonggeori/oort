import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

// 고르는 칸은 늘 한 줄이다 (#8126). 자리가 모자라면 칸의 좌우 여백부터 줄이고, 그래도 모자라면 이 줄만 옆으로 민다. 재는 것이 진짜 폭이라
// 진짜 부품을 묶어 진짜 엔진에 올린다. 칸의 말은 뜻 없는 글자고, 그릇은 창의 폭이다.

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const ENTRY = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { FilterTabs } from "./FilterTabs";
const values = Array.from({ length: 9 }, (_, i) => "t" + i);
const spec = { values, label: "x", labelFor: () => "a".repeat(5), tabId: (v) => "tab-" + v, panelId: (v) => "panel-" + v, testId: (v) => v };
function Place() {
  const [value, setValue] = useState(new URLSearchParams(window.name).get("value") ?? "t0");
  const [counts, setCounts] = useState({});
  window.setCounts = setCounts;
  return <FilterTabs spec={spec} value={value} onChange={setValue} counts={counts} />;
}
createRoot(document.getElementById("root")).render(<Place />);
`;

let html = "";
let js = "";
beforeAll(async () => {
  if (ENGINES.length === 0) return;
  const source = readFileSync(join(HERE, "FilterTabs.tsx"), "utf8");
  const classes = [...source.matchAll(/"([^"\n]+)"/g)].flatMap((match) => match[1]!.split(/\s+/)).filter((word) => /^[a-z][\w:/.-]*$/.test(word));
  const css = await compileTokensCss(classes);
  html = `<!doctype html><html lang="ko"><head><style>${css} body{margin:0}</style></head><body><header class="flex min-w-0"><div id="root" style="display:contents"></div></header></body></html>`;
  const bundled = await (await import("esbuild")).build({
    absWorkingDir: WEB_ROOT,
    stdin: { contents: ENTRY, resolveDir: HERE, loader: "tsx", sourcefile: "filter-tabs.harness.tsx" },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", tsconfig: join(WEB_ROOT, "tsconfig.app.json"),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}", "import.meta.url": '"http://localhost/"' },
    logLevel: "silent",
  });
  js = bundled.outputFiles[0]!.text;
}, 60_000);

const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
/** 줄의 모습. `clear`는 고른 칸이 옅어진 띠에도 걸리지 않고 통째로 보이는가다. */
const look = async (page: Page) => {
  await frames(page);
  return page.evaluate(() => {
    const strip = document.querySelector<HTMLElement>("[role=tablist]")!;
    const box = strip.getBoundingClientRect();
    const tabs = [...strip.children].map((tab) => tab.getBoundingClientRect());
    const picked = strip.querySelector("[aria-selected=true]")!.getBoundingClientRect();
    const fade = strip.dataset.fade ?? null;
    const band = Number.parseFloat(getComputedStyle(strip).getPropertyValue("--strip-fade")) || 0;
    const from = box.left + (fade === "start" || fade === "both" ? band : 0);
    const to = box.right - (fade === "end" || fade === "both" ? band : 0);
    return {
      rows: new Set(tabs.map((tab) => Math.round(tab.top))).size,
      padding: Number.parseFloat(getComputedStyle(strip.children[0]!).paddingLeft),
      fade,
      masked: getComputedStyle(strip).maskImage !== "none",
      clear: picked.left >= from - 1 && picked.right <= to + 1,
      left: Math.round(strip.scrollLeft),
      page: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
};

async function open(engine: EngineName, run: (page: Page, start: (width: number, value?: string) => Promise<void>) => Promise<void>) {
  const browser = await (await import("playwright"))[engine].launch();
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    await run(page, async (width, value = "t0") => {
      await page.setViewportSize({ width, height: 400 });
      await page.setContent(html);
      await page.evaluate((next) => { window.name = "value=" + next; }, value);
      await page.addScriptTag({ content: js });
      await page.locator("[role=tab]").first().waitFor();
    });
  } finally {
    await browser.close();
  }
}

describe.skipIf(ENGINES.length === 0)("고르는 칸 한 줄 (실제 엔진, #8126)", () => {
  it.each(ENGINES)("%s: 좁아지면 여백을 먼저 줄이고, 그래도 넘치면 잘린 쪽만 옅게 하고 민다. 넓어지면 돌아온다", async (engine) => {
    await open(engine, async (page, start) => {
      await start(900);
      const wide = await look(page);
      expect(wide).toEqual({ rows: 1, padding: 12, fade: null, masked: false, clear: true, left: 0, page: 0 });
      // 여백만 줄이면 들어가는 폭: 넓은 여백으로 꼭 맞는 폭에서 조금 모자라게.
      const need = await page.evaluate(() => { const last = document.querySelector("[role=tablist]")!.lastElementChild!; return Math.ceil(last.getBoundingClientRect().right); });
      await page.setViewportSize({ width: need - 20, height: 400 });
      expect(await look(page)).toEqual({ ...wide, padding: 8 });
      await page.setViewportSize({ width: 320, height: 400 });
      expect(await look(page)).toEqual({ ...wide, padding: 8, fade: "end", masked: true });
      await page.setViewportSize({ width: 900, height: 400 });
      expect(await look(page)).toEqual(wide);
    });
  }, 60_000);

  it.each(ENGINES)("%s: 좁은 폭에서 어느 칸을 골라도 통째로 보인다. 화살표로 옮겨도 같다", async (engine) => {
    await open(engine, async (page, start) => {
      await start(320, "t8");
      expect(await look(page)).toMatchObject({ rows: 1, fade: "start", clear: true });
      await page.locator("[aria-selected=true]").focus();
      for (let step = 0; step < 10; step += 1) {
        await page.keyboard.press("ArrowRight");
        const now = await look(page);
        expect([step, now.rows, now.clear, now.page]).toEqual([step, 1, true, 0]);
        expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-selected"))).toBe("true");
      }
    });
  }, 60_000);

  it.each(ENGINES)("%s: 수가 늦게 붙어 칸이 넓어져도 고른 칸은 보인다. 사람이 밀어 둔 줄은 끌고 오지 않는다", async (engine) => {
    await open(engine, async (page, start) => {
      const count = (n: number) => page.evaluate((value) => (window as unknown as { setCounts: (c: object) => void }).setCounts({ t0: value, t1: value, t8: value }), n);
      await start(320, "t8");
      await count(12);
      expect(await look(page)).toMatchObject({ rows: 1, clear: true, fade: "start" });
      await page.evaluate(() => { document.querySelector("[role=tablist]")!.scrollLeft = 0; });
      await frames(page);
      await count(1234);
      expect(await look(page)).toMatchObject({ rows: 1, left: 0, fade: "end" });
    });
  }, 60_000);
});
