import type { SignalChoice } from "@momo/core/design/appearance";
import { firstPartyGlassSources, type GlassSources } from "@momo/core/design/glass";
import {
  DERIVE_ENGINE_VERSION,
  DeriveError,
  TILE_BAND_VAR_NAMES,
  TILE_VAR_NAMES,
  tileVars,
  type PresetOutcome,
  type TileVars,
} from "@momo/core/design/derive";
import {
  catalogPresetOutcomes,
  deriveCatalogMode,
  deriveCatalogVars,
  type CatalogVars,
} from "@momo/core/design/deriveCatalog";
import {
  SIGNAL_PRESET_IDS,
  SIGNAL_REJECTION_COPY,
  resolvePreset,
  resolveSignal,
  type SignalPresetId,
  type SignalRejection,
} from "@momo/core/design/signal";
import { splitThemeRef, type ThemeRef } from "@momo/core/design/themeResolve";
import { THEMES, isThemeId, type Mode, type ThemeId, type ThemeModeTokens } from "@momo/core/design/themes";
import type { AppearanceOverrides } from "@momo/core/design/appearance";
import { userThemeIdOf, type UserTheme, type UserThemeBase } from "@momo/core/design/userTheme";
import {
  baseModes,
  deriveUserThemeMode,
  firstPartyBand,
  userThemeVars,
  type RowReason,
  type UserModeResult,
} from "@momo/core/design/userThemeDerive";
import { getPreviewUserTheme } from "@/design/theme";
import { getUserTheme } from "@/design/userThemes";

// =============================================================================
// 파생 엔진의 웹 쪽 입구 (ADR-0189 증보 3 D2, AP-1b #4188).
//
// 이 모듈 하나가 카탈로그 씨앗 표와 파생 산수(core `derive`·`deriveCatalog`)를 끌고 온다(gzip 약 9KB). 그래서 메인
// 번들은 이것을 **정적으로 가져오지 않는다**: 메인의 얇은 문(`applyDerived.ts`)이 적용기(`derivedApplier.ts`)를 동적
// `import()`로 싣고 그 적용기가 이것을 가져오며, 갤러리(`ThemeGallery`, 이것도 지연 청크)도 정적으로 가져온다.
// 한 청크에 같이 실린다.
//
// 세 가지를 한다.
//   · `derivedVarsFor`: 파생 테마를 루트에 꽂을 변수 한 벌로(`applyDerived.ts`가 쓴다).
//   · `paintFor`: 미리보기 타일 한 장이 읽을 변수(요소마다 CSSOM으로 꽂는다). 첫 파티도 같은 길이다.
//   · `presetsFor`·`defaultSignalFor`: 강조색 칩이 이 테마·모드에서 어떤 색이고 쓸 수 있는지.
//   · `glassSourcesFor`: 데스크탑 유리(AP-3 `desktopEffects`)가 카탈로그 테마의 색을 읽는 조회(적용기가 한 번 꽂는다).
//
// 첫 파티의 신호 판정(`resolvePreset`·`resolveSignal`)도 여기 있다. 그 산수가 메인 번들에 들어가면 gzip이 1.3KB
// 가까이 늘어서(번들 예산 메인 +2KB), 칩과 타일을 칠하는 일은 전부 이 지연 청크 안에서 한다.
// =============================================================================

export { DERIVE_ENGINE_VERSION, TILE_BAND_VAR_NAMES, TILE_VAR_NAMES };
export type { PresetOutcome, CatalogVars };
type TilePaint = Readonly<TileVars>;

/** 첫 파티 토큰에 사람이 고른 신호를 올린다. 거절되면(직접 입력만 거절될 수 있다) 기본 신호다. */
function firstPartyTokens(id: ThemeId, mode: Mode, signal: SignalChoice): ThemeModeTokens {
  const base = THEMES[id][mode];
  if (signal === null) return base;
  const result = "preset" in signal ? resolvePreset(signal.preset, id, mode) : resolveSignal(signal.custom, id, mode);
  return result.ok ? { ...base, color: { ...base.color, ...result.values } } : base;
}

