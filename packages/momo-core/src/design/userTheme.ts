// =============================================================================
// 내 테마의 기록 (꾸미기 CZ-2 #6186, ADR-0189 증보 3 D3 · D5 · D7, 테마 토큰 표 §11.3 · §11.4).
//
// 내 테마는 「바탕 테마 + 강조색 + 모드별로 고친 색」이다. 색 역할 열 가지를 고친다: 강조색은 기존 `signal` 칸 하나
// (두 모드에 같이 쓰고 모드마다 엔진이 맞춘다), 나머지 아홉은 모드별 `overrides`다(§11.4의 허용 키 아홉). 그 밖의 색은
// 엔진이 이 열 가지에서 계산한다(`userThemeDerive.ts`).
//
// 이 파일은 **기록만** 다룬다(읽기 · 정규화 · 상한 · 쓰기). 파생 엔진을 가져오지 않는다: 웹 메인 번들이 목록을 읽어도
// 엔진(지연 청크)이 따라 오지 않게 하려는 것이다.
//
// 저장은 이 기기(`momo.web.userThemes.v1`, ADR-0174 D3)이고 상한은 20개 · 개당 8KB다(ADR-0189 증보 3 D7). 입력은 믿지
// 않는다: 색은 `#RRGGBB`만(대문자로 저장), 이름은 제어 문자를 빼고 1~40자, 모르는 열쇠는 버린다. 어떤 값도 CSS 글로
// 그대로 나가지 않는다(엔진이 색을 다시 직렬화한다).
// =============================================================================

import { normalizeSignal, type SignalChoice } from "./appearance";
import { parseHex } from "./color";
import { THEME_REF_ID_MAX, THEME_REF_ID_RE, splitThemeRef, type ThemeRef } from "./themeResolve";
import { MODES, isThemeId, type Mode, type ThemeId } from "./themes";

export const WEB_USER_THEMES_ENTRY = "momo.web.userThemes.v1";
export const USER_THEME_MAX = 20;
export const USER_THEME_MAX_BYTES = 8192;
export const USER_THEME_NAME_MAX = 40;

/** 모드별로 고치는 아홉 역할(§11.4의 `overrides` 허용 키). */
export const USER_THEME_OVERRIDE_KEYS = [
  "canvas",
  "surface",
  "ink",
  "ink-muted",
  "agent",
  "ok",
  "warn",
  "danger",
  "band",
] as const;
export type UserThemeOverrideKey = (typeof USER_THEME_OVERRIDE_KEYS)[number];

/** 편집기의 열 줄, 위에서 아래 차례(시안 4 C2): 강조색 · 바닥 · 면 · 글자 · 보조 글자 · 에이전트 · 정상 · 주의 · 위험 · 사이드바. */
export const USER_THEME_ROLES = ["signal", ...USER_THEME_OVERRIDE_KEYS] as const;
export type UserThemeRole = (typeof USER_THEME_ROLES)[number];

export type ModeOverrides = Readonly<Partial<Record<UserThemeOverrideKey, string>>>;
export type UserThemeOverrides = Readonly<Partial<Record<Mode, ModeOverrides>>>;

/** 내 테마가 딛는 바탕: 첫 파티 id 또는 카탈로그 참조. 내 테마 위에 내 테마를 쌓지 않는다. */
export type UserThemeBase = ThemeId | `catalog:${string}`;

export interface UserTheme {
  /** `user:<id>`의 id(카탈로그와 같은 문법). */
  readonly id: string;
  readonly name: string;
  readonly base: UserThemeBase;
  readonly signal: SignalChoice;
  readonly overrides: UserThemeOverrides;
}

export function isUserThemeBase(value: unknown): value is UserThemeBase {
  if (isThemeId(value)) return true;
  return splitThemeRef(value)?.namespace === "catalog";
}

/** 테마 참조가 가리키는 내 테마 id. `user:`가 아니면 `null`. */
export function userThemeIdOf(ref: ThemeRef): string | null {
  const parts = splitThemeRef(ref);
  return parts?.namespace === "user" ? parts.id : null;
}

export function userThemeRef(id: string): ThemeRef {
  return `user:${id}`;
}

// 제어 문자(C0 · DEL · C1)와 방향 바꿈 문자. 이름은 글자로만 그리지만 줄을 깨거나 글 방향을 뒤집지 않게 뺀다.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** 이름: 제어 문자를 빼고 공백을 한 칸으로 줄인 1~40자. 비거나 길면 `null`. */
export function normalizeUserThemeName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(CONTROL_RE, "").replace(/\s+/g, " ").trim();
  if (name.length === 0 || [...name].length > USER_THEME_NAME_MAX) return null;
  return name;
}

