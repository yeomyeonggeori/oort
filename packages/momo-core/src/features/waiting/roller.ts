import { COMETTO_COLUMNS, COMETTO_LAP_MS, COMETTO_LINES, type ComettoMove } from "../cometto/motion";
import { arch, CURVE, mix, span, trace, type Track } from "./curves";

// =============================================================================
// 별을 굴리는 코메토의 자리 (#8097, 확정 시안 logo-motion B 「굴러와요」의 `Roller` · `Mini`).
//
// 폰(네이티브 드라이버)과 웹(브라우저의 애니메이션)이 같은 선을 읽는다. 여기 있는 것은 0~1 시계 위의 꺾인 선(`Track`)이고, 화면은 그 선을
// 제 재생 장치에 한 번 넘긴다 — 도는 동안 화면을 다시 그리지 않는다. 길이는 모두 **그림 칸 한 변에 견준 비율**이라 156에서도 58에서도 같다.
// =============================================================================

/** 본문 가운데 · 지난 글과 당김의 띠 · 줄 안의 표시. */
export const WAIT_SIZE = { hero: 156, band: 58, mark: 24 } as const;

/** 별(공): 지름과 서는 자리. 굴리는 그림에는 별이 그려져 있고, 이 별은 서 있는 그림 곁에만 선다. */
export const BALL = { size: 0.282, x: 0.061, y: 0.785 } as const;
/** 서 있는 그림의 두 칸: 뜬 눈 · 감은 눈. */
export const STAND = { columns: 2, awake: 0, asleep: 1 } as const;

// ── 바닥의 점선 ────────────────────────────────────────────────────────────

/** 점선이 지나가는 폭 · 가장 진할 때 · 짧은 토막의 길이. 토막의 크기(18×3)와 상자 바닥에서 뜬 만큼(1)은 점 단위 그대로다. */
export const FLOOR = { width: 1.05, ink: 0.8, short: 0.55, dash: 18, thick: 3, lift: 1, off: 0.6 } as const;

/** 굴리는 칸. 6~8은 별을 멈추고 숨을 고르는 칸이라 바닥이 흐르지 않는다. */
const REST_FROM = 6;
const REST_TO = 8;
const starts = COMETTO_LINES.roll.reduce<number[]>((all, { ms }) => [...all, (all[all.length - 1] ?? 0) + ms], [0]);
const LAP = COMETTO_LAP_MS.roll;
const restFrom = starts[REST_FROM] ?? 0;
const restTo = starts[REST_TO + 1] ?? 0;
const ROLLING = LAP - (restTo - restFrom);

/**
 * 끊김 없이 되풀이하는 토막은 굴리기 세 바퀴다. 시안의 빠르기(1초에 0.62 폭)로는 한 바퀴마다 0.676 폭을 가서 이음새에서 점선이 튄다.
 * 세 바퀴에 꼭 두 폭을 가게 맞추면 빠르기는 0.612(1.4% 느리다)이고 이음새가 없다.
 */
export const ROLL_LAPS = 3;
const TURNS = 2;
const PACE = TURNS / (ROLL_LAPS * ROLLING);

/** 이만큼 지났을 때 별이 구른 시간. 굴리는 칸이 서 있는 동안만 는다. */
export function rolledMs(ms: number): number {
  const lap = Math.floor(ms / LAP);
  const at = ms - lap * LAP;
  return lap * ROLLING + Math.min(at, restFrom) + Math.max(0, at - restTo);
}
const whenRolled = (rolled: number) => {
  const lap = Math.floor(rolled / ROLLING);
  const at = rolled - lap * ROLLING;
  return lap * LAP + (at <= restFrom ? at : at + restTo - restFrom);
};

/** 점선 한 토막이 폭의 어디에 있나(0 왼쪽 끝 ~ 1 오른쪽 끝)와 그때의 진하기. */
const inkAt = (place: number) => Math.min(1, place * 5, (1 - place) * 5) * FLOOR.ink;

