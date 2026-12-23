// =============================================================================
// 말풍선 꾸미기 — 테마 토큰 색(내 여섯 · 남 옅은 다섯) · 모서리 셋(22 · 18 · 8) · 대비 보정/거절
// (시안 8 C6, ADR-0186 증보 v10 C10-18, ADR-0174).
//
// - 내 말풍선 여섯: ① 테마를 따라감(강조색, 저장 값 없음) ② 에이전트 ③ 정상 ④ 주의 ⑤ 위험
//   ⑥ 직접 고른 색 하나. ②~⑤는 지금 테마·모드의 토큰 색을 그대로 쓰며 새 hex를 정의하지 않는다.
// - 남 말풍선 다섯: ① 테마를 따라감(기본 옅은 면, 저장 값 없음) ② 에이전트 옅은 면 ③ 정상 옅은 면
//   ④ 주의 옅은 면 ⑤ 강조색 옅은 면. 직접 입력은 없다.
// - 저장은 기존 `AppearanceV2.bubble` 칸을 그대로 쓴다(새 저장 칸 0, 배치 `layout` 불변).
// - 글자색은 앱이 고른다. 대비 4.5:1 미만은 OKLCH 명도를 옮겨 맞춘 뒤 알리고, 못 맞추거나
//   남 말풍선과 구별되지 않는 색은 거절한다.
// - 폰 설정 저장 경로는 모서리 셋(22 · 18 · 8)만 받는다.
// - 순수 모듈이다: 플랫폼/UI/문구 문자열 없이 값과 판정만 둔다(문구는 i18n 사전 키).
// =============================================================================

import { normalizeBubble, type BubbleChoice, type SignalChoice } from "./appearance";
import { contrast, fromOklch, normalizeHex, oklabDistance, parseHex, toOklch } from "./color";
import { SIGNAL_PRESET_IDS, resolvePreset, resolveSignal } from "./signal";
import {
  MODES,
  NON_TEXT_MIN_CONTRAST,
  TEXT_MIN_CONTRAST,
  THEME_IDS,
  THEMES,
} from "./themes";

/** 말풍선 글자 대비 하한 — 본문 AA(4.5:1, ADR-0186 v10 C10-18). */
export const BUBBLE_TEXT_MIN_CONTRAST = TEXT_MIN_CONTRAST;

/** 말풍선 안 링크·멘션 대비 하한(3:1, ADR-0186 v10 C10-18). */
export const BUBBLE_LINK_MIN_CONTRAST = NON_TEXT_MIN_CONTRAST;

/** 내 말풍선과 남 말풍선을 구별하기 위한 OKLab 최소 거리(ΔEok). */
export const BUBBLE_OTHER_MIN_DISTANCE = 0.08;

/** 말풍선이 대화 바닥에서 갈려 보이는 최소 대비. */
export const BUBBLE_FLOOR_MIN_CONTRAST = 1.15;

/** 남 말풍선이 대화 바닥에서 갈려 보이는 최소 대비. */
export const BUBBLE_OTHER_FLOOR_MIN_CONTRAST = 1.05;

// ---- 모서리 셋 (시안 8 C6: 22 · 18 · 8) --------------------------------------

export const BUBBLE_CORNER_IDS = ["round", "regular", "square"] as const;
export type BubbleCornerId = (typeof BUBBLE_CORNER_IDS)[number];

export const BUBBLE_CORNER_RADIUS: Readonly<Record<BubbleCornerId, 22 | 18 | 8>> = {
  round: 22,
  regular: 18,
  square: 8,
};

export const BUBBLE_CORNER_RADII = [22, 18, 8] as const;
export type BubbleCornerRadius = (typeof BUBBLE_CORNER_RADII)[number];

export const DEFAULT_BUBBLE_CORNER_ID: BubbleCornerId = "regular";
export const DEFAULT_BUBBLE_RADIUS: BubbleCornerRadius = BUBBLE_CORNER_RADIUS.regular;

