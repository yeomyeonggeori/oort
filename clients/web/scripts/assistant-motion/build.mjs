#!/usr/bin/env node
// =============================================================================
// 비서들의 움직임 그림을 영상에서 떠낸다 (#8092).
//
//   cd clients/web
//   npx vite-node scripts/assistant-motion/build.mjs --from <영상 폴더>              닷츠 · 그록봇 · 피클 · Hermes
//   npx vite-node scripts/assistant-motion/build.mjs --muse <영상 폴더>              뮤즈
//   npx vite-node scripts/assistant-motion/build.mjs --from <폴더> --only dots …     고른 비서만
//
// 필요: ffmpeg · cwebp. 칸의 수와 시간은 코어의 features/agents/assistantMotion.ts 가 정한다.
//
// - 넷은 저장소의 공식 얼굴을 본으로 삼아 Google Flow(Nano Banana 3 · Omni 1.2 Flash)로 만든 영상이다. 처음과 끝이 같은 그림이라 되풀이가
//   이어진다. 여기서는 고르게 칸을 뽑아 자르고 줄이고 바탕을 고르게 할 뿐이다.
// - 뮤즈는 Muse for Mac 앱 묶음의 Contents/Resources/Hatch{Idle,Working,Making,Wave}.mp4 를 자르고 줄이기만 한다. 색 · 배경 · 모양은 그대로다.
// - 원본 영상은 저장소에 넣지 않는다(출처와 sha256: legal/THIRD_PARTY_NOTICES.md 「Agent face marks」).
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

/** 자르는 자리(너비:높이:왼쪽:위)와 쓰는 칸 [첫 칸, 끝 칸). 앞뒤에 멈춰 있는 칸은 던다. */
const CUTS = {
  muse: {
    calling: { file: "HatchIdle.mp4", crop: "512:512:0:0", span: [3, 62] },
    working: { file: "HatchWorking.mp4", crop: "512:512:0:0", span: [6, 86] },
    making: { file: "HatchMaking.mp4", crop: "440:440:40:44", span: [8, 100] },
    done: { file: "HatchWave.mp4", crop: "512:512:0:0", span: [3, 74] },
  },
  dots: {
    calling: { file: "dots-calling.mp4", crop: "690:690:284:30", span: [6, 120] },
    working: { file: "dots-working.mp4", crop: "720:720:280:0", span: [3, 94] },
    making: { file: "dots-making.mp4", crop: "720:720:280:0", span: [8, 116] },
    done: { file: "dots-done.mp4", crop: "690:690:284:30", span: [2, 86] },
  },
  grokbot: {
    calling: { file: "grokbot-calling.mp4", crop: "640:640:320:80", span: [0, 99] },
    working: { file: "grokbot-working.mp4", crop: "720:720:280:0", span: [0, 95] },
    making: { file: "grokbot-making.mp4", crop: "720:720:280:0", span: [8, 119] },
    done: { file: "grokbot-done.mp4", crop: "720:720:280:0", span: [1, 77] },
  },
  pickle: {
    calling: { file: "pickle-calling.mp4", crop: "690:690:290:20", span: [2, 110] },
    working: { file: "pickle-working.mp4", crop: "720:720:280:0", span: [1, 94] },
    making: { file: "pickle-making.mp4", crop: "720:720:280:0", span: [10, 118] },
    done: { file: "pickle-done.mp4", crop: "690:690:296:20", span: [3, 82] },
  },
  hermes: {
    calling: { file: "hermes-calling.mp4", crop: "720:720:280:0", span: [3, 118] },
    working: { file: "hermes-working.mp4", crop: "720:720:280:0", span: [3, 95] },
    making: { file: "hermes-making.mp4", crop: "720:720:280:0", span: [5, 111] },
    done: { file: "hermes-done.mp4", crop: "720:720:280:0", span: [3, 96] },
  },
};

