// 생성물 — clients/web/scripts/objets.mjs 가 docs/brand/objets/ 에서 만든다. 손으로 고치지 않는다(#6727).
// 원본을 고친 뒤 「cd clients/web && node scripts/objets.mjs」 를 돌린다. 어긋나면 objetArt.source.test.ts 가 빨갛다.

import type { ObjetName, ObjetSize } from "@momo/core/design/objets";

/** 그림 안의 색 역할. 자리가 앱 색 토큰(--objet-ink · --objet-paper · --objet-accent)으로 칠한다. */
export type ObjetRole = "ink" | "paper" | "accent";

/** 도형 하나. fill · stroke 가 없으면 뿌리(채움 없음 · 잉크 선)를 물려받는다. */
export interface ObjetPart {
  readonly tag: "path" | "rect" | "circle" | "ellipse" | "g";
  readonly attrs: Readonly<Record<string, string>>;
  readonly fill?: ObjetRole | "none";
  readonly stroke?: ObjetRole | "none";
  readonly children?: readonly ObjetPart[];
}

/** 크기 단마다 선 굵기(64 격자 단위). 목록의 크기 표 그대로다. */
export const OBJET_STROKE: Readonly<Record<ObjetSize, number>> = {
  large: 2,
  medium: 2.2,
  small: 2.8,
};

