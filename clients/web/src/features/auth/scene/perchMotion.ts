// =============================================================================
// 걸터앉은 코메토가 쉬는 동안의 움직임 (#8097, owner 2026-12-23). 순수 모듈: DOM · WebGL을 모르고 시각과 난수만 받는다.
//
// 승인된 앉은 그림 한 장(820 × 855)을 그물로 덮고 부위마다 다르게 휘게 한다. 새 그림이 없으므로 쉬는 자세는 늘 그
// 그림 그대로다. 부위마다 박자가 다르고 서로 약수가 아니며 눈 · 깜박임 · 발은 난수라, 되풀이되는 고리가 없다.
//   눈    한곳을 보다가 짧게 옮긴다(머무름 1.4 ~ 4.2초, 옮김 약 0.1초). 크게 옮길 때는 가끔 함께 깜박인다
//   머리  눈보다 늦게 조금 따라간다. 모자 끝 방울은 머리보다 더 늦다
//   꼬리  뿌리에서 끝으로 늦게 가는 물결. 끝이 크고, 글자에 놓인 바닥 아래로는 내려가지 않는다
//   발    무릎 아래만 번갈아 몇 번 구르고 몇 초 쉰다
//   숨    몸통과 머리만. 앉은 자리 · 손 · 다리는 그대로다
// =============================================================================

export const PERCH_W = 820;
export const PERCH_H = 855;
/** 휘어 나간 꼬리와 발이 잘리지 않게 그림 바깥에 두는 여백(그림 칸). */
export const PERCH_PAD = 60;

const STEP = 14;
/** 앉은 자리(글자의 윗줄). 꼬리의 놓인 부분은 이 아래로 내려가지 않는다. */
const SEAT_Y = 742;
const NECK: Point = [250, 560];
const HAT: Point = [462, 78];
const KNEE_Y = 724;
/** 두 정강이 사이 틈의 가운데(세로 → 가로). 그림에서 잰 값이고, 틈은 아래로 갈수록 왼쪽으로 기운다. */
const LEG_GAP: readonly Point[] = [[KNEE_Y, 206], [752, 202.5], [768, 193], [796, 184.5], [PERCH_H, 175]];
const LEG_CENTER = [138, 246] as const;
const LEG_END_X = 312;
/** 꼬리의 가운데 선: 뿌리 → 끝. */
const SPINE: readonly Point[] = [[452, 640], [520, 668], [590, 677], [655, 681], [712, 690], [757, 715], [775, 757], [770, 806]];
const SPINE_NODES = 25;

export type Point = readonly [x: number, y: number];
export type Random = () => number;

