#!/usr/bin/env node
// [진단] 앱 없는 빈 쪽: 휠 한 칸(30px)이 옮겨지는 중에 스크립트가 목록을 ±120 옮기면, 휠의 나머지가 남는가.
import { chromium, webkit } from "playwright";

const engines = { webkit, chromium };
const names = (process.env.DIAG_ENGINES || "webkit,chromium").split(",");
const delays = [0, 2, 4, 6, 8, 10, 13, 16, 20, 25, 30, 40];
const ways = ["none", "place", "by", "byInstant", "raf-place", "raf-by"];

const PAGE = `<!doctype html><style>html,body{margin:0}#box{height:400px;overflow-y:auto;overflow-anchor:none}#pad{height:120px}#pad.gone{height:0}.row{height:50px;border-bottom:1px solid #ccc;box-sizing:border-box}</style>
<div id="box"><div id="pad"></div>${Array.from({ length: 120 }, (_, i) => `<div class="row">${i}</div>`).join("")}</div>`;

for (const name of names) {
  const browser = await engines[name].launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.setContent(PAGE);
  await page.mouse.move(300, 200);
  // 휠 한 칸이 어떻게 옮겨지는지(대조).
  const shape = await page.evaluate(async () => {
    const box = document.getElementById("box");
    box.scrollTop = 1000;
    window.__seen = [];
    let from = null;
    box.addEventListener("wheel", () => { from ??= performance.now(); }, { passive: true });
    const tick = () => { if (from !== null) window.__seen.push([Math.round(performance.now() - from), box.scrollTop]); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    return true;
  });
  await page.mouse.wheel(0, 30);
  await page.waitForTimeout(400);
  console.log(`[${name}] 휠 한 칸의 모양 ${shape ? JSON.stringify((await page.evaluate(() => window.__seen)).filter((entry, i, all) => i === 0 || entry[1] !== all[i - 1][1])) : ""}`);
  for (const way of ways) {
    const out = [];
    for (const delay of delays) {
      const lost = [];
      for (let round = 0; round < 3; round += 1) {
        await page.evaluate(({ way, delay }) => {
          const box = document.getElementById("box");
          const pad = document.getElementById("pad");
          pad.className = "";
          box.scrollTop = 1000;
          window.__at = null;
          const go = () => {
            window.__at = box.scrollTop;
            if (way !== "none") pad.className = "gone";
            const top = box.scrollTop;
            if (way.endsWith("place")) box.scrollTop = top - 120;
            else if (way === "byInstant") box.scrollBy({ top: -120, behavior: "instant" });
            else if (way !== "none") box.scrollBy(0, -120);
          };
          box.addEventListener("wheel", () => {
            const run = way.startsWith("raf") ? () => requestAnimationFrame(go) : go;
            if (delay === 0) run();
            else setTimeout(run, delay);
          }, { passive: true, once: true });
        }, { way, delay });
        await page.waitForTimeout(120);
        await page.mouse.wheel(0, 30);
        await page.waitForTimeout(250);
        const { top, at } = await page.evaluate(() => ({ top: document.getElementById("box").scrollTop, at: window.__at }));
        lost.push([Math.round(1000 + 30 + (way === "none" ? 0 : -120) - top), Math.round(at - 1000)]);
      }
      out.push(`${delay}ms:${lost.map(([gone, moved]) => `${gone}(${moved})`).join("/")}`);
    }
    console.log(`[${name}] ${way.padEnd(10)} 잃은 px(그때까지 옮긴 px) ${out.join("  ")}`);
  }
  await browser.close();
}