export function isBubbleCornerRadius(value: unknown): value is BubbleCornerRadius {
  return value === 22 || value === 18 || value === 8;
}

export function bubbleCornerIdForRadius(radius: number | undefined): BubbleCornerId {
  if (radius === BUBBLE_CORNER_RADIUS.round) return "round";
  if (radius === BUBBLE_CORNER_RADIUS.square) return "square";
  return DEFAULT_BUBBLE_CORNER_ID;
}

export function bubbleRadiusForCorner(id: BubbleCornerId): BubbleCornerRadius {
  return BUBBLE_CORNER_RADIUS[id];
}

// ---- 테마 토큰 칸 (시안 8 C6: 내 ②~⑤ · 남 ②~⑤, hex 리터럴 없음) ------------

/** 내 말풍선 테마 토큰 네 칸(① 테마를 따라감과 ⑥ 직접 고른 색 사이). */
export const BUBBLE_MINE_TOKEN_IDS = ["agent", "ok", "warn", "danger"] as const;
export type BubbleMineTokenId = (typeof BUBBLE_MINE_TOKEN_IDS)[number];
export type BubbleMineTokenColors = Readonly<Record<BubbleMineTokenId, string>>;

/** 남 말풍선 테마 옅은 면 토큰 네 칸(① 테마를 따라감 뒤). */
export const BUBBLE_OTHER_TOKEN_IDS = ["agent", "ok", "warn", "signal"] as const;
export type BubbleOtherTokenId = (typeof BUBBLE_OTHER_TOKEN_IDS)[number];
export type BubbleOtherTokenColors = Readonly<Record<BubbleOtherTokenId, string>>;

const OTHER_TOKEN_ROLE: Readonly<
  Record<BubbleOtherTokenId, "agent-soft" | "ok-soft" | "warn-soft" | "signal-soft">
> = {
  agent: "agent-soft",
  ok: "ok-soft",
  warn: "warn-soft",
  signal: "signal-soft",
};

let mineTokenIndexCache: ReadonlyMap<string, BubbleMineTokenId> | null = null;
let otherTokenIndexCache: ReadonlyMap<string, BubbleOtherTokenId> | null = null;
const customSignalSoftCache = new Map<string, ReadonlySet<string>>();

function mineTokenIndex(): ReadonlyMap<string, BubbleMineTokenId> {
  if (mineTokenIndexCache) return mineTokenIndexCache;
  const map = new Map<string, BubbleMineTokenId>();
  for (const theme of THEME_IDS) {
    for (const mode of MODES) {
      const c = THEMES[theme][mode].color;
      for (const id of BUBBLE_MINE_TOKEN_IDS) {
        const hex = normalizeHex(c[id]);
        if (!map.has(hex)) map.set(hex, id);
      }
    }
  }
  mineTokenIndexCache = map;
  return map;
}

function otherTokenIndex(): ReadonlyMap<string, BubbleOtherTokenId> {
  if (otherTokenIndexCache) return otherTokenIndexCache;
  const map = new Map<string, BubbleOtherTokenId>();
  for (const theme of THEME_IDS) {
    for (const mode of MODES) {
      const c = THEMES[theme][mode].color;
      for (const id of BUBBLE_OTHER_TOKEN_IDS) {
        const hex = normalizeHex(c[OTHER_TOKEN_ROLE[id]]);
        if (!map.has(hex)) map.set(hex, id);
      }
    }
  }
  for (const preset of SIGNAL_PRESET_IDS) {
    for (const theme of THEME_IDS) {
      for (const mode of MODES) {
        const solved = resolvePreset(preset, theme, mode);
        if (solved.ok) {
          const hex = normalizeHex(solved.values["signal-soft"]);
          if (!map.has(hex)) map.set(hex, "signal");
        }
      }
    }
  }
  otherTokenIndexCache = map;
  return map;
}

