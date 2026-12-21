// =============================================================================
// 세팅 파일 `oort-theme` v1 — 지금 모양 하나를 파일로 내보내고 가져오기 (#6243, ADR-0186 증보 2026-12-03 A C10-21 · C10-24,
// C10-6 「테마 파일은 값 표일 뿐」, 값 문서 `docs/design-system/themes-2.0.md` §11.4).
//
// 파일은 **값 표**다. 닫힌 열쇠의 값만 꺼내 다시 만들고, 원문의 문자열이 CSS · HTML · 주소로 가는 길은 없다. 읽는 차례는 C10-6 2:
//   ① UTF-8 바이트 수(8,192 넘으면 풀지 않는다) ② 깊이 8 · 열쇠 64 ③ `format` · `version` ④ 닫힌 열쇠만 꺼내고 나머지는 이름을 적어
//   버린다 ⑤ 값마다 꾸미기 지도의 바깥 값 판정(`acceptsCustomizeValue(…, "outside")`) ⑥ 색은 파생 엔진(`themeFileColors.ts`).
// 세 갈래를 가른다: **없는 열쇠**는 받는 기기의 값을 건드리지 않고, **모르는 열쇠**는 버리고 이름을 알리고, **아는 열쇠의 틀린 값**은
// 파일 전체를 거절한다(반쪽만 입히지 않는다). 어느 걸음에서도 던지지 않는다.
//
// 담는 것(이 빌드가 아는 칸, 기본값까지): 바탕(`extends`) · 색 모드 · 강조색 · 모드별 고친 색 아홉(사이드바 포함) · 배경(없음 · 단색 ·
// 기본 제공, 대화 뒤에도 깔기) · 글자 크기 · 밀도 · 본문과 코드 글꼴 **이름**. 담지 않는 것: 저장한 내 테마 목록 · `user:` 참조 · 표식
// (누가 · 언제) · 사진(어떤 길로도) · 유리 · 말풍선 배치 · 그 밖의 설정. 사진을 쓰는 기기의 파일에는 배경 칸이 통째로 없다.
//
// 이 파일은 파생 엔진을 가져오지 않는다(폰과 웹 메인 번들이 가볍게 읽게). 색 판정은 `themeFileColors.ts`가 한다.
// =============================================================================

import {
  FONT_SIZE_IDS,
  normalizeFontSize,
  normalizeScheme,
  normalizeSignal,
  type AppearanceOverrides,
  type FontSizeId,
  type SchemeChoice,
  type SignalChoice,
  type WallpaperRef,
  type WebAppearance,
} from "./appearance";
import { CUSTOMIZE_MAP, acceptsCustomizeValue, type CustomizeItemId } from "./customizeMap";
import { DENSITY_DISPLAY_ORDER, normalizeDensity, type DensityId } from "./density";
import { normalizeFontName, parseFontName } from "./fontName";
import { splitThemeRef, type ThemeRef } from "./themeResolve";
import { SEED_KEYS } from "./themeSeed";
import { MODES, isThemeId, type Mode } from "./themes";
import {
  USER_THEME_NAME_MAX,
  USER_THEME_OVERRIDE_KEYS,
  isUserThemeBase,
  isUserThemeId,
  normalizeThemeHex,
  normalizeUserThemeName,
  userThemeIdOf,
  type ModeOverrides,
  type UserTheme,
  type UserThemeBase,
  type UserThemeOverrideKey,
  type UserThemeOverrides,
} from "./userTheme";

export const THEME_FILE_FORMAT = "oort-theme";
export const THEME_FILE_VERSION = 1;
/** 파일 이름 끝(ADR-0186 C10-6 4). */
export const THEME_FILE_EXTENSION = ".oort-theme.json";
/** 사진 없는 파일의 상한: UTF-8 8,192바이트 · 깊이 8 · 열쇠 64(C10-24 표). */
export const THEME_FILE_MAX_BYTES = 8192;
export const THEME_FILE_MAX_DEPTH = 8;
export const THEME_FILE_MAX_KEYS = 64;
/** 내보낸 파일의 `id`(기기 안의 테마 id를 싣지 않는다). */
export const THEME_FILE_DEFAULT_ID = "look";

