import {Easing} from 'react-native';

// =============================================================================
// 오르트 로더의 시간표 (#3961 · #8126). 순수 값이다: 컴포넌트가 이 표로
// `Animated` 보간을 만들고, 시험이 같은 표를 직접 읽는다.
//
// 한 주기 1.8초, 0~1 로 본다:
//   0 ~ 14%    위성이 홈에서 궤도로 튀어나온다 (당김 거리 0~1 이 이 구간이다)
//   14 ~ 86%   한 바퀴 돈다 (-45° 에서 315°, 느리게 시작해 빨라졌다 느려진다)
//   86 ~ 94%   홈 안쪽까지 들어간다
//   94 ~ 100%  홈으로 돌아와 자리 잡는다. 90 ~ 100% 에 링이 한 번 숨을 쉰다(1.05배)
//
// 한 시계(`t`)에서 모든 채널을 보간해 반복마다 어긋나지 않고 네이티브 드라이버의
// `Animated.loop(Animated.timing)` 을 그대로 쓴다. 주기를 두 번 이은 [0, 2] 표라
// 당김에서 이어 도는 로더가 14% 지점에서 시작해 `[0.14, 1.14]` 를 이음새 없이 돈다.
// =============================================================================

/** 한 주기(ms). 웹 `--oort-loader-period: 1.8s` 와 같다. */
export const LOADER_PERIOD_MS = 1800;

/** 웹 키프레임 퍼센트와 같은 구간 경계(0~1). */
export const PHASE = {
  /** 위성이 궤도로 다 나오는 때. 당김 거리 0~1 이 이 구간에 대응한다. */
  popEnd: 0.14,
  /** 한 바퀴가 끝나는 때. */
  spinEnd: 0.86,
  /** 홈 안쪽으로 가장 깊이 들어가는 때. */
  dipAt: 0.94,
  /** 링이 숨 쉬기를 시작하는 때·가장 큰 때. */
  ringStart: 0.9,
  ringPeak: 0.95,
} as const;

/** 위성이 홈에 앉는 각도. 링의 홈이 오른쪽 위(-45°)다. */
export const HOME_ANGLE = -45;

/**
 * 마크의 두 광학 보정판. 단위는 정사각 무대(링 중심이 무대 중심)의 격자 칸이다.
 * 웹 `OortMark` 의 small(24 격자 + 둘레, 무대 30)과 display(64 격자 + 둘레, 무대 68).
 */
export const OPTICAL = {
  small: {units: 30, satelliteRadius: 3, home: 9.9, out: 12.2},
  display: {units: 68, satelliteRadius: 6, home: 22.63, out: 28},
} as const;

type LoaderOptical = keyof typeof OPTICAL;

/** 꽂힐 때 홈 안쪽으로 더 들어가는 거리(격자 칸). 두 판이 같다. */
export const DIP_UNITS = 0.9;

/** 32pt 이하는 small, 그보다 크면 display (마크 정본의 규칙). */
export function opticalFor(size: number): LoaderOptical {
  return size <= 32 ? 'small' : 'display';
}

/** 꼬리 점 둘은 34pt(당겨서 새로 받기 크기)부터 선다: 고리 하나와 도는 점 셋(#8126). */
export const TRAIL_MIN_SIZE = 34;

/** 머리 뒤 15°·30°, 머리의 0.72·0.5배, 투명도 0.5·0.26. */
export const TRAILS = [
  {offset: 15, scale: 0.72, opacity: 0.5},
  {offset: 30, scale: 0.5, opacity: 0.26},
] as const;

// ---- 곡선: 웹 tokens.css 의 cubic-bezier 와 같은 값 ---------------------------

export const CURVES = {
  pop: [0.2, 0.8, 0.2, 1],
  spin: [0.45, 0.05, 0.25, 1],
  settleIn: [0.5, 0, 0.2, 1],
  /** CSS `ease-out`. */
  settleOut: [0, 0, 0.58, 1],
  /** CSS `ease`. 링 숨. */
  ring: [0.25, 0.1, 0.25, 1],
  /** CSS `ease-in-out`. 동작 줄이기의 투명도 숨. */
  breathe: [0.42, 0, 0.58, 1],
} as const;