function customSignalSoftHexes(custom: string): ReadonlySet<string> {
  if (!parseHex(custom)) return new Set();
  const key = normalizeHex(custom);
  const cached = customSignalSoftCache.get(key);
  if (cached) return cached;
  const set = new Set<string>();
  for (const theme of THEME_IDS) {
    for (const mode of MODES) {
      const solved = resolveSignal(key, theme, mode);
      if (solved.ok) set.add(normalizeHex(solved.values["signal-soft"]));
    }
  }
  if (customSignalSoftCache.size >= 32) customSignalSoftCache.clear();
  customSignalSoftCache.set(key, set);
  return set;
}

export interface BubbleMineTokenMatchOptions {
  /** 지금 팔레트의 내 말풍선 토큰 색(카탈로그·배경 보정 등 표 밖 현재 값을 먼저 대조). */
  current?: Partial<BubbleMineTokenColors>;
}

export interface BubbleOtherTokenMatchOptions {
  /** 지금 팔레트의 남 말풍선 옅은 면 토큰 색. */
  current?: Partial<BubbleOtherTokenColors>;
  /** 직접 고른 강조색이 있으면 양 모드 `signal-soft`를 함께 계산해 대조한다. */
  signal?: SignalChoice;
}

/**
 * 저장된 말풍선 hex가 **어느 테마 · 모드든** 토큰 칸(내 ②~⑤ · 남 ②~⑤)의 값과 같으면
 * 그 토큰 id를 돌려준다. 일치하는 토큰이 없으면 `null`(직접 고른 색).
 *
 * 1. 지금 팔레트(`current`)를 먼저 대조한다.
 * 2. 코어 테마 표(`THEMES`)의 세 테마 × 두 모드 전 조합을 훑는다.
 * 3. 남 말풍선 강조색 옅은 면(`signal`)은 프리셋 전 조합과 직접 고른 강조색의 두 모드 값까지 함께 계산한다.
 */
export function matchBubbleToken(
  side: "mine",
  hex: string | undefined,
  options?: BubbleMineTokenMatchOptions
): BubbleMineTokenId | null;
export function matchBubbleToken(
  side: "other",
  hex: string | undefined,
  options?: BubbleOtherTokenMatchOptions
): BubbleOtherTokenId | null;
export function matchBubbleToken(
  side: "mine" | "other",
  hex: string | undefined,
  options?: BubbleMineTokenMatchOptions & BubbleOtherTokenMatchOptions
): BubbleMineTokenId | BubbleOtherTokenId | null {
  if (!hex || !parseHex(hex)) return null;
  const target = normalizeHex(hex);

  if (side === "mine") {
    const current = options?.current as Partial<BubbleMineTokenColors> | undefined;
    if (current) {
      for (const id of BUBBLE_MINE_TOKEN_IDS) {
        const value = current[id];
        if (value && parseHex(value) && normalizeHex(value) === target) return id;
      }
    }
    return mineTokenIndex().get(target) ?? null;
  }

  const current = options?.current as Partial<BubbleOtherTokenColors> | undefined;
  if (current) {
    for (const id of BUBBLE_OTHER_TOKEN_IDS) {
      const value = current[id];
      if (value && parseHex(value) && normalizeHex(value) === target) return id;
    }
  }
  const indexed = otherTokenIndex().get(target);
  if (indexed) return indexed;

  const signal = options?.signal;
  if (signal && "custom" in signal && customSignalSoftHexes(signal.custom).has(target)) {
    return "signal";
  }
  return null;
}

/**
 * 저장된 내 말풍선 hex가 어느 테마 · 모드의 토큰 색과 같으면 그 토큰 id를 돌려준다.
 * 일치하는 토큰이 없으면 `null`(⑥ 직접 고른 색 칸에 고름 표시가 선다).
 */