/** 배경 칸: `null`은 「없음」이다. 사진 갈래는 이 표에 없다. */
export type ThemeFileWallpaper = null | { kind: "solid" | "preset"; id: string; behindConversation?: boolean };

export interface ThemeFileText {
  fontSize?: FontSizeId;
  density?: DensityId;
  /** `null`은 시스템 서체(빈 이름)다. */
  fontSans?: string | null;
  fontMono?: string | null;
}

/** 파일에서 읽은 값. 선택 칸이 `undefined`이면 파일에 그 칸이 없었다(받는 기기의 값을 건드리지 않는다). */
export interface ThemeFileLook {
  id: string;
  name: string;
  base: UserThemeBase;
  scheme?: SchemeChoice;
  signal?: SignalChoice;
  overrides?: UserThemeOverrides;
  wallpaper?: ThemeFileWallpaper;
  text?: ThemeFileText;
}

/** 거절한 걸음(화면 문장은 `too-large` 하나와 나머지 「읽을 수 없어요」 둘로 갈린다). */
export type ThemeFileStep = "size" | "json" | "depth" | "keys" | "format" | "value";

export type ThemeFileRead =
  | { ok: true; look: ThemeFileLook; nameAdjusted: boolean; /** 버린 모르는 열쇠의 이름(점으로 이은 경로, 파일에 나온 차례). */ dropped: string[] }
  | { ok: false; step: ThemeFileStep; /** `value`일 때 틀린 열쇠의 경로. */ key?: string };

// ---- 읽기 -------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function utf8Bytes(text: string): number {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** 파일 텍스트의 UTF-8 바이트 수(받기 전 크기 · 내보낸 크기 모두 이 수로 잰다). */
export function themeFileBytes(text: string): number {
  return utf8Bytes(text);
}

/** 깊이(맨 위 객체 = 1)와 모든 객체의 열쇠 수 합. 상한을 넘는 순간 멈춘다. */
function measure(root: unknown): "depth" | "keys" | null {
  let keys = 0;
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 1 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (value === null || typeof value !== "object") continue;
    if (depth > THEME_FILE_MAX_DEPTH) return "depth";
    const children = Array.isArray(value) ? value : Object.values(value);
    if (!Array.isArray(value)) {
      keys += Object.keys(value).length;
      if (keys > THEME_FILE_MAX_KEYS) return "keys";
    }
    for (const child of children) stack.push({ value: child, depth: depth + 1 });
  }
  return null;
}

// 보이지 않는 글자 · 글 방향을 바꾸는 글자 · 제어 문자. 파일의 이름에 있으면 지우지 않고 거절한다(C10-6 `name` 줄 [결정]).
// eslint-disable-next-line no-control-regex -- 파일 이름의 제어 문자는 정규화 전에 거절한다.
const INVISIBLE_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

/**
 * 파일 이름과 본문에 기기 경로나 주소를 싣지 않는다. 막는 것은 주소 · 경로의 **꼴**뿐이다: `://`, 낱말 머리의 `www.`,
 * 맨 앞의 빗금 · 역빗금 · 드라이브(`C:\`), 홈 참조(`~/` · 이름 전체가 `~` · `~이름`, `$HOME` · `%USERPROFILE%`).
 * 낱말 사이의 빗금(「2026/봄」)과 공백 낀 물결(「봄 ~ 여름」)은 보통 이름이라 지나간다 — 파일명은 따로 구분자를 바꾼다.
 */
function hasThemeFileReference(name: string): boolean {
  const s = name.trim();
  return (
    s.includes("://") ||
    /(?:^|\s)www\./i.test(s) ||
    /^(?:[\\/]|[A-Za-z]:[\\/]|~[\\/]|~[\w.-]*$)/.test(s) ||
    /\$HOME\b|\$\{HOME\}|%USERPROFILE%/i.test(s)
  );
}

export function normalizeThemeFileName(raw: unknown): string | null {
  if (typeof raw !== "string" || INVISIBLE_RE.test(raw) || hasThemeFileReference(raw)) return null;
  return normalizeUserThemeName(raw);
}