const smooth = (value: number, from: number, to: number) => {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
/** 두 정강이를 가르는 자리. */
const legSplit = (y: number) => {
  let i = 0;
  while (i < LEG_GAP.length - 2 && LEG_GAP[i + 1][0] < y) i += 1;
  const [[y0, x0], [y1, x1]] = [LEG_GAP[i], LEG_GAP[i + 1]];
  return lerp(x0, x1, Math.min(1, Math.max(0, (y - y0) / (y1 - y0))));
};
const between = (random: Random, min: number, max: number) => min + random() * (max - min);
/** 끝이 긴 쪽으로 드문 간격. 고르게 뽑으면 박자처럼 들린다. */
const skewed = (random: Random, min: number, max: number) => min + (max - min) * random() ** 1.7;

// ---- 꼬리의 가운데 선 --------------------------------------------------------

interface Spine {
  /** 마디 사이의 방향각과 길이(쉬는 자세). */
  readonly angle: readonly number[];
  readonly length: readonly number[];
  readonly nodes: readonly Point[];
}

function buildSpine(): Spine {
  const at = [0];
  for (let i = 1; i < SPINE.length; i += 1) at.push(at[i - 1] + Math.hypot(SPINE[i][0] - SPINE[i - 1][0], SPINE[i][1] - SPINE[i - 1][1]));
  const total = at[at.length - 1];
  const nodes: Point[] = [];
  for (let n = 0; n < SPINE_NODES; n += 1) {
    const s = (total * n) / (SPINE_NODES - 1);
    let i = 0;
    while (i < SPINE.length - 2 && at[i + 1] < s) i += 1;
    const t = (s - at[i]) / (at[i + 1] - at[i]);
    const p = (k: number) => SPINE[Math.min(SPINE.length - 1, Math.max(0, k))];
    const curve = (a: 0 | 1) => {
      const [p0, p1, p2, p3] = [p(i - 1)[a], p(i)[a], p(i + 1)[a], p(i + 2)[a]];
      return 0.5 * (2 * p1 + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (3 * p1 - p0 - 3 * p2 + p3) * t * t * t);
    };
    nodes.push([curve(0), curve(1)]);
  }
  const angle: number[] = [];
  const length: number[] = [];
  for (let n = 0; n < nodes.length - 1; n += 1) {
    const [dx, dy] = [nodes[n + 1][0] - nodes[n][0], nodes[n + 1][1] - nodes[n][1]];
    angle.push(Math.atan2(dy, dx));
    length.push(Math.hypot(dx, dy));
  }
  return { angle, length, nodes };
}

const REST = buildSpine();

// ---- 그물 --------------------------------------------------------------------

/** 꼭짓점 하나에 필요한 수: x · y · 머리 · 모자 끝 · 몸통 · 꼬리 무게 · 꼬리 마디 · 마디에서 떨어진 두 값 · 정강이(왼 · 오른). */
const FIELDS = 11;

export interface PerchMesh {
  readonly count: number;
  readonly rest: Float32Array;
  readonly uv: Float32Array;
  readonly index: Uint16Array;
}

function describe(x: number, y: number, side: number, out: Float32Array, o: number) {
  const tail = smooth(x, 440, 486) * smooth(y, 500, 556);
  let node = 0;
  let along = 0;
  let across = 0;
  let best = Infinity;
  for (let n = 0; n < SPINE_NODES - 1; n += 1) {
    const [ax, ay] = REST.nodes[n];
    const [cos, sin, len] = [Math.cos(REST.angle[n]), Math.sin(REST.angle[n]), REST.length[n]];
    const s = (x - ax) * cos + (y - ay) * sin;
    const clamped = Math.min(n === SPINE_NODES - 2 ? Infinity : len, Math.max(n === 0 ? -Infinity : 0, s));
    const d = Math.hypot(x - ax - clamped * cos, y - ay - clamped * sin);
    if (d < best) {
      best = d;
      node = n + Math.min(1, Math.max(0, clamped / len));
      along = 0;
      across = 0;
    }
  }
  const i = Math.min(SPINE_NODES - 2, Math.floor(node));
  const f = node - i;
  const [cx, cy, a] = [lerp(REST.nodes[i][0], REST.nodes[i + 1][0], f), lerp(REST.nodes[i][1], REST.nodes[i + 1][1], f), blendAngle(REST.angle, node)];
  along = (x - cx) * Math.cos(a) + (y - cy) * Math.sin(a);
  across = -(x - cx) * Math.sin(a) + (y - cy) * Math.cos(a);
  const shank = smooth(y, KNEE_Y, KNEE_Y + 40) * (1 - smooth(x, LEG_END_X - 14, LEG_END_X));
  out.set(
    [
      x,
      y,
      1 - smooth(y, 512, 596),
      smooth(x, 430, 520) * (1 - smooth(y, 84, 150)),
      smooth(SEAT_Y - y, 0, SEAT_Y - 575) * (1 - tail),
      tail,
      node,
      along,
      across,
      side < 0 ? shank : 0,
      side > 0 ? shank : 0,
    ],
    o
  );
}

/** 마디 가운데에서 재는 부드러운 방향각. 마디마다 꺾이면 꼬리의 가장자리가 각져 보인다. */
function blendAngle(angle: readonly number[], node: number): number {
  const at = Math.min(angle.length - 1, Math.max(0, node - 0.5));
  const i = Math.min(angle.length - 2, Math.floor(at));
  return lerp(angle[i], angle[i + 1], at - i);
}

/** 그림을 덮는 그물. 두 정강이 사이에서는 갈라져 한쪽 발이 다른 발을 끌지 않는다. */
export function buildPerchMesh(): PerchMesh {
  const rest: number[] = [];
  const uv: number[] = [];
  const index: number[] = [];
  const cell = new Float32Array(FIELDS);
  const put = (left: (y: number) => number, right: (y: number) => number, y0: number, y1: number, side: number) => {
    const nx = Math.max(1, Math.round((right(y0) - left(y0)) / STEP));
    const ny = Math.max(1, Math.round((y1 - y0) / STEP));
    const base = rest.length / FIELDS;
    for (let j = 0; j <= ny; j += 1) {
      for (let i = 0; i <= nx; i += 1) {
        const y = lerp(y0, y1, j / ny);
        const x = lerp(left(y), right(y), i / nx);
        describe(x, y, side, cell, 0);
        rest.push(...cell);
        uv.push(x / PERCH_W, y / PERCH_H);
      }
    }
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const a = base + j * (nx + 1) + i;
        index.push(a, a + 1, a + nx + 1, a + 1, a + nx + 2, a + nx + 1);
      }
    }
  };
  const edge = (x: number) => () => x;
  put(edge(0), edge(PERCH_W), 0, KNEE_Y, 0);
  put(edge(0), legSplit, KNEE_Y, PERCH_H, -1);
  put(legSplit, edge(PERCH_W), KNEE_Y, PERCH_H, 1);
  return { count: rest.length / FIELDS, rest: new Float32Array(rest), uv: new Float32Array(uv), index: new Uint16Array(index) };
}