const bezier = (c: readonly [number, number, number, number]) =>
  Easing.bezier(c[0], c[1], c[2], c[3]);

/** 한 구간을 몇 개의 선분으로 굽나. */
const SAMPLES = {pop: 10, spin: 36, settle: 8, ring: 6, breathe: 8} as const;

export type Knot = readonly [input: number, output: number];

/** `[t0, t1]` 에서 `v0 → v1` 을 곡선 `ease` 로, 양 끝 포함 `steps + 1` 개 점. */
function eased(
  ease: (x: number) => number,
  t0: number,
  t1: number,
  v0: number,
  v1: number,
  steps: number,
): Knot[] {
  const out: Knot[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const x = i / steps;
    const at = i === 0 ? t0 : i === steps ? t1 : t0 + (t1 - t0) * x;
    out.push([at, v0 + (v1 - v0) * ease(x)]);
  }
  return out;
}

const hold = (t0: number, t1: number, v: number): Knot[] => [
  [t0, v],
  [t1, v],
];

/** 이웃한 구간이 공유하는 끝점의 중복을 걷고 이어 붙인다(입력은 늘어나기만 한다). */
function join(...parts: Knot[][]): Knot[] {
  const out: Knot[] = [];
  for (const part of parts) {
    for (const knot of part) {
      const last = out[out.length - 1];
      if (last && last[0] === knot[0]) {
        continue;
      }
      out.push(knot);
    }
  }
  return out;
}

/**
 * 한 주기 표를 두 번 이어 [0, 2] 로 만든다. 각도는 두 번째 주기를 360° 올려
 * 이음새에서 거꾸로 감기지 않게 한다(`shift`).
 */
function twice(oneCycle: Knot[], shift = 0): Knot[] {
  const second: Knot[] = oneCycle.map(([t, v]) => [t + 1, v + shift]);
  return join(oneCycle, second);
}

// ---- 채널 표 (한 주기, 0~1) -----------------------------------------------------

/** 위성 중심의 거리(무대 한 변에 대한 비)에 대한 표를 만든다. */
function radialCycle(optical: LoaderOptical): Knot[] {
  const {units, home, out} = OPTICAL[optical];
  const h = home / units;
  const o = out / units;
  const d = (home - DIP_UNITS) / units;
  return join(
    eased(bezier(CURVES.pop), 0, PHASE.popEnd, h, o, SAMPLES.pop),
    hold(PHASE.popEnd, PHASE.spinEnd, o),
    eased(bezier(CURVES.settleIn), PHASE.spinEnd, PHASE.dipAt, o, d, SAMPLES.settle),
    eased(bezier(CURVES.settleOut), PHASE.dipAt, 1, d, h, SAMPLES.settle),
  );
}

/** 위성이 선 각도(도). 시계 방향이 양수. */
function angleCycle(): Knot[] {
  return join(
    hold(0, PHASE.popEnd, HOME_ANGLE),
    eased(
      bezier(CURVES.spin),
      PHASE.popEnd,
      PHASE.spinEnd,
      HOME_ANGLE,
      HOME_ANGLE + 360,
      SAMPLES.spin,
    ),
    hold(PHASE.spinEnd, 1, HOME_ANGLE + 360),
  );
}

/** 링이 꽂히는 순간 한 번 숨을 쉰다(1 → 1.05 → 1). */
function ringCycle(): Knot[] {
  const ease = bezier(CURVES.ring);
  return join(
    hold(0, PHASE.ringStart, 1),
    eased(ease, PHASE.ringStart, PHASE.ringPeak, 1, 1.05, SAMPLES.ring),
    eased(ease, PHASE.ringPeak, 1, 1.05, 1, SAMPLES.ring),
  );
}

/** 꼬리 점의 투명도: 도는 동안만 보이고(24~76%), 나오고 꽂히는 동안은 숨는다. */
function trailCycle(visible: number): Knot[] {
  return [
    [0, 0],
    [0.12, 0],
    [0.24, visible],
    [0.76, visible],
    [0.88, 0],
    [1, 0],
  ];
}

