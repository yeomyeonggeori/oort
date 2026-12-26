import {COMETTO_SHEET, type ComettoMove, type ComettoSheet} from '@momo/core/features/cometto/motion';
import type {ImageSourcePropType} from 'react-native';

export {
  COMETTO_COLUMNS,
  COMETTO_LINES,
  COMETTO_PAD,
  COMETTO_ROLL_AT,
  type ComettoMove,
} from '@momo/core/features/cometto/motion';

// =============================================================================
// 폰이 쓰는 코메토의 움직이는 그림 (#8126 · #8097). 칸의 차례와 시간은 코어의 표(`features/cometto/motion`)이고, 여기는 그 표에 그림을 잇는다.
//
// - 움직임 일곱 장(384px 칸, 1.4MB): 「시키기」 층 · 하단 줄의 고개 · 본문 가운데의 기다림이 함께 쓴다.
// - 서 있는 두 칸(뜬 눈 · 감은 눈)과 떼어 낸 별: 굴리는 그림에서 떠낸 것이다. 기다리는 코메토가 멈추거나 물러날 때 쓴다.
// - `band` 는 지난 글과 당김의 띠(58)를 위한 작은 판(174px 칸)이다: 작은 자리에 큰 그림을 풀면 끌어당기는 도중에 한 장이 떨어진다.
// 뒤의 둘은 `docs/brand/cometto/render-wait.py` 가 떠낸다. 보이는 한 장만 푼다(`ComettoSprite` · `ComettoLoader`).
// =============================================================================

type Sheet = ComettoSheet & {readonly source: ImageSourcePropType};

const picture = (source: unknown) => source as ImageSourcePropType;

export const COMETTO_SHEETS: Readonly<Record<ComettoMove, Sheet>> = {
  idle: {...COMETTO_SHEET.idle, source: picture(require('./cometto-motion/idle.webp'))},
  curious: {...COMETTO_SHEET.curious, source: picture(require('./cometto-motion/curious.webp'))},
  greeting: {...COMETTO_SHEET.greeting, source: picture(require('./cometto-motion/greeting.webp'))},
  excited: {...COMETTO_SHEET.excited, source: picture(require('./cometto-motion/excited.webp'))},
  surprised: {...COMETTO_SHEET.surprised, source: picture(require('./cometto-motion/surprised.webp'))},
  tap: {...COMETTO_SHEET.tap, source: picture(require('./cometto-motion/tap.webp'))},
  roll: {...COMETTO_SHEET.roll, source: picture(require('./cometto-motion/roll.webp'))},
};

/** 기다리는 코메토의 그림: 별을 굴리는 장 · 서 있는 두 칸 · 별. */
export const COMETTO_WAIT_ART = {
  hero: {
    roll: COMETTO_SHEETS.roll.source,
    stand: picture(require('./cometto-motion/stand.webp')),
    ball: picture(require('./cometto-motion/ball.webp')),
  },
  band: {
    roll: picture(require('./cometto-motion/roll-band.webp')),
    stand: picture(require('./cometto-motion/stand-band.webp')),
    ball: picture(require('./cometto-motion/ball-band.webp')),
  },
} as const;

/**
 * 일하는 자리(대화 48 · 홈 62)의 작은 판. 144px 칸이고 선이 굵다(`docs/brand/cometto/render-work.py`): 큰 그림을 48에 줄이면 바깥선이 사라진다. 업무의 96은
 * 위의 큰 그림을 쓴다.
 */
export const COMETTO_SMALL_ART: Readonly<Partial<Record<ComettoMove, ImageSourcePropType>>> = {
  tap: picture(require('./cometto-motion/small/tap.webp')),
  roll: picture(require('./cometto-motion/small/roll.webp')),
  idle: picture(require('./cometto-motion/small/idle.webp')),
  curious: picture(require('./cometto-motion/small/curious.webp')),
  excited: picture(require('./cometto-motion/small/excited.webp')),
  surprised: picture(require('./cometto-motion/small/surprised.webp')),
};

/** 쉬는(붙은 AI가 없거나 일시정지) 코메토: 눈을 감은 한 장. */
export const COMETTO_ASLEEP_FRAME = 5;

/** 일하는 동안 톡톡 세 번 ↔ 굴리기 두 번. */
export const COMETTO_CHORE = {tap: 3, roll: 2} as const;
export type ComettoChore = keyof typeof COMETTO_CHORE;
