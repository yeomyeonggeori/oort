#!/usr/bin/env node
// =============================================================================
// README 그림 (#8171): 맨 위 장면과 움직이는 앱 화면. 앱 화면은 capture-app.mjs 가 찍은 것을 그대로 쓴다.
//
//   node clients/site/scripts/capture-app.mjs      # 앱이 바뀌었으면 먼저
//   node clients/site/scripts/readme-assets.mjs    # -> docs/assets/readme/{hero,motion-ko,motion-en}-{light,dark}.webp
//   node clients/site/scripts/readme-assets.mjs hero   # 맨 위 장면만(앱 화면은 그대로 둔다)
//
// 맨 위 장면의 하늘은 첫 장의 것(src/sky.html · home.js)을 그대로 띄워 찍는다. 납작한 그림이라 고리를 아래로 내리고(높이 138.6%),
// 위성이 코메토 모자에서 벗어난 때(HERO_AT)를 고른다.
// 움직이는 WebP 를 묶는 데만 Python 의 Pillow 를 쓴다(pip install pillow, 저장소 의존성에는 넣지 않는다).
// 움직임: 전체 화면 → 부른 글 아래 카드로 다가감 → 다음 단계 → 완료 → 물러남. 승인을 묻는 화면(ko)이면 승인을 누른다. 11초, 반복.
// 카드와 승인 단추(있을 때만)의 자리는 app-shots.json 의 marks 에서 읽는다(화면이 바뀌면 함께 따라간다).
// =============================================================================

import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.OUT_DIR ? resolve(process.env.OUT_DIR) : resolve(SITE, "../../docs/assets/readme");
const { chromium } = createRequire(resolve(SITE, "../web/package.json"))("playwright");
const read = (p) => readFileSync(resolve(SITE, p), "utf8");
const asset = (n) => pathToFileURL(resolve(SITE, "assets", n)).href;
const shots = JSON.parse(read("assets/app-shots.json"));
const W = 880; // GitHub README 본문의 폭
const HERO_ONLY = process.argv[2] === "hero";
const HERO_AT = 15000; // 하늘이 이만큼(ms) 돈 뒤에 찍는다

const local = (p) => read(p).replaceAll("{{b}}", pathToFileURL(SITE).href + "/");
const heroHtml = `<!doctype html><meta charset="utf-8"><style>${local("src/home.css")}
.stage{position:relative;width:${W}px;height:400px}
.art{--w:60cqw;--h:71cqh}.ring,.live{width:100%;height:138.6%}
.bigword{left:20cqw}.sit{left:calc(20cqw + 16*var(--u))}.sit>div,.sit i{animation:none}</style>
<div class="stage"><div class="art">${local("src/sky.html")}<div class="bigword">${read("src/word.svg")}</div><div class="sit"><div><img src="${asset("cometto-perch.webp")}"><i></i></div></div></div></div><script>${read("src/home.js")}</script>`;

function motionHtml(lang, scheme) {
  const { card, approve = { x: -99, y: -99, width: 0, height: 0 } } = shots.marks[lang];
  const press = shots.marks[lang].approve ? 1 : 0;
  const img = (s) => `<img src="${asset(`app-${lang}-${s}-${scheme}.webp`)}">`;
  return `<!doctype html><meta charset="utf-8"><style>
body{margin:0;width:${W}px;height:540px;overflow:hidden;background:#000}
.cam{position:absolute;left:0;top:0;width:${shots.view.width}px;height:${shots.view.height}px;transform-origin:0 0}
.cam img{position:absolute;inset:0;width:100%;height:100%}
#hit{position:absolute;left:${approve.x - 2}px;top:${approve.y - 2}px;width:${approve.width + 4}px;height:${approve.height + 4}px;border-radius:99px;box-shadow:0 0 0 3px #ff9f55;opacity:0}
#cu{position:absolute;left:0;top:0;width:26px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.4))}</style>
<div class="cam">${img("work")}${img("turn")}${img("done")}<i id="hit"></i></div>
<svg id="cu" viewBox="0 0 24 24"><path d="M5 2l15 11.5-6.6.9 3.9 7-2.9 1.6-3.9-7L5 20.6z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>
<script>
const cl=x=>Math.min(1,Math.max(0,x)),ez=t=>t<.5?4*t*t*t:1-Math.pow(-2*t+2,3)/2,mix=(a,b,t)=>a+(b-a)*t;
const im=document.querySelectorAll(".cam img"),cam=document.querySelector(".cam"),cu=document.getElementById("cu"),hit=document.getElementById("hit");
const S0=${W}/${shots.view.width},SPAN=${card.width + 60},S1=${W}/SPAN,OX=${card.x - 30},OY=${card.y + card.height / 2} - 270/S1,AX=${approve.x + approve.width / 2},AY=${approve.y + approve.height / 2};
window.at=t=>{
  const seg=(a,b)=>ez(cl((t-a)/(b-a)));
  const z=seg(1.4,2.3)-seg(8.2,9.1),s=Math.exp(mix(Math.log(S0),Math.log(S1),z)),k=(s-S0)/(S1-S0);
  cam.style.transform="translate("+-k*OX*S1+"px,"+-k*OY*S1+"px) scale("+s+")";
  im[1].style.opacity=t>10.7?1-cl((t-10.7)/.3):cl((t-3.6)/.25);
  im[2].style.opacity=cl((t-6.5)/.25)*(1-cl((t-10.7)/.3));
  const c=seg(4.7,5.6),x=mix(700,(AX-OX)*S1,c),y=mix(560,(AY-OY)*S1,c);
  cu.style.transform="translate("+x+"px,"+y+"px) scale("+(t>5.95&&t<6.2?.86:1)+")";
  cu.style.opacity=${press}*(t<4.7?0:1-cl((t-6.9)/.25));
  hit.style.opacity=${press}&&t>5.95&&t<6.5?1:0;
};
at(0)</script>`;
}

