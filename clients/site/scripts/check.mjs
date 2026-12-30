#!/usr/bin/env node
// node clients/site/scripts/check.mjs builds and serves dist on an ephemeral loopback port.
// --static only checks built files (no browser). SITE_URL can point to an existing preview.
// ONLY=chip,scene,make ... runs selected groups. SHOTS_DIR keeps captures for review.
import { createServer } from "node:http";
import { Script } from "node:vm";
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import {
  existsSync,
  readdirSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(resolve(SITE, "../web/package.json"));
const DIST = resolve(SITE, "dist");
const read = (file) => readFileSync(file, "utf8");
const ROOT = resolve(SITE, "../..");
const readme = read(join(ROOT, "README.md"));
const prompt = readme.split("```text\n")[1].split("\n```")[0];
let BASE = process.env.SITE_URL?.replace(/\/$/, "");
const SHOTS = process.env.SHOTS_DIR ? resolve(process.env.SHOTS_DIR) : "";
const LANGS = ["ko", "en", "ja", "zh-Hans", "zh-Hant", "es", "fr"];
const values = JSON.parse(readFileSync(resolve(SITE, "values.json"), "utf8"));
const cats = Object.fromEntries(
  LANGS.map((l) => [l, JSON.parse(readFileSync(resolve(SITE, `i18n/${l}.json`), "utf8"))])
);
const ko = cats.ko;
const ALL = "pages,make,scene,flat,sky,chip,copy,phone,lang,logo,webkit,docs,weight";
const ONLY = new Set((process.env.ONLY || ALL).split(",").map((s) => s.trim()));
const VIEWS = [
  [320, 640],
  [390, 844],
  [600, 800],
  [640, 900],
  [700, 900],
  [768, 1024],
  [860, 900],
  [1280, 720],
  [1728, 1000],
];
const INSTALL = "git clone https://github.com/yeomyeonggeori/oort.git\ncd oort && scripts/self_host_env.sh";

function staticCheck() {
  const run = spawnSync("python3", [join(SITE, "build.py")], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  for (const lang of LANGS) assert.deepEqual(Object.keys(cats[lang]).sort(), Object.keys(ko).sort(), lang);
  for (const lang of ["", ...LANGS]) {
    const home = read(join(DIST, lang, "index.html"));
    for (const code of [prompt, INSTALL]) {
      assert.ok(home.includes(code.replaceAll("&", "&amp;").replaceAll("/", "/<wbr>")), lang + " install");
    }
    for (const page of [home, read(join(DIST, lang, "make/index.html"))]) {
      assert.match(page, /name="robots" content="noindex, nofollow"/);
      assert.deepEqual([...new Set([...page.matchAll(/data-lang="([^"]+)"/g)].map((m) => m[1]))], LANGS);
      for (const [, path] of page.matchAll(/(?:href|src|srcset)="(\/[^"]*)"/g)) {
        assert.ok(existsSync(join(DIST, path, path.endsWith("/") ? "index.html" : "")), path);
      }
      for (const [, props, code] of page.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
        if (props.includes("application/json")) JSON.parse(code);
        else new Script(code);
      }
    }
  }
  const scene = read(join(SITE, "scripts/shipping.html"));
  new Script(scene.split("<script>")[1].split("</script>")[0]);
  for (const path of [
    "dmg.svg",
    "guide.css",
    ...["idle", "curious", "greeting", "surprised", "tap"].map((k) => k + ".webp"),
  ]) {
    assert.ok(existsSync(join(DIST, "assets", path)), path);
  }
  const dir = join(ROOT, "docs/readme");
  const files = [
    join(ROOT, "README.md"),
    ...readdirSync(dir)
      .filter((n) => /^README\..+\.md$/.test(n))
      .map((n) => join(dir, n)),
  ];
  assert.equal(files.length, 7);
  const pending = new Set();
  for (const file of files) {
    const body = read(file);
    assert.ok(!body.includes(values.SITE_HOST) && !body.includes("momo-alpha"), file);
    assert.equal(body.split("```text\n")[1].split("\n```")[0], prompt);
    assert.equal(body.split("```sh\n")[1].split("\n```")[0], INSTALL);
    for (const [, path] of body.matchAll(/(?:srcset|src|href)="([^"]+)"/g)) {
      const target = resolve(dirname(file), path);
      if (existsSync(target)) continue;
      if (
        process.argv.includes("--static") &&
        /^motion-still-(ko|en)-(light|dark)\.webp$/.test(target.split("/").pop()) &&
        dirname(target) === join(ROOT, "docs/assets/readme")
      )
        pending.add(path.split("/").pop());
      else throw Error("Missing " + target);
    }
  }
  if (pending.size) console.warn("그림 굽기 전 미확인", ...pending);
  console.log("7 catalogs, 16 pages, 7 READMEs: scripts, links and install text OK");
}

// No external files and no fixed port. Even a failed browser check releases the server.
async function serve() {
  const types = {
    html: "text/html; charset=utf-8",
    webp: "image/webp",
    png: "image/png",
    svg: "image/svg+xml",
    css: "text/css",
  };
  const server = createServer((req, res) => {
    let path = new URL(req.url, "http://localhost").pathname;
    if (path.endsWith("/")) path += "index.html";
    const type = types[path.split(".").pop()];
    if (type && existsSync(join(DIST, path))) {
      res.writeHead(200, { "Content-Type": type });
      res.end(readFileSync(join(DIST, path)));
    } else res.writeHead(404).end();
  });
  await new Promise((ok, no) => server.once("error", no).listen(0, "127.0.0.1", ok));
  BASE = "http://127.0.0.1:" + server.address().port;
  return server;
}
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};

function watch(page) {
  const errors = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("requestfailed", (r) => errors.push(`failed ${r.url()}`));
  page.on("response", (r) => {
    if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`);
  });
  return errors;
}

async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() =>
    Promise.all(
      [...document.images]
        .filter((i) => i.loading !== "lazy")
        .map((i) => (i.complete ? null : i.decode().catch(() => null)))
    )
  );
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
        if (top !== null && c.top > top + lh / 2) {
          line += 1;
          top = c.top;
        }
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
      const inWord =
        zh && !hinted
          ? LATIN.test(a.ch) && LATIN.test(b.ch)
          : WORD.test(a.ch) && WORD.test(b.ch) && a.node === b.node;
      if (inWord || JOIN.includes(a.ch) || JOIN.includes(b.ch))
        mid.push(`${text[a.line].slice(-4)}|${text[b.line].slice(0, 4)}`);
    }
    const head = text
      .slice(1)
      .map((t) => (t || "").trimStart())
      .filter((t) => START.includes(t[0]))
      .map((t) => t.slice(0, 5));
    return { lines: line + 1, mid, head };
  };
  const box = (el) => el.getBoundingClientRect();
  const seen = (el) => Boolean(el) && box(el).width > 0 && box(el).height > 0;
  const issues = [];
  const get = [...document.querySelectorAll("#get-mac,#sendMac")].find(seen);
  if (get) {
    const planet = box(document.querySelector(".planet"));
    const title = read(document.querySelector(".intro h2"));
    if (title.mid.length || title.head.length) issues.push("제목 " + JSON.stringify(title));
    if (box(get).bottom > H) issues.push("첫 화면 밖 " + box(get).bottom);
    if (
      box(document.querySelector("#tools")).top < box(document.querySelector(".intro")).bottom &&
      document.querySelector("#tools").offsetTop > 0
    )
      issues.push("메뉴 겹침");
    for (const el of document.querySelectorAll(".intro h2 span,.intro>p,#get-mac span,#sendMac span")) {
      if (!seen(el)) continue;
      const range = document.createRange();
      range.selectNodeContents(el);
      for (const r of range.getClientRects()) {
        for (const x of [r.left, r.right]) {
          const y = Math.min(planet.top + planet.height / 2, r.top);
          const distance =
            (((x - planet.left) * 2) / planet.width - 1) ** 2 + (((y - planet.top) * 2) / planet.height - 1) ** 2;
          if (distance > 1.005) issues.push("행성 밖 " + el.textContent);
        }
      }
    }
    const desc = document.querySelector("meta[name=description]").content;
    if (document.title !== "oort" || desc.length > 150 || !desc.includes("oort") || !desc.includes("Mac"))
      issues.push("메타");
  }
  if (document.documentElement.scrollWidth > W) issues.push("가로 넘침");
  for (const el of document.querySelectorAll("a,button,select,.choices label")) {
    if (!seen(el)) continue;
    const r = box(el);
    if (r.width < 43.5 || r.height < 43.5 || r.left < -0.5 || r.right > W + 0.5)
      issues.push("누르는 자리 " + (el.id || el.title || el.textContent.trim()) + " " + r.width + "×" + r.height);
  }
  const lum = (c) => {
    const [r, g, b] = c
      .match(/[\d.]+/g)
      .slice(0, 3)
      .map((v) => {
        const x = v / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  // 가장 가까운 불투명 바탕색. 그라데이션의 글자 영역은 대비가 낮은 쪽 끝 색을 쓴다.
  for (const el of document.querySelectorAll("body *")) {
    if (
      !seen(el) ||
      el.closest("svg,.sr,script,style,noscript,option,[inert]") ||
      ![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
    )
      continue;
    const r = box(el);
    if (r.left < -0.5 || r.right > W + 0.5) issues.push("글자 넘침 " + el.textContent.slice(0, 20));
    let bg;
    for (let parent = el; parent; parent = parent.parentElement) {
      const color = getComputedStyle(parent).backgroundColor;
      if (parent.id === "dmg") {
        bg = "rgb(226,233,243)";
        break;
      }
      if (parent === document.body && document.getElementById("sky")) {
        bg = document.documentElement.dataset.theme === "dark" ? "rgb(67,70,108)" : "rgb(192,215,244)";
        break;
      }
      if (color.startsWith("rgb(")) {
        bg = color;
        break;
      }
    }
    if (!bg) {
      issues.push("바탕 없음 " + el.tagName);
      continue;
    }
    const [a, b] = [lum(bg), lum(getComputedStyle(el).color)].sort((x, y) => y - x);
    if ((a + 0.05) / (b + 0.05) < 4.5) issues.push("대비 " + el.textContent.slice(0, 18));
  }
  if (!document.querySelector("meta[name=robots]")?.content.includes("noindex")) issues.push("noindex");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches && document.getAnimations().length)
    issues.push("움직임");
  return issues;
};

async function inspect(page, label) {
  await settle(page);
  const { width, height } = page.viewportSize();
  const issues = await page.evaluate(firstScreen, [width, height]);
  check(label, !issues.length, issues.join(", "));
  if (SHOTS && /^(?:install-|maker?-.*reduce|(?:pages|make)-(ko|en)-(light|dark)-(390|1280)-|(?:manual|prompt|nojs)-(320|1280)-ko$)/.test(label)) {
    if (label.startsWith("pages-")) {
      await page.locator(".win").scrollIntoViewIfNeeded();
      await page.waitForSelector(".win .on img");
      await page.locator(".win .on img").evaluate(i=>i.decode());
      await page.evaluate(()=>scrollTo(0,0));
    }
    await page.screenshot({path:join(SHOTS,label+".png"),fullPage:true});
  }
}

function observe(page) {
  const errors = watch(page);
  page.on("request", (r) => {
    if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== new URL(BASE).origin) errors.push(r.url());
  });
  return errors;
}

async function main(browser, webkit, devices) {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  for (const engine of ["pages", "webkit", "make"]) {
    if (!ONLY.has(engine)) continue;
    const safari = engine === "webkit" ? await webkit.launch() : null;
    try {
      for (const lang of LANGS)
        for (const scheme of ["light", "dark"]) {
          const ctx = await (safari || browser).newContext({ colorScheme: scheme });
          const page = await ctx.newPage();
          const errors = observe(page);
          const routes = engine === "make" ? ["make/"] : safari ? ["", "make/"] : [""];
          for (const route of routes) {
            await page.goto(BASE + "/" + lang + "/" + route);
            if (route) await page.waitForSelector("#save:enabled");
            for (const [width, height] of VIEWS) {
              await page.setViewportSize({ width, height });
              await inspect(page, [engine, lang, scheme, width, route ? "make" : "home"].join("-"));
            }
            if (!route) {
              assert.equal(await page.getAttribute(".land a", "href"), "/" + lang + "/make/");
              await page.locator(".win").scrollIntoViewIfNeeded();
              await page.waitForSelector(".win picture.on img");
              const good = await page.evaluate(async () => {
                const imgs = [...document.querySelectorAll(".win img,.bob img")];
                await Promise.all(imgs.map((i) => i.decode()));
                return imgs.length === 4 && imgs.every((i) => i.naturalWidth);
              });
              check("앱 화면 " + lang + " " + scheme, good);
              await page.evaluate(() => scrollTo(0, 0));
            }
          }
          check(engine + " " + lang + " " + scheme + " 외부 요청·오류", !errors.length, errors.join(" "));
          await ctx.close();
        }
    } finally {
      await safari?.close();
    }
  }

  if (ONLY.has("make")) {
    const ctx = await browser.newContext({
      locale: "ko-KR",
      reducedMotion: "reduce",
      viewport: { width: 320, height: 640 },
    });
    const page = await ctx.newPage();
    await page.goto(BASE + "/make/");
    await page.waitForURL("**/ko/make/");
    const errors = observe(page);
    await page.waitForSelector("#save:enabled");
    await inspect(page, "make-reduce");
    for (const [key, count] of [
      ["c", 6],
      ["p", 4],
      ["f", 6],
    ]) {
      const inputs = page.locator("input[name=" + key + "]");
      assert.equal(await inputs.count(), count);
      for (let i = 0; i < count; i++) {
        await inputs.nth(i).locator("..").click();
        assert.ok(await inputs.nth(i).isChecked());
        await page.waitForSelector("#save:enabled");
      }
    }
    for (const [mode, w, h] of [
      ["icon", 1024, 1024],
      ["profile", 1024, 1024],
      ["card", 1200, 630],
    ]) {
      if (mode !== "card") await page.click("#" + mode);
      const download = page.waitForEvent("download");
      await page.click(mode === "card" ? "#saveCard" : "#save");
      const file = await download;
      const bytes = readFileSync(await file.path());
      const alpha = await page.locator("dialog img").evaluate(async (img) => {
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const g = canvas.getContext("2d");
        g.drawImage(img, 0, 0);
        return [0, 100, 512].map((n) => g.getImageData(n, n, 1, 1).data[3]);
      });
      check(
        "PNG " + mode,
        bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
          bytes.readUInt32BE(16) === w &&
          bytes.readUInt32BE(20) === h &&
          alpha.join() === (mode === "card" ? "255,255,255" : mode === "icon" ? "0,255,255" : "0,0,255"),
        alpha.join()
      );
      await page.click("#close");
    }
    check("만들기 외부 요청·오류", !errors.length, errors.join(" "));
    await ctx.close();
  }

  if (ONLY.has("chip") || ONLY.has("scene")) {
    for (const scheme of ["light", "dark"]) {
      const ctx = await browser.newContext({
        colorScheme: scheme,
        reducedMotion: scheme === "light" ? "no-preference" : "reduce",
      });
      const page = await ctx.newPage();
      const errors = [],
        opened = [];
      ctx.on("page", (p) => opened.push(p));
      page.on("pageerror", (e) => errors.push(e.message));
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "userAgentData", {
          value: { getHighEntropyValues: () => new Promise((ok) => (window.answer = ok)) },
        });
      });
      // 실제 주소까지 따라가되 응답은 로컬 첨부 파일로 대체한다.
      const requests = [];
      for (const url of [values.DMG_ARM_URL, values.DMG_X64_URL])
        await ctx.route(url, (route) => {
          requests.push(route.request().url());
          return route.fulfill({
            contentType: "application/octet-stream",
            headers: { "Content-Disposition": "attachment; filename=" + url.split("/").pop() },
            body: "fixture",
          });
        });
      await page.goto(BASE + "/ko/");
      const mac = page.locator("#get-mac");
      const href = () => mac.getAttribute("href");
      assert.equal(await href(), values.DMG_ARM_URL);
      await page.evaluate(() => window.answer({ architecture: "x86" }));
      assert.equal(await href(), values.DMG_X64_URL);
      await page.reload();
      await page.focus("#chip");
      await page.keyboard.press("i");
      await page.evaluate(() => window.answer({ architecture: "arm" }));
      assert.equal(await href(), values.DMG_X64_URL);
      for (const url of [values.DMG_X64_URL, values.DMG_ARM_URL]) {
        const name = url.split("/").pop();
        assert.equal(await href(), url);
        const got = page.waitForEvent("download");
        await mac.click();
        const file = await got;
        assert.equal(await file.suggestedFilename(), name);
        for (const step of ["file", "drag", "launch"]) {
          await page.waitForSelector('[data-step="' + step + '"][aria-current=step]');
          await page.waitForTimeout(scheme === "light" ? 1020 : 20);
          await inspect(page, "install-" + scheme + "-" + step);
          assert.ok(await page.isVisible("#" + step));
          if (step === "file") assert.equal(await page.textContent("#filename"), name);
          if (step === "drag") {
            const moving = await page.locator("#source").evaluate((el) => el.getAnimations().length > 0);
            assert.equal(moving, scheme === "light");
            assert.equal(await page.locator("#dmg button").count(), 0);
          }
          if (step !== "launch") await page.click("#" + step + " button");
        }
        assert.equal(await page.getAttribute("#launch a", "href"), "oort://open");
        await page.click('[data-go="home"]');
        await page.selectOption("#chip", "arm");
      }
      check(
        "두 칩의 다운로드와 같은 창 세 단계 " + scheme,
        requests.join() === [values.DMG_X64_URL, values.DMG_ARM_URL].join() &&
          !opened.length &&
          page.url() === BASE + "/ko/" &&
          !errors.length,
        errors.join()
      );
      await ctx.close();
    }
  }
  if (ONLY.has("copy") || ONLY.has("flat")) {
    for (const js of [false, true])
      for (const width of [320, 1280]) {
        const ctx = await browser.newContext({
          javaScriptEnabled: js,
          reducedMotion: js ? "reduce" : "no-preference",
          viewport: { width, height: 800 },
        });
        await ctx.addInitScript(() =>
          Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => (window.copied = t) } })
        );
        const page = await ctx.newPage();
        for (const lang of LANGS) {
          await page.goto(BASE + "/" + lang + "/");
          if (!js) {
            assert.ok(await page.isVisible("#get-mac"));
            assert.equal(await page.getAttribute("#get-mac", "href"), values.DMG_ARM_URL);
            assert.ok(await page.isVisible('a[href="' + values.DMG_X64_URL + '"]'));
            if (lang === "en") {
              for (const url of [values.DMG_ARM_URL, values.DMG_X64_URL]) {
                await page.route(url, (r) =>
                  r.fulfill({ headers: { "Content-Disposition": "attachment; filename=test.dmg" }, body: "fixture" })
                );
                const download = page.waitForEvent("download");
                await page.click('a[href="' + url + '"]');
                assert.equal((await download).url(), url);
              }
            }
          }
          await inspect(page, (js ? "reduce" : "nojs") + "-" + width + "-" + lang);
          await page.click('a[href="#host"]');
          for (const [kind, text] of [
            ["prompt", prompt],
            ["manual", INSTALL],
          ]) {
            if (js) await page.click('[data-kind="' + kind + '"]');
            const pre = page.locator("#" + kind + " pre");
            assert.ok(await pre.isVisible());
            assert.equal(await pre.textContent(), text);
            if (js) {
              await page.click("#" + kind + " button");
              assert.equal(await page.evaluate(() => window.copied), text);
              await inspect(page, kind + "-" + width + "-" + lang);
            }
          }
        }
        if (js) {
          await page.evaluate(
            () =>
              (navigator.clipboard.writeText = async () => {
                throw Error("blocked");
              })
          );
          await page.click("#manual button");
          check("복사 실패 시 원문 선택", (await page.evaluate(() => getSelection().toString())) === INSTALL);
        }
        await ctx.close();
      }
  }
  if (ONLY.has("phone")) {
    const ctx = await browser.newContext({ ...devices["iPhone 14"] });
    await ctx.addInitScript(() =>
      Object.defineProperty(navigator, "share", { value: async (d) => (window.sent = d.url) })
    );
    const page = await ctx.newPage();
    for (const lang of LANGS) {
      await page.goto(BASE + "/" + lang + "/");
      for (const [width, height] of [
        [320, 568],
        [375, 548],
        [375, 635],
        [390, 664],
        [430, 740],
      ]) {
        await page.setViewportSize({ width, height });
        await inspect(page, "phone-" + lang + "-" + width + "-" + height);
      }
      assert.ok(!(await page.isVisible("#get-mac")));
      assert.equal(await page.textContent("#sendMac span"), cats[lang].phone_copy);
      await page.click("#sendMac");
      assert.equal(await page.evaluate(() => window.sent), "https://" + values.SITE_HOST);
    }
    await ctx.close();
  }

  if (ONLY.has("sky") || ONLY.has("logo")) {
    const ctx = await browser.newContext({ colorScheme: "light" });
    const page = await ctx.newPage();
    const files = [];
    page.on("request", (r) => files.push(r.url().split("/").pop()));
    await page.goto(BASE + "/en/");
    assert.ok(files.includes("sky-ring-light.webp") && files.includes("sky-moon-light.webp"));
    assert.ok(
      !files.some(
        (name) =>
          name.includes("dark") ||
          name.startsWith("app-en-") ||
          name === "guide.css" ||
          name === "idle.webp" ||
          name === "app-icon-96.png"
      )
    );
    await page.click("#mode");
    await page.waitForFunction(() =>
      performance.getEntriesByType("resource").some((e) => e.name.endsWith("sky-ring-dark.webp"))
    );
    assert.ok(await page.isVisible("#word"));
    await page.locator(".win").scrollIntoViewIfNeeded();
    await page.waitForSelector(".win .on img");
    assert.ok(await page.locator(".win .on img").evaluate((i) => i.currentSrc.endsWith("dark.webp")));
    await page.evaluate(() => scrollTo(0, 0));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => document.getAnimations().length === 0);
    await inspect(page, "sky-reduce");
    await page.emulateMedia({ contrast: "more" });
    assert.ok(!(await page.isVisible(".sky")));
    await page.emulateMedia({ contrast: "no-preference" });
    await page.goto(BASE + "/en/make/");
    await page.click("#mode");
    await page.waitForSelector("#save:enabled");
    await inspect(page, "maker-dark-reduce");
    await ctx.close();
  }
  // 5) 언어: 첫 방문은 브라우저 언어, 고르면 기억, 저장소가 막혀도 페이지는 정상
  if (ONLY.has("lang")) {
    const cases = [
      ["ja-JP", "/ja/"],
      ["zh-TW", "/zh-Hant/"],
      ["zh-CN", "/zh-Hans/"],
      ["ko-KR", "/ko/"],
      ["de-DE", "/"],
      ["es-MX", "/es/"],
    ];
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
    check(
      "언어 메뉴로 fr 을 고르면 /fr/ 로 가고, 다시 / 에 와도 fr",
      stored === "fr" && lang === "fr",
      `stored=${stored} lang=${lang}`
    );
    await ctx.close();

    const blocked = await browser.newContext({ locale: "ko-KR" });
    await blocked.addInitScript(() => {
      const no = () => {
        throw new DOMException("blocked", "SecurityError");
      };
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
    check(
      "저장소가 막혀도 첫 방문·언어 이동이 된다",
      errors.length === 0,
      `errors=${errors.length} ${errors.join(" | ")}`
    );
    await blocked.close();
  }

  // prettier-ignore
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
}

if (!BASE || process.argv.includes("--static")) staticCheck();
if (ONLY.has("weight") && !BASE) {
  // Same previous budget (HTML + eyes + mascot + one sky, excluding common browser icons).
  // Count the favicon here too because the desktop identity now uses it as a background.
  for (const [lang, budget] of Object.entries({
    en: 37287,
    ko: 37417,
    ja: 37822,
    "zh-Hans": 37398,
    "zh-Hant": 37413,
    es: 37517,
    fr: 37511,
    "": 37827,
  })) {
    for (const scheme of ["light", "dark"]) {
      const bytes = (path) => statSync(join(DIST, path)).size;
      const art = [
        "cometto-perch.webp",
        "cometto-perch-eyes.webp",
        "sky-ring-" + scheme + ".webp",
        "sky-moon-" + scheme + ".webp",
      ].reduce((sum, n) => sum + bytes("assets/" + n), 0);
      const total = bytes(lang + "/index.html") + art + bytes("assets/favicon-32.png");
      check("첫 화면 " + (lang || "/") + " " + scheme, total <= budget + art, budget + art + " → " + total + " B");
    }
  }
}
if (!process.argv.includes("--static")) {
  const { chromium, webkit, devices } = require("playwright");
  const server = BASE ? null : await serve();
  let browser;
  try {
    browser = await chromium.launch();
    await main(browser, webkit, devices);
  } finally {
    server?.close();
    await browser?.close();
  }
}
if (failed) process.exitCode = 1;
console.log(failed ? "FAIL " + failed : "all ok");
