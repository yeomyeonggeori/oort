// =============================================================================
// 내 테마의 파생 (꾸미기 CZ-2 #6186, ADR-0189 증보 3 D2 · D3 · D5). **지연 청크**에서만 부른다(엔진을 끌고 온다).
//
// 바탕 테마의 씨앗 한 모드에 고친 색을 얹어 파생 엔진(`derive.ts`)에 넣고, 줄마다 결과를 말한다:
//   · `base`      고치지 않은 줄(바탕 테마의 값)
//   · `kept`      넣은 색 그대로 섰다
//   · `adjusted`  대비 · 위계 · 구분을 위해 엔진이 옮겼다(넣은 색 → 쓴 색)
//   · `rejected`  쓸 수 없다. 까닭이 붙고, 한 줄이라도 있으면 그 모드는 저장할 수 없다
//
// 엔진은 카탈로그 씨앗을 받으려고 만들어져 틀린 후보를 **말없이** 바꾼다(창 밖 상태색 → 기본값, 거절된 신호 → 기본 신호 ·
// 프리셋 · 중립). 사람이 고른 색에는 그러면 안 된다: 줄의 상태는 엔진의 기록(notes)이 아니라 **넣은 색과 최종 토큰을 견줘**
// 정하고, 엔진이 말없이 버리는 갈래(창 밖 상태색 · 모드가 뒤집히는 면 · 신호 거절)는 먼저 거절로 세운다.
//
// 첫 파티(새벽하늘 · 흑연 · 노을띠)는 손으로 맞춘 정적 표라 씨앗이 없다. 표에서 씨앗을 만든다: 바탕 = 본문 판(라이트 `surface`,
// 다크 `canvas-mid`), 글자 · 보조 글자 · 상태색 · 신호 · 에이전트는 표의 값. 바닥 정지점 셋(새벽하늘의 그라데이션)과 띠(노을띠)는
// 그대로 못 박는다. 고친 줄이 없으면 결과는 표와 거의 같다(인계의 잰 값).
// =============================================================================

import type { SignalChoice } from "./appearance";
import {
  DeriveError,
  bandFaces,
  deriveCssVars,
  deriveThemeMode,
  semanticHueOk,
  type DeriveShape,
  type DerivedMode,
} from "./derive";
import { catalogEntry } from "./deriveCatalog";
import { resolveSignal, type SignalRejection } from "./signal";
import { seedMode, type ThemeSeed } from "./themeSeed";
import { splitThemeRef } from "./themeResolve";
import { MODES, NON_TEXT_MIN_CONTRAST, THEMES, isThemeId, type Mode, type ThemeModeTokens } from "./themes";
import { contrast } from "./color";
import { BAND_PROMINENT_VARS, resolveBandProminent } from "./prominent";
import { blend } from "./scrim";
import type { ModeOverrides, UserTheme, UserThemeBase, UserThemeRole } from "./userTheme";

export type RowStatus = "base" | "kept" | "adjusted" | "rejected";

/**
 * 거절 까닭. 신호의 넷은 `signal.ts`의 것 그대로(강조색 직접 입력과 같은 문장).
 *   hue        상태색이 그 뜻의 색 범위 밖(위험은 붉은 쪽 · 정상은 초록 · 주의는 노랑)
 *   mode       이 모드에 맞지 않는 밝기(라이트 값에 어두운 면, 다크 값에 밝은 면)
 *   hosts      바닥과 면의 밝기가 너무 달라 글자가 둘 다에서 읽히지 않는다
 *   band       이 사이드바 색 위에서 강조색이 보이지 않는다(3:1)
 */
export type RowReason = SignalRejection | "hue" | "mode" | "hosts" | "band";

export interface RowOutcome {
  readonly role: UserThemeRole;
  readonly status: RowStatus;
  /** 넣은 색(고친 줄만). */
  readonly input?: string;
  /** 화면에 서는 색. 그 모드를 세울 수 없으면 `null`. */
  readonly used: string | null;
  readonly reason?: RowReason;
}

export interface UserModeResult {
  readonly mode: Mode;
  /** 거절된 줄이 없고 파생이 섰다. */
  readonly ok: boolean;
  readonly derived: DerivedMode | null;
  readonly rows: Readonly<Record<UserThemeRole, RowOutcome>>;
}

interface BaseMode {
  readonly seed: ThemeSeed;
  readonly shape: DeriveShape;
}

