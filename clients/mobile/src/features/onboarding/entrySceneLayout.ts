import {BUTTON, space, TOUCH_TARGET} from '../../design/tokens';
import {PHONE_OB} from './OnboardingControls';

// =============================================================================
// 폰 첫 화면 장면의 자리 (#8126, owner 확정 시안 「하늘 가득」 2026-12-25). 화면의 크기를 받아 하늘 · 글자 · 코메토의 자리를 돌려주는 셈만 있다.
//
// 시안은 402 × 874pt 한 장이다. 다른 크기에서는 셋이 「땅」 하나에 맞춘다: 바닥에 붙은 단추 묶음보다 140 위, 큰 oort 글자가 선 자리다.
//
//   하늘    그림 속의 땅을 이 땅에 맞추고, 화면의 네 변을 모두 덮을 만큼만 키운다. 그래서 어느 크기에서나 고리가 글자와 코메토 뒤에 선다.
//           크게 키우면(아이패드) 고리와 노을이 언어와 링크 뒤까지 오므로, 밤하늘은 그만큼 위아래를 시안처럼 어둡게 닫는다. 키우지 않아도
//           화면의 키가 작으면(확대해 쓰는 작은 폰 · 아이패드의 작은 창) 고리가 언어 뒤에 오므로, 그때는 위를 닫는다.
//   글자    화면의 폭을 따라 커지되, 코메토의 머리끝이 언어 단추에 닿기 전에 멈춘다. 코메토는 글자에 앉아 함께 커지고 작아진다.
//   안내    카드가 단추와 글자 사이의 틈보다 크면 글자와 코메토가 그만큼 올라서고, 자리가 모자라면 함께 작아진다. 하늘은 움직이지 않는다.
// =============================================================================

/** 시안의 화면(pt)과 그 안의 땅(바닥에서). */
const MOCK = {width: 402, height: 874, ground: 272} as const;
/** 처음 그릴 때의 단추 묶음 높이: 단추 44 · 사이 10 · 링크 44 · 바닥 34. 잰 값이 오면 그것을 쓴다. */
export const ENTRY_ACTIONS = BUTTON.height + PHONE_OB.bottomGap + TOUCH_TARGET + PHONE_OB.bottom;
/** 단추 묶음에서 땅까지. */
const RISE = MOCK.ground - ENTRY_ACTIONS;
/** 하늘을 이만큼 넘게 키우면 위아래를 닫기 시작하고, 이만큼에서 다 닫는다. 폰은 모두 앞의 값 아래다(440 × 956이 1.14배). */
const GROWN = {from: 1.15, full: 1.65} as const;
/** 언어 단추의 아래 끝이 하늘의 이 칸까지 내려오면 위를 닫기 시작하고, 고리의 위 끝에서 다 닫는다. 375 × 667은 674칸이라 닫지 않는다. */
const SUNK = {from: 680, full: 720} as const;
/** 큰 글자: 폭(pt)과 윤곽의 상자(칸, 웹 `OortWord` 와 같다). 상자의 위에서 124칸이 땅이다. */
const WORD = {width: 338, cells: 378, height: 134, ground: 124} as const;
/** 앉은 코메토: 키(pt) · 글자 왼쪽에서(칸) · 앉는 글자 윗줄(땅에서 칸) · 그 아래로 늘어뜨리는 몫. */
const COMETTO = {height: 230, left: 16, seat: 96, hang: 0.122} as const;
/** 땅에서 코메토의 머리끝까지, 그리고 둥근 글자가 땅 아래로 내려선 만큼. */
const STAND = (COMETTO.seat * WORD.width) / WORD.cells + (1 - COMETTO.hang) * COMETTO.height;
const DIP = ((WORD.height - WORD.ground) * WORD.width) / WORD.cells;
/** 머리끝과 언어 단추 사이에 남기는 틈. */
const HEADROOM = 8;
/** 안내 카드의 위아래에 남기는 틈. 아래 것은 `OnboardingPhoneScreen` 이 그림 위의 내용 끝에 두는 여백이다. */
const NOTICE_GAP = space.lg;
/** 오른쪽 위의 언어 단추가 선 폭. 여기 걸리는 큰 별은 그리지 않는다. */
const LANGUAGE = 132;
/** 가장 크게는 코메토 그림이 2배 화면에서 제 화소를 넘지 않는 만큼. 가장 작은 것보다 자리가 좁으면 그리지 않는다. */
const SCALE = {least: 0.4, most: 1.86} as const;

// ---- 그림의 칸 -----------------------------------------------------------------
// 하늘의 값은 구운 그림과 같은 식에서 왔다(`docs/brand/entry-sky/render.mjs` 의 폰 고리). 고리의 자리가 다르면 위성이 고리에서 벗어난다.

