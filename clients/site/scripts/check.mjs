#!/usr/bin/env node
// =============================================================================
// 내려받기 페이지와 문서 확인 (#5562 · #5590 · #8171): 빌드 결과를 띄운 주소에서 숫자로 잰다. 번들 Chromium·WebKit 헤드리스만 쓴다.
//
//   python3 clients/site/build.py
//   (cd clients/site/dist && python3 -m http.server 21410 --bind 127.0.0.1)
//   SITE_URL=http://127.0.0.1:21410 SHOTS_DIR=<dir> node clients/site/scripts/check.mjs
//   ONLY=pages,lang node clients/site/scripts/check.mjs   # 일부만(이름은 아래 ALL)
//
// 재는 것
//  pages  7개 언어 × 폭 다섯 × 밝게·어둡게: 가로 넘침, 깨진 그림, 콘솔 오류, 바깥 요청 0, 받기가 첫 화면 안, 제목의 낱말 가운데 끊김,
//         글자가 화면이나 행성 밖으로 나가지 않음, 누르는 자리 44, 글자 대비, 탭 제목·설명, noindex
//  scene  내리면 말이 사라지고 앱 화면이 화면 안에 내려앉는다. 앱 화면은 두 번 돌고 멈춘다. 다시 올리면 돌아온다
//  flat   움직임 줄이기 · 스크립트 꺼짐: 붙박이 없이 첫 화면 → 앱 화면 → 직접 설치가 차례로 읽힌다
//  sky    하늘의 층: 지금 색의 고리와 위성만 받아 그라데이션 위에 놓고 움직인다(색이 바뀌면 다시). 앱 화면이 내려앉거나 다른 탭이면 멎고, 움직임 줄이기면
//         한 장, 대비 높이기면 무늬도 요청도 없음, 그림이 막히면 그라데이션만, 스크립트가 꺼지면 멈춘 고리와 위성(두 엔진)
//  chip   칩 고르기(키보드), x86 이면 저절로 Intel, 사람이 고른 것은 그대로
//  copy   직접 설치 두 줄과 주소 복사, 막혔을 때 글을 그대로 보인다
//  phone  폰 흉내 × 높이 다섯: 받기 대신 주소 복사가 첫 화면 안. 스크립트가 꺼지면 맥 받기
//  lang   첫 방문은 브라우저 언어(기본 영어), 고르면 기억, 저장소가 막혀도 된다
//  logo   로고 배색(tokens.css 의 --signal)
//  webkit 사파리 엔진에서 pages 의 넘침·끊김·받기 자리
//  docs   문서(#5590)
//  weight 무게(기록)
// 하나라도 어긋나면 exit 1.
// =============================================================================

import { createRequire } from "node:module";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(resolve(SITE, "../web/package.json"));
const { chromium, webkit, devices } = require("playwright");

const BASE = (process.env.SITE_URL || "http://127.0.0.1:21410").replace(/\/$/, "");
const SHOTS = process.env.SHOTS_DIR ? resolve(process.env.SHOTS_DIR) : "";
const LANGS = ["ko", "en", "ja", "zh-Hans", "zh-Hant", "es", "fr"];
const values = JSON.parse(readFileSync(resolve(SITE, "values.json"), "utf8"));
const cats = Object.fromEntries(LANGS.map((l) => [l, JSON.parse(readFileSync(resolve(SITE, `i18n/${l}.json`), "utf8"))]));
const ko = cats.ko;
const ALL = "pages,scene,flat,sky,chip,copy,phone,lang,logo,webkit,docs,weight";
const ONLY = new Set((process.env.ONLY || ALL).split(",").map((s) => s.trim()));
const VIEWS = [[320, 640], [390, 844], [768, 1024], [1280, 720], [1728, 1000]];
const INSTALL = "git clone https://github.com/yeomyeonggeori/oort.git\ncd oort && scripts/self_host_env.sh";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};