const levels = (low, high) => "colorlevels=" + ["r", "g", "b"].flatMap((c) => [c + "imin=" + low, c + "imax=" + high]).join(":");
/** 바탕을 고르게 한다. Hermes 는 먹과 종이뿐인 그림이라 열두 단계의 회색으로 줄여 잃는 것 없이 담는다(선이 번지지 않고 더 가볍다). */
const TONE = {
  muse: "null",
  dots: levels(0, 0.955),
  pickle: levels(0, 0.955),
  grokbot: levels(0.03, 0.93),
  hermes: "format=gray,format=rgb24," + levels(0.12, 0.86),
};
const AFTER = { hermes: "lutrgb=" + ["r", "g", "b"].map((c) => c + "='round(round(val*11/255)*255/11)'").join(":") };
// -nostrong: 색은 거르지 않는 필터다. 기본 필터는 옆 칸의 색을 여분을 넘어 흰 바탕까지 번지게 한다(피클의 초록 테).
const lossy = (quality) => ["-m", "6", "-sharp_yuv", "-nostrong", "-q", String(quality)];
const PACK = { muse: lossy(68), dots: lossy(66), grokbot: lossy(70), pickle: lossy(56), hermes: ["-lossless", "-z", "9"] };

const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const museFolder = flag("--muse");
const folder = flag("--from");
const only = flag("--only")?.split(",");
const sourceOf = (brand) => (brand === "muse" ? museFolder : folder);
const brands = Object.keys(ASSISTANT_SHEETS).filter((brand) => (only ? only.includes(brand) : sourceOf(brand)));
if (brands.length === 0) throw new Error("--from <영상 폴더> 나 --muse <영상 폴더> 가 있어야 해요");

const work = mkdtempSync(join(tmpdir(), "assistant-motion-"));

/** 구간에서 고르게 뽑은 칸. 되풀이하는 모습은 마지막 칸 다음이 첫 칸이고, 한 번짜리는 마지막 칸이 끝 자세다. */
function picksOf(mood, frames, [from, to]) {
  const step = mood === "done" ? (to - 1 - from) / (frames - 1) : (to - from) / frames;
  if (step < 1) throw new Error(mood + ": 영상의 칸이 모자라요");
  return Array.from({ length: frames }, (_, index) => from + Math.round(index * step));
}

function cut(brand, mood, sheet) {
  const { file, crop, span } = CUTS[brand][mood];
  const png = join(work, brand + "-" + mood + ".png");
  const picks = picksOf(mood, sheet.frames, span);
  const filters = [
    "select='" + picks.map((frame) => "eq(n\\," + frame + ")").join("+") + "'",
    "setpts=N/FR/TB",
    // 남는 칸은 마지막 그림으로 채운다: 옆 칸이 비쳐도 같은 그림이다.
    "tpad=stop_mode=clone:stop=" + ASSISTANT_COLUMNS,
    "crop=" + crop,
    TONE[brand],
    "scale=" + ASSISTANT_CELL + ":" + ASSISTANT_CELL + ":flags=lanczos",
    AFTER[brand],
    "tile=" + ASSISTANT_COLUMNS + "x" + assistantRows(sheet),
  ];
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", join(sourceOf(brand), file), "-vf", filters.filter(Boolean).join(","), "-frames:v", "1", png]);
  return png;
}

function pack(brand, mood, png) {
  const name = brand + "-" + mood + ".webp";
  mkdirSync(WEB, { recursive: true });
  mkdirSync(PHONE, { recursive: true });
  execFileSync("cwebp", ["-quiet", ...PACK[brand], png, "-o", WEB + name]);
  copyFileSync(WEB + name, PHONE + name);
  return statSync(WEB + name).size;
}

try {
  for (const brand of brands) {
    let total = 0;
    for (const [mood, sheet] of Object.entries(ASSISTANT_SHEETS[brand])) {
      const bytes = pack(brand, mood, cut(brand, mood, sheet));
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