export function matchBubbleMineToken(
  hex: string | undefined,
  tokens?: Partial<BubbleMineTokenColors>
): BubbleMineTokenId | null {
  return matchBubbleToken("mine", hex, { current: tokens });
}

/**
 * 저장된 남 말풍선 hex가 어느 테마 · 모드의 옅은 면 토큰 색과 같으면 그 토큰 id를 돌려준다.
 */
export function matchBubbleOtherToken(
  hex: string | undefined,
  tokens?: Partial<BubbleOtherTokenColors>,
  signal?: SignalChoice
): BubbleOtherTokenId | null {
  return matchBubbleToken("other", hex, { current: tokens, signal });
}

// ---- 대비 판정 · 명도 보정 · 거절 --------------------------------------------

const L_MIN = 0.2;
const L_MAX = 0.97;
const L_STEP = 0.0025;

export type BubbleMineRejection = "invalid-hex" | "near-other" | "unreachable";
export type BubbleOtherRejection = "invalid-hex" | "unreachable";

export type BubbleMineResult =
  | { ok: true; bg: string; fg: string; adjusted: boolean }
  | { ok: false; reason: BubbleMineRejection };

export type BubbleOtherResult =
  | { ok: true; bg: string; fg: string; adjusted: boolean }
  | { ok: false; reason: BubbleOtherRejection };

export interface BubbleMineContext {
  /** 대화 목록의 실제 바닥색. */
  floor: string;
  /** 지금 그려지는 남 말풍선 바탕색. */
  otherBg: string;
  /** 앱이 글자색으로 고를 수 있는 잉크 후보(보통 `[palette.text, palette.onPrimary]`). */
  inks: readonly [string, ...string[]];
}

export interface BubbleOtherContext {
  floor: string;
  inks: readonly [string, ...string[]];
}

/** 주어진 배경 위에서 가장 대비가 큰 잉크를 고른다. */
export function bestBubbleInk(bg: string, inks: readonly [string, ...string[]]): string {
  let best = inks[0];
  let bestRatio = contrast(best, bg);
  for (let i = 1; i < inks.length; i += 1) {
    const ratio = contrast(inks[i], bg);
    if (ratio > bestRatio) {
      best = inks[i];
      bestRatio = ratio;
    }
  }
  return best;
}

function withinLightness(hex: string): boolean {
  const { L } = toOklch(hex);
  return L >= L_MIN - 1e-9 && L <= L_MAX + 1e-9;
}

function lightnessCandidates(from: number): number[] {
  const out: number[] = [];
  for (let L = L_MIN; L <= L_MAX + 1e-9; L += L_STEP) out.push(Math.round(L * 1e4) / 1e4);
  return out.sort((a, b) => Math.abs(a - from) - Math.abs(b - from) || a - b);
}

function nearestFeasible(seed: string, ok: (hex: string) => boolean): string | null {
  const { L, C, h } = toOklch(seed);
  for (const candidate of lightnessCandidates(L)) {
    const hex = fromOklch({ L: candidate, C, h });
    if (ok(hex)) return hex;
  }
  return null;
}

/**
 * 내 말풍선 바탕색을 판정하고 필요하면 OKLCH 명도를 옮겨 맞춘다.
 *
 * 1. 형식이 `#RRGGBB`가 아니면 거절(`invalid-hex`).
 * 2. 입력 색 자체가 남 말풍선과 OKLab `BUBBLE_OTHER_MIN_DISTANCE` 미만이면 거절(`near-other`).
 * 3. 글자 대비 4.5:1 이상 · 바닥 대비 `BUBBLE_FLOOR_MIN_CONTRAST` 이상 · 순흑/순백 금지 구간을
 *    지키면 입력 그대로 통과(`adjusted: false`).
 * 4. 모자라면 OKLCH 명도만 가장 가까운 쪽으로 옮겨 맞춘다(`adjusted: true`).
 * 5. 어떤 명도에서도 못 맞추면 거절(`near-other` 또는 `unreachable`).
 */
