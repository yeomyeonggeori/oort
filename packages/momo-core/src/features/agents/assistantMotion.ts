import type { VerifiedAgentBrandBadge } from "../hostedAgents/brand";
import type { AgentBrand } from "../workspace/avatar";
import type { Track } from "../waiting/curves";

// =============================================================================
// 비서들의 움직임: 칸의 수와 시간 (#8092). 폰 · 웹 · 데스크탑이 같은 표를 읽는다.
//
// 비서 하나의 모습 하나가 그림 한 장이다. 칸이 가로 여덟씩 서 있고 왼쪽 위부터 읽는다. 한 칸은 144px(48 자리의 3배)이다.
// 그림은 `clients/web/scripts/assistant-motion/build.mjs` 가 이 표를 읽어 떠내고, 웹과 폰의 폴더에 같은 파일을 둔다.
// 첫 칸은 「동작 줄이기」에서 멈춰 서는 그림이다.
// =============================================================================

/** 부르는 중 · 일하는 중 · 정리하는 중 · 답함(한 번). */
export type AssistantMood = "calling" | "working" | "making" | "done";
/** 움직임이 있는 비서. */
export type AssistantBrand = VerifiedAgentBrandBadge;

export interface AssistantSheet {
  readonly frames: number;
  /** 1초에 넘기는 칸. */
  readonly fps: number;
  /** 마지막 칸이 더 서 있는 시간(ms). */
  readonly rest?: number;
}

export const ASSISTANT_COLUMNS = 8;
export const ASSISTANT_CELL = 144;
/** 칸의 사방에 두는 여분(px). 줄여 그릴 때 옆 칸이 비치지 않게 화면은 이만큼 안쪽만 보인다. */
export const ASSISTANT_GUTTER = 2;
/** 보이는 상자 한 변에 견준 칸의 한 변과, 칸이 상자 밖으로 나가는 만큼. */
export const ASSISTANT_CELL_RATIO = ASSISTANT_CELL / (ASSISTANT_CELL - 2 * ASSISTANT_GUTTER);
export const ASSISTANT_OVERHANG = (ASSISTANT_CELL_RATIO - 1) / 2;
/** 마지막 모습의 그림을 기다려 주는 때(ms). 넘으면 그 모습 없이 끝났다고 알린다. */
export const ASSISTANT_LATE_MS = 800;

/** 입체로 된 셋. 영상의 앞뒤에 멈춰 있는 칸을 덜고 고르게 뽑았다. 넘기는 빠르기는 원본 영상과 비슷하다. */
const SCULPTED: Readonly<Record<AssistantMood, AssistantSheet>> = {
  calling: { frames: 60, fps: 16, rest: 400 },
  working: { frames: 60, fps: 16 },
  making: { frames: 64, fps: 16, rest: 200 },
  done: { frames: 54, fps: 16, rest: 200 },
};

export const ASSISTANT_SHEETS: Readonly<Record<AssistantBrand, Readonly<Record<AssistantMood, AssistantSheet>>>> = {
  // 공식 영상에서 멈춰 있는 앞뒤를 덜고, 쉬는 만큼은 마지막 칸이 서 있는다.
  muse: {
    calling: { frames: 59, fps: 24, rest: 900 },
    working: { frames: 80, fps: 24, rest: 200 },
    making: { frames: 92, fps: 24, rest: 300 },
    done: { frames: 71, fps: 24, rest: 200 },
  },
  dots: SCULPTED,
  grokbot: SCULPTED,
  pickle: SCULPTED,
  // 손으로 그린 만화의 결이라 칸을 성기게 넘긴다(두 칸 그리기).
  hermes: {
    calling: { frames: 56, fps: 12, rest: 400 },
    working: { frames: 42, fps: 12 },
    making: { frames: 48, fps: 12, rest: 200 },
    done: { frames: 46, fps: 12, rest: 200 },
  },
};

export const isAssistantBrand = (brand: AgentBrand | null): brand is AssistantBrand => brand !== null && brand in ASSISTANT_SHEETS;

export const assistantRows = ({ frames }: AssistantSheet): number => Math.ceil(frames / ASSISTANT_COLUMNS);
/** 한 바퀴의 길이(ms). */
export const assistantLapMs = ({ frames, fps, rest = 0 }: AssistantSheet): number => (frames * 1000) / fps + rest;

/** 한 바퀴(0~1) 동안 그림을 미는 두 선. 칸마다 서 있다가 뛴다: 값은 민 칸 수(음수)이고, 같은 때의 두 점이 뛰는 자리다. */
export function assistantTracks(sheet: AssistantSheet): { readonly column: Track; readonly row: Track } {
  const each = 1000 / sheet.fps / assistantLapMs(sheet);
  const column: [number, number][] = [];
  const row: [number, number][] = [];
  for (let frame = 0; frame < sheet.frames; frame += 1) {
    const from = frame * each;
    const to = frame + 1 === sheet.frames ? 1 : (frame + 1) * each;
    const at = [0 - (frame % ASSISTANT_COLUMNS), 0 - Math.floor(frame / ASSISTANT_COLUMNS)] as const;
    column.push([from, at[0]], [to, at[0]]);
    row.push([from, at[1]], [to, at[1]]);
  }
  return { column, row };
}