/** 바탕 테마 한 모드의 씨앗과 못 박는 면. 바탕에 그 모드가 없으면 `null`. */
export function baseMode(base: UserThemeBase, mode: Mode): BaseMode | null {
  if (isThemeId(base)) {
    const t = THEMES[base][mode];
    const c = t.color;
    const pane = mode === "light" ? c.surface : t.canvas[1];
    return {
      seed: {
        bg: pane,
        fg: c.ink,
        comment: c["ink-muted"],
        added: c.ok,
        deleted: c.danger,
        modified: c.warn,
        accent: c.signal,
        agent: c.agent,
      },
      shape: { canvas: t.canvas, ...(t.band ? { band: t.band.band } : {}) },
    };
  }
  const parts = splitThemeRef(base);
  const seed = parts?.namespace === "catalog" ? catalogEntry(parts.id)?.[mode] : undefined;
  return seed ? { seed, shape: {} } : null;
}

/** 바탕이 가진 모드(라이트 → 다크 차례). */
export function baseModes(base: UserThemeBase): Mode[] {
  return MODES.filter((mode) => baseMode(base, mode) !== null);
}

const SEED_KEY_OF = { ink: "fg", "ink-muted": "comment", agent: "agent", ok: "added", warn: "modified", danger: "deleted" } as const;

function usedColor(role: UserThemeRole, tokens: ThemeModeTokens): string | null {
  switch (role) {
    case "signal":
      return tokens.color.signal;
    case "canvas":
      return tokens.canvas[1];
    case "band":
      return tokens.band?.band ?? null;
    default:
      return tokens.color[role];
  }
}

const same = (a: string, b: string | null) => b !== null && a.toLowerCase() === b.toLowerCase();

/** 파생이 던진 역할을 줄로 돌린다: 그 역할을 낸 줄, 아니면 면을 고친 줄, 아니면 글자. */
function blameOf(error: DeriveError, overrides: ModeOverrides): { role: UserThemeRole; reason: RowReason } {
  const role = error.role;
  if (role === "on-band" || role === "on-band-muted") return { role: "band", reason: "unreachable" };
  if (role === "agent" || role === "ok" || role === "warn" || role === "danger") return { role, reason: "unreachable" };
  if (overrides.canvas !== undefined) return { role: "canvas", reason: "hosts" };
  if (overrides.surface !== undefined) return { role: "surface", reason: "hosts" };
  if (role === "ink-muted" && overrides["ink-muted"] !== undefined) return { role: "ink-muted", reason: "unreachable" };
  return { role: "ink", reason: "unreachable" };
}

/** 내 테마(또는 편집 중의 초안) 한 모드를 파생하고 줄마다 결과를 낸다. 던지지 않는다. */
export function deriveUserThemeMode(
  theme: Pick<UserTheme, "base" | "signal" | "overrides">,
  mode: Mode
): UserModeResult {
  const overrides: ModeOverrides = theme.overrides[mode] ?? {};
  const found = baseMode(theme.base, mode);
  const rejected = new Map<UserThemeRole, RowReason>();
  const customSignal = theme.signal !== null && "custom" in theme.signal ? theme.signal.custom : undefined;

  // 엔진이 말없이 버리는 갈래를 먼저 거절로 세운다.
  for (const role of ["ok", "warn", "danger"] as const) {
    const hex = overrides[role];
    if (hex !== undefined && !semanticHueOk(role, hex)) rejected.set(role, "hue");
  }
  for (const role of ["surface", "canvas"] as const) {
    const hex = overrides[role];
    if (hex !== undefined && seedMode({ bg: hex }) !== mode) rejected.set(role, "mode");
  }

  let derived: DerivedMode | null = null;
  if (found && rejected.size === 0) {
    const seed: Record<string, string> = { ...found.seed };
    for (const [role, key] of Object.entries(SEED_KEY_OF)) {
      const hex = overrides[role as keyof typeof SEED_KEY_OF];
      if (hex !== undefined) seed[key] = hex;
    }
    if (overrides.surface !== undefined) seed.bg = overrides.surface;
    const shape: DeriveShape = {
      ...found.shape,
      ...(overrides.canvas !== undefined ? { canvas: [overrides.canvas, overrides.canvas, overrides.canvas] as const } : {}),
      ...(overrides.surface !== undefined ? { surface: overrides.surface } : {}),
      ...(overrides.band !== undefined ? { band: overrides.band } : {}),
    };
    try {
      derived = deriveThemeMode(seed as unknown as ThemeSeed, { signal: theme.signal, shape });
    } catch (error) {
      if (!(error instanceof DeriveError)) throw error;
      const blame = blameOf(error, overrides);
      rejected.set(blame.role, blame.reason);
    }
    if (derived && theme.signal !== null && derived.signal.source !== "choice") {
      // 고른 강조색이 이 모드에서 서지 못했다. 띠를 고친 모드에서 띠 위 3:1을 못 넘은 탓이면 띠 줄의 까닭이다.
      const reason = derived.signal.choiceRejection ?? "unreachable";
      const bandBlocks =
        overrides.band !== undefined && reason === "unreachable" && signalStandsWithoutBand(derived.tokens, theme.signal, mode);
      rejected.set(bandBlocks ? "band" : "signal", bandBlocks ? "band" : reason);
      derived = null;
    }
    // 테마의 신호가 모든 후보에서 밀려 중립(잉크)으로 섰으면 엔진은 띠 위 3:1을 보지 않는다. 띠를 깐 모드는 여기서 지킨다.
    const band = derived?.tokens.band;
    if (derived && band && !signalHoldsOnBand(derived.tokens.color.signal, band)) {
      rejected.set("band", "band");
      derived = null;
    }
    // 띠 위 상태 점(초록)이 세 면에서 3:1을 못 넘으면 이 띠는 쓸 수 없다.
    const standing = derived?.tokens.band;
    if (derived && standing && !statusDotHoldsOnBand(derived.tokens.color.ok, standing)) {
      rejected.set("band", "unreachable");
      derived = null;
    }
  }

  const rows = {} as Record<UserThemeRole, RowOutcome>;
  for (const role of ["signal", "canvas", "surface", "ink", "ink-muted", "agent", "ok", "warn", "danger", "band"] as const) {
    const input = role === "signal" ? customSignal : overrides[role];
    const used = derived ? usedColor(role, derived.tokens) : null;
    const reason = rejected.get(role);
    if (reason !== undefined) rows[role] = { role, status: "rejected", ...(input ? { input } : {}), used: null, reason };
    else if (input === undefined) rows[role] = { role, status: "base", used };
    else rows[role] = { role, status: same(input, used) ? "kept" : "adjusted", input, used };
  }
  return { mode, ok: derived !== null && rejected.size === 0, derived, rows };
}

