// =============================================================================
// 선택한 항목 강조(`data-prominent-active`, AP-2b #4193 · #6602) — 띠 위 채움 · 글자 짝 유도.
//
// 띠가 없는 자리에서는 평소 선택 줄이 `--surface`이고 켬은 `--primary` · `--on-primary`라
// 어느 테마 · 모드에서도 켬/끔 대비와 바탕 대비가 4.5:1을 넘는다.
//
// 띠 위 사이드바(`.sidebar-drawer` · 넓은 창 `.settings-nav`)에서는 끔 채움이 `--surface`,
// 뒤 바탕이 `--band`다. 예전처럼 무조건 `--on-band` / `--band`를 쓰면 어두운 띠 + 밝게
// 모드(노을띠 밝게 · 어두운 띠 내 테마 밝게)에서 `--on-band`가 `--surface`와 같거나 거의
// 같아 켬과 끔이 구별되지 않는다.
//
// 이 모듈은 이미 있는 대비 산수(`color.ts`)만으로 아래 세 불변을 모두 채우는 첫 후보를 고른다:
//   1. 켬 채움 vs 끔 채움(`surface`) >= 3:1
//   2. 켬 채움 vs 뒤 바탕(`band`) >= 3:1
//   3. 켬 글자 · 아이콘 vs 켬 채움 >= 4.5:1
//
// 후보 순서:
//   1) 띠의 반대색(`on-band` / `band`) — 이미 뚜렷한 조합(노을띠 다크 등)의 모습을 보존한다.
//   2) 강조색(`signal` / `on-signal`) — 어두운 띠 · 밝게(노을띠 밝게 등)에서 바로 선다.
//   3) 짙은 잉크(`primary` / `on-primary`) — 강조색이 끔 채움 등과 겹친 예외 테마에서 선다.
//   4) 명도 보정(OKLCH `L` 훑기, `signal` → `primary` 순) — 위 셋이 모두 안 서는 극단적 조합의 안전망.
// =============================================================================

import { contrast, fromOklch, normalizeHex, toOklch } from "./color";
import { NON_TEXT_MIN_CONTRAST, TEXT_MIN_CONTRAST, type ThemeModeTokens } from "./themes";

export interface ProminentFill {
  readonly bg: string;
  readonly fg: string;
}

export interface BandProminentSource {
  readonly band: Readonly<Record<"band" | "on-band", string>>;
  readonly color: Readonly<
    Pick<ThemeModeTokens["color"], "surface" | "ink" | "primary" | "on-primary" | "signal" | "on-signal">
  >;
}

/** 띠 위 선택한 항목 강조가 루트에 싣는 CSS 변수 둘. */
export const BAND_PROMINENT_VARS = ["--band-prominent", "--on-band-prominent"] as const;

const L_MIN = 0.2;
const L_MAX = 0.97;
const L_STEP = 0.0025;

function lightnessOrder(from: number): number[] {
  const out: number[] = [];
  for (let L = L_MIN; L <= L_MAX + 1e-9; L += L_STEP) out.push(Math.round(L * 1e4) / 1e4);
  return out.sort((a, b) => Math.abs(a - from) - Math.abs(b - from) || a - b);
}

/**
 * 띠 위 선택한 항목 강조의 `(채움, 글자)` 짝을 푼다.
 * 새 색 값을 손으로 적지 않고 테마의 기존 토큰과 `color.ts` 대비 계산만 사용한다.
 */
export function resolveBandProminent(source: BandProminentSource): ProminentFill {
  const offBg = normalizeHex(source.color.surface);
  const backdrop = normalizeHex(source.band.band);
  const onBand = normalizeHex(source.band["on-band"]);
  const signal = normalizeHex(source.color.signal);
  const onSignal = normalizeHex(source.color["on-signal"]);
  const primary = normalizeHex(source.color.primary);
  const onPrimary = normalizeHex(source.color["on-primary"]);
  const ink = normalizeHex(source.color.ink);

  const textPool = [onBand, backdrop, onPrimary, ink];
  const pickText = (bg: string, preferred?: string): string => {
    if (preferred && contrast(preferred, bg) >= TEXT_MIN_CONTRAST) return preferred;
    return textPool.reduce((best, candidate) =>
      contrast(candidate, bg) > contrast(best, bg) ? candidate : best
    );
  };

  const holds = (bg: string, fg: string): boolean =>
    contrast(bg, offBg) >= NON_TEXT_MIN_CONTRAST &&
    contrast(bg, backdrop) >= NON_TEXT_MIN_CONTRAST &&
    contrast(fg, bg) >= TEXT_MIN_CONTRAST;

  const directCandidates: readonly (readonly [string, string])[] = [
    [onBand, backdrop],
    [signal, onSignal],
    [primary, onPrimary],
  ];

  for (const [bg, preferredFg] of directCandidates) {
    const fg = pickText(bg, preferredFg);
    if (holds(bg, fg)) return { bg, fg };
  }

  for (const seed of [signal, primary]) {
    const { L, C, h } = toOklch(seed);
    for (const candidateL of lightnessOrder(L)) {
      const bg = fromOklch({ L: candidateL, C, h });
      const fg = pickText(bg);
      if (holds(bg, fg)) return { bg, fg };
    }
  }

  return { bg: onBand, fg: pickText(onBand, backdrop) };
}