// ---- 자세 --------------------------------------------------------------------

export interface PerchPose {
  /** 숨 0(내쉼) ~ 1(들이쉼). */
  breath: number;
  /** 머리: 옮김(그림 칸)과 기울기(라디안). */
  head: { x: number; y: number; turn: number };
  /** 모자 끝이 머리보다 더 도는 각. */
  hat: number;
  /** 무릎 아래가 앞으로 나온 정도(왼 · 오른). 음수는 뒤로. */
  shank: readonly [number, number];
  /** 꼬리 마디 사이마다 더 도는 각. 음수가 위쪽이다. */
  tail: readonly number[];
  /** 눈: 얼굴 창의 폭 · 높이에 대한 비율과 감은 정도(0 ~ 1). */
  gaze: { x: number; y: number };
  lid: number;
  /** 눈을 옮기거나 깜박이거나 발을 구르는 짧은 때. 그리는 쪽이 이때만 자주 그린다. */
  quick: boolean;
}

export const REST_POSE: PerchPose = {
  breath: 0,
  head: { x: 0, y: 0, turn: 0 },
  hat: 0,
  shank: [0, 0],
  tail: new Array<number>(SPINE_NODES - 1).fill(0),
  gaze: { x: 0, y: 0 },
  lid: 0,
  quick: false,
};

const BREATH_LIFT = 6.5;

/** 머리에 붙은 것(눈 · 얼굴 창)이 함께 옮겨 가는 값. 몸통이 숨 쉬며 올리는 몫까지 더한다. */
export function headShift(pose: PerchPose, x: number, y: number): Point {
  const [cos, sin] = [Math.cos(pose.head.turn), Math.sin(pose.head.turn)];
  const [rx, ry] = [x - NECK[0], y - NECK[1]];
  return [rx * cos - ry * sin - rx + pose.head.x, rx * sin + ry * cos - ry + pose.head.y - BREATH_LIFT * pose.breath];
}

