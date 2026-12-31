#!/usr/bin/env node
// =============================================================================
// 비서들의 움직임 그림을 떠낸다 (#8092).
//
//   cd clients/web
//   npx vite-node scripts/assistant-motion/build.mjs --muse <영상 폴더>
//
// 필요: ffmpeg · cwebp. 칸의 수와 시간은 코어의 features/agents/assistantMotion.ts 가 정한다.
//
// - 뮤즈는 Muse for Mac 앱 묶음의 Contents/Resources/Hatch{Idle,Working,Making,Wave}.mp4 를 자르고 줄이기만 한다. 색 · 배경 · 모양은 그대로이고,
//   원본 영상은 저장소에 넣지 않는다(출처와 sha256: legal/THIRD_PARTY_NOTICES.md 「Agent face marks」).
// - 웹과 폰의 폴더에 같은 파일을 쓴다. 비서 하나의 네 장은 400KB 를 넘지 않는다.
// =============================================================================
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSISTANT_CELL, ASSISTANT_COLUMNS, ASSISTANT_SHEETS, assistantRows } from "@momo/core/features/agents/assistantMotion";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const WEB = here("../../src/assets/brand/agents/motion/");
const PHONE = here("../../../mobile/src/design/brand/agents/motion/");
const LIMIT = 400_000;
const QUALITY = { muse: 68 };

/** 뮤즈의 영상: 자르는 자리(너비:높이:왼쪽:위)와 첫 칸. 앞에 멈춰 있는 칸은 던다. */
const MUSE = {
  calling: { file: "HatchIdle.mp4", crop: "512:512:0:0", from: 3 },
  working: { file: "HatchWorking.mp4", crop: "512:512:0:0", from: 6 },
  making: { file: "HatchMaking.mp4", crop: "440:440:40:44", from: 8 },
  done: { file: "HatchWave.mp4", crop: "512:512:0:0", from: 3 },
};

const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const museFolder = flag("--muse");
if (!museFolder) throw new Error("--muse <영상 폴더> 가 있어야 해요");
const brands = Object.keys(ASSISTANT_SHEETS);

const work = mkdtempSync(join(tmpdir(), "assistant-motion-"));
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);

function pack(brand, mood, png) {
  const name = brand + "-" + mood + ".webp";
  mkdirSync(WEB, { recursive: true });
  mkdirSync(PHONE, { recursive: true });
  // -nostrong: 색은 거르지 않는 필터다. 기본 필터는 옆 칸의 색을 여분을 넘어 흰 바탕까지 번지게 한다.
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

try {
  for (const brand of brands) {
    let total = 0;
    for (const [mood, sheet] of Object.entries(ASSISTANT_SHEETS[brand])) {
      const rows = assistantRows(sheet);
      const png = cutMuse(mood, sheet, rows);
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
  rmSync(work, { recursive: true, force: true });
}
