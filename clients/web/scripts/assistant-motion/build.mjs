#!/usr/bin/env node
// =============================================================================
// 비서들의 움직임 그림을 떠낸다 (#8092).
//
//   cd clients/web
//   npx vite-node scripts/assistant-motion/build.mjs                       닷츠 · 그록봇 · 피클 · Hermes
//   npx vite-node scripts/assistant-motion/build.mjs --muse <영상 폴더>    뮤즈까지
//   npx vite-node scripts/assistant-motion/build.mjs --only dots,muse …    고른 비서만
//
// 필요: playwright 의 Chromium(이미 있는 개발 도구) · ffmpeg · cwebp. 칸의 수와 시간은 코어의 features/agents/assistantMotion.ts 가 정한다.
//
// - 넷은 rigs.mjs 가 그린다. 두 배로 떠서 줄인다.
// - 뮤즈는 Muse for Mac 앱 묶음의 Contents/Resources/Hatch{Idle,Working,Making,Wave}.mp4 를 자르고 줄이기만 한다. 색 · 배경 · 모양은 그대로이고,
//   원본 영상은 저장소에 넣지 않는다(출처와 sha256: legal/THIRD_PARTY_NOTICES.md 「Agent face marks」).
// - 웹과 폰의 폴더에 같은 파일을 쓴다. 비서 하나의 네 장은 400KB 를 넘지 않는다.
// =============================================================================
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { ASSISTANT_CELL, ASSISTANT_CELL_RATIO, ASSISTANT_COLUMNS, ASSISTANT_OVERHANG, ASSISTANT_SHEETS, assistantRows } from "@momo/core/features/agents/assistantMotion";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const WEB = here("../../src/assets/brand/agents/motion/");
const PHONE = here("../../../mobile/src/design/brand/agents/motion/");
const LIMIT = 400_000;
const QUALITY = { muse: 68, dots: 66, grokbot: 70, pickle: 60, hermes: 62 };

/** 뮤즈의 영상: 자르는 자리(너비:높이:왼쪽:위)와 첫 칸. 앞에 멈춰 있는 칸은 던다. */
const MUSE = {
  calling: { file: "HatchIdle.mp4", crop: "512:512:0:0", from: 3 },
  working: { file: "HatchWorking.mp4", crop: "512:512:0:0", from: 6 },
  making: { file: "HatchMaking.mp4", crop: "440:440:40:44", from: 8 },
  done: { file: "HatchWave.mp4", crop: "512:512:0:0", from: 3 },
};

const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const museFolder = flag("--muse");
const only = flag("--only")?.split(",");
const brands = Object.keys(ASSISTANT_SHEETS).filter((brand) => (only ? only.includes(brand) : brand !== "muse" || museFolder));
if (brands.includes("muse") && !museFolder) throw new Error("뮤즈는 --muse <영상 폴더> 가 있어야 해요");

const work = mkdtempSync(join(tmpdir(), "assistant-motion-"));
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);

function pack(brand, mood, png) {
  const name = brand + "-" + mood + ".webp";
  mkdirSync(WEB, { recursive: true });
  mkdirSync(PHONE, { recursive: true });
  // -nostrong: 색은 거르지 않는 필터다. 기본 필터는 옆 칸의 색을 여분을 넘어 흰 바탕까지 번지게 한다(피클의 초록 테).
  execFileSync("cwebp", ["-quiet", "-m", "6", "-sharp_yuv", "-nostrong", "-q", String(QUALITY[brand]), png, "-o", WEB + name]);
  copyFileSync(WEB + name, PHONE + name);
  return statSync(WEB + name).size;
}

function cutMuse(mood, { frames }, rows) {
  const { file, crop, from } = MUSE[mood];
  const png = join(work, "muse-" + mood + ".png");
  // 남는 칸은 마지막 그림으로 채운다: 옆 칸이 비쳐도 같은 그림이다.
  const pick = "trim=start_frame=" + from + ":end_frame=" + (from + frames) + ",setpts=N/FR/TB,tpad=stop_mode=clone:stop=" + ASSISTANT_COLUMNS;
  ffmpeg("-i", join(museFolder, file), "-vf", pick + ",crop=" + crop + ",scale=" + ASSISTANT_CELL + ":" + ASSISTANT_CELL + ":flags=lanczos,tile=" + ASSISTANT_COLUMNS + "x" + rows, "-frames:v", "1", png);
  return png;
}

async function drawSheet(page, brand, mood, { frames }, rows) {
  await page.setViewportSize({ width: ASSISTANT_COLUMNS * ASSISTANT_CELL, height: rows * ASSISTANT_CELL });
  await page.evaluate(
    async ({ brand, mood, frames, cells, columns, side, view }) => {
      const once = mood === "done";
      document.body.innerHTML =
        "<style>body{margin:0;display:grid;grid-template-columns:repeat(" + columns + "," + side + "px)}svg{display:block;overflow:hidden}</style>" +
        Array.from({ length: cells }, (_, i) => {
          const frame = Math.min(i, frames - 1);
          // 되풀이하는 모습은 마지막 칸 다음이 첫 칸이고, 한 번짜리는 마지막 칸이 끝 자세다.
          return '<svg width="' + side + '" height="' + side + '" viewBox="' + view + '">' + window.rigs.cell(brand, mood, frame / (once ? frames - 1 : frames), "c" + i + "_") + "</svg>";
        }).join("");
      // SVG 안의 그림까지 풀린 뒤에 찍는다.
      await Promise.all([...document.querySelectorAll("image")].map((each) => {
        const image = new Image();
        image.src = each.getAttribute("href");
        return image.decode();
      }));
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    },
    {
      brand, mood, frames, cells: rows * ASSISTANT_COLUMNS, columns: ASSISTANT_COLUMNS, side: ASSISTANT_CELL,
      // 보이는 상자가 꼭 512 이고, 그 밖은 옆 칸과의 여분이다.
      view: [-512 * ASSISTANT_OVERHANG, -512 * ASSISTANT_OVERHANG, 512 * ASSISTANT_CELL_RATIO, 512 * ASSISTANT_CELL_RATIO].join(" "),
    }
  );
  const big = join(work, brand + "-" + mood + "@2x.png");
  const png = join(work, brand + "-" + mood + ".png");
  await page.screenshot({ path: big });
  ffmpeg("-i", big, "-vf", "scale=iw/2:ih/2:flags=area", png);
  return png;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 2 });
  await page.addScriptTag({ type: "module", content: readFileSync(here("rigs.mjs"), "utf8") + "\nwindow.rigs = { cell, prepare };" });
  await page.waitForFunction(() => "rigs" in window);
  await page.evaluate((hermes) => window.rigs.prepare({ hermes }), "data:image/png;base64," + readFileSync(here("../../src/assets/brand/agents/hermes.png")).toString("base64"));
  for (const brand of brands) {
    let total = 0;
    for (const [mood, sheet] of Object.entries(ASSISTANT_SHEETS[brand])) {
      const rows = assistantRows(sheet);
      const png = brand === "muse" ? cutMuse(mood, sheet, rows) : await drawSheet(page, brand, mood, sheet, rows);
      const bytes = pack(brand, mood, png);
      total += bytes;
      console.log(brand, mood, sheet.frames + "칸", bytes);
    }
    console.log(brand, "모두", total);
    if (total > LIMIT) {
      console.error(brand + ": 400KB 를 넘어요");
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}