export function resolveBubbleMine(input: string, context: BubbleMineContext): BubbleMineResult {
  if (!parseHex(input)) return { ok: false, reason: "invalid-hex" };
  const normalized = normalizeHex(input);
  if (oklabDistance(normalized, context.otherBg) < BUBBLE_OTHER_MIN_DISTANCE) {
    return { ok: false, reason: "near-other" };
  }

  const contrastAndFloorOk = (hex: string): boolean => {
    const fg = bestBubbleInk(hex, context.inks);
    return (
      contrast(fg, hex) >= BUBBLE_TEXT_MIN_CONTRAST &&
      contrast(hex, context.floor) >= BUBBLE_FLOOR_MIN_CONTRAST
    );
  };
  const allOk = (hex: string): boolean =>
    contrastAndFloorOk(hex) && oklabDistance(hex, context.otherBg) >= BUBBLE_OTHER_MIN_DISTANCE;

  if (withinLightness(normalized) && allOk(normalized)) {
    return {
      ok: true,
      bg: normalized,
      fg: bestBubbleInk(normalized, context.inks),
      adjusted: false,
    };
  }

  const adjusted = nearestFeasible(normalized, allOk);
  if (adjusted) {
    return {
      ok: true,
      bg: adjusted,
      fg: bestBubbleInk(adjusted, context.inks),
      adjusted: true,
    };
  }

  if (nearestFeasible(normalized, contrastAndFloorOk)) {
    return { ok: false, reason: "near-other" };
  }
  return { ok: false, reason: "unreachable" };
}

/**
 * 남 말풍선 바탕색을 판정하고 글자색(4.5:1 이상)을 고른다.
 * 글자 대비나 바닥 대비가 모자라면 OKLCH 명도를 옮겨 맞추고, 못 맞추면 거절(`unreachable`)한다.
 */
export function resolveBubbleOther(input: string, context: BubbleOtherContext): BubbleOtherResult {
  if (!parseHex(input)) return { ok: false, reason: "invalid-hex" };
  const seed = normalizeHex(input);

  const ok = (hex: string): boolean => {
    const fg = bestBubbleInk(hex, context.inks);
    return (
      contrast(fg, hex) >= BUBBLE_TEXT_MIN_CONTRAST &&
      contrast(hex, context.floor) >= BUBBLE_OTHER_FLOOR_MIN_CONTRAST
    );
  };

  if (withinLightness(seed) && ok(seed)) {
    return {
      ok: true,
      bg: seed,
      fg: bestBubbleInk(seed, context.inks),
      adjusted: false,
    };
  }

  const adjusted = nearestFeasible(seed, ok);
  if (adjusted) {
    return {
      ok: true,
      bg: adjusted,
      fg: bestBubbleInk(adjusted, context.inks),
      adjusted: true,
    };
  }
  return { ok: false, reason: "unreachable" };
}

// ---- 색 흐름 (폰 확정 시안 「가」 ⑤, #8126) ----------------------------------------
//
// 내 말풍선의 색은 화면 높이에 붙는다: 맨 아래가 지금 신호색 그대로이고 위로 갈수록 색상각이 돈다. 세 값은 위 · 가운데 · 아래다.
// 새벽하늘의 기본 신호색은 「호박」(owner 확정)이고, 다른 테마와 고른 강조색은 한 규칙으로 저절로 흐른다. 말풍선 색을 직접 고른 사람에게는
// 부르지 않는다(고른 한 색 그대로). 보라로 가지 않게 도는 쪽을 정한다: 초록은 청록 쪽, 나머지는 빼는 쪽.

export type BubbleFlowStops = readonly [top: string, middle: string, bottom: string];