function watch(page) {
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("requestfailed", (r) => errors.push(`failed ${r.url()}`));
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`); });
  return errors;
}


async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => Promise.all([...document.images].filter((i) => i.loading !== "lazy").map((i) => (i.complete ? null : i.decode().catch(() => null)))));
}

/** 첫 화면의 숫자. W·H 는 정해 둔 뷰포트. 줄은 글자마다 Range 로 센다: 구절 힌트(<wbr>)·빈칸 밖에서 바뀌면 낱말 가운데 끊김이다. */
const firstScreen = ([W, H]) => {
  const zh = document.documentElement.lang.startsWith("zh");
  const WORD = /[\p{L}\p{N}’']/u;
  const LATIN = /[A-Za-z0-9’']/;
  const JOIN = String.fromCharCode(0xa0, 0x2060);
  const START = "·・,.;:!?、。，．；：！？)]}）」』’”%";
  const read = (el) => {
    const hinted = el.querySelector("wbr") !== null;
    const chars = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode(), node += 1) {
      for (let i = 0; i < n.data.length; i += 1) {
        const rg = document.createRange();
        rg.setStart(n, i);
        rg.setEnd(n, i + 1);
        const r = [...rg.getClientRects()].find((x) => x.width > 0);
        chars.push({ ch: n.data[i], node, top: r ? r.top : null });
      }
    }
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 20;
    let line = 0;
    let top = null;
    for (const c of chars) {
      if (c.top !== null) {
        if (top !== null && c.top > top + lh / 2) { line += 1; top = c.top; }
        if (top === null) top = c.top;
      }
      c.line = line;
    }
    const text = [];
    for (const c of chars) text[c.line] = (text[c.line] || "") + c.ch;
    const mid = [];
    for (let j = 1; j < chars.length; j += 1) {
      const a = chars[j - 1];
      const b = chars[j];
      if (b.line === a.line || b.top === null) continue;
      const inWord = zh && !hinted ? LATIN.test(a.ch) && LATIN.test(b.ch) : WORD.test(a.ch) && WORD.test(b.ch) && a.node === b.node;
      if (inWord || JOIN.includes(a.ch) || JOIN.includes(b.ch)) mid.push(`${text[a.line].slice(-4)}|${text[b.line].slice(0, 4)}`);
    }
    const head = text.slice(1).map((t) => (t || "").trimStart()).filter((t) => START.includes(t[0])).map((t) => t.slice(0, 5));
    return { lines: line + 1, mid, head };
  };
  const box = (el) => el.getBoundingClientRect();
  const seen = (el) => Boolean(el) && box(el).width > 0 && box(el).height > 0;
  const say = document.querySelector(".say");
  const planet = box(document.querySelector(".planet"));
  const inPlanet = (x, y) => ((x - planet.left - planet.width / 2) / (planet.width / 2)) ** 2 + ((y - planet.top - planet.height / 2) / (planet.height / 2)) ** 2 <= 1;
  const h1 = document.querySelector("h1");
  const get = [...document.querySelectorAll(".say .get")].find(seen);
  const ink = [h1, ...document.querySelectorAll(".say .get, .say .chip button, .say .chip .spec, .say .phone p")].filter(seen).map((el) => {
    const rg = document.createRange();
    rg.selectNodeContents(el);
    return { t: el.textContent.trim().slice(0, 14), r: rg.getBoundingClientRect() };
  });
  // 상대 휘도로 글자와 행성 바탕의 대비를 잰다(말은 모두 한 색 바탕 위에 있다)
  const lum = (c) => {
    const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const bg = getComputedStyle(document.body).backgroundColor;
  const color = (sel) => getComputedStyle(document.querySelector(sel)).color;
  const press = [...document.querySelectorAll("a, button")].filter(seen).filter((el) => box(el).height < 43.5).map((el) => el.textContent.trim().slice(0, 14));
  const head = [...document.querySelectorAll(".top a, .lang-btn")].filter(seen).map(box);
  const title = read(h1);
  return {
    overflow: document.documentElement.scrollWidth - W,
    mid: title.mid,
    head: title.head,
    lines: title.lines,
    getBottom: Math.round(box(get).bottom),
    getFits: box(get).bottom <= H && box(get).left >= 0 && box(get).right <= W,
    inkOut: ink.filter(({ r }) => r.left < -0.5 || r.right > W + 0.5 || r.bottom > H).map((x) => x.t),
    offPlanet: ink.filter(({ r }) => !inPlanet(r.left, r.top) || !inPlanet(r.left, r.bottom)).map((x) => x.t),
    headOut: head.some((b) => b.left < 0 || b.right > W + 0.5),
    headOverTitle: Math.max(...head.map((b) => b.bottom)) > box(say).top,
    press,
    contrast: Math.min(ratio(color("h1"), bg), ratio(color(".chip"), bg), ratio(color(".foot"), bg), ratio(getComputedStyle(get).color, getComputedStyle(get).backgroundColor)),
    robots: document.querySelector('meta[name="robots"]').content,
    title: document.title,
    desc: document.querySelector('meta[name="description"]').content,
  };
};

const firstProblems = (m) => {
  const p = [];
  if (m.overflow > 0) p.push(`넘침 ${m.overflow}`);
  if (m.mid.length) p.push(`낱말 가운데 끊김 ${m.mid.join(" ")}`);
  if (m.head.length) p.push(`줄 머리 부호 ${m.head.join(" ")}`);
  if (!m.getFits) p.push(`받기가 첫 화면 밖(아래 ${m.getBottom})`);
  if (m.inkOut.length) p.push(`글자가 화면 밖 ${m.inkOut.join(" · ")}`);
  if (m.offPlanet.length) p.push(`글자가 행성 밖 ${m.offPlanet.join(" · ")}`);
  if (m.headOut) p.push("머리 줄이 화면 밖");
  if (m.headOverTitle) p.push("머리 줄이 제목을 덮음");
  if (m.press.length) p.push(`44 보다 낮은 단추 ${m.press.join(" · ")}`);
  if (m.contrast < 4.5) p.push(`대비 ${m.contrast.toFixed(2)}`);
  if (!/noindex/.test(m.robots)) p.push("noindex 없음");
  if (m.title !== "oort") p.push(`탭 제목 ${m.title}`);
  if (m.desc.length > 150 || !/oort/.test(m.desc) || !/Mac/.test(m.desc)) p.push(`설명 ${m.desc}`);
  return p;
};

const toScene = (p) => { const t = document.querySelector(".trip"); scrollTo(0, p * (t.offsetHeight - innerHeight)); };

async function main() {
  const browser = await chromium.launch();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });

  if (ONLY.has("pages")) for (const lang of LANGS) for (const [w, h] of VIEWS) for (const scheme of ["light", "dark"]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme });
    const page = await ctx.newPage();
    const errors = watch(page);
    const outside = [];
    page.on("request", (r) => { if (!r.url().startsWith(BASE) && !r.url().startsWith("data:")) outside.push(r.url()); });
    await page.goto(`${BASE}/${lang}/`, { waitUntil: "load" });
    await settle(page);
    const p = firstProblems(await page.evaluate(firstScreen, [w, h]));
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${lang}-${w}-${scheme}-1.png`) });
    // 끝까지 내려 앱 화면과 직접 설치도 받는다
    await page.evaluate(toScene, 1);
    await page.waitForTimeout(700);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${lang}-${w}-${scheme}-2.png`) });
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(400);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${lang}-${w}-${scheme}-3.png`) });
    const end = await page.evaluate((W) => ({
      overflow: document.documentElement.scrollWidth - W,
      broken: [...document.images].filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.currentSrc || i.src),
      dark: [...document.querySelectorAll(".win img")].map((i) => i.currentSrc.includes("-dark.")),
    }), w);
    if (end.overflow > 0) p.push(`끝에서 넘침 ${end.overflow}`);
    if (end.broken.length) p.push(`깨진 그림 ${end.broken.join(" ")}`);
    if (end.dark.some((d) => d !== (scheme === "dark"))) p.push("앱 화면의 밝기가 다름");
    if (errors.length) p.push(`오류 ${errors.join(" | ")}`);
    if (outside.length) p.push(`바깥 요청 ${outside.join(" ")}`);
    check(`${lang} ${w}×${h} ${scheme}`, p.length === 0, p.join(" · "));
    await ctx.close();
  }

  if (ONLY.has("scene")) for (const [w, h] of [[390, 844], [390, 664], [1024, 768], [1280, 720], [1440, 900]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/en/`, { waitUntil: "load" });
    const at = () => page.evaluate(() => {
      const r = document.querySelector(".win").getBoundingClientRect();
      const t = document.querySelector(".land h2").getBoundingClientRect();
      const nav = document.querySelector(".top").getBoundingClientRect();
      return { say: getComputedStyle(document.querySelector(".say")).visibility, top: r.top, bottom: r.bottom, clear: t.top >= nav.bottom - 1, on: [...document.querySelectorAll(".win picture")].findIndex((x) => x.classList.contains("on")) };
    });
    const first = await at();
    check(`장면 ${w}: 처음에는 말만 보이고 앱 화면은 아래에 있다`, first.say === "visible" && first.top >= h - 1, JSON.stringify(first));
    await page.evaluate(toScene, 1);
    await page.waitForTimeout(1500);
    const land = await at();
    check(`장면 ${w}: 내리면 말이 사라지고 앱 화면이 화면 안에, 제목은 머리 줄 아래`, land.say === "hidden" && land.top > 0 && land.bottom <= h && land.clear, JSON.stringify(land));
    const seen = new Set();
    for (let i = 0; i < 34; i += 1) { seen.add((await at()).on); await page.waitForTimeout(500); }
    const rest = (await at()).on;
    await page.waitForTimeout(3200);
    check(`장면 ${w}: 앱 화면 셋이 차례로 보이고 가운데에서 멈춘다`, seen.size === 3 && rest === 1 && (await at()).on === 1, `본 것 ${[...seen]} 멈춘 곳 ${rest}`);
    await page.evaluate(toScene, 0);
    await page.waitForTimeout(1500);
    const back = await at();
    check(`장면 ${w}: 다시 올리면 처음으로`, back.say === "visible" && back.top >= h - 1, JSON.stringify(back));
    await ctx.close();
  }

  if (ONLY.has("flat")) for (const how of ["reduce", "nojs"]) for (const [w, h] of [[390, 844], [1280, 800]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, reducedMotion: how === "reduce" ? "reduce" : "no-preference", javaScriptEnabled: how !== "nojs" });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/en/`, { waitUntil: "load" });
    const y = async (sel) => page.locator(sel).first().boundingBox();
    const [first, title, win, own] = [await y(".first"), await y(".land h2"), await y(".win"), await y(".own")];
    const pos = await page.locator(".stage").evaluate((el) => getComputedStyle(el).position).catch(() => "relative");
    const ok = pos !== "sticky" && title.y >= first.y + first.height && win.y >= title.y + title.height && own.y >= win.y + win.height && win.x >= 0 && win.x + win.width <= w;
    check(`${how === "reduce" ? "움직임 줄이기" : "스크립트 꺼짐"} ${w}: 첫 화면 → 앱 화면 → 직접 설치`, ok, [first, title, win, own].map((b) => Math.round(b.y)).join(" → "));
    await ctx.close();
  }

  if (ONLY.has("sky")) for (const [engine, name] of [[chromium, "Chromium"], [webkit, "WebKit"]]) {
    const own = await engine.launch();
    const open = async (options, before) => {
      const ctx = await own.newContext({ viewport: { width: 1280, height: 720 }, ...options });
      const page = await ctx.newPage();
      const asked = [];
      page.on("request", (r) => { const m = /assets\/(sky-[a-z-]+)\.webp/.exec(r.url()); if (m) asked.push(m[1]); });
      if (before) await before(page);
      await page.goto(`${BASE}/en/`, { waitUntil: "load" });
      await page.waitForTimeout(1200);
      return { ctx, page, asked };
    };
    // 캔버스의 글자열이 같으면 멎은 것이다. dots 는 칠해진 칸, moon 은 처음 자리(그림의 425 · 270) 둘레의 주황 칸(1초에 16씩 가므로 넉넉히 본다)
    const look = (page) => page.evaluate(() => {
      const sky = document.querySelector(".sky");
      const live = sky.querySelector(".live");
      const [ring, moon] = [sky.querySelector(".ring"), sky.querySelector(".moon")];
      const css = (el, key) => (el ? getComputedStyle(el)[key] : null);
      const out = {
        base: css(sky, "backgroundImage").split("-gradient").length - 1, alone: css(sky, "isolation"),
        ring: `${css(ring, "mixBlendMode")} ${css(ring, "opacity")} ${css(ring, "display")}`, moon: `${css(moon, "opacity")} ${css(moon, "display")}`,
        src: ring.currentSrc.split("/").pop(), live: null,
      };
      if (!live) return out;
      const { data, width } = live.getContext("2d").getImageData(0, 0, live.width, live.height);
      const scale = Math.max(sky.clientWidth / 1000, sky.clientHeight / 800) * (live.width / live.clientWidth);
      const x0 = (sky.clientWidth * live.width) / live.clientWidth / 2 + (425 - 500) * scale;
      const y0 = live.height - (800 - 270) * scale;
      let dots = 0;
      let orange = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 40) dots += 1;
        const near = Math.hypot(((i / 4) % width) - x0, Math.floor(i / 4 / width) - y0) < 140 * scale;
        if (near && data[i + 3] > 200 && data[i] > 200 && data[i + 1] < 190 && data[i + 2] < 140) orange += 1;
      }
      // 칸 수는 하늘의 한 칸(scale)으로 나눠 어느 폭에서든 같은 잣대로 본다
      dots = Math.round(dots / scale ** 2);
      orange = Math.round(orange / scale ** 2);
      out.live = { over: Boolean(ring.compareDocumentPosition(live) & 4), blend: css(live, "mixBlendMode"), opacity: css(live, "opacity"), dots, orange, art: live.toDataURL() };
      return out;
    });
    const moves = async (page) => { const a = await look(page); await page.waitForTimeout(700); return a.live?.art !== (await look(page)).live?.art; };
    const short = (s) => JSON.stringify({ ...s, live: s.live && { ...s.live, art: undefined } });
    const laid = (s) => s.base === 2 && s.alone === "isolate" && s.ring === "screen 1 block" && s.moon.startsWith("0") && s.live?.over && s.live.blend === "normal" && s.live.opacity === "1" && s.live.dots > 400 && s.live.orange > 40;

    for (const scheme of ["light", "dark"]) {
      const { ctx, page, asked } = await open({ colorScheme: scheme });
      const a = await look(page);
      await page.waitForTimeout(1000);
      const b = await look(page);
      const mine = [`sky-moon-${scheme}`, `sky-ring-${scheme}`];
      check(`하늘 ${name} ${scheme}: 그라데이션 → 고리(빛만) → 별 · 먼지 · 위성, 지금 색의 그림만, 움직인다`, laid(a) && a.live.art !== b.live.art && [...asked].sort().join() === mine.join(), `${asked} ${short(a)}`);
      const other = scheme === "light" ? "dark" : "light";
      await page.emulateMedia({ colorScheme: other });
      await page.waitForTimeout(1200);
      const c = await look(page);
      check(`하늘 ${name}: ${scheme} 에서 ${other} 로 바뀌면 그 색의 하늘로`, laid(c) && c.src === `sky-ring-${other}.webp` && (await page.locator(".live").count()) === 1, short(c));
      await ctx.close();
    }
    {
      const { ctx, page } = await open({ reducedMotion: "reduce", viewport: { width: 390, height: 640 } });
      const a = await look(page);
      await page.waitForTimeout(1500);
      const b = await look(page);
      check(`하늘 ${name}: 움직임 줄이기면 놓인 한 장이 그대로`, laid(a) && a.live.art === b.live?.art, short(a));
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const got = [await moves(page)];
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(500);
      got.push(await moves(page));
      check(`하늘 ${name}: 움직임 줄이기를 끄면 돌고, 화면 밖이면 멎는다`, got.join() === "true,false", got.join());
      await ctx.close();
    }
    {
      const { ctx, page } = await open({});
      const got = [await moves(page)];
      const hide = (yes) => page.evaluate((h) => { Object.defineProperty(document, "hidden", { configurable: true, get: () => h }); document.dispatchEvent(new Event("visibilitychange")); }, yes);
      await hide(true);
      got.push(await moves(page));
      await hide(false);
      got.push(await moves(page));
      for (const to of [1, 0]) {
        await page.evaluate(toScene, to);
        await page.waitForTimeout(1500);
        got.push(await moves(page));
      }
      check(`하늘 ${name}: 다른 탭과 앱 화면이 내려앉은 뒤에 멎고, 돌아오면 다시 돈다`, got.join() === "true,false,true,false,true", got.join());
      await ctx.close();
    }
    {
      const { ctx, page, asked } = await open({ contrast: "more" });
      const s = await look(page);
      check(`하늘 ${name}: 대비 높이기면 한 색만, 그림은 받지 않는다`, s.base === 0 && !s.live && s.ring.endsWith("none") && s.moon.endsWith("none") && asked.length === 0, `${asked} ${short(s)}`);
      const live = [];
      for (const contrast of ["no-preference", "more", "no-preference"]) {
        await page.emulateMedia({ contrast });
        await page.waitForTimeout(1200);
        live.push(await page.locator(".live").count());
      }
      check(`하늘 ${name}: 대비를 되돌리면 놓고, 다시 높이면 걷는다`, live.join() === "1,0,1", live.join());
      await ctx.close();
    }
    for (const lost of ["ring", "moon"]) {
      const { ctx, page } = await open({}, (p) => p.route(`**/sky-${lost}-*`, (r) => r.abort()));
      const s = await look(page);
      check(`하늘 ${name}: ${lost === "ring" ? "고리" : "위성"} 그림을 못 받으면 그라데이션만`, s.base === 2 && !s.live && s.ring.startsWith("screen 0") && s.moon.startsWith("0"), short(s));
      await ctx.close();
    }
    {
      const { ctx, page } = await open({ javaScriptEnabled: false });
      const s = await look(page);
      check(`하늘 ${name}: 스크립트가 꺼지면 멈춘 고리와 위성`, s.base === 2 && !s.live && s.ring === "screen 1 block" && s.moon.startsWith("1"), short(s));
      await ctx.close();
    }
    await own.close();
  }

  if (ONLY.has("chip")) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    // 기계의 칩과 상관없이 재려고 모르는 값을 준다
    await ctx.addInitScript(() => { Object.defineProperty(navigator, "userAgentData", { value: { mobile: false, getHighEntropyValues: () => Promise.resolve({ architecture: "" }) } }); });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/en/`, { waitUntil: "load" });
    const now = (p) => p.evaluate(() => ({ href: document.getElementById("get-mac").href, on: [...document.querySelectorAll("[data-chip]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.chip).join() }));
    const start = await now(page);
    check("칩: 모르면 Apple Silicon", start.on === "arm" && start.href === values.DMG_ARM_URL, JSON.stringify(start));
    await page.locator('[data-chip="x64"]').focus();
    await page.keyboard.press("Enter");
    const x64 = await now(page);
    check("칩: 키보드로 Intel", x64.on === "x64" && x64.href === values.DMG_X64_URL, JSON.stringify(x64));
    await ctx.close();
    for (const click of [false, true]) {
      const c2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await c2.addInitScript((wait) => { Object.defineProperty(navigator, "userAgentData", { value: { mobile: false, getHighEntropyValues: () => new Promise((r) => { setTimeout(() => r({ architecture: "x86" }), wait); }) } }); }, click ? 900 : 0);
      const p2 = await c2.newPage();
      await p2.goto(`${BASE}/en/`, { waitUntil: "load" });
      if (click) await p2.locator('[data-chip="arm"]').click();
      await p2.waitForTimeout(1200);
      const st = await now(p2);
      check(click ? "칩: 사람이 고른 것은 뒤늦은 답이 바꾸지 않는다" : "칩: x86 이면 저절로 Intel", st.on === (click ? "arm" : "x64"), JSON.stringify(st));
      await c2.close();
    }
  }

  if (ONLY.has("copy")) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ["clipboard-read", "clipboard-write"] });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/ko/`, { waitUntil: "load" });
    const button = page.locator(".line button");
    await button.click();
    await page.waitForTimeout(100);
    const got = await page.evaluate(() => navigator.clipboard.readText());
    check("복사: 직접 설치 두 줄이 화면과 같다", got === INSTALL && (await page.locator(".line code").textContent()) === INSTALL, JSON.stringify(got));
    check("복사: 됐다고 말하고 제자리로", (await button.textContent()) === ko.copied && (await page.waitForTimeout(2200), await button.textContent()) === ko.copy);
    await ctx.close();
    const c2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await c2.addInitScript(() => { Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("no")) } }); document.execCommand = () => false; });
    const p2 = await c2.newPage();
    await p2.goto(`${BASE}/ko/`, { waitUntil: "load" });
    await p2.locator(".line button").click();
    await p2.waitForTimeout(200);
    check("복사: 막히면 됐다고 하지 않고 글을 그대로 보인다", (await p2.locator(".line button").textContent()) === INSTALL);
    await c2.close();
  }

  if (ONLY.has("phone")) {
    for (const lang of LANGS) for (const [w, h] of [[320, 568], [375, 548], [375, 635], [390, 664], [430, 740]]) {
      const ctx = await browser.newContext({ ...devices["iPhone 14"], viewport: { width: w, height: h } });
      const page = await ctx.newPage();
      await page.goto(`${BASE}/${lang}/`, { waitUntil: "load" });
      await settle(page);
      const p = firstProblems(await page.evaluate(firstScreen, [w, h]));
      if (await page.locator("#get-mac").isVisible()) p.push("맥 받기가 보인다");
      const label = await page.locator(".phone .get").textContent();
      if (label !== cats[lang].phone_copy.replaceAll("|", "")) p.push(`단추 ${label}`);
      check(`폰 ${lang} ${w}×${h}`, p.length === 0, p.join(" · "));
      await ctx.close();
    }
    const ctx = await browser.newContext({ ...devices["iPhone 14"], javaScriptEnabled: false });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/en/`, { waitUntil: "load" });
    check("폰: 스크립트가 꺼지면 맥 받기 링크", await page.locator("#get-mac").isVisible() && (await page.locator("#get-mac").getAttribute("href")) === values.DMG_ARM_URL);
    await ctx.close();
  }

  // 5) 언어: 첫 방문은 브라우저 언어, 고르면 기억, 저장소가 막혀도 페이지는 정상
  if (ONLY.has("lang")) {
    const cases = [["ja-JP", "/ja/"], ["zh-TW", "/zh-Hant/"], ["zh-CN", "/zh-Hans/"], ["ko-KR", "/ko/"], ["de-DE", "/"], ["es-MX", "/es/"]];
    for (const [locale, want] of cases) {
      const ctx = await browser.newContext({ locale });
      const page = await ctx.newPage();
      await page.goto(`${BASE}/`, { waitUntil: "load" });
      await page.waitForLoadState("load");
      check(`첫 방문 ${locale} -> ${want}`, new URL(page.url()).pathname === want, page.url());
      await ctx.close();
    }
    const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/`, { waitUntil: "load" });
    await page.locator(".lang-btn").click();
    await page.locator('.lang-list a[data-lang="fr"]').click();
    await page.waitForURL(/\/fr\/$/);
    const stored = await page.evaluate(() => localStorage.getItem("oort.site.lang"));
    await page.goto(`${BASE}/`, { waitUntil: "load" });
    await page.waitForURL(/\/fr\/$/);
    const lang = await page.evaluate(() => document.documentElement.lang);
    check("언어 메뉴로 fr 을 고르면 /fr/ 로 가고, 다시 / 에 와도 fr", stored === "fr" && lang === "fr", `stored=${stored} lang=${lang}`);
    await ctx.close();

    const blocked = await browser.newContext({ locale: "ko-KR" });
    await blocked.addInitScript(() => {
      const no = () => { throw new DOMException("blocked", "SecurityError"); };
      Storage.prototype.getItem = no;
      Storage.prototype.setItem = no;
    });
    const bp = await blocked.newPage();
    const errors = watch(bp);
    await bp.goto(`${BASE}/`, { waitUntil: "load" });
    await bp.waitForURL(/\/ko\/$/);
    await settle(bp);
    await bp.locator(".lang-btn").click();
    await bp.locator('.lang-list a[data-lang="en"]').click();
    await bp.waitForURL(/\/en\/$/);
    check("저장소가 막혀도 첫 방문·언어 이동이 된다", errors.length === 0, `errors=${errors.length} ${errors.join(" | ")}`);
    await blocked.close();
  }



  // 로고 배색: 링(꼬리 포함)은 글자색, 위성은 --signal 이고 그 값은 tokens.css 의 `--signal: light-dark(라이트, 다크)` 한 줄과 같다
  if (ONLY.has("logo")) {
    const tokens = readFileSync(resolve(SITE, "../web/src/design/tokens.css"), "utf8");
    const sig = /--signal:\s*light-dark\((#[0-9a-fA-F]{6}),\s*(#[0-9a-fA-F]{6})\);/.exec(tokens);
    const rgb = (hex) => `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})`;
    for (const path of ["/ko/", "/docs/ko/"]) for (const [scheme, want] of [["light", sig && rgb(sig[1])], ["dark", sig && rgb(sig[2])]]) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme });
      const page = await ctx.newPage();
      await page.goto(`${BASE}${path}`, { waitUntil: "load" });
      const st = await page.evaluate(() => {
        const sat = document.querySelector(".brand .mark .mark-sat");
        const ring = [...document.querySelectorAll(".brand .mark path")].find((p) => p !== sat);
        return { sat: getComputedStyle(sat).fill, ring: getComputedStyle(ring).fill, text: getComputedStyle(document.querySelector(".brand")).color };
      });
      check(`로고 ${path} ${scheme}`, Boolean(sig) && st.sat === want && st.ring === st.text, JSON.stringify(st));
      await ctx.close();
    }
  }

  if (ONLY.has("webkit")) {
    const wk = await webkit.launch();
    for (const lang of LANGS) for (const [w, h] of [[320, 568], [390, 664], [1280, 720]]) {
      const ctx = await wk.newContext({ viewport: { width: w, height: h } });
      const page = await ctx.newPage();
      const errors = watch(page);
      await page.goto(`${BASE}/${lang}/`, { waitUntil: "load" });
      await settle(page);
      const p = firstProblems(await page.evaluate(firstScreen, [w, h]));
      if (errors.length) p.push(`오류 ${errors.join(" | ")}`);
      check(`WebKit ${lang} ${w}×${h}`, p.length === 0, p.join(" · "));
      await ctx.close();
    }
    await wk.close();
  }

  // 12) 문서(#5590): /docs/ 아래 ko·en × 7쪽 + /docs/ 루트(영어 개요). build.py 가 만든 결과를 띄운 주소에서 잰다.
  if (ONLY.has("docs")) {
    const DOCS = ["overview", "concepts", "quickstart", "agents", "coding-tools", "webhooks", "security"];
    const DOCS_LANGS = ["ko", "en"];
    const REPO_WEB = "https://github.com/yeomyeonggeori/oort/";
    const strings = JSON.parse(readFileSync(resolve(SITE, "docs/strings.json"), "utf8"));
    const docsHref = (lang, slug) => (slug === "overview" ? `/docs/${lang}/` : `/docs/${lang}/${slug}/`);
    const all = DOCS_LANGS.flatMap((lang) => DOCS.map((slug) => ({ lang, slug, path: docsHref(lang, slug) })));
    // 확인 날짜는 UTC 오늘 + 하루까지(build.py 와 같은 기준: 한국 새벽에 쓴 오늘 날짜가 UTC 로는 하루 뒤다)
    const today = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

    // (a) 넘침: 14쪽 × 320·390·768·1280. 문서 가로 넘침, 화면 밖 요소(스크롤 칸 pre·.table-wrap 의 안쪽은 빼고), 표 칸이 가로로 스크롤되면 넘침이다.
    //     코드 블록(pre)의 가로 스크롤은 넘침이 아니라 기록이다(코드는 줄을 바꾸지 않는다, pre 는 tabindex=0 이라 키보드로 민다).
    const docsMeasure = (W) => {
      const outside = [...document.querySelectorAll("body *")].filter((el) => {
        if (el.closest(".sprite")) return false;
        const box = el.closest("pre, .table-wrap");
        if (box && box !== el) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        return r.right > W + 0.5 || r.left < -0.5;
      }).map((el) => (typeof el.className === "string" && el.className ? el.className : el.tagName.toLowerCase()).slice(0, 32));
      return {
        doc: document.querySelector("main.doc article .doc-head h1") !== null,
        overflow: document.documentElement.scrollWidth - W,
        outside: outside.slice(0, 5),
        tables: [...document.querySelectorAll(".table-wrap")].filter((t) => t.scrollWidth > t.clientWidth + 1).length,
        pres: [...document.querySelectorAll("pre")].filter((t) => t.scrollWidth > t.clientWidth + 1).length,
      };
    };
    const over = [];
    const preRec = [];
    let scenes = 0;
    for (const w of [320, 390, 768, 1280]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: w <= 390 ? 2 : 1, colorScheme: "light", reducedMotion: "reduce" });
      const page = await ctx.newPage();
      for (const d of all) {
        const res = await page.goto(`${BASE}${d.path}`, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        const m = await page.evaluate(docsMeasure, w);
        scenes += 1;
        // 문서 쪽이 아니면(404 등) 잴 것이 없으니 넘침 0 이 아니라 실패다
        if (res?.status() !== 200 || !m.doc) over.push(`${d.path}@${w}:문서 쪽 아님(${res?.status()})`);
        else if (m.overflow > 0 || m.outside.length || m.tables) over.push(`${d.path}@${w}:+${m.overflow}${m.outside.length ? " 밖 " + m.outside.join(",") : ""}${m.tables ? ` 표 스크롤 ${m.tables}` : ""}`);
        if (m.pres) preRec.push(`${d.lang}/${d.slug}@${w}=${m.pres}`);
      }
      await ctx.close();
    }
    // (a2) 표 칸의 코드가 낱말 가운데서 끊기지 않는다(#5590 검수 M1: 「{주소}/message / s」). 줄은 `/`·`-` 뒤나 빈칸에서만 바뀐다.
    //      14쪽 × 320·390·600·768·900·1024·1280(900 은 옆 목록이 서는 첫 폭)
    const codeBreaks = () => {
      const bad = [];
      for (const code of document.querySelectorAll(".doc-body td code")) {
        const chars = [];
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          for (let i = 0; i < n.data.length; i += 1) {
            const rg = document.createRange();
            rg.setStart(n, i);
            rg.setEnd(n, i + 1);
            const r = [...rg.getClientRects()].find((x) => x.width > 0);
            chars.push({ ch: n.data[i], top: r ? Math.round(r.top) : null });
          }
        }
        let prev = null;
        for (let j = 0; j < chars.length; j += 1) {
          const c = chars[j];
          if (c.top === null) continue;
          if (prev && c.top > prev.top + 4) {
            // 줄 끝 빈칸은 상자가 없어(top null) 건너뛰므로 바로 앞 글자(chars[j-1])로도 본다
            const before = prev.ch;
            const gap = chars[j - 1]?.ch;
            if (!["/", "-", " "].includes(before) && gap !== " " && c.ch !== " ") bad.push(`${code.textContent.slice(0, 40)} 「${before}|${c.ch}」`);
          }
          prev = c;
        }
      }
      return bad;
    };
    const midBreaks = [];
    let codeScenes = 0;
    for (const w of [320, 390, 600, 768, 900, 1024, 1280]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, colorScheme: "light", reducedMotion: "reduce" });
      const page = await ctx.newPage();
      for (const d of all) {
        await page.goto(`${BASE}${d.path}`, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        codeScenes += 1;
        for (const b of await page.evaluate(codeBreaks)) midBreaks.push(`${d.lang}/${d.slug}@${w}: ${b}`);
      }
      await ctx.close();
    }
    check("문서 표 칸의 코드가 낱말 가운데서 끊기지 않음(14쪽 × 320·390·600·768·900·1024·1280, `/`·`-`·빈칸에서만 줄바꿈)", midBreaks.length === 0,
      `${midBreaks.length}${midBreaks.length ? " " + midBreaks.slice(0, 5).join(" | ") : ""} · ${codeScenes}장면`);
    check("문서 넘침 0: 14쪽 × 320·390·768·1280(문서 가로 넘침·화면 밖 요소·표 칸 스크롤)", over.length === 0, `${over.length}/${scenes}${over.length ? " " + over.slice(0, 6).join(" ") : ""}`);
    console.log(`문서 코드 블록 가로 스크롤(기록): ${preRec.length ? preRec.join(" ") : "없음"}`);

    // (b) 쪽마다 상태 배지·출처·확인 날짜, noindex, 하늘 캔버스 없음, 옆 목록(현재 쪽 하나), 언어 바꾸기(같은 쪽의 ko·en), 머리 「문서」 링크(현재)
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    const errors = watch(page);
    const metaBad = [];
    const hrefs = new Map(); // 절대 주소 → 처음 본 쪽
    const notRooted = [];
    const roots = [...all, { lang: "en", slug: "overview", path: "/docs/", root: true }];
    for (const d of roots) {
      await page.goto(`${BASE}${d.path}`, { waitUntil: "load" });
      const m = await page.evaluate(() => {
        const st = document.querySelector(".doc-head .doc-status .status");
        const t = document.querySelector(".doc-head .doc-checked time");
        return {
          lang: document.documentElement.lang,
          robots: document.querySelector('meta[name="robots"]')?.content ?? "",
          status: st ? { text: st.textContent.trim(), cls: [...st.classList].find((c) => c.startsWith("status-")) ?? "" } : null,
          checked: t ? { dt: t.getAttribute("datetime"), text: t.textContent.trim() } : null,
          sources: [...document.querySelectorAll(".doc-head .doc-sources li a")].map((a) => ({ href: a.getAttribute("href"), text: a.textContent.trim() })),
          canvas: document.querySelectorAll("canvas").length,
          h1: document.querySelectorAll("h1").length,
          side: [...document.querySelectorAll(".docs-side a")].map((a) => ({ href: a.getAttribute("href"), cur: a.getAttribute("aria-current") })),
          toc: [...document.querySelectorAll(".docs-toc a")].map((a) => a.getAttribute("href")),
          langs: [...document.querySelectorAll(".lang-list a")].map((a) => ({ href: a.getAttribute("href"), lang: a.getAttribute("data-lang"), cur: a.getAttribute("aria-current") })),
          docsLink: (() => { const a = document.querySelector(".top .docs-link"); return a ? { href: a.getAttribute("href"), cur: a.getAttribute("aria-current") } : null; })(),
          links: [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")),
        };
      });
      const label = strings[d.lang];
      const want = docsHref(d.lang, d.slug);
      const p = [];
      if (m.lang !== d.lang) p.push(`lang=${m.lang}`);
      if (!/noindex/.test(m.robots)) p.push("noindex 없음");
      if (!m.status || !["status-done", "status-partial", "status-planned"].includes(m.status.cls) || m.status.text !== label[m.status.cls.replace("-", "_")]) p.push(`배지 ${JSON.stringify(m.status)}`);
      if (!m.checked || !/^\d{4}-\d{2}-\d{2}$/.test(m.checked.dt ?? "") || m.checked.text !== m.checked.dt || m.checked.dt > today) p.push(`날짜 ${JSON.stringify(m.checked)}`);
      if (!m.sources.length || m.sources.some((s) => !s.href?.startsWith(REPO_WEB) || !s.href.endsWith(`/${s.text}`))) p.push(`출처 ${m.sources.length}개 ${JSON.stringify(m.sources.slice(0, 2))}`);
      if (m.canvas !== 0) p.push(`캔버스 ${m.canvas}`);
      if (m.h1 !== 1) p.push(`h1 ${m.h1}`);
      const curSide = m.side.filter((a) => a.cur === "page");
      if (m.side.length !== DOCS.length || curSide.length !== 1 || curSide[0].href !== want || m.toc.length !== DOCS.length) p.push(`옆 목록 ${JSON.stringify(m.side.map((a) => a.href + (a.cur ? "*" : "")))}`);
      const langOk = m.langs.length === 2 && DOCS_LANGS.every((l) => m.langs.some((a) => a.lang === l && a.href === docsHref(l, d.slug) && (a.cur === "page") === (l === d.lang)));
      if (!langOk) p.push(`언어 바꾸기 ${JSON.stringify(m.langs)}`);
      if (!m.docsLink || m.docsLink.href !== docsHref(d.lang, "overview") || m.docsLink.cur !== "page") p.push(`머리 문서 링크 ${JSON.stringify(m.docsLink)}`);
      if (p.length) metaBad.push(`${d.path}: ${p.join(" · ")}`);
      for (const h of m.links) {
        const u = new URL(h, `${BASE}${d.path}`);
        if (u.origin !== new URL(BASE).origin) continue;
        if (!h.startsWith("/") && !h.startsWith("#")) notRooted.push(`${d.path}→${h}`);
        if (!hrefs.has(u.href)) hrefs.set(u.href, d.path);
      }
    }
    check("문서 쪽마다 상태 배지·출처(저장소 링크)·확인한 날짜, noindex, 하늘 캔버스 없음, 옆 목록 현재 쪽 하나, 언어 바꾸기(같은 쪽 ko·en), 머리 「문서」 현재(15쪽)",
      metaBad.length === 0 && errors.length === 0, metaBad.length || errors.length ? `${metaBad.slice(0, 3).join(" | ")}${errors.length ? " 콘솔 " + errors.slice(0, 2).join(" | ") : ""}` : `${roots.length}/${roots.length}`);

    // (c) 머리 「문서」 링크: 내려받기 페이지 7개 언어 + 루트에서 보이고, ko 는 /docs/ko/, 나머지는 /docs/en/ 으로 간다
    const headBad = [];
    for (const lang of ["", ...LANGS]) {
      await page.goto(`${BASE}/${lang ? lang + "/" : ""}`, { waitUntil: "load" });
      const a = await page.evaluate(() => {
        const el = document.querySelector(".top .docs-link");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { href: el.getAttribute("href"), abs: el.href, seen: r.width > 0 && r.height > 0, name: el.getAttribute("aria-label") || el.textContent };
      });
      const want = lang === "ko" ? "/docs/ko/" : "/docs/en/";
      if (!a || !a.seen || new URL(a.abs).pathname !== want || a.name !== cats[lang || "en"].nav_docs) headBad.push(`/${lang}:${JSON.stringify(a)}`);
      else if (!hrefs.has(a.abs)) hrefs.set(a.abs, `/${lang}`);
    }
    check("머리 「문서」 링크: 7개 언어 + 루트에서 보이고 ko → /docs/ko/, 나머지 → /docs/en/", headBad.length === 0, headBad.length ? headBad.join(" ") : `${LANGS.length + 1}/${LANGS.length + 1}`);

    // (d) 깨진 내부 링크 0: 모은 같은 출처 주소마다 200, #조각이면 그 쪽에 그 id 가 있다. 문서 쪽의 내부 링크는 / 나 # 로 시작한다
    //     (app.oor7.com/docs 처럼 끝 / 없이 열려도 상대 주소가 어긋나지 않게)
    const broken = [];
    const htmlOf = new Map();
    for (const [href, from] of hrefs) {
      const u = new URL(href);
      const key = u.origin + u.pathname;
      if (!htmlOf.has(key)) {
        const res = await fetch(key);
        htmlOf.set(key, { status: res.status, html: res.status === 200 ? await res.text() : "" });
      }
      const got = htmlOf.get(key);
      if (got.status !== 200) broken.push(`${from} → ${u.pathname} ${got.status}`);
      else if (u.hash && !new RegExp(`id="${decodeURIComponent(u.hash.slice(1)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`).test(got.html)) broken.push(`${from} → ${u.pathname}${decodeURIComponent(u.hash)} id 없음`);
    }
    // 링크를 하나도 못 모으면(문서가 없으면) 깨짐 0 이 아니라 실패다: 14쪽이 모두 링크로 닿아야 한다
    const reached = all.filter((d) => [...hrefs.keys()].some((h) => new URL(h).pathname === d.path));
    check("문서 깨진 내부 링크 0(15쪽 + 머리 「문서」 링크, #조각 id 포함), 14쪽 모두 링크로 닿음, 문서 쪽 내부 링크는 / 나 # 로 시작", broken.length === 0 && notRooted.length === 0 && reached.length === all.length,
      `링크 ${hrefs.size}개 · 닿은 쪽 ${reached.length}/${all.length} · 깨짐 ${broken.length}${broken.length ? " " + broken.slice(0, 4).join(" | ") : ""}${notRooted.length ? " · 상대 주소 " + notRooted.slice(0, 3).join(" ") : ""}`);
    await ctx.close();

    // (e) 밝게·어둡게: 바탕은 --page(토큰) 그대로, 표지 셋·본문·보조 글자의 대비 4.5 이상(계산), 상태가 색만으로 말하지 않는다(글자가 있다)
    const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const lum = (c) => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c); return 0.2126 * lin(+m[1]) + 0.7152 * lin(+m[2]) + 0.0722 * lin(+m[3]); };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const themeBad = [];
    const themeRec = [];
    for (const [scheme, bg] of [["light", "rgb(255, 254, 252)"], ["dark", "rgb(20, 23, 29)"]]) {
      const tc = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme, reducedMotion: "reduce" });
      const tp = await tc.newPage();
      for (const lang of DOCS_LANGS) {
        await tp.goto(`${BASE}/docs/${lang}/`, { waitUntil: "load" });
        const c = await tp.evaluate(() => {
          const col = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).color : null; };
          return {
            body: getComputedStyle(document.body).backgroundColor,
            ink: col(".doc-body p"), muted: col(".doc-lead"),
            done: col(".doc-body .status-done"), partial: col(".doc-body .status-partial"), planned: col(".doc-body .status-planned"),
            texts: [...document.querySelectorAll(".doc-body .status")].map((s) => s.textContent.trim()),
          };
        });
        const pairs = ["ink", "muted", "done", "partial", "planned"].map((k) => [k, c[k] ? ratio(c[k], c.body) : 0]);
        themeRec.push(`${lang}-${scheme} ${pairs.map(([k, v]) => `${k}=${v.toFixed(2)}`).join(" ")}`);
        if (c.body !== bg || pairs.some(([, v]) => v < 4.5) || c.texts.length < 3 || c.texts.some((t) => !t)) themeBad.push(`${lang}-${scheme}: body=${c.body} ${pairs.filter(([, v]) => v < 4.5).map(([k, v]) => `${k}=${v.toFixed(2)}`).join(" ")}`);
        if (SHOTS) for (const slug of ["overview", "agents", "coding-tools"]) for (const w of [1280, 390]) {
          const sc = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: w <= 390 ? 2 : 1, colorScheme: scheme, reducedMotion: "reduce" });
          const sp = await sc.newPage();
          await sp.goto(`${BASE}${docsHref(lang, slug)}`, { waitUntil: "load" });
          await sp.evaluate(() => document.fonts.ready);
          await sp.screenshot({ path: resolve(SHOTS, `docs-${lang}-${slug}-${w}-${scheme}.png`), fullPage: true });
          await sc.close();
        }
      }
      await tc.close();
    }
    check("문서 밝게·어둡게: 바탕 --page 토큰, 본문·보조·표지 셋(됨·부분·계획) 대비 4.5 이상, 표지마다 글자", themeBad.length === 0, themeBad.length ? themeBad.join(" | ") : themeRec.join(" | "));

    // (f) /docs/ 언어 고르기: 한국어 브라우저·고른 언어 ko 는 /docs/ko/, 그 밖은 /docs/ 에 남아 영어 개요
    const pick = [];
    for (const [locale, stored, want] of [["ko-KR", null, "/docs/ko/"], ["en-US", null, "/docs/"], ["ja-JP", null, "/docs/"], ["en-US", "ko", "/docs/ko/"], ["ko-KR", "en", "/docs/"]]) {
      const lc = await browser.newContext({ locale });
      if (stored) await lc.addInitScript((v) => { try { localStorage.setItem("oort.site.lang", v); } catch (e) { /* 막혀도 시험은 계속 */ } }, stored);
      const lp = await lc.newPage();
      await lp.goto(`${BASE}/docs/`, { waitUntil: "load" });
      await lp.waitForLoadState("load");
      const got = new URL(lp.url()).pathname;
      const lang = await lp.evaluate(() => document.documentElement.lang);
      if (got !== want || lang !== (want === "/docs/ko/" ? "ko" : "en")) pick.push(`${locale}${stored ? "+" + stored : ""}→${got}(${lang}) 기대 ${want}`);
      await lc.close();
    }
    check("/docs/ 언어 고르기: 한국어 브라우저·고른 언어 ko → /docs/ko/, 그 밖은 영어 개요", pick.length === 0, pick.length ? pick.join(" ") : "5/5");

    // (g) 모르는 마크다운이면 빌드가 RED: 문서 폴더를 임시로 복사해 ko/concepts.md 하나만 바꾸고 build.py --docs-src 로 빌드한다.
    //     바꾸지 않은 복사본은 exit 0(대조), 경우마다 exit 1 + stderr 에 「docs/ko/concepts.md:<줄>」과 그 경우의 설명 글자.
    const fx = JSON.parse(readFileSync(resolve(SITE, "scripts/fixtures/md-unknown.json"), "utf8"));
    const tmp = mkdtempSync(join(tmpdir(), "oort-docs-md-"));
    const build = (docsDir) => spawnSync("python3", [resolve(SITE, "build.py"), "--out", join(tmp, "dist"), "--docs-src", docsDir], { encoding: "utf8" });
    const prepare = (edit) => {
      const dir = join(tmp, "docs");
      rmSync(dir, { recursive: true, force: true });
      cpSync(resolve(SITE, "docs"), dir, { recursive: true });
      const file = join(dir, fx.page);
      let text = readFileSync(file, "utf8");
      let line = null;
      if (edit?.append !== undefined) { line = text.split("\n").length + 1; text = `${text}\n${edit.append}\n`; }
      else if (edit?.replace) { const at = text.indexOf(edit.replace[0]); line = text.slice(0, at).split("\n").length; text = text.replace(edit.replace[0], edit.replace[1]); }
      writeFileSync(file, text);
      return { dir, line };
    };
    const control = build(prepare(null).dir);
    const mdBad = [];
    for (const c of fx.cases) {
      const { dir, line } = prepare(c);
      const r = build(dir);
      const at = new RegExp(`docs/${fx.page.replace(".", "\\.")}:(\\d+):`).exec(r.stderr ?? "");
      const near = at && +at[1] >= line && +at[1] <= line + 2;
      if (r.status !== 1 || !near || !r.stderr.includes(c.expect)) mdBad.push(`${c.name}: exit=${r.status} ${(r.stderr || "").trim().split("\n").pop()?.slice(0, 90)}`);
    }
    rmSync(tmp, { recursive: true, force: true });
    check(`모르는 마크다운·틀린 머리 칸이면 빌드 RED(${fx.cases.length}가지, 파일:줄을 알림), 바꾸지 않은 대조는 GREEN`, control.status === 0 && mdBad.length === 0,
      `대조 exit=${control.status}${control.status ? " " + (control.stderr || "").trim().slice(0, 120) : ""} · RED ${fx.cases.length - mdBad.length}/${fx.cases.length}${mdBad.length ? " · 놓침 " + mdBad.slice(0, 4).join(" | ") : ""}`);
  }


  if (ONLY.has("weight")) {
    const dist = resolve(SITE, "dist");
    const kb = (n) => statSync(resolve(dist, n)).size / 1000;
    const first = kb("assets/cometto-perch.webp") + kb("assets/cometto-perch-eyes.webp") + kb("assets/sky-ring-light.webp") + kb("assets/sky-moon-light.webp");
    const shots = ["work", "turn", "done"].map((s) => kb(`assets/app-en-${s}-light.webp`)).reduce((a, b) => a + b, 0);
    console.log(`무게: 페이지 ${kb("en/index.html").toFixed(0)}KB · 첫 화면 그림 ${first.toFixed(0)}KB · 내리면 앱 화면 ${shots.toFixed(0)}KB`);
  }

  await browser.close();
  if (failed) {
    console.log(`FAIL ${failed}`);
    process.exit(1);
  }
  console.log("all ok");
}

main().catch((e) => { console.error(e); process.exit(1); });