function tailLine(pose: PerchPose): { nodes: Point[]; angle: number[] } {
  const nodes: Point[] = [REST.nodes[0]];
  const angle = REST.angle.map((rest, n) => rest + (pose.tail[n] ?? 0));
  for (let n = 0; n < angle.length; n += 1) {
    const [x, y] = nodes[n];
    nodes.push([x + Math.cos(angle[n]) * REST.length[n], y + Math.sin(angle[n]) * REST.length[n]]);
  }
  return { nodes, angle };
}

/** 그물을 자세대로 휜다. out에는 꼭짓점마다 x · y가 그림 칸으로 들어간다. */
export function warpPerch(rest: Float32Array, pose: PerchPose, out: Float32Array): void {
  const line = tailLine(pose);
  const hat = [Math.cos(pose.hat), Math.sin(pose.hat)];
  for (let v = 0, o = 0; o < rest.length; v += 2, o += FIELDS) {
    let x = rest[o];
    let y = rest[o + 1];
    const [headW, hatW, body, tail] = [rest[o + 2], rest[o + 3], rest[o + 4], rest[o + 5]];
    const [x0, y0] = [x, y];
    if (tail > 0) {
      const node = rest[o + 6];
      const i = Math.min(SPINE_NODES - 2, Math.floor(node));
      const f = node - i;
      const a = blendAngle(line.angle, node);
      const [cos, sin] = [Math.cos(a), Math.sin(a)];
      const tx = lerp(line.nodes[i][0], line.nodes[i + 1][0], f) + rest[o + 7] * cos - rest[o + 8] * sin;
      const ty = lerp(line.nodes[i][1], line.nodes[i + 1][1], f) + rest[o + 7] * sin + rest[o + 8] * cos;
      x += (tx - x0) * tail;
      y += (ty - y0) * tail;
      // 글자에 놓인 부분은 바닥을 뚫지 않는다(끝은 글자 앞으로 늘어져 있어 자유롭다).
      if (x0 < 690 && y0 <= SEAT_Y + 2) y = Math.min(y, SEAT_Y + 2);
    }
    if (body > 0) {
      y -= BREATH_LIFT * pose.breath * body * (1 - headW);
      x += (x0 - 245) * 0.014 * pose.breath * body * (1 - headW) * smooth(y0, 560, 640);
    }
    if (headW > 0) {
      if (hatW > 0) {
        const [rx, ry] = [x0 - HAT[0], y0 - HAT[1]];
        x += (rx * hat[0] - ry * hat[1] - rx) * hatW;
        y += (rx * hat[1] + ry * hat[0] - ry) * hatW;
      }
      const [dx, dy] = headShift(pose, x0, y0);
      x += dx * headW;
      y += dy * headW;
    }
    for (let leg = 0; leg < 2; leg += 1) {
      const w = rest[o + 9 + leg];
      if (w === 0) continue;
      const kick = pose.shank[leg];
      // 앞으로 나온 정강이는 짧아 보이고 발이 조금 커진다. 뒤로 가면 반대다.
      y += (y0 - KNEE_Y) * -0.24 * kick * w;
      x += ((x0 - LEG_CENTER[leg]) * 0.075 * kick + (leg === 0 ? -5 : 4) * kick) * w;
    }
    out[v] = x;
    out[v + 1] = y;
  }
}

/** 그림 위 한 점이 옮겨 간 값. 꼬리의 반짝임처럼 몸에 붙은 것을 같은 식으로 움직인다. */
export function pointWarp(x: number, y: number): (pose: PerchPose) => Point {
  const rest = new Float32Array(FIELDS);
  describe(x, y, y > KNEE_Y ? (x < legSplit(y) ? -1 : 1) : 0, rest, 0);
  const out = new Float32Array(2);
  return (pose) => {
    warpPerch(rest, pose, out);
    return [out[0] - x, out[1] - y];
  };
}

// ---- 시간 --------------------------------------------------------------------