/** 동작 줄이기: 한 주기에 투명도 1 → 0.5 → 1. */
function breatheCycle(): Knot[] {
  const ease = bezier(CURVES.breathe);
  return join(
    eased(ease, 0, 0.5, 1, 0.5, SAMPLES.breathe),
    eased(ease, 0.5, 1, 0.5, 1, SAMPLES.breathe),
  );
}

interface LoaderTables {
  /** 위성 중심 거리 / 무대 한 변. */
  radial: Knot[];
  /** 위성 각도(도). */
  angle: Knot[];
  ring: Knot[];
  /** 꼬리 점 투명도. 최대값 하나당 한 표. */
  trail: (visible: number) => Knot[];
  breathe: Knot[];
}

/** 한 시계 `t ∈ [0, 2]` 에서 읽는 표. 모두 같은 주기 함수의 두 번 이은 것이다. */
export function tablesFor(optical: LoaderOptical): LoaderTables {
  return {
    radial: twice(radialCycle(optical)),
    angle: twice(angleCycle(), 360),
    ring: twice(ringCycle()),
    trail: (visible: number) => twice(trailCycle(visible)),
    breathe: twice(breatheCycle()),
  };
}

// ---- 당김(스크럽)의 자세 (#3992 · #8126) ----------------------------------------

/** 위성이 홈에서 궤도로 다 나오는 당김 진행도(앞 8%). */
export const SCRUB_POP_END = 0.08;

/** 동작 줄이기에서 당김의 투명도가 출발하는 값. 1 에서 끝나고 그 사이는 당김에 선형이다. */
export const SCRUB_FILL_MIN = 0.2;

/** 한 번 당기는 동안 위성이 도는 각도(도). 한 바퀴. */
export const SCRUB_TURN = 360;

interface ScrubTables {
  /** 위성 중심 거리 / 무대 한 변. 입력은 당김 진행도 0~1. */
  radial: Knot[];
  /** 위성 각도(도). 입력은 당김 진행도 0~1. */
  angle: Knot[];
  /** 동작 줄이기: 로더의 투명도. 입력은 당김 진행도 0~1. */
  fill: Knot[];
}

export function scrubTablesFor(optical: LoaderOptical): ScrubTables {
  const {units, home, out} = OPTICAL[optical];
  return {
    radial: join(
      eased(bezier(CURVES.pop), 0, SCRUB_POP_END, home / units, out / units, SAMPLES.pop),
      hold(SCRUB_POP_END, 1, out / units),
    ),
    angle: [
      [0, HOME_ANGLE],
      [1, HOME_ANGLE + SCRUB_TURN],
    ],
    fill: [
      [0, SCRUB_FILL_MIN],
      [1, 1],
    ],
  };
}

/** 당김 진행도 `p`(0~1, 밖은 끝으로 접힌다)의 자세. 단위는 `poseAt` 과 같다. */
export function scrubPoseAt(optical: LoaderOptical, p: number) {
  const tables = scrubTablesFor(optical);
  return {
    radial: readKnots(tables.radial, p),
    angle: readKnots(tables.angle, p),
    fillOpacity: readKnots(tables.fill, p),
  };
}

// ---- 표 읽기 (시험과 정적 자세가 쓴다) ------------------------------------------

/** 표를 선분으로 읽는다. `Animated.interpolate` 의 한 입력 범위 읽기와 같다. */
export function readKnots(knots: readonly Knot[], t: number): number {
  const x = Math.min(Math.max(t, knots[0]![0]), knots[knots.length - 1]![0]);
  for (let i = 1; i < knots.length; i += 1) {
    const [t1, v1] = knots[i]!;
    if (x <= t1) {
      const [t0, v0] = knots[i - 1]!;
      return t1 === t0 ? v1 : v0 + ((v1 - v0) * (x - t0)) / (t1 - t0);
    }
  }
  return knots[knots.length - 1]![1];
}

/** 시각 `t`(0~2)의 자세. 단위: 거리는 무대 한 변의 비, 각도는 도(두 번째 주기는 360 더 간다). */
export function poseAt(optical: LoaderOptical, t: number) {
  const tables = tablesFor(optical);
  return {
    radial: readKnots(tables.radial, t),
    angle: readKnots(tables.angle, t),
    ringScale: readKnots(tables.ring, t),
    breatheOpacity: readKnots(tables.breathe, t),
  };
}