export interface DashTracks {
  /** 가운데에서 옆으로(칸 한 변에 견준 비율). */
  readonly x: Track;
  readonly ink: Track;
  readonly wide: number;
}

/** 점선 네 토막. 시계 하나가 `ROLL_LAPS` 바퀴다. */
export const FLOOR_TRACKS: readonly DashTracks[] = [0, 1, 2, 3].map((order) => {
  const all = LAP * ROLL_LAPS;
  // 꺾이는 때: 바닥이 멎고 다시 흐르는 때 · 끝에 닿아 다시 들어오는 때 · 진하기가 꺾이는 때.
  const bends = new Set<number>([0, all]);
  for (let lap = 0; lap < ROLL_LAPS; lap += 1) for (const at of [restFrom, restTo, LAP]) bends.add(lap * LAP + at);
  for (let turn = 0; turn <= TURNS; turn += 1) {
    for (const place of [0, 0.2, 0.8]) {
      const rolled = (turn + place - order / 4) / PACE;
      if (rolled >= 0 && rolled <= ROLL_LAPS * ROLLING) bends.add(whenRolled(rolled));
    }
  }
  const points: { at: number; place: number }[] = [];
  for (const ms of [...bends].sort((a, b) => a - b)) {
    const place = rolledMs(ms) * PACE + order / 4;
    const whole = Math.round(place);
    const wraps = Math.abs(place - whole) < 1e-6;
    if (!wraps) points.push({ at: ms / all, place: place - Math.floor(place) });
    else {
      if (ms > 0) points.push({ at: ms / all, place: 1 });
      if (ms < all) points.push({ at: ms / all, place: 0 });
    }
  }
  return {
    x: points.map(({ at, place }) => [at, (place - 0.5) * FLOOR.width] as const),
    ink: points.map(({ at, place }) => [at, inkAt(place)] as const),
    wide: order % 2 === 0 ? 1 : FLOOR.short,
  };
});

// ── 그림의 칸 ──────────────────────────────────────────────────────────────

/** 한 움직임을 `laps` 바퀴 도는 동안 보이는 칸. 시트를 창 뒤에서 미는 만큼(칸 수)이고, 칸 사이에서는 뛴다. */
export function frameTracks(move: ComettoMove, laps = 1): { readonly column: Track; readonly row: Track } {
  const line = COMETTO_LINES[move];
  const all = COMETTO_LAP_MS[move] * laps;
  const column: [number, number][] = [];
  const row: [number, number][] = [];
  let at = 0;
  for (let lap = 0; lap < laps; lap += 1) {
    for (const { frame, ms } of line) {
      const x = 0 - (frame % COMETTO_COLUMNS);
      const y = 0 - Math.floor(frame / COMETTO_COLUMNS);
      column.push([at / all, x], [(at + ms) / all, x]);
      row.push([at / all, y], [(at + ms) / all, y]);
      at += ms;
    }
  }
  return { column, row };
}

// ── 뛰기 ───────────────────────────────────────────────────────────────────

/** 누르면 · 다시 붙으면 폴짝(길이와 높이). 높이는 칸 한 변에 견준 비율이다. */
export const HOP = { ms: 460, press: 0.13, back: 0.1 } as const;
export const HOP_TRACK: Track = trace(16, (at) => arch(CURVE.settle(at)));
/** 놀이를 바꿀 때 한 번 뛴다. 꼭대기에서 그림이 바뀐다. */
export const SEAM = { ms: 300, rise: 0.08 } as const;
/** 새로고침이 서는 순간의 작은 들림. */
export const PING = { ms: 260, rise: 0.05 } as const;
export const ARCH_TRACK: Track = trace(12, arch);

// ── 물러나기 ───────────────────────────────────────────────────────────────

