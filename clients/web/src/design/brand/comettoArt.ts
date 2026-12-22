// =============================================================================
// 코메토 그림이 들어오는 하나뿐인 문 (#8179). 규격: docs/brand/cometto/faces/expressions.md
//
// 그림은 docs/brand/cometto/render-web.py 가 층 그림에서 떠낸다. 손으로 고치지 않는다.
// 한 자리에 어느 그림이 서는지는 실제 한 변(px)이 정한다(`comettoCut`):
//
//   얼굴        24까지, 그리고 칸(둥근 사각 · 원) 안의 63까지
//   가슴 위     칸 없이 혼자 서는 25 ~ 63 (알갱이 없음), 64 ~ 119 (알갱이 있음)
//   온몸        120부터
//
// 화면은 이 파일을 바로 부르지 않는다:
//   멈춘 그림    `ComettoPicture`(칸의 크기를 받는다) · `ComettoMark`(작은 로고 자리)
//   움직이는 것  `ComettoFace`(features/onboarding/guide) — 상태가 있는 자리
//
// `?no-inline`: 4KB 아래 그림을 글자로 바꿔 첫 묶음에 싣지 않게 한다.
// =============================================================================

import type { ComettoExpression } from "@momo/core/features/onboarding/guide";
import bustDark from "@/assets/brand/cometto/bust-dark.webp?no-inline";
import bustLight from "@/assets/brand/cometto/bust-light.webp?no-inline";
import bustPlainDark from "@/assets/brand/cometto/bust-plain-dark.webp?no-inline";
import bustPlainLight from "@/assets/brand/cometto/bust-plain-light.webp?no-inline";
import dust1 from "@/assets/brand/cometto/dust-1.webp?no-inline";
import dust2 from "@/assets/brand/cometto/dust-2.webp?no-inline";
import dust3 from "@/assets/brand/cometto/dust-3.webp?no-inline";
import dust4 from "@/assets/brand/cometto/dust-4.webp?no-inline";
import dust5 from "@/assets/brand/cometto/dust-5.webp?no-inline";
import dust6 from "@/assets/brand/cometto/dust-6.webp?no-inline";
import dustStill from "@/assets/brand/cometto/dust-still.webp?no-inline";
import eyesFlustered from "@/assets/brand/cometto/eyes-flustered.webp?no-inline";
import eyesHappy from "@/assets/brand/cometto/eyes-happy.webp?no-inline";
import eyesIdle from "@/assets/brand/cometto/eyes-idle.webp?no-inline";
import eyesSleepy from "@/assets/brand/cometto/eyes-sleepy.webp?no-inline";
import eyesThinking from "@/assets/brand/cometto/eyes-thinking.webp?no-inline";
import eyesWorking from "@/assets/brand/cometto/eyes-working.webp?no-inline";
import faceDark from "@/assets/brand/cometto/face-dark.webp?no-inline";
import faceLight from "@/assets/brand/cometto/face-light.webp?no-inline";
import fullDark from "@/assets/brand/cometto/full-dark.webp?no-inline";
import fullLight from "@/assets/brand/cometto/full-light.webp?no-inline";
import glow1 from "@/assets/brand/cometto/glow-1.webp?no-inline";
import glow2 from "@/assets/brand/cometto/glow-2.webp?no-inline";
import glow3 from "@/assets/brand/cometto/glow-3.webp?no-inline";
import glow4 from "@/assets/brand/cometto/glow-4.webp?no-inline";
import portraitDark from "@/assets/brand/cometto/portrait-dark.webp?no-inline";
import portraitLight from "@/assets/brand/cometto/portrait-light.webp?no-inline";

export type ComettoCut = "face" | "bust-plain" | "bust" | "full";
export type ComettoScheme = "light" | "dark";

/** 움직이는 코메토의 바탕. 눈이 없는 그림이라 눈 층을 얹는다. */
export const COMETTO_BASE: Readonly<Record<ComettoScheme, Readonly<Record<Exclude<ComettoCut, "face">, string>>>> = {
  light: { "bust-plain": bustPlainLight, bust: bustLight, full: fullLight },
  dark: { "bust-plain": bustPlainDark, bust: bustDark, full: fullDark },
};

/** 칸 안을 채우는 멈춘 그림. 대기 눈까지 그려진 한 장이다. */
export const COMETTO_STILL: Readonly<Record<ComettoScheme, Readonly<Record<"face" | "bust", string>>>> = {
  light: { face: faceLight, bust: portraitLight },
  dark: { face: faceDark, bust: portraitDark },
};

/** 표정은 눈 층 하나다. 몸은 바뀌지 않는다. */
export const COMETTO_EYES: Readonly<Record<ComettoExpression, string>> = {
  idle: eyesIdle,
  thinking: eyesThinking,
  happy: eyesHappy,
  flustered: eyesFlustered,
  working: eyesWorking,
  sleepy: eyesSleepy,
};

/** 온몸에서만 도는 층: 꼬리 빛 넷 · 흐르는 알갱이 여섯. 멈췄을 때는 `COMETTO_DUST_STILL` 한 장이다. */
export const COMETTO_GLOW: readonly string[] = [glow1, glow2, glow3, glow4];
export const COMETTO_DUST: readonly string[] = [dust1, dust2, dust3, dust4, dust5, dust6];
export const COMETTO_DUST_STILL = dustStill;

/** 이 크기(px)에 서는 그림. `framed`는 얼굴이 칸을 꽉 채우는 자리(아바타 · 로고)다. */
export function comettoCut(px: number, framed: boolean): ComettoCut {
  if (px <= 24) return "face";
  if (px < 64) return framed ? "face" : "bust-plain";
  return px < 120 ? "bust" : "full";
}