/** 흐름 전체에서 글자가 지켜야 하는 대비. 화면이 섞는 중간색의 반올림까지 하한(4.5) 위에 남긴다. */
const FLOW_TARGET_CONTRAST = 4.6;
const FLOW_HUE = 28;
const FLOW_CHROMA_MAX = 0.19;
/** 흰 글자일 때 맨 위를 어둡히는 정도 — 위험 색과 갈리게 한다. */
const FLOW_TOP_DARKEN = 0.065;
const FLOW_SAMPLES = 40;
/** 새벽하늘 신호색과 이만큼(도) 안의 색조는 「호박」으로 흐른다. 다른 테마 · 강조색 프리셋은 이 안에 없다. */
const FLOW_AMBER_HUE_REACH = 10;

/** 호박: [색상각 더하기, 명도 더하기, 채도 배] — 위 · 가운데. */
const AMBER = {
  light: [[18, 0, 1.05], [9, 0, 1]],
  dark: [[20, 0.05, 0.9], [10, 0, 1]],
} as const;

/** 두 색을 화면이 섞는 방식(sRGB 직선)으로 섞는다. */
function mixSrgb(from: string, to: string, t: number): string {
  const [a, b] = [parseHex(from), parseHex(to)];
  if (!a || !b) return to;
  return "#" + a.map((v, i) => Math.round(v + (b[i]! - v) * t).toString(16).padStart(2, "0")).join("");
}

/** 흐름 위의 한 점(0 = 맨 위, 1 = 맨 아래)의 색. */
export function bubbleFlowAt(stops: BubbleFlowStops, at: number): string {
  const t = Math.min(1, Math.max(0, at)) * 2;
  return t <= 1 ? mixSrgb(stops[0], stops[1], t) : mixSrgb(stops[1], stops[2], t - 1);
}

/** 흐름 전체에서 가장 낮은 글자 대비. */
export function bubbleFlowContrast(stops: BubbleFlowStops, fg: string): number {
  let least = Infinity;
  for (let i = 0; i <= FLOW_SAMPLES; i += 1) least = Math.min(least, contrast(bubbleFlowAt(stops, i / FLOW_SAMPLES), fg));
  return least;
}

/** 색조와 채도를 지키며 글자 대비가 설 때까지 글자 반대쪽으로 명도를 옮긴다. */
function fitForInk(L: number, C: number, h: number, fg: string): string | null {
  const step = toOklch(fg).L < L ? 0.005 : -0.005;
  for (let i = 0, at = L; i < 80; i += 1, at += step) {
    const hex = fromOklch({ L: at, C, h: (h + 360) % 360 });
    if (contrast(hex, fg) >= FLOW_TARGET_CONTRAST) return hex;
  }
  return null;
}

/**
 * 내 말풍선 채움(`bg`)과 글자색(`fg`)에서 색 흐름을 만든다. 글자 대비를 흐름 전체에서 지키지 못하면 `null`(한 색으로 남는다).
 */
export function bubbleFlowFor(bg: string, fg: string): BubbleFlowStops | null {
  if (!parseHex(bg) || !parseHex(fg)) return null;
  const { L, C, h } = toOklch(bg);
  const base = normalizeHex(bg);
  const lightInk = toOklch(fg).L > L;
  // 배경 사진 위에서는 신호색이 대비 때문에 보정돼 값이 달라진다. 그래서 값이 아니라 색조로 새벽하늘을 알아본다.
  const dawn = toOklch(THEMES.dawnsky[lightInk ? "light" : "dark"].color.signal);
  const mode = C >= dawn.C / 2 && Math.abs(h - dawn.h) <= FLOW_AMBER_HUE_REACH ? (lightInk ? "light" : "dark") : undefined;
  const turn = h >= 90 && h < 200 ? 1 : -1;
  const shades = mode
    ? AMBER[mode].map(([hue, lift, chroma]) => fitForInk(L + lift, Math.min(C * chroma, FLOW_CHROMA_MAX), h + hue, fg))
    : [1, 0.5].map((part) =>
        fitForInk(L - (lightInk ? FLOW_TOP_DARKEN * part : 0), Math.min(C, FLOW_CHROMA_MAX), h + turn * FLOW_HUE * part, fg)
      );
  const stops: BubbleFlowStops = [shades[0] ?? base, shades[1] ?? base, base];
  return bubbleFlowContrast(stops, fg) >= BUBBLE_TEXT_MIN_CONTRAST ? stops : null;
}