/** `extends`: `oort:<첫 파티 id>` 또는 이 빌드에 있는 `catalog:<id>`. */
function readBase(raw: unknown): UserThemeBase | null {
  if (typeof raw !== "string") return null;
  if (raw.startsWith("oort:")) {
    const id = raw.slice("oort:".length);
    return isThemeId(id) ? id : null;
  }
  return splitThemeRef(raw)?.namespace === "catalog" && isUserThemeBase(raw) ? raw : null;
}

/** 바탕을 파일 표기로. */
export function themeFileBaseRef(base: UserThemeBase): string {
  return isThemeId(base) ? `oort:${base}` : base;
}

/** 강조색: `null` · `{preset}` · `{custom: "#RRGGBB"}` 가운데 하나, 열쇠 하나. 그 밖은 틀린 값(`undefined`). */
function readSignal(raw: unknown): SignalChoice | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || Object.keys(raw).length !== 1) return undefined;
  if ("preset" in raw) {
    const read = normalizeSignal(raw);
    return read !== null && "preset" in read && read.preset === raw.preset ? read : undefined;
  }
  if ("custom" in raw && typeof raw.custom === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.custom)) return normalizeSignal(raw) ?? undefined;
  return undefined;
}

type Reader<T> = { ok: true; value: T } | { ok: false; key: string };
const bad = (key: string): { ok: false; key: string } => ({ ok: false, key });

function readOverrides(raw: unknown, dropped: string[]): Reader<UserThemeOverrides> {
  if (!isRecord(raw)) return bad("overrides");
  const out: Partial<Record<Mode, ModeOverrides>> = {};
  for (const key of Object.keys(raw)) {
    if (!(MODES as readonly string[]).includes(key)) dropped.push(`overrides.${key}`);
  }
  for (const mode of MODES) {
    if (!Object.hasOwn(raw, mode)) continue;
    const one = raw[mode];
    if (!isRecord(one)) return bad(`overrides.${mode}`);
    const roles: Partial<Record<UserThemeOverrideKey, string>> = {};
    for (const role of Object.keys(one)) {
      const path = `overrides.${mode}.${role}`;
      if (!(USER_THEME_OVERRIDE_KEYS as readonly string[]).includes(role)) {
        dropped.push(path);
        continue;
      }
      let value = one[role];
      // 바닥은 정지점 1~3(값 문서 §11.4). 이 빌드는 한 색만 그린다: 한 점은 그 색, 여러 점은 모르는 값으로 버린다.
      if (role === "canvas" && Array.isArray(value)) {
        if (value.length === 0 || value.length > 3) return bad(path);
        if (value.length > 1) {
          if (!value.every((stop) => typeof stop === "string" && /^#[0-9a-fA-F]{6}$/.test(stop))) return bad(path);
          dropped.push(path);
          continue;
        }
        value = value[0];
      }
      if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) return bad(path);
      roles[role as UserThemeOverrideKey] = normalizeThemeHex(value)!;
    }
    if (Object.keys(roles).length > 0) out[mode] = roles;
  }
  return { ok: true, value: out };
}

const WALLPAPER_SHAPE = CUSTOMIZE_MAP.wallpaper.shape;

function readWallpaper(raw: unknown): Reader<ThemeFileWallpaper> {
  if (!isRecord(raw)) return bad("wallpaper");
  if (raw.kind === "none" && Object.keys(raw).length === 1) return { ok: true, value: null };
  const { behindConversation, ...ref } = raw;
  if (behindConversation !== undefined && typeof behindConversation !== "boolean") return bad("wallpaper.behindConversation");
  // 사진(`image`)은 바깥 값으로 받지 않는다(꾸미기 지도의 `deviceOnly`). 주소 · 바이트 · 모르는 열쇠가 붙은 값도 여기서 떨어진다.
  if ((ref.kind !== "solid" && ref.kind !== "preset") || !acceptsCustomizeValue(WALLPAPER_SHAPE, ref, "outside")) return bad("wallpaper");
  return { ok: true, value: { kind: ref.kind, id: ref.id as string, ...(behindConversation === undefined ? {} : { behindConversation }) } };
}

/** 글꼴 이름: `null`(시스템 서체) 또는 설정의 글꼴 이름 규칙을 지나는 이름. */
function readFont(raw: unknown, key: string): Reader<string | null> {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") return bad(key);
  const parsed = parseFontName(raw);
  return parsed.ok ? { ok: true, value: parsed.name ?? null } : bad(key);
}

function readText(raw: unknown, dropped: string[]): Reader<ThemeFileText> {
  if (!isRecord(raw)) return bad("text");
  const out: ThemeFileText = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    switch (key) {
      case "fontSize":
        if (!(FONT_SIZE_IDS as readonly unknown[]).includes(value)) return bad("text.fontSize");
        out.fontSize = value as FontSizeId;
        break;
      case "density":
        if (!(DENSITY_DISPLAY_ORDER as readonly unknown[]).includes(value)) return bad("text.density");
        out.density = value as DensityId;
        break;
      case "fontSans":
      case "fontMono": {
        const font = readFont(value, `text.${key}`);
        if (!font.ok) return font;
        out[key] = font.value;
        break;
      }
      default:
        dropped.push(`text.${key}`);
    }
  }
  return { ok: true, value: out };
}