/** 네 프리셋이 첫 파티의 한 모드에서 서는가. 생성기가 첫 파티 전 조합의 통과를 보장하므로 전부 선다. */
function firstPartyPresets(id: ThemeId, mode: Mode): Readonly<Record<SignalPresetId, PresetOutcome>> {
  const out = {} as Record<SignalPresetId, PresetOutcome>;
  for (const preset of SIGNAL_PRESET_IDS) {
    const result = resolvePreset(preset, id, mode);
    out[preset] = result.ok
      ? { ok: true, signal: result.values.signal, onSignal: result.values["on-signal"] }
      : { ok: false, reason: result.reason, message: result.message };
  }
  return out;
}

/**
 * 파생이 던지는 `DeriveError`(바탕이 중간 휘도라 어느 방향으로도 4.5에 못 닿는 씨앗)는 그 테마 하나의 문제다. 번들 57종은
 * 시험이 막지만 같은 함수를 쓰는 사용자 테마(AP-5)에는 열려 있어서, 한 테마가 설정 화면 전체를 무너뜨리지 않게 `null`로
 * 받는다(타일은 비워 두고 층이 루트를 물려받는다, 적용기는 아무것도 꽂지 않아 기본 테마로 선다). 다른 오류는 그대로 던진다.
 */
function safely<T>(compute: () => T): T | null {
  try {
    return compute();
  } catch (error) {
    if (error instanceof DeriveError) return null;
    throw error;
  }
}

/** 파생 테마(`catalog:`)의 루트 변수. 첫 파티는 정적 CSS가 색을 주므로 `null`이다. `user:`는 AP-5가 연다. */
export function derivedVarsFor(ref: ThemeRef, signal: SignalChoice): CatalogVars | null {
  const parts = splitThemeRef(ref);
  return parts?.namespace === "catalog" ? safely(() => deriveCatalogVars(parts.id, signal)) : null;
}

// ---- 내 테마 · 사이드바 띠 (꾸미기 CZ-2 #6186) ----------------------------------------------------------

export { baseModes, deriveUserThemeMode };
export type { UserModeResult };

type BandTokens = Readonly<Record<"band" | "on-band" | "on-band-muted", string>>;

/** 적용기가 꽂을 한 벌. `cacheVars`는 부트 캐시에 써도 되는 부분(모드마다 달라지는 띠는 빠진다), `null`이면 쓰지 않는다. */
interface LookVars extends CatalogVars {
  readonly cacheVars: Readonly<Record<string, string>> | null;
  /** 모드마다 실제로 선 띠(그 모드에 띠가 없으면 키가 없다). 「사이드바 색」 줄이 저장한 띠가 정말 섰는지를 이것으로 잰다. */
  readonly bands: Readonly<Partial<Record<Mode, BandTokens>>>;
}

function bandOverrides(overrides: AppearanceOverrides | undefined): UserTheme["overrides"] {
  const out: Partial<Record<Mode, { band: string }>> = {};
  if (overrides?.light) out.light = { band: overrides.light.band };
  if (overrides?.dark) out.dark = { band: overrides.dark.band };
  return out;
}

function withBands(theme: UserTheme, overrides: AppearanceOverrides | undefined): UserTheme {
  const bands = bandOverrides(overrides);
  if (!bands.light && !bands.dark) return theme;
  const merged: Partial<Record<Mode, Record<string, string>>> = {};
  for (const mode of ["light", "dark"] as const) {
    if (theme.overrides[mode] || bands[mode]) merged[mode] = { ...theme.overrides[mode], ...bands[mode] };
  }
  return { ...theme, overrides: merged };
}

function fromUserVars(theme: UserTheme, mode: Mode): LookVars | null {
  const out = safely(() => userThemeVars(theme));
  if (!out) return null;
  const shown = out.pinned ?? mode;
  return {
    vars: { ...out.vars, ...(out.bandByMode[shown] ?? {}) },
    pinned: out.pinned,
    canvas: out.canvas,
    cacheVars: out.vars,
    bands: out.bands,
  };
}

type LookState = { theme: ThemeRef; signal: SignalChoice; overrides?: AppearanceOverrides };

/**
 * 지금 모양을 세우는 시도의 차례(앞에서부터 서는 첫 벌을 쓴다). 적용기와 「사이드바 색」 줄 · 유리 조회가 **같은 차례**를 쓴다:
 * 한쪽만 물러서면 줄은 통과시키고 적용기는 띠를 버리는 어긋남이 생긴다.
 *   · `user:`: 고른 강조색 + 띠 → 테마의 강조색 + 띠 → 테마 그대로
 *   · `catalog:` + 띠: 고른 강조색 + 띠 → 기본 강조색 + 띠(그다음은 띠 없는 카탈로그 파생)
 * 첫 파티 · 띠 없는 카탈로그 · 없는 내 테마는 `null`이다.
 */