/** 하늘은 이 칸에 그렸다. */
export const ENTRY_SKY = {width: 1000, height: 2174} as const;
/** 구운 고리: 가운데 · 반지름 · 눕힌 정도 · 기운 각(라디안). */
export const ENTRY_RING = {x: 560, y: 1076, r: 840, squash: 0.3, tilt: -0.3} as const;
/** 위성은 두 띠 사이의 빈틈을 돈다: 고리에서의 자리(비율) · 처음 각(라디안) · 반지름 · 둘레의 빛과 그림이 반지름의 몇 배인지 · 앞에서 커지는 몫. */
export const ENTRY_MOON = {q: 0.848, from: -1.22, r: 17, glow: 3.4, art: 1.5, near: 0.16} as const;
/** 밤에 반짝이는 큰 별: 자리 · 크기 · 색(`ENTRY_SCENE.starTints` 의 차례). 코메토와 글자를 피한 자리다. */
export const ENTRY_STARS: readonly (readonly [x: number, y: number, size: number, tint: 0 | 1 | 2])[] = [
  [120, 330, 1.2, 0], [330, 210, 0.9, 1], [560, 300, 1.4, 0], [790, 420, 1, 2], [900, 640, 1.2, 0], [210, 560, 1, 2], [70, 760, 1.1, 1],
  [470, 520, 0.9, 1], [690, 640, 1.3, 0], [860, 860, 0.9, 2], [380, 700, 1.1, 0], [940, 360, 0.8, 1], [250, 420, 0.8, 0], [610, 460, 0.8, 2],
];
/** 별 그림의 절반은 별 크기의 21칸이다. 별마다 밝아지는 때가 이만큼(라디안) 어긋난다. */
export const ENTRY_STAR = {reach: 21, stagger: 2.1} as const;

/** 앉은 코메토 그림의 화소, 앉은 자리(위에서), 눈이 들어가는 얼굴 창(웹 `.entry-cometto-gaze` 와 같은 비율)과 그 안에서 눈이 감기는 높이. */
export const ENTRY_COMETTO = {
  width: 820,
  height: 855,
  seat: 0.866 * 855,
  face: {left: 0.0694 * 820, top: 0.243 * 855, width: 0.3853 * 820, height: 0.3732 * 855},
  lid: 0.625 * 0.3732 * 855,
} as const;

// ---- 자리 ----------------------------------------------------------------------

/** `from` 에서 0, `full` 에서 1. */
const ramp = (at: number, {from, full}: {from: number; full: number}) => Math.min(1, Math.max(0, (at - from) / (full - from)));

export interface EntryFrame {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function entrySceneAt({
  width,
  height,
  top,
  actions,
  notice,
}: {
  width: number;
  height: number;
  /** 언어 단추가 선 막대의 아래 끝. */
  top: number;
  /** 바닥에 붙은 단추 묶음의 높이. */
  actions: number;
  /** 단추 묶음 위에 선 안내 카드의 높이. 없으면 0. */
  notice: number;
}): {
  sky: EntryFrame;
  /** 밤하늘의 위와 아래를 어둡게 닫는 정도(0 ~ 1). */
  shade: {top: number; bottom: number};
  /** 언어 단추에 걸리지 않는 큰 별(`ENTRY_STARS` 의 차례). */
  stars: readonly number[];
  /** 글자와 코메토. 자리가 없으면 `null`. */
  figure: {word: EntryFrame; cometto: EntryFrame} | null;
} {
  const floor = height - actions - RISE;
  const grow = Math.max(width / MOCK.width, (height - floor) / MOCK.ground, floor / (MOCK.height - MOCK.ground));
  const sky = {
    left: (width - MOCK.width * grow) / 2,
    top: floor - (MOCK.height - MOCK.ground) * grow,
    width: MOCK.width * grow,
    height: MOCK.height * grow,
  };
  const speck = sky.width / ENTRY_SKY.width;
  const bottom = ramp(grow, GROWN);
  const shade = {top: Math.max(bottom, ramp((top - sky.top) / speck, SUNK)), bottom};
  const stars = ENTRY_STARS.flatMap(([x, y, size], n) => {
    const reach = ENTRY_STAR.reach * size;
    const crossed = sky.left + (x + reach) * speck > width - LANGUAGE && sky.top + (y - reach) * speck < top;
    return crossed ? [] : [n];
  });

  const card = notice === 0 ? 0 : notice + 2 * NOTICE_GAP;
  const room = height - actions - top - HEADROOM;
  const scale = Math.min(width / MOCK.width, (room - RISE) / STAND, (room - card) / (STAND + DIP), SCALE.most);
  if (scale < SCALE.least) return {sky, shade, stars, figure: null};
  const ground = height - actions - Math.max(RISE, card + DIP * scale);
  const cell = (WORD.width * scale) / WORD.cells;
  const word = {
    left: (width - WORD.width * scale) / 2,
    top: ground - WORD.ground * cell,
    width: WORD.width * scale,
    height: WORD.height * cell,
  };
  const tall = COMETTO.height * scale;
  const cometto = {
    left: word.left + COMETTO.left * cell,
    top: ground - STAND * scale,
    width: (tall * ENTRY_COMETTO.width) / ENTRY_COMETTO.height,
    height: tall,
  };
  return {sky, shade, stars, figure: {word, cometto}};
}