/** 바탕 참조와 함께 온 씨앗도 모드별 표의 필수 색과 선택 색을 모두 검사한다. */
function invalidSeedKey(raw: unknown, dropped: string[]): string | null {
  if (!isRecord(raw) || !MODES.some((mode) => Object.hasOwn(raw, mode))) return "seed";
  for (const [mode, colors] of Object.entries(raw)) {
    const path = `seed.${mode}`;
    if (!(MODES as readonly string[]).includes(mode)) {
      dropped.push(path);
      continue;
    }
    if (!isRecord(colors)) return path;
    for (const required of ["bg", "fg"]) if (!Object.hasOwn(colors, required)) return `${path}.${required}`;
    for (const [role, value] of Object.entries(colors)) {
      if (!(SEED_KEYS as readonly string[]).includes(role)) dropped.push(`${path}.${role}`);
      else if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) return `${path}.${role}`;
    }
  }
  return null;
}

/** 모르는 열쇠가 중첩 객체이면 잎 열쇠까지 점으로 이은 경로로 버린다(빈 객체 · `__proto__`는 그 열쇠 이름 그대로). */
function collectDropped(prefix: string, value: unknown, dropped: string[]): void {
  if (prefix !== "__proto__" && isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0) {
      for (const child of keys) collectDropped(`${prefix}.${child}`, value[child], dropped);
      return;
    }
  }
  dropped.push(prefix);
}

/**
 * 파일 텍스트를 읽는다. 던지지 않는다. 받기 전 크기는 부르는 쪽이 파일 메타데이터로 먼저 거를 수 있고, 여기서도 다시 잰다.
 */