/** `#RRGGBB`만, 대문자로. 그 밖은 `null`. */
export function normalizeThemeHex(raw: unknown): string | null {
  return typeof raw === "string" && parseHex(raw) ? raw.trim().toUpperCase() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 모드 하나의 덮어쓰기: 허용 키 아홉의 `#RRGGBB`만 남긴다. */
export function normalizeModeOverrides(raw: unknown, keys: readonly UserThemeOverrideKey[] = USER_THEME_OVERRIDE_KEYS): ModeOverrides {
  if (!isRecord(raw)) return {};
  const out: Partial<Record<UserThemeOverrideKey, string>> = {};
  for (const key of keys) {
    const hex = normalizeThemeHex(raw[key]);
    if (hex !== null) out[key] = hex;
  }
  return out;
}

/** 모드별 덮어쓰기. 빈 모드는 키를 두지 않는다. */
export function normalizeOverrides(raw: unknown, keys?: readonly UserThemeOverrideKey[]): UserThemeOverrides {
  if (!isRecord(raw)) return {};
  const out: Partial<Record<Mode, ModeOverrides>> = {};
  for (const mode of MODES) {
    const one = normalizeModeOverrides(raw[mode], keys);
    if (Object.keys(one).length > 0) out[mode] = one;
  }
  return out;
}

export function isUserThemeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= THEME_REF_ID_MAX && THEME_REF_ID_RE.test(value);
}

/** 내 테마 하나를 읽는다. id · 이름 · 바탕 가운데 하나라도 틀리면 `null`(그 항목만 버린다). */
export function normalizeUserTheme(raw: unknown): UserTheme | null {
  if (!isRecord(raw)) return null;
  if (!isUserThemeId(raw.id)) return null;
  const name = normalizeUserThemeName(raw.name);
  if (name === null || !isUserThemeBase(raw.base)) return null;
  return { id: raw.id, name, base: raw.base, signal: normalizeSignal(raw.signal), overrides: normalizeOverrides(raw.overrides) };
}

/** 쓸 글. 키 순서는 고정이다. */
export function serializeUserTheme(theme: UserTheme): string {
  return JSON.stringify({ id: theme.id, name: theme.name, base: theme.base, signal: theme.signal, overrides: theme.overrides });
}

/** 저장소 원문을 목록으로. 깨진 항목은 버리고, 같은 id는 앞의 것만, 20개까지만 읽는다. */
export function parseUserThemes(raw: string | null | undefined): UserTheme[] {
  if (raw == null || raw === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const items = isRecord(parsed) && Array.isArray(parsed.themes) ? parsed.themes : [];
  const seen = new Set<string>();
  const out: UserTheme[] = [];
  for (const item of items) {
    const theme = normalizeUserTheme(item);
    if (!theme || seen.has(theme.id) || serializeUserTheme(theme).length > USER_THEME_MAX_BYTES) continue;
    seen.add(theme.id);
    out.push(theme);
    if (out.length >= USER_THEME_MAX) break;
  }
  return out;
}

export function serializeUserThemes(list: readonly UserTheme[]): string {
  return `{"v":1,"themes":[${list.map(serializeUserTheme).join(",")}]}`;
}

export type SaveUserThemeRefusal = "full" | "too-large" | "invalid";

/**
 * 목록에 넣는다. 같은 id가 있으면 그 자리를 바꾸고(고치기), 없으면 끝에 더한다. 21번째는 거절이다(`full`).
 * 넣는 값은 다시 정규화한다: 부르는 쪽이 틀린 값을 넘겨도 목록에는 정규화된 값만 선다.
 */
export function saveUserTheme(
  list: readonly UserTheme[],
  theme: UserTheme
): { ok: true; list: UserTheme[] } | { ok: false; reason: SaveUserThemeRefusal } {
  const normalized = normalizeUserTheme(theme);
  if (!normalized) return { ok: false, reason: "invalid" };
  if (serializeUserTheme(normalized).length > USER_THEME_MAX_BYTES) return { ok: false, reason: "too-large" };
  const index = list.findIndex((item) => item.id === normalized.id);
  if (index >= 0) return { ok: true, list: list.map((item, i) => (i === index ? normalized : item)) };
  if (list.length >= USER_THEME_MAX) return { ok: false, reason: "full" };
  return { ok: true, list: [...list, normalized] };
}

export function removeUserTheme(list: readonly UserTheme[], id: string): UserTheme[] {
  return list.filter((item) => item.id !== id);
}

/** 새 내 테마의 id: 쓰이지 않은 가장 작은 `mine-<n>`. */
export function nextUserThemeId(list: readonly UserTheme[]): string {
  const used = new Set(list.map((item) => item.id));
  for (let n = 1; ; n++) if (!used.has(`mine-${n}`)) return `mine-${n}`;
}
