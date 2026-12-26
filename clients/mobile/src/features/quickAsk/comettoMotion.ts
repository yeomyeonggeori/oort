import type {ImageSourcePropType} from 'react-native';

// =============================================================================
// 코메토의 움직이는 그림 (#8126, 확정 시안 ask-cometto).
//
// 움직임 하나가 그림 한 장이다. 384px 칸이 가로 넷씩 서 있고 왼쪽 위부터 읽는다. 장마다 서 있는 시간은 그림과 함께 나온 값 그대로다.
// 파일은 `design/brand/cometto-motion/` — 일곱 장 1.4MB. 층이 열려 있는 동안 보이는 한 장만 풀린다(`ComettoSprite`).
// =============================================================================

export type ComettoMove = 'idle' | 'curious' | 'greeting' | 'excited' | 'surprised' | 'tap' | 'roll';

interface Sheet {
  readonly source: ImageSourcePropType;
  readonly ms: readonly number[];
  /** 되풀이하는 토막: 첫 장 · 끝 장 · 몇 번. */
  readonly again?: readonly [from: number, to: number, times: number];
  /** 움직이지 않을 때 서는 한 장. */
  readonly still: number;
}

export const COMETTO_COLUMNS = 4;

export const COMETTO_SHEETS: Readonly<Record<ComettoMove, Sheet>> = {
  idle: {
    source: require('../../design/brand/cometto-motion/idle.webp') as ImageSourcePropType,
    ms: [260, 150, 130, 150, 260, 150, 130, 150],
    still: 0,
  },
  curious: {
    source: require('../../design/brand/cometto-motion/curious.webp') as ImageSourcePropType,
    ms: [160, 80, 100, 130, 420, 160, 200, 160, 380, 100, 110, 220],
    still: 4,
  },
  greeting: {
    source: require('../../design/brand/cometto-motion/greeting.webp') as ImageSourcePropType,
    ms: [140, 100, 80, 110, 320, 90, 130, 130, 90, 90, 110, 110, 220],
    again: [6, 7, 3],
    still: 7,
  },
  excited: {
    source: require('../../design/brand/cometto-motion/excited.webp') as ImageSourcePropType,
    ms: [120, 80, 90, 90, 120, 90, 90, 120, 90, 90, 100, 200],
    again: [3, 8, 2],
    still: 4,
  },
  surprised: {
    source: require('../../design/brand/cometto-motion/surprised.webp') as ImageSourcePropType,
    ms: [160, 70, 60, 90, 110, 560, 140, 80, 120, 120, 130, 220],
    still: 5,
  },
  tap: {
    source: require('../../design/brand/cometto-motion/tap.webp') as ImageSourcePropType,
    ms: [110, 80, 100, 90, 110, 80, 100, 110, 120, 100, 140, 100],
    still: 6,
  },
  roll: {
    source: require('../../design/brand/cometto-motion/roll.webp') as ImageSourcePropType,
    ms: [140, 120, 110, 110, 140, 110, 130, 190, 110, 120, 120, 120],
    still: 3,
  },
};

/** 쉬는(붙은 AI가 없거나 일시정지) 코메토: 눈을 감은 한 장. */
export const COMETTO_ASLEEP_FRAME = 5;

/** 일하는 동안 톡톡 세 번 ↔ 굴리기 두 번. */
export const COMETTO_CHORE = {tap: 3, roll: 2} as const;
export type ComettoChore = keyof typeof COMETTO_CHORE;

/** 그림은 칸 안에서 사방 10%를 비우고 선다 — 굴리는 별과 폴짝 뛴 머리가 잘리지 않게. */
export const COMETTO_PAD = 0.1;
/** 굴리기는 서 있는 그림이라 얼굴과 발이 비켜 나와 있다. 앉은 그림의 자리에 맞춘다(재서 넣은 값). */
export const COMETTO_ROLL_AT = {x: -0.1, y: -0.035} as const;

export interface ComettoFrame {
  readonly frame: number;
  readonly ms: number;
}

/** 되풀이하는 토막까지 펼친 차례. */
function unfold({ms, again}: Sheet): readonly ComettoFrame[] {
  const line: ComettoFrame[] = [];
  ms.forEach((each, frame) => {
    line.push({frame, ms: each});
    if (again === undefined || frame !== again[1]) return;
    for (let time = 1; time < again[2]; time += 1) {
      for (let back = again[0]; back <= again[1]; back += 1) line.push({frame: back, ms: ms[back] ?? 0});
    }
  });
  return line;
}

export const COMETTO_LINES = Object.fromEntries(
  Object.entries(COMETTO_SHEETS).map(([move, sheet]) => [move, unfold(sheet)]),
) as Readonly<Record<ComettoMove, readonly ComettoFrame[]>>;