export function readThemeFile(text: string): ThemeFileRead {
  if (typeof text !== "string" || utf8Bytes(text) > THEME_FILE_MAX_BYTES) return { ok: false, step: "size" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, step: "json" };
  }
  if (!isRecord(parsed)) return { ok: false, step: "json" };
  const over = measure(parsed);
  if (over) return { ok: false, step: over };
  if (parsed.format !== THEME_FILE_FORMAT || parsed.version !== THEME_FILE_VERSION) return { ok: false, step: "format" };
  if (!isUserThemeId(parsed.id)) return { ok: false, step: "value", key: "id" };
  const nameAdjusted = typeof parsed.name === "string" && !INVISIBLE_RE.test(parsed.name) && hasThemeFileReference(parsed.name);
  const name = nameAdjusted ? THEME_FILE_DEFAULT_ID : normalizeThemeFileName(parsed.name);
  if (name === null) return { ok: false, step: "value", key: "name" };
  // `extends`와 `seed` 가운데 하나는 있어야 한다. 이 빌드의 내 테마는 바탕 참조 위에만 서므로 씨앗만 든 파일은 받지 못한다.
  const base = readBase(parsed.extends);
  if (base === null) return { ok: false, step: "value", key: Object.hasOwn(parsed, "extends") ? "extends" : "seed" };

  const dropped: string[] = [];
  const look: ThemeFileLook = { id: parsed.id, name, base };
  for (const key of Object.keys(parsed)) {
    const value = parsed[key];
    switch (key) {
      case "format":
      case "version":
      case "id":
      case "name":
      case "extends":
        break;
      case "author":
      case "license":
        if (typeof value !== "string" || [...value].length > USER_THEME_NAME_MAX) return { ok: false, step: "value", key };
        break;
      case "seed": {
        const invalid = invalidSeedKey(value, dropped);
        if (invalid) return { ok: false, step: "value", key: invalid };
        break;
      }
      case "scheme":
        if (value !== "system" && value !== "light" && value !== "dark") return { ok: false, step: "value", key };
        look.scheme = normalizeScheme(value);
        break;
      case "signal": {
        const signal = readSignal(value);
        if (signal === undefined) return { ok: false, step: "value", key };
        look.signal = signal;
        break;
      }
      case "overrides": {
        const read = readOverrides(value, dropped);
        if (!read.ok) return { ok: false, step: "value", key: read.key };
        if (hasOverrides(read.value)) look.overrides = read.value;
        break;
      }
      case "wallpaper": {
        const read = readWallpaper(value);
        if (!read.ok) return { ok: false, step: "value", key: read.key };
        look.wallpaper = read.value;
        break;
      }
      case "text": {
        const read = readText(value, dropped);
        if (!read.ok) return { ok: false, step: "value", key: read.key };
        look.text = read.value;
        break;
      }
      default:
        collectDropped(key, value, dropped);
    }
  }
  return { ok: true, look, dropped, nameAdjusted };
}

// ---- 내보내기 ----------------------------------------------------------------

export type ThemeFileExport =
  | {
      ok: true;
      /** 파일 본문(UTF-8 JSON). */
      text: string;
      bytes: number;
      /** 사진 · 움직이는 배경을 써서 배경 칸을 통째로 뺐다(내보낼 때 한 줄로 알린다). */
      omittedBackground: boolean;
    }
  | { ok: false; reason: "name" | "too-large" | "base" };

function bandOf(overrides: AppearanceOverrides | undefined): UserThemeOverrides {
  const out: Partial<Record<Mode, ModeOverrides>> = {};
  if (overrides?.light) out.light = { band: overrides.light.band };
  if (overrides?.dark) out.dark = { band: overrides.dark.band };
  return out;
}

/** 내 테마의 고친 색 위에 지금 모양의 사이드바 띠를 얹는다(적용기 `lookVarsFor`의 `withBands`와 같은 차례: 띠가 이긴다). */
function flattenOverrides(theme: UserThemeOverrides, bands: UserThemeOverrides): UserThemeOverrides {
  const out: Partial<Record<Mode, ModeOverrides>> = {};
  for (const mode of MODES) {
    const merged = { ...theme[mode], ...bands[mode] };
    if (Object.keys(merged).length > 0) out[mode] = merged;
  }
  return out;
}

/** 쓰는 차례가 고정된 모드별 색(역할 차례 = 편집기 차례). */
function orderedOverrides(overrides: UserThemeOverrides): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const mode of MODES) {
    const one = overrides[mode];
    if (!one) continue;
    const roles: Record<string, string> = {};
    for (const role of USER_THEME_OVERRIDE_KEYS) if (one[role] !== undefined) roles[role] = one[role]!;
    if (Object.keys(roles).length > 0) out[mode] = roles;
  }
  return out;
}

function wallpaperOut(ref: WallpaperRef | undefined, behindConversation?: boolean): { value?: Record<string, unknown>; omitted: boolean } {
  if (ref === undefined) return { value: { kind: "none" }, omitted: false };
  if (ref.kind === "image") return { omitted: true };
  const plain = { kind: ref.kind, id: ref.id };
  if (!acceptsCustomizeValue(WALLPAPER_SHAPE, plain, "outside")) return { value: { kind: "none" }, omitted: false };
  return { value: { ...plain, ...(behindConversation === undefined ? {} : { behindConversation }) }, omitted: false };
}

/** 이 기기가 아는 칸의 값(웹은 전부, 폰은 넷). `undefined`인 칸은 파일에 적지 않는다. */
interface FileBody {
  base: UserThemeBase;
  id: string;
  scheme?: SchemeChoice;
  signal?: SignalChoice;
  overrides?: UserThemeOverrides;
  wallpaper: ReturnType<typeof wallpaperOut>;
  text?: Required<ThemeFileText>;
}