function lookAttempts(state: LookState): UserTheme[] | null {
  const userId = userThemeIdOf(state.theme);
  if (userId !== null) {
    const theme = getPreviewUserTheme(userId) ?? getUserTheme(userId);
    if (!theme) return null;
    // 색상 카드의 강조색 칩이 내 테마 위에서도 듣게, 레코드의 강조색을 먼저 쓴다(내 테마를 고를 때 그 테마의 강조색이 레코드에 든다).
    return [withBands({ ...theme, signal: state.signal }, state.overrides), withBands(theme, state.overrides), theme];
  }
  if (isThemeId(state.theme)) return null;
  const overrides = bandOverrides(state.overrides);
  if (!overrides.light && !overrides.dark) return null;
  const base = state.theme as UserThemeBase;
  return [
    { id: "look", name: "look", base, signal: state.signal, overrides },
    { id: "look", name: "look", base, signal: null, overrides },
  ];
}

/** 첫 파티 한 모드 위의 띠 변수와 토큰(없거나 서지 못하면 `null`). */
function firstPartyBandResolved(
  state: LookState,
  mode: Mode
): { readonly tokens: BandTokens; readonly vars: Readonly<Record<string, string>> } | null {
  const band = state.overrides?.[mode]?.band;
  if (!band || !isThemeId(state.theme)) return null;
  const result = safely(() => firstPartyBand(firstPartyTokens(state.theme as ThemeId, mode, state.signal), mode, band));
  if (!result?.ok) return null;
  return {
    tokens: {
      band: result.band,
      "on-band": result.vars["--on-band"],
      "on-band-muted": result.vars["--on-band-muted"],
    },
    vars: result.vars,
  };
}

/** 첫 파티 한 모드 위의 띠(없거나 서지 못하면 `null`). */
function firstPartyBandTokens(state: LookState, mode: Mode): BandTokens | null {
  return firstPartyBandResolved(state, mode)?.tokens ?? null;
}

/**
 * 지금 모양 한 벌의 루트 변수(`mode`는 지금 화면의 모드). 첫 파티에 띠가 없으면 `null`(정적 CSS가 다 준다).
 *   · `user:` · `catalog:` + 띠: `lookAttempts`의 차례로 서는 첫 벌
 *   · 띠 없는 `catalog:`: 카탈로그 파생 그대로
 *   · 첫 파티 + 띠: 정적 CSS 위에 띠와 그 위 글자 두 단만. 모드마다 다르므로 부트 캐시에 쓰지 않는다
 */
export function lookVarsFor(state: LookState, mode: Mode): LookVars | null {
  // 화면에서는 닫히지 않게 연다(fail open): 고른 강조색이나 설정의 띠가 이 테마에서 서지 못하면 그것만 빼고 다시 푼다. 거절과
  // 까닭은 편집기 · 사이드바 줄이 저장 전에 말한다. 여기서 `null`이면 적용기가 변수를 모두 걷어 `derived` 팔레트가 기본 색으로 서기 때문이다.
  for (const attempt of lookAttempts(state) ?? []) {
    const out = fromUserVars(attempt, mode);
    if (out) return out;
  }
  if (userThemeIdOf(state.theme) !== null) return null;
  if (!isThemeId(state.theme)) {
    const out = derivedVarsFor(state.theme, state.signal);
    return out ? { ...out, cacheVars: out.vars, bands: {} } : null;
  }
  if (!state.overrides?.light && !state.overrides?.dark) return null;
  const band = firstPartyBandResolved(state, mode);
  return {
    vars: band ? band.vars : {},
    pinned: null,
    canvas: {},
    cacheVars: null,
    bands: band ? { [mode]: band.tokens } : {},
  };
}

export type BandVerdict = { ok: true; band: string; onBand: string } | { ok: false; reason: RowReason };

/**
 * 「사이드바 색」 줄: 지금 모양의 `mode`에 이 띠를 깔면 **적용기의 결과에 그 띠가 실제로 서는가**. 서면 그 띠와 위 글자, 아니면
 * 까닭(띠를 얹기 전에 서던 시도에 띠를 얹어 거절된 줄의 까닭)이다.
 */
