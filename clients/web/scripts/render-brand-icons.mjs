#!/usr/bin/env node
// =============================================================================
// oort 브랜드 그림을 한 번에 다시 만들고 검사한다 (#2650, #2806, #8158).
//
//   npm run icons:brand              -> 전부 다시 만들고 검사
//   npm run icons:brand -- --check   -> 다시 쓰지 않고 커밋된 파일만 검사(--check-only도 같다)
//   node scripts/render-brand-icons.mjs --faces-only [--check-only]
//                                    -> 폰이 쓰는 옛 코메토 표정 6종(#2806, cometto-faces.mjs)만
//
// 그림마다 만드는 곳은 하나다. 이 파일은 차례로 부르고, C2-04의 대비와 틈을 잰다.
//
//   C2-04 마크 SVG                      scripts/brand-mark.mjs
//   앱 아이콘(데스크탑·폰·웹·알림 안내)   scripts/desktop/render_app_icons.sh
//                                       원본 docs/brand/cometto/app-icon/cometto.png
//   메뉴 막대                           scripts/desktop/render_tray_icons.sh
//                                       원본 docs/brand/cometto/app-icon/menubar.svg
//   폰의 옛 표정                        scripts/cometto-faces.mjs
//
// 앱 안의 코메토는 docs/brand/cometto/render-web.py 가, 설치 창 배경은
// scripts/desktop/render_dmg_background.sh 가 떠낸다.
// =============================================================================

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { chromium } from "playwright";
import { COLORS, PARAMS, buildMark } from "./brand-mark.mjs";
import { FACE_IDS, checkFaces, renderFaces } from "./cometto-faces.mjs";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(WEB_ROOT, "..", "..");
const BRAND_MARK_SCRIPT = resolve(WEB_ROOT, "scripts/brand-mark.mjs");
const SHELL_SCRIPTS = ["render_app_icons.sh", "render_tray_icons.sh"].map((name) =>
  resolve(REPO_ROOT, "scripts/desktop", name)
);
const SMALL = resolve(REPO_ROOT, "docs/brand/mark/oort-mark-small-black.svg");

const failures = [];
const fail = (msg) => failures.push(msg);
const rel = (p) => relative(REPO_ROOT, p);

// ---- PNG 청크 ----------------------------------------------------------------

function chunks(png) {
  const list = [];
  for (let at = 8; at + 8 <= png.length; at += 12 + png.readUInt32BE(at)) {
    list.push({ type: png.toString("latin1", at + 4, at + 8), at, size: png.readUInt32BE(at) });
  }
  return list;
}

/** IHDR 바로 뒤에 sRGB(지각적 렌더링 의도) 청크를 넣는다. 이미 있으면 그대로. */
function withSrgb(png) {
  if (chunks(png).some((c) => c.type === "sRGB")) return png;
  const ihdrEnd = 8 + 12 + png.readUInt32BE(8);
  const body = Buffer.from([0x73, 0x52, 0x47, 0x42, 0x00]); // "sRGB" + intent 0
  const chunk = Buffer.alloc(4 + body.length + 4);
  chunk.writeUInt32BE(1, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body) >>> 0, 4 + body.length);
  return Buffer.concat([png.subarray(0, ihdrEnd), chunk, png.subarray(ihdrEnd)]);
}

// ---- 대비 (C2-04) ------------------------------------------------------------

function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const MARK_PAIRS = [
  ["단색 검정 / 흰 바탕", COLORS.ink, COLORS.white],
  ["단색 흰색 / 검정 바탕", COLORS.white, COLORS.ink],
  ["단색 호박 / 검정 바탕", COLORS.amber, COLORS.ink],
];

// ---- C2-04 틈 (#2650) --------------------------------------------------------

/** small 단색 검정을 흰 바탕에 그려, 틈 한가운데와 링 몸통의 잉크 비율을 잰다. */
async function measureGaps(page) {
  const small = PARAMS.small;
  const smallGeo = buildMark(small);
  const S = [small.cx + small.sat, small.cy - small.sat];
  const toC = [small.cx - S[0], small.cy - S[1]];
  const d = Math.hypot(...toC);
  const gapMid = [S[0] + (toC[0] / d) * (small.s + small.g / 2), S[1] + (toC[1] / d) * (small.s + small.g / 2)];
  const ringMidDist = small.r + smallGeo.dims.biteRemainder / 2;
  const ringMid = [small.cx - (toC[0] / d) * ringMidDist, small.cy - (toC[1] / d) * ringMidDist];
  await page.setContent("<!doctype html><html><body></body></html>");
  return page.evaluate(
    async ({ src, gapMid, ringMid, grid }) => {
      const img = await new Promise((ok, no) => {
        const el = new Image();
        el.onload = () => ok(el);
        el.onerror = no;
        el.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(src);
      });
      const gaps = {};
      for (const size of [16, 24, 32]) {
        const c = document.createElement("canvas");
        c.width = c.height = size;
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, size, size);
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);
        const k = size / grid;
        const inkAt = ([x, y]) => 1 - data[(Math.floor(y * k) * size + Math.floor(x * k)) * 4] / 255;
        gaps[size] = { gap: inkAt(gapMid), ring: inkAt(ringMid) };
      }
      return gaps;
    },
    { src: readFileSync(SMALL, "utf8"), gapMid, ringMid, grid: small.grid }
  );
}