/** 눈이 머무는 곳: 얼굴 창에 대한 비율과 고를 무게. 입력칸이 오른쪽에 있어 그쪽이 잦다. */
const LOOKS: readonly (readonly [x: number, y: number, weight: number])[] = [
  [0.034, 0.004, 3],
  [0.022, -0.012, 2],
  [0, 0, 3.2],
  [-0.05, 0.01, 1.3],
  [-0.03, -0.045, 1.1],
  [0.012, 0.034, 1.2],
];
const FIELD_LOOK: Point = [0.038, 0.01];
/** 입력한 뒤 이만큼은 칸을 본다. 초점만 있고 손이 멎으면 다시 둘러본다. */
const ATTEND_S = 1.8;

export interface PerchMotion {
  /** dt초 나아간 자세. 눈은 idle일 때만 돌아다니고 깜박인다. */
  step: (dt: number, idle: boolean) => PerchPose;
  /** 사람이 칸에 들어오거나 글자를 쳤다. */
  attend: () => void;
}

export function createPerchMotion(random: Random = Math.random): PerchMotion {
  let time = between(random, 0, 40);
  let attention = 0;

  // 눈
  let from: Point = [0, 0];
  let to: Point = [0, 0];
  let eye: Point = [0, 0];
  let moved = 1;
  let moveFor = 0.1;
  let hold = between(random, 0.9, 1.6);
  // 깜박임
  let lidAt = -1;
  let nextBlink = between(random, 1.6, 3.2);
  let again = false;
  // 머리와 모자 끝: 임계 감쇠보다 조금 무른 용수철
  const head = { x: 0, y: 0, vx: 0, vy: 0 };
  const hat = { a: 0, v: 0 };
  // 숨
  let breathAt = random();
  let breathFor = 4.2;
  // 발
  let tapAt = -1;
  let tapFor = 0;
  let tapRate = 0;
  let nextTap = between(random, 2.2, 3.6);

  const lookAt = (target: Point) => {
    const far = Math.hypot(target[0] - eye[0], target[1] - eye[1]);
    if (far < 0.004) return;
    from = eye;
    to = target;
    moved = 0;
    moveFor = 0.07 + far * 0.75;
    if (far > 0.05 && lidAt < 0 && random() < 0.45) lidAt = 0;
  };

  const pickLook = (): Point => {
    // 셋 가운데 하나는 보던 곳 가까이에서 조금만 옮긴다.
    if (random() < 0.34) return [to[0] + between(random, -0.012, 0.012), to[1] + between(random, -0.01, 0.01)];
    const others = LOOKS.filter(([x, y]) => Math.hypot(x - to[0], y - to[1]) > 0.012);
    let left = random() * others.reduce((sum, look) => sum + look[2], 0);
    const look = others.find((candidate) => (left -= candidate[2]) <= 0) ?? others[0];
    return [look[0] + between(random, -0.006, 0.006), look[1] + between(random, -0.005, 0.005)];
  };

  const eyes = (dt: number, idle: boolean) => {
    if (attention > 0) attention -= dt;
    if (!idle) {
      if (to[0] !== 0 || to[1] !== 0) lookAt([0, 0]);
      hold = 0.8;
    } else if (attention > 0) {
      if (Math.hypot(to[0] - FIELD_LOOK[0], to[1] - FIELD_LOOK[1]) > 0.008) lookAt(FIELD_LOOK);
      hold = between(random, 0.5, 1.2);
    } else {
      hold -= dt;
      if (hold <= 0) {
        lookAt(pickLook());
        hold = skewed(random, 1.4, 4.2);
      }
    }
    if (moved < 1) {
      moved = Math.min(1, moved + dt / moveFor);
      const ease = 1 - (1 - moved) ** 2.6;
      eye = [lerp(from[0], to[0], ease), lerp(from[1], to[1], ease)];
    }
  };

  const lids = (dt: number, idle: boolean): number => {
    if (!idle) {
      lidAt = -1;
      return 0;
    }
    nextBlink -= dt;
    if (lidAt < 0 && nextBlink <= 0) lidAt = 0;
    if (lidAt < 0) return 0;
    lidAt += dt;
    // 감을 때는 빠르고 뜰 때는 느리다.
    const shut = lidAt < 0.07 ? smooth(lidAt, 0, 0.07) : 1 - smooth(lidAt, 0.09, 0.2);
    if (lidAt >= 0.2) {
      lidAt = -1;
      again = !again && random() < 0.16;
      nextBlink = again ? 0.12 : skewed(random, 2.1, 7.4);
    }
    return shut;
  };

  const follow = (dt: number) => {
    // 눈이 간 쪽으로 머리가 늦게, 조금만.
    const steps = Math.max(1, Math.ceil(dt / 0.008));
    const h = dt / steps;
    for (let n = 0; n < steps; n += 1) {
      const [gx, gy] = [to[0] + 0.006 * Math.sin(time * 0.47) + 0.004 * Math.sin(time * 0.83 + 1), to[1]];
      head.vx += (30 * (gx - head.x) - 9.4 * head.vx) * h;
      head.vy += (30 * (gy - head.y) - 9.4 * head.vy) * h;
      head.x += head.vx * h;
      head.y += head.vy * h;
      hat.v += (-46 * hat.a - 4.6 * hat.v - 16 * head.vx) * h;
      hat.a += hat.v * h;
    }
  };

  const breathe = (dt: number): number => {
    breathAt += dt / breathFor;
    if (breathAt >= 1) {
      breathAt -= 1;
      breathFor = between(random, 3.8, 4.7);
    }
    // 들이쉼 40% · 내쉼 50% · 잠깐 멈춤 10%.
    return breathAt < 0.4 ? smooth(breathAt, 0, 0.4) : 1 - smooth(breathAt, 0.4, 0.9);
  };

  const shanks = (dt: number): [number, number] => {
    if (tapAt < 0) {
      nextTap -= dt;
      if (nextTap <= 0) {
        tapAt = 0;
        tapRate = between(random, 1.35, 1.65);
        tapFor = Math.round(between(random, 2.6, 4.4)) / tapRate;
      }
    } else {
      tapAt += dt;
      if (tapAt >= tapFor) {
        tapAt = -1;
        nextTap = skewed(random, 4.2, 9);
      }
    }
    const idle = 0.05 * Math.sin(time * 0.71);
    if (tapAt < 0) return [idle, -idle];
    const strength = smooth(tapAt, 0, 0.35) * (1 - smooth(tapAt, tapFor - 0.5, tapFor));
    const swing = Math.sin(tapAt * tapRate * Math.PI * 2);
    // 앞으로는 크게, 뒤로는 조금.
    const kick = (value: number) => (value > 0 ? value : value * 0.35) * strength;
    return [idle + kick(swing), kick(-swing) - idle];
  };

  const tail = (): number[] => {
    // 크기도 천천히 오르내려 같은 물결이 두 번 오지 않는다.
    const swell = 0.78 + 0.22 * Math.sin(time * 0.37 + 0.6);
    return REST.angle.map((_, n) => {
      const u = (n + 1) / (SPINE_NODES - 1);
      const reach = 0.016 + 0.108 * u ** 1.4;
      const wave = Math.sin(time * 2.18 - u * 2.7) + 0.36 * Math.sin(time * 1.31 - u * 1.9 + 1.3);
      return swell * reach * wave - 0.016 * (1 - u) - 0.005;
    });
  };

  return {
    attend: () => {
      attention = ATTEND_S;
    },
    step: (dt, idle) => {
      time += dt;
      eyes(dt, idle);
      const lid = lids(dt, idle);
      follow(dt);
      return {
        breath: breathe(dt),
        head: { x: head.x * 96, y: head.y * 80, turn: head.x * 0.34 },
        hat: hat.a,
        shank: shanks(dt),
        tail: tail(),
        gaze: { x: eye[0], y: eye[1] },
        lid,
        quick: moved < 1 || lidAt >= 0 || tapAt >= 0,
      };
    },
  };
}