export function bandVerdict(state: LookState, mode: Mode, band: string): BandVerdict {
  const candidate: LookState = { ...state, overrides: { ...state.overrides, [mode]: { band } } };
  if (isThemeId(state.theme)) {
    const result = safely(() => firstPartyBand(firstPartyTokens(state.theme as ThemeId, mode, state.signal), mode, band));
    return result?.ok ? { ok: true, band: result.band, onBand: result.vars["--on-band"] } : { ok: false, reason: result?.reason ?? "unreachable" };
  }
  const landed = lookVarsFor(candidate, mode)?.bands[mode];
  if (landed && landed.band.toLowerCase() === band.toLowerCase()) return { ok: true, band: landed.band, onBand: landed["on-band"] };
  for (const attempt of lookAttempts(candidate) ?? []) {
    const { band: _placed, ...rest } = attempt.overrides[mode] ?? {};
    if (!deriveUserThemeMode({ ...attempt, overrides: { ...attempt.overrides, [mode]: rest } }, mode).ok) continue;
    const rejected = Object.values(deriveUserThemeMode(attempt, mode).rows).find((row) => row.status === "rejected");
    return { ok: false, reason: rejected?.reason ?? "unreachable" };
  }
  return { ok: false, reason: "unreachable" };
}

/** 내 테마(또는 초안) 한 모드의 타일 변수. 세울 수 없으면 `null`. */
export function userPaintFor(result: UserModeResult): TilePaint | null {
  return result.derived ? tileVars(result.derived.tokens, result.mode, result.derived.pane) : null;
}

/** 타일 한 장(한 테마 × 한 모드)이 읽는 변수. 모르는 참조는 `null`. */
export function paintFor(ref: ThemeRef, mode: Mode, signal: SignalChoice): TilePaint | null {
  if (isThemeId(ref)) return tileVars(firstPartyTokens(ref, mode, signal), mode);
  const userId = userThemeIdOf(ref);
  if (userId !== null) {
    // 내 테마의 타일은 그 테마가 든 강조색으로 칠한다(내 테마는 자기 신호를 든다).
    const theme = getPreviewUserTheme(userId) ?? getUserTheme(userId);
    return theme ? userPaintFor(deriveUserThemeMode(theme, mode)) : null;
  }
  const parts = splitThemeRef(ref);
  if (parts?.namespace !== "catalog") return null;
  const derived = safely(() => deriveCatalogMode(parts.id, mode, signal));
  return derived ? tileVars(derived.tokens, mode, derived.pane) : null;
}

/** 내 테마 한 모드(바탕에 그 모드가 없으면 있는 모드)의 결과. 고른 강조색만 `signal`로 바꿔 푼다. */
function userModeWith(ref: ThemeRef, mode: Mode, signal: SignalChoice): UserModeResult | null {
  const userId = userThemeIdOf(ref);
  const theme = userId !== null ? getUserTheme(userId) : undefined;
  if (!theme) return null;
  const modes = baseModes(theme.base);
  const shown = modes.includes(mode) ? mode : modes[0];
  return shown ? deriveUserThemeMode({ ...theme, signal }, shown) : null;
}

const isSignalRejection = (reason: RowReason | undefined): reason is SignalRejection =>
  reason === "invalid-hex" || reason === "unreachable" || reason === "near-agent" || reason === "near-danger";

/**
 * 네 프리셋이 이 테마·모드에서 서는가. 첫 파티는 전부 서고, 카탈로그 · 내 테마는 거절된 조합이 이유와 한 줄을 든다. 내 테마는
 * 적용기의 첫 시도(고른 강조색 + 설정의 사이드바 띠, `lookAttempts`)와 같은 것을 바탕의 **모든 모드**에서 잰다: 한 모드라도 서지
 * 못하면 적용기는 그 강조색을 버리고 테마의 강조색으로 물러서므로, 그 칩은 고를 수 있는 칩으로 보이지 않는다.
 */