/**
 * 신호가 띠 위 3:1을 넘는가. 신호는 띠 자체에서 잰다: 첫 파티 노을띠의 표도 이 기준이다(라이트의 신호는 눌림 면에서 3:1 아래라,
 * 가리킴 · 눌림까지 요구하면 바탕 노을띠의 내 테마가 모두 막힌다). 띠 위 **글자** 두 단은 엔진이 세 면 모두에서 맞춘다(`bandFaces`).
 */
export function signalHoldsOnBand(signal: string, band: Readonly<Record<"band", string>>): boolean {
  return contrast(signal, band.band) >= NON_TEXT_MIN_CONTRAST;
}

/**
 * 띠 위 아바타 상태 점의 초록: 사이드바 묶음이 `--ok`를 on-band와 섞는다(`tokens.css` `--band-status-ok`, 초록 55%). 그 점은
 * 띠 · 가리킨 줄 · 눌린 줄 위에 서므로 세 면 모두에서 3:1을 넘어야 한다(첫 파티 노을띠도 같은 자로 잰다, `avatarStatus.contrast.test`).
 */
export const BAND_STATUS_OK_MIX = 0.55;

export function statusDotHoldsOnBand(ok: string, band: Readonly<Record<"band" | "on-band", string>>): boolean {
  const dot = blend(ok, band["on-band"], BAND_STATUS_OK_MIX);
  return bandFaces(band.band, band["on-band"]).every((face) => contrast(dot, face) >= NON_TEXT_MIN_CONTRAST);
}

/** 띠를 빼면 고른 신호가 서는가(띠가 막았는지 가르는 데만 쓴다). */
function signalStandsWithoutBand(tokens: ThemeModeTokens, signal: SignalChoice, mode: Mode): boolean {
  if (signal === null || !("custom" in signal)) return false;
  const result = resolveSignal(signal.custom, "dawnsky", mode, { ...tokens, band: null }, { agentYields: true });
  return result.ok;
}

export interface UserThemeVars {
  /** 두 모드 모두에서 같은 값(`light-dark` 쌍 또는 한 모드 테마의 색). 부트 캐시에 쓸 수 있다. */
  readonly vars: Readonly<Record<string, string>>;
  /** 한 모드에만 띠가 있을 때 그 모드에서만 꽂는 띠 변수. 부트 캐시에 쓰지 않는다(모드가 바뀌면 다시 계산한다). */
  readonly bandByMode: Readonly<Partial<Record<Mode, Readonly<Record<string, string>>>>>;
  readonly pinned: Mode | null;
  readonly canvas: Readonly<Partial<Record<Mode, string>>>;
  /** 모드마다 실제로 선 띠와 그 위 글자(띠가 없는 모드는 키가 없다). */
  readonly bands: Readonly<Partial<Record<Mode, Readonly<Record<"band" | "on-band" | "on-band-muted", string>>>>>;
}