/** 이름 → 도형 목록(원본 SVG 의 차례 그대로). */
export const OBJET_PARTS: Readonly<Record<ObjetName, readonly ObjetPart[]>> = {
  orbit: [
    {
      tag: "g",
      attrs: { transform: "rotate(-20 32 32)" },
      children: [
        { tag: "ellipse", attrs: { cx: "32", cy: "32", rx: "25", ry: "9" } },
      ],
    },
    { tag: "circle", attrs: { cx: "32", cy: "32", r: "11" }, fill: "paper" },
    { tag: "path", attrs: { d: "M24.5 28.5c3-1.6 7.5-2.2 11.5-1.4" } },
    {
      tag: "g",
      attrs: { transform: "rotate(-20 32 32)" },
      children: [
        { tag: "path", attrs: { d: "M7 32A25 9 0 0 0 57 32" } },
        { tag: "circle", attrs: { cx: "12.8", cy: "37.8", r: "3.6" }, fill: "accent", stroke: "none" },
      ],
    },
    { tag: "circle", attrs: { cx: "52", cy: "12", r: "1.2" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "11", cy: "15", r: "1" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "55", cy: "47", r: "1" }, fill: "ink", stroke: "none" },
  ],
  comet: [
    { tag: "path", attrs: { d: "M38 13.5C26 19.5 15.5 33 9.5 55C29 47.5 43 39 51.5 26.5Z" }, fill: "paper" },
    { tag: "path", attrs: { d: "M35 29C28 34 23 40 19.5 46" } },
    { tag: "circle", attrs: { cx: "45", cy: "20", r: "8.5" }, fill: "accent", stroke: "none" },
    { tag: "circle", attrs: { cx: "14", cy: "14", r: "1.2" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "24", cy: "9", r: "1" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "54", cy: "44", r: "1" }, fill: "ink", stroke: "none" },
  ],
  flag: [
    { tag: "path", attrs: { d: "M9 55A26 26 0 0 1 55 55Z" }, fill: "paper" },
    { tag: "path", attrs: { d: "M30 13H49L44.5 20L49 27H30Z" }, fill: "accent", stroke: "none" },
    { tag: "path", attrs: { d: "M30 42.5V10" } },
    { tag: "path", attrs: { d: "M41 50.5a2.6 2.6 0 0 1 5.2 0" } },
    { tag: "circle", attrs: { cx: "13", cy: "22", r: "1.2" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "54", cy: "36", r: "1" }, fill: "ink", stroke: "none" },
  ],
  "speech-bubble": [
    { tag: "path", attrs: { d: "M15 11H49A7 7 0 0 1 56 18V36A7 7 0 0 1 49 43H29L18.5 53V43H15A7 7 0 0 1 8 36V18A7 7 0 0 1 15 11Z" }, fill: "paper" },
    { tag: "path", attrs: { d: "M18 23H40" } },
    { tag: "path", attrs: { d: "M18 31H32" } },
    { tag: "circle", attrs: { cx: "45", cy: "30", r: "3.6" }, fill: "accent", stroke: "none" },
  ],
  envelope: [
    { tag: "rect", attrs: { x: "8", y: "16", width: "48", height: "34", rx: "6" }, fill: "paper" },
    { tag: "path", attrs: { d: "M10 20L29 35.2a4.8 4.8 0 0 0 6 0L54 20" } },
    { tag: "path", attrs: { d: "M10 46L23 34" } },
    { tag: "path", attrs: { d: "M54 46L41 34" } },
    { tag: "circle", attrs: { cx: "47", cy: "17", r: "6.6" }, fill: "paper", stroke: "none" },
    { tag: "circle", attrs: { cx: "47", cy: "17", r: "4.6" }, fill: "accent", stroke: "none" },
  ],
  key: [
    { tag: "path", attrs: { d: "M29.5 31.5L52 54" } },
    { tag: "path", attrs: { d: "M44 46L39.5 50.5" } },
    { tag: "path", attrs: { d: "M49.5 51.5L45.5 55.5" } },
    { tag: "circle", attrs: { cx: "22", cy: "24", r: "11.5" }, fill: "paper" },
    { tag: "circle", attrs: { cx: "20", cy: "22", r: "3.8" }, fill: "accent", stroke: "none" },
  ],
  puzzle: [
    { tag: "path", attrs: { d: "M10 24H21a5.6 5.6 0 1 1 10 0H42V34a5.6 5.6 0 1 1 0 10V54H10Z" }, fill: "paper" },
    { tag: "rect", attrs: { x: "44.5", y: "8.5", width: "11", height: "11", rx: "3", transform: "rotate(14 50 14)" }, fill: "accent", stroke: "none" },
  ],
  hand: [
    { tag: "path", attrs: { d: "M23 38V17a3.5 3.5 0 0 1 7 0V12.5a3.5 3.5 0 0 1 7 0V15a3.5 3.5 0 0 1 7 0V21a3.25 3.25 0 0 1 6.5 0V39C50.5 49 44.5 56 35.5 56C28.5 56 24.5 52.5 20.5 47L13.2 37.2a3.6 3.6 0 0 1 5.7-4.4L23 38Z" }, fill: "paper" },
    { tag: "path", attrs: { d: "M30 17V30" } },
    { tag: "path", attrs: { d: "M37 15V30" } },
    { tag: "path", attrs: { d: "M44 21V30" } },
    { tag: "circle", attrs: { cx: "36.5", cy: "43", r: "4.2" }, fill: "accent", stroke: "none" },
  ],
  bell: [
    { tag: "path", attrs: { d: "M32 9C22.5 9 18 16.5 18 26V35L12.5 44.5H51.5L46 35V26C46 16.5 41.5 9 32 9Z" }, fill: "paper" },
    { tag: "path", attrs: { d: "M26.5 49.5a5.6 5.6 0 0 0 11 0" } },
    { tag: "path", attrs: { d: "M32 5.5V9" } },
    { tag: "circle", attrs: { cx: "46.5", cy: "15", r: "6.8" }, fill: "paper", stroke: "none" },
    { tag: "circle", attrs: { cx: "46.5", cy: "15", r: "4.8" }, fill: "accent", stroke: "none" },
  ],
  mic: [
    { tag: "rect", attrs: { x: "23.5", y: "7", width: "17", height: "30", rx: "8.5" }, fill: "paper" },
    { tag: "path", attrs: { d: "M15.5 29.5a16.5 16.5 0 0 0 33 0" } },
    { tag: "path", attrs: { d: "M32 46V55" } },
    { tag: "path", attrs: { d: "M24 55H40" } },
    { tag: "circle", attrs: { cx: "32", cy: "17", r: "3.4" }, fill: "accent", stroke: "none" },
    { tag: "path", attrs: { d: "M28 26H36" } },
  ],
  screen: [
    { tag: "rect", attrs: { x: "7", y: "10", width: "50", height: "35", rx: "6" }, fill: "paper" },
    { tag: "path", attrs: { d: "M32 45V53" } },
    { tag: "path", attrs: { d: "M21 54H43" } },
    { tag: "rect", attrs: { x: "14", y: "17.5", width: "17", height: "12", rx: "3" }, fill: "accent", stroke: "none" },
    { tag: "path", attrs: { d: "M37 20H50" } },
    { tag: "path", attrs: { d: "M37 27H46" } },
    { tag: "path", attrs: { d: "M14 37H34" } },
  ],
  phone: [
    { tag: "rect", attrs: { x: "19", y: "5", width: "26", height: "54", rx: "7" }, fill: "paper" },
    { tag: "path", attrs: { d: "M29 11H35" } },
    { tag: "rect", attrs: { x: "24.5", y: "20", width: "15", height: "10", rx: "3.5" }, fill: "accent", stroke: "none" },
    { tag: "path", attrs: { d: "M24.5 37H39.5" } },
    { tag: "path", attrs: { d: "M24.5 44H33" } },
  ],
  laptop: [
    { tag: "rect", attrs: { x: "12", y: "11", width: "40", height: "29", rx: "5" }, fill: "paper" },
    { tag: "path", attrs: { d: "M9.5 44H54.5L59 51.2A1.9 1.9 0 0 1 57.4 54H6.6A1.9 1.9 0 0 1 5 51.2Z" }, fill: "paper" },
    { tag: "path", attrs: { d: "M27 49H37" } },
    { tag: "circle", attrs: { cx: "32", cy: "25.5", r: "4.6" }, fill: "accent", stroke: "none" },
  ],
  "terminal-window": [
    { tag: "rect", attrs: { x: "7", y: "10", width: "50", height: "43", rx: "7" }, fill: "paper" },
    { tag: "path", attrs: { d: "M7 21.5H57" } },
    { tag: "circle", attrs: { cx: "14.5", cy: "15.8", r: "1.5" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "20", cy: "15.8", r: "1.5" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "25.5", cy: "15.8", r: "1.5" }, fill: "ink", stroke: "none" },
    { tag: "path", attrs: { d: "M16 30L23 36L16 42" } },
    { tag: "rect", attrs: { x: "28", y: "39.8", width: "12", height: "4", rx: "2" }, fill: "accent", stroke: "none" },
  ],
  palette: [
    { tag: "path", attrs: { d: "M32 8C18.5 8 8 18 8 31C8 43.5 17.5 54 29.5 54C33.5 54 36 51.5 36 48.2C36 46 35 44.8 35 42.5C35 39.5 37.5 37.5 41 37.5H46C52.5 37.5 56 33 56 27.5C56 16.5 45.5 8 32 8Z" }, fill: "paper" },
    { tag: "circle", attrs: { cx: "19.5", cy: "27", r: "3.4" } },
    { tag: "circle", attrs: { cx: "28", cy: "17.5", r: "3.4" } },
    { tag: "circle", attrs: { cx: "20.5", cy: "39.5", r: "3.4" } },
    { tag: "circle", attrs: { cx: "41", cy: "19.5", r: "4.8" }, fill: "accent", stroke: "none" },
  ],
  plug: [
    { tag: "path", attrs: { d: "M3 32H9" } },
    { tag: "rect", attrs: { x: "9", y: "22.5", width: "15", height: "19", rx: "5" }, fill: "paper" },
    { tag: "path", attrs: { d: "M24 27.5H30" } },
    { tag: "path", attrs: { d: "M24 36.5H30" } },
    { tag: "path", attrs: { d: "M61 32H55" } },
    { tag: "rect", attrs: { x: "42", y: "21", width: "13", height: "22", rx: "5" }, fill: "paper" },
    { tag: "path", attrs: { d: "M46.5 27.5V27.6" } },
    { tag: "path", attrs: { d: "M46.5 36.4V36.5" } },
    { tag: "circle", attrs: { cx: "36", cy: "32", r: "3.4" }, fill: "accent", stroke: "none" },
  ],
  box: [
    { tag: "path", attrs: { d: "M32 9L53 19.5V43L32 55L11 43V19.5Z" }, fill: "paper", stroke: "none" },
    { tag: "path", attrs: { d: "M38.5 12.250L46.5 16.250L25.5 27.250L17.5 23.250Z" }, fill: "accent", stroke: "none" },
    { tag: "path", attrs: { d: "M32 9L53 19.5V43L32 55L11 43V19.5Z" } },
    { tag: "path", attrs: { d: "M11 19.5L32 30.5L53 19.5" } },
    { tag: "path", attrs: { d: "M32 30.5V55" } },
  ],
  telescope: [
    { tag: "path", attrs: { d: "M29 36L19 57" } },
    { tag: "path", attrs: { d: "M31 36L41 57" } },
    {
      tag: "g",
      attrs: { transform: "rotate(-28 30 30)" },
      children: [
        { tag: "rect", attrs: { x: "6", y: "26.5", width: "8", height: "7", rx: "2" }, fill: "paper" },
        { tag: "rect", attrs: { x: "13", y: "23.5", width: "30", height: "13", rx: "3.5" }, fill: "paper" },
        { tag: "rect", attrs: { x: "41", y: "20", width: "11", height: "20", rx: "3.5" }, fill: "paper" },
      ],
    },
    { tag: "circle", attrs: { cx: "54", cy: "9", r: "3.6" }, fill: "accent", stroke: "none" },
    { tag: "circle", attrs: { cx: "41", cy: "7", r: "1" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "57", cy: "22", r: "1" }, fill: "ink", stroke: "none" },
  ],
  satellite: [
    {
      tag: "g",
      attrs: { transform: "rotate(-38 32 34)" },
      children: [
        { tag: "path", attrs: { d: "M21 34H25" } },
        { tag: "path", attrs: { d: "M39 34H43" } },
        { tag: "rect", attrs: { x: "6", y: "28", width: "15", height: "12", rx: "2.5" }, fill: "paper" },
        { tag: "path", attrs: { d: "M13.5 28V40" } },
        { tag: "rect", attrs: { x: "43", y: "28", width: "15", height: "12", rx: "2.5" }, fill: "paper" },
        { tag: "path", attrs: { d: "M50.5 28V40" } },
        { tag: "rect", attrs: { x: "25", y: "26", width: "14", height: "16", rx: "4" }, fill: "paper" },
        { tag: "path", attrs: { d: "M32 26V20" } },
      ],
    },
    { tag: "circle", attrs: { cx: "22.5", cy: "14", r: "3.6" }, fill: "accent", stroke: "none" },
    { tag: "path", attrs: { d: "M14.5 14a8 8 0 0 1 8-8" } },
    { tag: "circle", attrs: { cx: "52", cy: "50", r: "1" }, fill: "ink", stroke: "none" },
    { tag: "circle", attrs: { cx: "10", cy: "48", r: "1" }, fill: "ink", stroke: "none" },
  ],
  lock: [
    { tag: "path", attrs: { d: "M22 28V20.5a10 10 0 0 1 20 0V28" } },
    { tag: "rect", attrs: { x: "13", y: "28", width: "38", height: "27", rx: "7" }, fill: "paper" },
    { tag: "circle", attrs: { cx: "32", cy: "39", r: "3.8" }, fill: "accent", stroke: "none" },
    { tag: "path", attrs: { d: "M32 43V47.5" } },
  ],
};
