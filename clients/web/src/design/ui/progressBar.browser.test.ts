import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { ProgressBar } from "./group-head";

// 진척 막대 둘은 이름이 다르다 (#8126 36번). 업무의 막대가 `progress-bar`를 다시 정의해, 업데이트 카드의 막대가 204 가운데 72에서 멈췄다.
// 업데이트 · 사용량의 막대(`progress-bar`)는 놓인 칸을 다 쓰고, 업무 묶음 머리의 막대(`work-progress-bar`)는 72다. 폭은 상자로, 찬 길이는 화면의
// 화소로 잰다: `value`만 보면 그림이 멈춰도 초록이다.

const TRACK = 204;
const SHARES = [0, 42, 100] as const;

const page = (css: string) => `<!doctype html><html lang="ko"><head><style>${css}
body { margin: 0; background: Canvas; --ink: CanvasText; }
#cards { width: ${TRACK}px; }
.at { height: 20px; }</style></head><body>
<div id="cards" class="flex flex-col">${SHARES.map((v) => `<div class="at flex flex-col"><progress id="update-${v}" class="progress-bar" value="${v}" max="100"></progress></div>`).join("")}</div>
<div id="work" class="flex flex-col">${SHARES.map((v) => `<div class="at"><span id="work-${v}" class="group-head-progress">${renderToStaticMarkup(createElement(ProgressBar, { done: v, total: 100 }))}</span></div>`).join("")}</div>
</body></html>`;

/** 막대의 폭과, 가운데 줄에서 채움 색인 화소의 수. */
async function measure(p: Page, selector: string): Promise<{ width: number; filled: number }> {
  const bar = p.locator(selector);
  const png = (await bar.screenshot()).toString("base64");
  const width = await bar.evaluate((el) => el.getBoundingClientRect().width);
  const filled = await p.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const g = canvas.getContext("2d")!;
    g.drawImage(img, 0, 0);
    const row = g.getImageData(0, Math.floor(img.height / 2), img.width, 1).data;
    let n = 0;
    for (let x = 0; x < img.width; x += 1) if (row[x * 4]! < 60 && row[x * 4 + 1]! < 60 && row[x * 4 + 2]! < 60) n += 1;
    return n;
  }, png);
  return { width, filled };
}

describe.skipIf(ENGINES.length === 0)("진척 막대 (#8126)", () => {
  it.each(ENGINES)("%s: 업데이트의 막대는 칸을 다 쓰고 0 · 42 · 100%만큼 찬다. 업무의 막대는 72 안에서 찬다", async (engine) => {
    const css = await compileTokensCss(["progress-bar", "flex", "flex-col"]);
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const p = await browser.newPage({ viewport: { width: 400, height: 300 } });
      await p.setContent(page(css));
      for (const v of SHARES) {
        const update = await measure(p, `#update-${v}`);
        expect([v, update.width]).toEqual([v, TRACK]);
        expect([v, Math.abs(update.filled - (TRACK * v) / 100) <= 2]).toEqual([v, true]);
        const work = await measure(p, `#work-${v} progress`);
        expect([v, work.width]).toEqual([v, 72]);
        expect([v, Math.abs(work.filled - (72 * v) / 100) <= 2]).toEqual([v, true]);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