const BAND_VARS = ["--band", "--on-band", "--on-band-muted", ...BAND_PROMINENT_VARS] as const;

function bandVarsOf(tokens: ThemeModeTokens): Record<string, string> | null {
  if (!tokens.band) return null;
  const prominent = resolveBandProminent({ band: tokens.band, color: tokens.color });
  return {
    "--band": tokens.band.band,
    "--on-band": tokens.band["on-band"],
    "--on-band-muted": tokens.band["on-band-muted"],
    "--band-prominent": prominent.bg,
    "--on-band-prominent": prominent.fg,
  };
}

function withoutBand(derived: DerivedMode): DerivedMode {
  return derived.tokens.band ? { ...derived, tokens: { ...derived.tokens, band: null } } : derived;
}

/** 저장된 내 테마를 루트 변수 한 벌로. 한 모드라도 세울 수 없으면 `null`(적용기는 아무것도 꽂지 않는다). */
export function userThemeVars(theme: UserTheme): UserThemeVars | null {
  const modes = baseModes(theme.base);
  if (modes.length === 0) return null;
  const parts: { light?: DerivedMode; dark?: DerivedMode } = {};
  const canvas: Partial<Record<Mode, string>> = {};
  const bands: Partial<Record<Mode, Record<string, string>>> = {};
  const bandTokens: Partial<Record<Mode, Readonly<Record<"band" | "on-band" | "on-band-muted", string>>>> = {};
  for (const mode of modes) {
    const result = deriveUserThemeMode(theme, mode);
    if (!result.derived) return null;
    parts[mode] = withoutBand(result.derived);
    canvas[mode] = result.derived.tokens.canvas[1];
    const band = bandVarsOf(result.derived.tokens);
    if (band) bands[mode] = band;
    if (result.derived.tokens.band) bandTokens[mode] = result.derived.tokens.band;
  }
  const vars = { ...deriveCssVars(parts) };
  const bandModes = MODES.filter((mode) => bands[mode]);
  let bandByMode: Partial<Record<Mode, Record<string, string>>> = {};
  if (bandModes.length === modes.length) {
    for (const name of BAND_VARS) {
      vars[name] = modes.length === 2 ? `light-dark(${bands.light![name]}, ${bands.dark![name]})` : bands[modes[0]]![name];
    }
  } else {
    bandByMode = bands;
  }
  return { vars, bandByMode, pinned: modes.length === 1 ? modes[0] : null, canvas, bands: bandTokens };
}

export type BandOutcome =
  | { readonly ok: true; readonly vars: Readonly<Record<string, string>>; readonly band: string }
  | { readonly ok: false; readonly reason: RowReason };

/**
 * 첫 파티 테마 위에 사이드바 띠만 까는 값(설정 › 모양 › 배경의 「사이드바 색」 줄). 첫 파티의 나머지 색은 정적 표 그대로이고
 * 띠와 그 위 글자 두 단만 꽂는다. 고른 강조색(`tokens`에 이미 든 값)이 띠 위 3:1을 못 넘으면 거절이다.
 */
export function firstPartyBand(tokens: ThemeModeTokens, mode: Mode, band: string): BandOutcome {
  const derivedOnSeed = baseModeOfTokens(tokens, mode, band);
  if (!derivedOnSeed) return { ok: false, reason: "unreachable" };
  if (!signalHoldsOnBand(tokens.color.signal, derivedOnSeed)) return { ok: false, reason: "band" };
  if (!statusDotHoldsOnBand(tokens.color.ok, derivedOnSeed)) return { ok: false, reason: "unreachable" };
  const prominent = resolveBandProminent({ band: derivedOnSeed, color: tokens.color });
  return {
    ok: true,
    band: derivedOnSeed.band,
    vars: {
      "--band": derivedOnSeed.band,
      "--on-band": derivedOnSeed["on-band"],
      "--on-band-muted": derivedOnSeed["on-band-muted"],
      "--band-prominent": prominent.bg,
      "--on-band-prominent": prominent.fg,
    },
  };
}

function baseModeOfTokens(tokens: ThemeModeTokens, mode: Mode, band: string) {
  const c = tokens.color;
  const pane = mode === "light" ? c.surface : tokens.canvas[1];
  try {
    const derived = deriveThemeMode(
      { bg: pane, fg: c.ink, comment: c["ink-muted"], added: c.ok, deleted: c.danger, modified: c.warn, accent: c.signal, agent: c.agent },
      { shape: { canvas: tokens.canvas, band } }
    );
    return derived.tokens.band;
  } catch (error) {
    if (error instanceof DeriveError) return null;
    throw error;
  }
}