// ---- 다른 스크립트 부르기 ------------------------------------------------------

function runBrandMark(check) {
  const args = check ? [BRAND_MARK_SCRIPT, "--check"] : [BRAND_MARK_SCRIPT];
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: WEB_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (out && !check) console.log(out);
    return true;
  } catch (error) {
    const detail = (error.stderr || error.stdout || error.message || "").toString().trim();
    fail(`${rel(BRAND_MARK_SCRIPT)}${check ? " --check" : ""} 실패: ${detail}`);
    return false;
  }
}

function runShell(script, check) {
  try {
    const out = execFileSync("bash", check ? [script, "--check"] : [script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    console.log(`[${rel(script)}] ${out}`);
  } catch (error) {
    const detail = (error.stderr || error.stdout || error.message || "").toString().trim();
    fail(`${rel(script)}${check ? " --check" : ""} 실패: ${detail}`);
  }
}

// ---- main ------------------------------------------------------------------

function printFaces(r) {
  console.log("\n== 폰이 쓰는 옛 코메토 표정 (#2806)");
  for (const [path, s] of r.shas) console.log(`원본 ${path}  sha256 ${s.slice(0, 16)}…`);
  for (const [id, c] of r.composites)
    console.log(
      `합성 ${id}  창 밖 다른 픽셀 ${c.outsideDiff}  대기 대비 변화 ${(c.changed * 100).toFixed(1)}%  최소 구분 ${(Math.min(...Object.values(c.distinct)) * 100).toFixed(1)}%`
    );
  for (const [path, w] of r.assets)
    console.log(
      `${path}  ${w.size}px  평균 차 ${w.mean.toFixed(2)}  16 초과 ${(w.over * 100).toFixed(2)}%  알파 어긋남 ${(w.alphaOff * 100).toFixed(2)}%  알파 모서리/원판/얼굴 ${w.corner}/${w.discPx}/${w.face}  자름 경계 ${w.cutPx}px`
    );
}

async function main() {
  const checkOnly = process.argv.includes("--check-only") || process.argv.includes("--check");
  const facesOnly = process.argv.includes("--faces-only");
  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const faceOpts = { repoRoot: REPO_ROOT, withSrgb, fail, rel, log: (m) => console.log(m.replace(REPO_ROOT + "/", "")) };
  try {
    if (!checkOnly) {
      if (!facesOnly) {
        runBrandMark(false);
        for (const script of SHELL_SCRIPTS) runShell(script, false);
      }
      await renderFaces(page, faceOpts);
    }
    if (!facesOnly) {
      runBrandMark(true);
      for (const script of SHELL_SCRIPTS) runShell(script, true);

      console.log("\n== C2-04 대비 (WCAG 1.4.11, 3:1 이상)");
      for (const [name, a, b] of MARK_PAIRS) {
        const ratio = contrast(a, b);
        if (ratio < 3) fail(`대비 ${name}: ${ratio.toFixed(2)}:1 < 3:1`);
        console.log(`${name}  ${a} / ${b}  ${ratio.toFixed(2)}:1`);
      }
      console.log("\n== C2-04 small 틈 가운데 잉크 비율 (0=바탕, 1=잉크)");
      for (const [size, g] of Object.entries(await measureGaps(page))) {
        if (!(g.gap < 0.5 && g.ring - g.gap > 0.35))
          fail(`small ${size}px: 틈이 뭉개진다 (틈 ${g.gap.toFixed(2)}, 링 ${g.ring.toFixed(2)})`);
        console.log(`${size}px  틈 ${g.gap.toFixed(2)} / 링 ${g.ring.toFixed(2)}`);
      }
    }
    printFaces(await checkFaces(page, faceOpts));
  } finally {
    await browser.close();
  }
  if (failures.length) {
    console.error("\nFAIL\n- " + failures.join("\n- "));
    process.exit(1);
  }
  console.log(facesOnly ? `\nOK (표정 ${FACE_IDS.length}종 · 폰)` : "\nOK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
