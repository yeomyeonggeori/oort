// 기다리는 코메토가 쓰는 곡선 (#8097). 확정 시안의 값 그대로이고, 0에서 1로 가는 순수 함수다.

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** `cubic-bezier(x1, y1, x2, y2)`. */
export function bezier(x1: number, y1: number, x2: number, y2: number): (x: number) => number {
  const at = (a: number, b: number, t: number) => ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
  const slope = (a: number, b: number, t: number) => 3 * (1 - 3 * b + 3 * a) * t * t + 2 * (3 * b - 6 * a) * t + 3 * a;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let turn = 0; turn < 8; turn += 1) {
      const steep = slope(x1, x2, t);
      if (Math.abs(steep) < 1e-5) break;
      t = clamp(t - (at(x1, x2, t) - x) / steep);
    }
    return at(y1, y2, t);
  };
}

export const CURVE = {
  soft: bezier(0.23, 1, 0.32, 1),
  inOut: bezier(0.65, 0, 0.35, 1),
  fall: bezier(0.5, 0, 0.9, 0.5),
  settle: bezier(0, 0, 0.58, 1),
} as const;

/** `from` 에서 `to` 사이를 지나는 동안 0에서 1. */
export const span = (at: number, from: number, to: number): number => clamp((at - from) / (to - from));
export const mix = (from: number, to: number, at: number): number => from + (to - from) * at;
/** 0에서 1로 솟았다가 0으로. */
export const arch = (at: number): number => (at <= 0 || at >= 1 ? 0 : Math.sin(Math.PI * at));

/** 0~1 시계 위의 꺾인 선. 같은 자리에 점이 둘이면 그 자리에서 뛴다. */
export type Track = readonly (readonly [at: number, value: number])[];

/** 곡선을 `steps` 토막의 꺾인 선으로. (`+ 0` 은 `-0` 을 없앤다.) */
export const trace = (steps: number, value: (at: number) => number): Track =>
  Array.from({ length: steps + 1 }, (_, step) => [step / steps, value(step / steps) + 0] as const);