export function presetsFor(
  ref: ThemeRef,
  mode: Mode,
  overrides?: AppearanceOverrides
): Readonly<Record<SignalPresetId, PresetOutcome>> | null {
  if (isThemeId(ref)) return firstPartyPresets(ref, mode);
  const userId = userThemeIdOf(ref);
  if (userId !== null) {
    const theme = getUserTheme(userId);
    const modes = theme ? baseModes(theme.base) : [];
    if (!theme || modes.length === 0) return null;
    const shown = modes.includes(mode) ? mode : modes[0];
    const out = {} as Record<SignalPresetId, PresetOutcome>;
    for (const preset of SIGNAL_PRESET_IDS) {
      const attempt = withBands({ ...theme, signal: { preset } }, overrides);
      const results = modes.map((m) => deriveUserThemeMode(attempt, m));
      const result = results[modes.indexOf(shown)];
      const tokens = results.every((one) => one.ok) ? result.derived?.tokens : undefined;
      const reason = results.flatMap((one) => Object.values(one.rows)).find((row) => row.status === "rejected")?.reason;
      const why = isSignalRejection(reason) ? reason : "unreachable";
      out[preset] = tokens
        ? { ok: true, signal: tokens.color.signal, onSignal: tokens.color["on-signal"] }
        : { ok: false, reason: why, message: SIGNAL_REJECTION_COPY[why] };
    }
    return out;
  }
  const parts = splitThemeRef(ref);
  return parts?.namespace === "catalog" ? safely(() => catalogPresetOutcomes(parts.id, mode)) : null;
}

/** 이 테마·모드의 기본 신호(사람이 고르지 않았을 때 쓰는 색). 「기본」 칩이 이 색을 보인다. */
export function defaultSignalFor(ref: ThemeRef, mode: Mode): { signal: string; onSignal: string } | null {
  if (isThemeId(ref)) {
    const color = THEMES[ref][mode].color;
    return { signal: color.signal, onSignal: color["on-signal"] };
  }
  if (userThemeIdOf(ref) !== null) {
    const tokens = userModeWith(ref, mode, null)?.derived?.tokens;
    return tokens ? { signal: tokens.color.signal, onSignal: tokens.color["on-signal"] } : null;
  }
  const parts = splitThemeRef(ref);
  const derived = parts?.namespace === "catalog" ? safely(() => deriveCatalogMode(parts.id, mode, null)) : null;
  return derived ? { signal: derived.tokens.color.signal, onSignal: derived.tokens.color["on-signal"] } : null;
}

/**
 * 파생 테마(`catalog:`)와 사이드바 띠를 깐 첫 파티의 두 모드(없는 모드는 빼고)를 데스크탑 유리가 읽는 모양으로 낸다. 파생 토큰
 * (`canvas`·`band`·`color`)이 `GlassSource`를 그대로 만족한다. 고른 강조색(`signal`)이 들어간 값이다(사이드바의 신호색이 유리 위에서
 * 사라지지 않게). 사이드바 띠(`overrides`, #6186)는 적용기와 같은 차례(`lookAttempts`)로 실제로 선 띠를 넣는다: 유리의 글자 보정이 띠 위
 * 합성을 재려면 띠가 입력에 있어야 한다. 띠 없는 첫 파티는 유리 쪽이 스스로 알고(`firstPartyGlassSources`, 여기서는 `null`), `user:`는
 * 아직 열지 않았다. 모르는 항목이나 파생이 던지는 테마는 `null`이다(유리가 「색을 아직 못 읽음」으로 그 테마만 걷는다).
 */
export function glassSourcesFor(ref: ThemeRef, signal: SignalChoice, overrides?: AppearanceOverrides): GlassSources | null {
  if (isThemeId(ref)) {
    if (!overrides?.light && !overrides?.dark) return null;
    const state: LookState = { theme: ref, signal, overrides };
    const out: GlassSources = { ...firstPartyGlassSources(ref, signal) };
    for (const mode of ["light", "dark"] as const) {
      const band = firstPartyBandTokens(state, mode);
      const source = out[mode];
      if (band && source) out[mode] = { ...source, band };
    }
    return out;
  }
  const parts = splitThemeRef(ref);
  if (parts?.namespace !== "catalog") return null;
  for (const attempt of lookAttempts({ theme: ref, signal, overrides }) ?? []) {
    const light = deriveUserThemeMode(attempt, "light").derived?.tokens;
    const dark = deriveUserThemeMode(attempt, "dark").derived?.tokens;
    const modes = baseModes(attempt.base);
    if (modes.every((mode) => (mode === "light" ? light : dark))) return { ...(light && { light }), ...(dark && { dark }) };
  }
  return safely(() => {
    const light = deriveCatalogMode(parts.id, "light", signal)?.tokens;
    const dark = deriveCatalogMode(parts.id, "dark", signal)?.tokens;
    return light || dark ? { ...(light && { light }), ...(dark && { dark }) } : null;
  });
}