function writeFile(name: string, body: FileBody): ThemeFileExport {
  const fileName = normalizeThemeFileName(name);
  if (fileName === null) return { ok: false, reason: "name" };
  const out: Record<string, unknown> = {
    format: THEME_FILE_FORMAT,
    version: THEME_FILE_VERSION,
    id: isUserThemeId(body.id) ? body.id : THEME_FILE_DEFAULT_ID,
    name: fileName,
    extends: themeFileBaseRef(body.base),
  };
  if (body.scheme !== undefined) out.scheme = body.scheme;
  if (body.signal !== undefined) out.signal = body.signal;
  if (body.overrides !== undefined) out.overrides = orderedOverrides(body.overrides);
  if (body.wallpaper.value) out.wallpaper = body.wallpaper.value;
  if (body.text !== undefined) out.text = body.text;
  const text = `${JSON.stringify(out, null, 2)}\n`;
  const bytes = utf8Bytes(text);
  if (bytes > THEME_FILE_MAX_BYTES) return { ok: false, reason: "too-large" };
  return { ok: true, text, bytes, omittedBackground: body.wallpaper.omitted };
}

/**
 * 웹 · 데스크탑: **마지막으로 적용한 모양**(`appearance`)을 파일 하나로. 내 테마를 쓰면 그 바탕과 고친 색을 풀어 쓴다(`userTheme`은
 * 부르는 쪽이 `appearance.theme`의 `user:` id로 찾은 기록, 없으면 `null`). 아는 칸은 기본값까지 적는다. 입어 보는 값은 이 레코드에
 * 없으므로 실리지 않는다.
 */
export function exportWebThemeFile(appearance: WebAppearance, userTheme: UserTheme | null, name: string): ThemeFileExport {
  const userId = userThemeIdOf(appearance.theme);
  let base: UserThemeBase;
  let overrides: UserThemeOverrides;
  if (userId !== null) {
    if (!userTheme || userTheme.id !== userId) return { ok: false, reason: "base" };
    base = userTheme.base;
    overrides = flattenOverrides(userTheme.overrides, bandOf(appearance.overrides));
  } else {
    if (!isUserThemeBase(appearance.theme)) return { ok: false, reason: "base" };
    base = appearance.theme;
    overrides = bandOf(appearance.overrides);
  }
  return writeFile(name, {
    base,
    // 이 기기의 내 테마 id는 싣지 않는다.
    id: THEME_FILE_DEFAULT_ID,
    scheme: normalizeScheme(appearance.scheme),
    signal: normalizeSignal(appearance.signal),
    overrides,
    wallpaper: wallpaperOut(appearance.wallpaper, appearance.wallpaper?.behindConversation === true),
    text: {
      fontSize: normalizeFontSize(appearance.fontSize),
      density: normalizeDensity(appearance.density),
      fontSans: normalizeFontName(appearance.fontSans) ?? null,
      fontMono: normalizeFontName(appearance.fontMono) ?? null,
    },
  });
}

/** 폰이 아는 넷(색 모드 · 테마 · 강조색 · 배경). 배경의 `photo`는 사진 갈래라 칸째 빠진다. */
export interface PhoneLook {
  scheme: SchemeChoice;
  theme: ThemeRef;
  signal: SignalChoice;
  background: { kind: "none" } | { kind: "solid" | "preset"; id: string } | { kind: "photo" };
}

/** 폰: 아는 넷만 담는다(고친 색 · 글자 칸은 적지 않는다 — 받는 맥은 그 칸을 지금 값 그대로 둔다). */
export function exportPhoneThemeFile(look: PhoneLook, name: string): ThemeFileExport {
  if (!isUserThemeBase(look.theme)) return { ok: false, reason: "base" };
  const wallpaper: WallpaperRef | undefined =
    look.background.kind === "none" ? undefined : look.background.kind === "photo" ? { kind: "image" } : { kind: look.background.kind, id: look.background.id };
  return writeFile(name, { base: look.theme, id: THEME_FILE_DEFAULT_ID, scheme: normalizeScheme(look.scheme), signal: normalizeSignal(look.signal), wallpaper: wallpaperOut(wallpaper) });
}