// ---- 폰 설정 저장 정규화 (모서리 셋 22·18·8 외 저장 0, layout 불변) ----------

/**
 * 폰 저장소로 내려보내기 전 정규화. 모서리는 셋(22 · 18 · 8)만 남기고 그 밖의 숫자는 저장하지 않는다.
 */
export function sanitizePhoneBubbleChoice(choice: BubbleChoice | undefined): BubbleChoice | undefined {
  const base = normalizeBubble(choice);
  if (!base) return undefined;
  const out: BubbleChoice = {};
  if (base.mine) out.mine = base.mine;
  if (base.other) out.other = base.other;
  if (isBubbleCornerRadius(base.radius)) out.radius = base.radius;
  if (base.layout === "row") out.layout = "row";
  return Object.keys(out).length === 0 ? undefined : out;
}

/** 내 말풍선 바탕색만 바꾼다(`null`이면 테마 기본으로 제거). 기존 남 색·모서리·배치는 유지. */
export function patchBubbleMine(
  current: BubbleChoice | undefined,
  hex: string | null
): BubbleChoice | undefined {
  const base = sanitizePhoneBubbleChoice(current) ?? {};
  const next: BubbleChoice = { ...base };
  if (hex === null) {
    delete next.mine;
  } else {
    if (!parseHex(hex)) return sanitizePhoneBubbleChoice(current);
    next.mine = { bg: normalizeHex(hex).toUpperCase() };
  }
  return sanitizePhoneBubbleChoice(next);
}

/** 남 말풍선 바탕색만 바꾼다(`null`이면 테마 기본으로 제거). 기존 내 색·모서리·배치는 유지. */
export function patchBubbleOther(
  current: BubbleChoice | undefined,
  hex: string | null
): BubbleChoice | undefined {
  const base = sanitizePhoneBubbleChoice(current) ?? {};
  const next: BubbleChoice = { ...base };
  if (hex === null) {
    delete next.other;
  } else {
    if (!parseHex(hex)) return sanitizePhoneBubbleChoice(current);
    next.other = { bg: normalizeHex(hex).toUpperCase() };
  }
  return sanitizePhoneBubbleChoice(next);
}

/** 모서리만 바꾼다. 셋(22 · 18 · 8) 밖의 숫자는 무시하고 저장 상태를 바꾸지 않는다. */
export function patchBubbleCorner(
  current: BubbleChoice | undefined,
  radius: number
): BubbleChoice | undefined {
  if (!isBubbleCornerRadius(radius)) return sanitizePhoneBubbleChoice(current);
  const base = sanitizePhoneBubbleChoice(current) ?? {};
  return sanitizePhoneBubbleChoice({ ...base, radius });
}

/**
 * 「처음 값으로」: 말풍선 색과 모서리를 모두 지운다.
 * 배치가 없으면 `undefined`(저장소에 말풍선 값 0개), 배치가 있던 레코드는 배치만 보존한다(ADR-0186 C10-12 42).
 */
export function resetBubbleStyle(current: BubbleChoice | undefined): BubbleChoice | undefined {
  return current?.layout === "row" ? { layout: "row" } : undefined;
}

/** 색이나 모서리 중 하나라도 기본 밖으로 고른 상태인가. */
export function hasCustomBubbleStyle(current: BubbleChoice | undefined): boolean {
  return Boolean(current?.mine || current?.other || current?.radius !== undefined);
}
