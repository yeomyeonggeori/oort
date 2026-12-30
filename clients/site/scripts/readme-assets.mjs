#!/usr/bin/env node
// node clients/site/scripts/readme-assets.mjs (clients/web Playwright + img2webp 또는 기존 Pillow)
import { createRequire } from "node:module";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const site = fileURLToPath(new URL("../", import.meta.url));
const out = resolve(process.env.OUT_DIR || join(site, "../../docs/assets/readme"));
const { chromium } = createRequire(resolve(site, "../web/package.json"))("playwright");

// CSS의 8.4초를 같은 시계로 찍는다. 정지 그림은 승인 뒤의 온전한 한 장이다.
const pack = String.raw`
import json, sys
from PIL import Image
job = json.load(sys.stdin)
frames = [Image.open(p).convert("RGB") for p in job["files"]]
frames[job["done"]].save(job["still"], quality=90, method=6)
frames[0].save(job["motion"], save_all=True, append_images=frames[1:], duration=job["durations"],
               loop=0, quality=76, method=4, kmin=0, kmax=1)
with Image.open(job["motion"]) as result:
    assert result.is_animated and result.size == Image.open(job["still"]).size
    duration = 0
    for i in range(result.n_frames):
        result.seek(i)
        result.load()
        duration += result.info["duration"]
    assert duration == 8400, duration
`;

// 앞 장면과 똑같은 장면은 다시 담지 않고 앞의 것을 더 오래 둔다. 장면은 여전히 통째로 담는다(바뀐 곳만 담으면 앞 장면이 옅게 남는다).
function merged({ files, durations, done, ...rest }) {
  const kept = [];
  const times = [];
  let at = 0;
  files.forEach((file, i) => {
    if (kept.length && readFileSync(file).equals(readFileSync(kept[kept.length - 1]))) times[times.length - 1] += durations[i];
    else {
      kept.push(file);
      times.push(durations[i]);
    }
    if (i === done) at = kept.length - 1;
  });
  return { ...rest, files: kept, durations: times, done: at };
}

function encode(whole) {
  const job = merged(whole);
  const { files, durations, still, motion, done } = job;
  const frames = files.flatMap((file, i) => ["-d", String(durations[i]), file]);
  const run = (cmd, args, options = {}) => {
    const result = spawnSync(cmd, args, { encoding: "utf8", ...options });
    if (result.status !== 0) throw result.error || Error(result.stderr);
  };
  if (spawnSync("img2webp", ["-version"]).status === 0) {
    run("img2webp", ["-lossy", "-q", "90", files[done], "-o", still]);
    run("img2webp", ["-loop", "0", "-kmax", "1", "-lossy", "-q", "76", ...frames, "-o", motion]);
  } else {
    run("python3", ["-c", pack], { input: JSON.stringify(job) });
  }
  const data = readFileSync(motion);
  let duration = 0;
  for (let i = 12; i + 8 <= data.length; ) {
    const size = data.readUInt32LE(i + 4);
    if (data.toString("ascii", i, i + 4) === "ANMF") duration += data.readUIntLE(i + 20, 3);
    i += 8 + size + (size % 2);
  }
  if (duration !== 8400) throw Error("WebP 재생 시간 " + duration);
}

async function bake(browser, lang, theme, tmp) {
  const page = await browser.newPage({
    viewport: { width: 880, height: 900 },
    deviceScaleFactor: 1.5,
    reducedMotion: "no-preference",
  });
  try {
    const url = new URL("./shipping.html", import.meta.url);
    url.search = new URLSearchParams({ lang, theme });
    await page.goto(url.href);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images, (i) => i.decode()));
      const animations = document.getAnimations();
      if (!animations.some((a) => a.animationName === "complete")) throw Error("배송 장면 없음");
      for (const a of animations) a.pause();
      await Promise.all(animations.map((a) => a.ready));
    });
    const figure = page.locator("figure");
    const files = [],
      durations = [];
    let done;
    for (let t = 0; t < 8400; ) {
      await page.evaluate((ms) => {
        for (const a of document.getAnimations()) a.currentTime = ms;
        if (ms === 6000 && getComputedStyle(document.querySelector(".receipt")).opacity !== "1")
          throw Error("완료 장면 없음");
      }, t);
      if (t === 6000) done = files.length;
      const path = join(tmp, t + ".png");
      writeFileSync(path, await figure.screenshot());
      files.push(path);
      const duration = t === 1900 ? 1000 : t === 6000 ? 1900 : 50;
      durations.push(duration);
      t += duration;
    }
    const motion = join(out, `motion-${lang}-${theme}.webp`);
    const still = join(out, `motion-still-${lang}-${theme}.webp`);
    encode({ files, durations, done, still, motion });
    for (const file of [motion, still]) console.log(file, statSync(file).size, "B");
  } finally {
    await page.close();
  }
}

mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const tmp = mkdtempSync(join(tmpdir(), "oort-readme-"));
try {
  for (const theme of ["light", "dark"]) for (const lang of ["en", "ko"]) await bake(browser, lang, theme, tmp);
} finally {
  rmSync(tmp, { recursive: true, force: true });
  await browser.close();
}