/** 파일 이름: 붙인 이름 그대로 + `.oort-theme.json`. 파일 시스템이 싫어하는 글자만 바꾼다. */
export function themeFileNameFor(name: string): string {
  const safe = (normalizeThemeFileName(name) ?? THEME_FILE_DEFAULT_ID).replace(/[\\/:*?"<>|]/g, "-");
  return `${safe}${THEME_FILE_EXTENSION}`;
}

// ---- 가져와서 입히기(웹 · 데스크탑) ---------------------------------------------

/** 받는 기기의 지금 값 가운데 계획이 보는 것. */
export type ThemeFileReceiver = Pick<WebAppearance, "signal" | "wallpaper" | "overrides">;

export interface ThemeFileApplyPlan {
  /** 색 판정에 쓰는 모양. 고친 색이 있으면 새 id로 저장하고, 없으면 바탕을 바로 고른다. */
  theme: Omit<UserTheme, "id" | "marks">;
  /** 내 테마를 고른 뒤 지금 모양에 얹는 값. 열쇠가 없는 칸은 받는 기기의 값 그대로다. */
  patch: Partial<Pick<WebAppearance, "scheme" | "signal" | "wallpaper" | "fontSize" | "density" | "fontSans" | "fontMono" | "overrides">>;
  /** 이 기기의 사진 배경을 지키느라 파일의 배경 칸을 건너뛰었다(「배경은 지금 쓰는 내 사진 그대로 뒀어요.」). */
  keptPhoto: boolean;
}

/**
 * 읽은 파일을 이 기기에 입힐 계획. 순수하다(저장 · 화면은 부르는 쪽). `keepFontSize`는 남이 건넨 카드의 길이다(C10-21: 남의 카드는
 * 내 글자 크기를 지킨다, 내 파일은 입힌다) — 이 칸(파일 가져오기)은 `false`로 부른다.
 */
export function planThemeFileApply(look: ThemeFileLook, receiver: ThemeFileReceiver, options: { keepFontSize?: boolean } = {}): ThemeFileApplyPlan {
  const signal = look.signal !== undefined ? look.signal : normalizeSignal(receiver.signal);
  const patch: ThemeFileApplyPlan["patch"] = {};
  if (look.signal !== undefined) patch.signal = look.signal;
  if (look.scheme !== undefined) patch.scheme = look.scheme;
  // 띠(사이드바 색)만 든 파일은 내 테마를 만들지 않는다: 보낸 기기와 같은 길(기본 제공 팔레트 + 띠)로 서야 왕복한 화면 색이 같다.
  // 그때 띠는 지금 모양에 얹고(파일에 띠가 없는 모드는 받는 기기 값 그대로), 색 판정 · 저장에 쓰는 모양에서는 뺀다.
  const bandOnly = MODES.every((mode) => Object.keys(look.overrides?.[mode] ?? {}).every((key) => key === "band"));
  for (const mode of MODES) {
    const band = look.overrides?.[mode]?.band;
    if (band === undefined) continue;
    if (bandOnly) {
      patch.overrides ??= { ...receiver.overrides };
      patch.overrides[mode] = { band };
    } else if (receiver.overrides?.[mode]) {
      // 파일에 든 띠는 내 테마에서 읽는다. 그 모드의 기기 띠만 걷어 새 띠가 보이게 한다.
      patch.overrides ??= { ...receiver.overrides };
      delete patch.overrides[mode];
    }
  }
  let keptPhoto = false;
  if (look.wallpaper !== undefined) {
    if (receiver.wallpaper?.kind === "image") keptPhoto = true;
    else if (look.wallpaper === null) patch.wallpaper = undefined;
    else {
      const behindConversation = look.wallpaper.behindConversation ?? receiver.wallpaper?.behindConversation;
      patch.wallpaper = { kind: look.wallpaper.kind, id: look.wallpaper.id, ...(behindConversation ? { behindConversation: true } : {}) };
    }
  }
  const text = look.text ?? {};
  if (text.fontSize !== undefined && options.keepFontSize !== true) patch.fontSize = text.fontSize;
  if (text.density !== undefined) patch.density = text.density;
  if (text.fontSans !== undefined) patch.fontSans = text.fontSans ?? undefined;
  if (text.fontMono !== undefined) patch.fontMono = text.fontMono ?? undefined;
  return { theme: { name: look.name, base: look.base, signal, overrides: bandOnly ? {} : (look.overrides ?? {}) }, patch, keptPhoto };
}

/** 파일에 든 칸을 꾸미기 지도의 항목 id로(가져오기 창의 「받은 것」 · 폰의 「건너뛴 칸」 이름). */
export function themeFileItems(look: ThemeFileLook): CustomizeItemId[] {
  const items: CustomizeItemId[] = ["theme"];
  if (look.scheme !== undefined) items.push("scheme");
  if (look.signal !== undefined) items.push("accent");
  if (look.overrides !== undefined && hasOverrides(look.overrides, ["band"])) items.push("myThemes");
  if (look.overrides !== undefined && MODES.some((mode) => look.overrides?.[mode]?.band !== undefined)) items.push("sidebarColor");
  if (look.wallpaper !== undefined) items.push("wallpaper");
  for (const key of ["fontSize", "density", "fontSans", "fontMono"] as const) if (look.text?.[key] !== undefined) items.push(key);
  return items;
}

/** 모드 어디든 고친 색이 하나라도 있나(`except` 역할은 세지 않는다). */
function hasOverrides(overrides: UserThemeOverrides, except: readonly UserThemeOverrideKey[] = []): boolean {
  return MODES.some((mode) => Object.keys(overrides[mode] ?? {}).some((role) => !except.includes(role as UserThemeOverrideKey)));
}

/** 고친 색 수(모드마다 센다) — 요약 줄 「색 N개를 고쳤어요」. */
export function themeFileOverrideCount(overrides: UserThemeOverrides | undefined): number {
  return MODES.reduce((sum, mode) => sum + Object.keys(overrides?.[mode] ?? {}).length, 0);
}

// ---- 폰이 입는 길 (C10-21 셋째 줄, C10-26 폰 칸) --------------------------------

export type PhoneThemeFilePlan =
  /** 모드별 고친 색(사이드바 포함)이 한 칸이라도 있다: 미리보기와 「색을 고친 테마는 맥·웹에서 적용할 수 있어요.」뿐, 조작 0개. */
  | { kind: "view-only" }
  | {
      kind: "apply";
      /** 폰이 아는 넷 가운데 파일에 든 칸만. 테마는 늘 든다. */
      patch: { theme: ThemeRef; scheme?: SchemeChoice; signal?: SignalChoice; background?: { kind: "none" } | { kind: "solid" | "preset"; id: string } };
      /** 파일에 있지만 폰이 입지 못하는 칸(꾸미기 지도 id, 「이 폰에 없는 N개」 한 줄의 이름). */
      skipped: CustomizeItemId[];
    };

/** 폰: 읽은 파일을 폰이 입을 수 있는가. 이 빌드에 없는 바탕은 읽기(`readThemeFile`)에서 이미 거절됐다. */
export function planPhoneThemeFile(look: ThemeFileLook): PhoneThemeFilePlan {
  if (look.overrides !== undefined && hasOverrides(look.overrides)) return { kind: "view-only" };
  const patch: Extract<PhoneThemeFilePlan, { kind: "apply" }>["patch"] = { theme: look.base };
  if (look.scheme !== undefined) patch.scheme = look.scheme;
  if (look.signal !== undefined) patch.signal = look.signal;
  const skipped: CustomizeItemId[] = [];
  if (look.wallpaper !== undefined) {
    patch.background = look.wallpaper === null ? { kind: "none" } : { kind: look.wallpaper.kind, id: look.wallpaper.id };
    if (look.wallpaper?.behindConversation) skipped.push("conversationBackdrop");
  }
  for (const key of ["fontSize", "density", "fontSans", "fontMono"] as const) if (look.text?.[key] !== undefined) skipped.push(key);
  return { kind: "apply", patch, skipped };
}