// 장면마다 통째로 담는다(kmax=1): 바뀐 곳만 담으면 앞 장면의 단추와 화살표가 옅게 남는다.
// 움직이는 동안만 1/16초마다 찍고, 멈춘 동안은 한 장을 길게 둔다(파일이 작아진다).
const MOVES = [[1.4, 2.3], [3.6, 3.85], [4.7, 5.6], [5.95, 6.25], [6.5, 7.2], [8.2, 9.1], [10.7, 11]];
function frames() {
  const out = [];
  let t = 0;
  while (t < 11 - 1e-6) {
    const m = MOVES.find(([a, b]) => t >= a - 1e-6 && t < b - 1e-6);
    const next = m ? Math.min(t + 1 / 16, m[1]) : Math.min(...MOVES.map(([a]) => a).filter((a) => a > t + 1e-6), 11);
    out.push([t, next - t]);
    t = next;
  }
  return out;
}

const PACK = `
import json, sys
from PIL import Image
for job in json.load(open(sys.argv[1])):
    frames = [Image.open(p).convert("RGB") for p, _ in job["frames"]]
    if len(frames) == 1:
        frames[0].save(job["out"], quality=88, method=6)
    else:
        frames[0].save(job["out"], save_all=True, append_images=frames[1:], duration=[d for _, d in job["frames"]], loop=0, quality=76, method=4, kmin=0, kmax=1)
`;

const tmp = mkdtempSync(join(tmpdir(), "oort-readme-"));
const browser = await chromium.launch();
try {
  mkdirSync(OUT, { recursive: true });
  const jobs = [];
  for (const scheme of ["light", "dark"]) {
    const open = async (html, height, scale, sky) => {
      const file = join(tmp, "page.html");
      writeFileSync(file, html);
      const page = await (await browser.newContext({ viewport: { width: W, height }, deviceScaleFactor: scale, colorScheme: scheme })).newPage();
      if (sky) {
        // 시계를 세워 두고 정한 만큼만 돌린다: 다시 찍어도 같은 하늘이다
        await page.clock.install({ time: 0 });
        await page.clock.pauseAt(1000);
      }
      await page.goto(pathToFileURL(file).href);
      await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
      if (sky) {
        await page.waitForSelector(".live");
        await page.clock.runFor(sky);
      }
      await page.waitForTimeout(sky ? 800 : 300);
      return page;
    };
    const hero = await open(heroHtml, 400, 2, HERO_AT);
    const png = join(tmp, `hero-${scheme}.png`);
    await hero.screenshot({ path: png });
    jobs.push({ out: join(OUT, `hero-${scheme}.webp`), frames: [[png, 0]] });
    for (const lang of HERO_ONLY ? [] : Object.keys(shots.marks)) {
      const page = await open(motionHtml(lang, scheme), 540, 1.3);
      const list = [];
      for (const [i, [t, d]] of frames().entries()) {
        await page.evaluate((x) => window.at(x), t);
        await page.waitForTimeout(20);
        const path = join(tmp, `${lang}-${scheme}-${String(i).padStart(3, "0")}.png`);
        await page.screenshot({ path });
        list.push([path, Math.round(d * 1000)]);
      }
      jobs.push({ out: join(OUT, `motion-${lang}-${scheme}.webp`), frames: list });
    }
  }
  writeFileSync(join(tmp, "jobs.json"), JSON.stringify(jobs));
  writeFileSync(join(tmp, "pack.py"), PACK);
  const run = spawnSync("python3", [join(tmp, "pack.py"), join(tmp, "jobs.json")], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`WebP 로 묶지 못했어요(Pillow 가 필요해요: pip install pillow)\n${run.stderr}`);
  for (const job of jobs) console.log(`${job.out.split("/").pop()} ${(readFileSync(job.out).length / 1000).toFixed(0)}KB`);
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