/** 준비된 뒤 0.3초: 별이 먼저 굴러 나가고 코메토가 옅어진다. 시계는 `WAIT_LEAVE_MS` 다. */
export const LEAVE = {
  ballX: trace(8, (at) => -CURVE.fall(span(at * 300, 0, 500))),
  ballTurn: trace(8, (at) => -220 * CURVE.fall(span(at * 300, 0, 500))),
  ballInk: [[0, 1], [1 / 3, 1], [1, 0]],
  floor: [[0, 1], [0.4, 0], [1, 0]],
  body: [[0, 1], [140 / 300, 1], [1, 0]],
} as const satisfies Record<string, Track>;

/** 켤 때만: 하단 줄의 코메토 단추로 뛰어든다. 앱은 그동안 이미 눌린다. */
export const LEAP = { delayMs: 20, ms: 440, scale: 0.27, turn: -8, rise: 92, landMs: 300 } as const;
/**
 * 뛰어드는 길. 단추까지의 거리는 뛰는 순간에야 정해지므로 옆과 아래는 그 거리에 견준 비율(0 ~ 1)이고, 먼저 솟는 만큼(`up`)만 pt 다:
 * 옆 = 거리 × `across`, 아래 = 거리 × `down` - `up`.
 */
export const LEAP_TRACKS = {
  across: trace(12, CURVE.settle),
  down: trace(24, CURVE.fall),
  up: trace(24, (at) => (at >= 1 ? 0 : Math.sin(Math.PI * Math.min(1, at * 1.02)) * LEAP.rise * (1 - at * 0.3))),
  scale: trace(16, (at) => mix(1, LEAP.scale, CURVE.inOut(at))),
  turn: trace(12, (at) => LEAP.turn * arch(at)),
} as const;
/** 내려앉은 단추가 한 번 부풀었다 돌아온다. */
export const LAND_TRACK: Track = trace(20, (at) => 1 + 0.26 * arch(span(at * 300, 0, 160)) - 0.07 * arch(span(at * 300, 160, 300)));

// ── 당기기 ─────────────────────────────────────────────────────────────────

/** 당긴 만큼(0 ~ 1, 1이 새로고침이 서는 자리)에 따라 별이 굴러와 코메토 앞에 선다. */
export const PULL = {
  /** 여기부터 별을 짚은 그림(굴리기의 한 칸)이다. */
  held: 0.96,
  heldFrame: 9,
  bodyX: trace(16, (at) => mix(0.5, 0, CURVE.soft(span(at, 0, 0.5)))),
  ballX: trace(24, (at) => -(1 - CURVE.settle(at)) * 1.7),
  ballTurn: trace(24, (at) => (-(1 - CURVE.settle(at)) * 1.7 * 360) / (Math.PI * BALL.size)),
  ballInk: [[0, 0], [0.02, 0], [0.12, 1], [0.96, 1], [0.96, 0], [1, 0]],
} as const;

// ── 줄 안의 작은 얼굴 ──────────────────────────────────────────────────────

/** 한 색 얼굴이 좌우로 구르듯 기운다. 방울은 반 박자 늦는다. 시계는 한 번 오가는 `ms` 다. */
export const SWAY = {
  ms: 1_250,
  tilt: 13,
  /** 도는 자리(24칸 격자). */
  pivot: { x: 11.4, y: 21.4 },
  turn: trace(24, (at) => 13 * Math.sin(2 * Math.PI * at)),
  /** 방울이 뒤처지는 만큼(24칸 격자의 칸). */
  lag: trace(24, (at) => -0.5 * Math.sin(2 * Math.PI * at - 0.9)),
  /** 얼굴 한 변에 견준 비율. */
  lift: trace(24, (at) => -Math.abs(Math.cos(2 * Math.PI * at)) * 0.05),
} as const;
/** 진행 중인 것이 없으면 눈을 감는다. */
export const SWAY_SHUT = 0.14;

// ── 움직임 줄이기 ──────────────────────────────────────────────────────────

/** 멈춘 첫 칸이 옅어졌다 돌아오는 숨. */
export const SIGH = { ms: 1_800, track: trace(16, (at) => 0.75 + 0.25 * Math.cos(2 * Math.PI * at)) } as const;
