// 움직이는 코메토의 그림 (#8097). 그림은 docs/brand/cometto/render-wait.py 가 떠내고, 칸의 차례와 시간은 코어의 `features/cometto/motion` 이다.
//
// **첫 묶음에서 이 파일을 부르지 않는다.** 부르는 것은 늦게 받는 재생기(`ComettoSprite` · `ComettoLoader`)뿐이고, 그림도 설 때 받는다.
// 기다리는 그림은 한 칸이 312px 이다: 156 자리의 2배. 일하는 그림은 자리의 크기마다 선을 굵게 한 판이 따로 있다(render-work.py): 96칸은 대화의 48과
// 1:1 목록, 192칸은 업무의 96. 새 움직임을 더하면 이 표에 한 줄을 더한다.

import type { ComettoMove } from "@momo/core/features/cometto/motion";
import ball from "@/assets/brand/cometto/motion/ball.webp?no-inline";
import curious from "@/assets/brand/cometto/motion/curious.webp?no-inline";
import roll from "@/assets/brand/cometto/motion/roll.webp?no-inline";
import stand from "@/assets/brand/cometto/motion/stand.webp?no-inline";
import tap from "@/assets/brand/cometto/motion/tap.webp?no-inline";
import curious96 from "@/assets/brand/cometto/motion/work/curious-96.webp?no-inline";
import curious192 from "@/assets/brand/cometto/motion/work/curious-192.webp?no-inline";
import excited96 from "@/assets/brand/cometto/motion/work/excited-96.webp?no-inline";
import excited192 from "@/assets/brand/cometto/motion/work/excited-192.webp?no-inline";
import idle96 from "@/assets/brand/cometto/motion/work/idle-96.webp?no-inline";
import idle192 from "@/assets/brand/cometto/motion/work/idle-192.webp?no-inline";
import roll96 from "@/assets/brand/cometto/motion/work/roll-96.webp?no-inline";
import roll192 from "@/assets/brand/cometto/motion/work/roll-192.webp?no-inline";
import surprised96 from "@/assets/brand/cometto/motion/work/surprised-96.webp?no-inline";
import surprised192 from "@/assets/brand/cometto/motion/work/surprised-192.webp?no-inline";
import tap96 from "@/assets/brand/cometto/motion/work/tap-96.webp?no-inline";
import tap192 from "@/assets/brand/cometto/motion/work/tap-192.webp?no-inline";

export const COMETTO_MOTION_ART: Readonly<Partial<Record<ComettoMove, string>>> = { curious, roll, tap };
/** 별 없이 서 있는 두 칸(뜬 눈 · 감은 눈)과 떼어 낸 별. */
export const COMETTO_STAND_ART = stand;
export const COMETTO_BALL_ART = ball;

/** 일하는 코메토의 그림. 인사는 부르는 자리가 없다. */
export const COMETTO_WORK_ART: Readonly<Record<"line" | "card", Readonly<Partial<Record<ComettoMove, string>>>>> = {
  line: { curious: curious96, excited: excited96, idle: idle96, roll: roll96, surprised: surprised96, tap: tap96 },
  card: { curious: curious192, excited: excited192, idle: idle192, roll: roll192, surprised: surprised192, tap: tap192 },
};
