// =============================================================================
// 워크스페이스 기본 모양(ADR-0174 증보 2026-11-30 W, #7478 · #6656).
//
// 한 번도 모양을 고르지 않은 기기만 보고 있는 워크스페이스의 기본 모양(테마 · 강조색 · 배경화면)을
// 따른다. 색 모드(밝게 · 어둡게 · 시스템)는 기기와 사람의 성질이라 이 계약에 들어가지 않는다(W1).
// 서버는 문법만 검사하고, 실제 카탈로그 존재 여부는 받는 기기가 판정한다. 모르는 id는 해당 칸만
// 앱 기본으로 돌아간다.
// =============================================================================

import {
  hasChosenAppearance,
  normalizeAppearance,
  type AppearanceV2,
  type SignalChoice,
  type WallpaperRef,
  type WebAppearance,
} from "./appearance";
import { NO_BACKGROUND, type BackgroundChoice } from "./mobileBackground";
import { isSignalPresetId } from "./signalIds";
import { isCatalogId, type ThemeRef } from "./themeResolve";
import { DEFAULT_THEME_ID, isThemeId } from "./themes";
import { isPresetId, isSolidId } from "./wallpaper";

/** ADR-0174 W 빌드 상수: 닫으면 투영 칸(`defaultAppearance`)을 읽지 않는다. */
export const WORKSPACE_DEFAULT_APPEARANCE_ENABLED = true;

/** 서버 계약(`MAX_DEFAULT_APPEARANCE_ID_BYTES`, #6656)과 같은 64자 상한. */
export const WORKSPACE_DEFAULT_APPEARANCE_MAX_ID_BYTES = 64;

const APPEARANCE_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** `WorkspaceDto.defaultAppearance` / `PATCH …/settings`의 `default_appearance` 와이어 모양. */
export interface WorkspaceDefaultAppearance {
  theme?: string;
  accent?: string;
  wallpaper?: string;
}

function isValidSlug(raw: string): boolean {
  return raw.length > 0 && raw.length <= WORKSPACE_DEFAULT_APPEARANCE_MAX_ID_BYTES && APPEARANCE_SLUG_RE.test(raw);
}

function isValidThemeWire(raw: string): boolean {
  if (raw.length === 0 || raw.length > WORKSPACE_DEFAULT_APPEARANCE_MAX_ID_BYTES) return false;
  if (raw.startsWith("catalog:")) return isValidSlug(raw.slice("catalog:".length));
  return isValidSlug(raw);
}

function isValidWallpaperWire(raw: string): boolean {
  return raw !== "image" && raw !== "photo" && isValidSlug(raw);
}

/**
 * 서버 응답의 `defaultAppearance`를 안전하게 읽는다.
 * 닫힌 키(`theme` · `accent` · `wallpaper`)와 문법만 통과시키고, 남는 칸이 없으면 `undefined`다.
 */
export function parseWorkspaceDefaultAppearance(raw: unknown): WorkspaceDefaultAppearance | undefined {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const out: WorkspaceDefaultAppearance = {};
  if (typeof record.theme === "string" && isValidThemeWire(record.theme)) {
    out.theme = record.theme;
  }
  if (typeof record.accent === "string" && isValidSlug(record.accent)) {
    out.accent = record.accent;
  }
  if (typeof record.wallpaper === "string" && isValidWallpaperWire(record.wallpaper)) {
    out.wallpaper = record.wallpaper;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * 관리자가 고른 값을 `PATCH /v1/workspaces/{ws}/settings`의 `default_appearance` 바디로 만든다.
 * 색 모드는 싣지 않는다(W1). 셋 다 앱 기본(새벽하늘 · 기본 강조색 · 배경 없음)이면 `null`(키 삭제)을 돌려준다.
 */
export function buildWorkspaceDefaultAppearancePayload(input: {
  theme?: string | null;
  accent?: string | null;
  wallpaper?: string | null;
}): WorkspaceDefaultAppearance | null {
  const out: WorkspaceDefaultAppearance = {};
  const theme = typeof input.theme === "string" ? input.theme.trim() : "";
  if (theme !== "" && isValidThemeWire(theme)) {
    const known = isThemeId(theme) || (theme.startsWith("catalog:") && isCatalogId(theme.slice("catalog:".length)));
    if (known) out.theme = theme;
  }
  const accent = typeof input.accent === "string" ? input.accent.trim() : "";
  if (accent !== "" && accent !== "dawn" && isSignalPresetId(accent)) {
    out.accent = accent;
  }
  const wallpaper = typeof input.wallpaper === "string" ? input.wallpaper.trim() : "";
  if (wallpaper !== "" && (isSolidId(wallpaper) || isPresetId(wallpaper))) {
    out.wallpaper = wallpaper;
  }
  if (out.theme === DEFAULT_THEME_ID && out.accent === undefined && out.wallpaper === undefined) {
    return null;
  }
  return Object.keys(out).length === 0 ? null : out;
}

export function workspaceDefaultAppearanceEqual(
  a: WorkspaceDefaultAppearance | undefined | null,
  b: WorkspaceDefaultAppearance | undefined | null
): boolean {
  const na = a ?? undefined;
  const nb = b ?? undefined;
  return na?.theme === nb?.theme && na?.accent === nb?.accent && na?.wallpaper === nb?.wallpaper;
}

/** 모르는 테마 id · `user:` 참조는 앱 기본(`dawnsky`)으로 돌린다. */
export function resolveWorkspaceDefaultThemeRef(
  raw: string | undefined,
  hasCatalogEntry: (id: string) => boolean = isCatalogId
): ThemeRef {
  if (!raw) return DEFAULT_THEME_ID;
  if (isThemeId(raw)) return raw;
  if (raw.startsWith("catalog:")) {
    const id = raw.slice("catalog:".length);
    if (isValidSlug(id) && hasCatalogEntry(id)) return raw as ThemeRef;
  }
  return DEFAULT_THEME_ID;
}

/** 모르는 강조색 id · `#RRGGBB`는 앱 기본(`null`)으로 돌린다. */
export function resolveWorkspaceDefaultSignal(raw: string | undefined): SignalChoice {
  return isSignalPresetId(raw) ? { preset: raw } : null;
}

/** 모르는 배경 id · 사진 종류는 앱 기본(배경 없음, `undefined`)으로 돌린다. */
export function resolveWorkspaceDefaultWallpaperRef(raw: string | undefined): WallpaperRef | undefined {
  if (!raw) return undefined;
  if (isSolidId(raw)) return { kind: "solid", id: raw };
  if (isPresetId(raw)) return { kind: "preset", id: raw };
  return undefined;
}

/** 폰 배경화면 해석. 모르는 id · 사진 종류는 `NO_BACKGROUND`로 돌린다. */
export function resolveWorkspaceDefaultMobileBackground(raw: string | undefined): BackgroundChoice {
  if (!raw) return NO_BACKGROUND;
  if (isSolidId(raw)) return { kind: "solid", id: raw };
  if (isPresetId(raw)) return { kind: "preset", id: raw };
  return NO_BACKGROUND;
}

/**
 * 웹 · 데스크탑의 실효 모양.
 * 1) 내 값 있음(`hasChosenAppearance`) → 내 값, `following: false`
 * 2) 공간 값만 있음 → 공간 기본(모르는 칸은 앱 기본), `following: true`
 * 3) 둘 다 없음 → 앱 기본, `following: false`
 */
export function resolveWorkspaceDefaultForWeb(
  local: WebAppearance,
  workspaceDefault: WorkspaceDefaultAppearance | undefined,
  enabled: boolean = WORKSPACE_DEFAULT_APPEARANCE_ENABLED
): { effective: WebAppearance; following: boolean } {
  if (!enabled || hasChosenAppearance(local) || !workspaceDefault) {
    return { effective: local, following: false };
  }
  const theme = resolveWorkspaceDefaultThemeRef(workspaceDefault.theme);
  const signal = resolveWorkspaceDefaultSignal(workspaceDefault.accent);
  const wallpaper = resolveWorkspaceDefaultWallpaperRef(workspaceDefault.wallpaper);
  const effective = normalizeAppearance<ThemeRef>({
    ...local,
    theme,
    signal,
    wallpaper,
  });
  return { effective, following: true };
}

/**
 * 폰의 실효 모양과 배경.
 * 폰은 배경을 별도 키에 저장하므로 배경을 직접 고른 기기도 「내 값 있음」으로 본다.
 */
export function resolveWorkspaceDefaultForMobile(
  local: AppearanceV2<ThemeRef>,
  localBackground: BackgroundChoice,
  workspaceDefault: WorkspaceDefaultAppearance | undefined,
  options: {
    enabled?: boolean;
    hasCatalogEntry?: (id: string) => boolean;
  } = {}
): { appearance: AppearanceV2<ThemeRef>; background: BackgroundChoice; following: boolean } {
  const enabled = options.enabled ?? WORKSPACE_DEFAULT_APPEARANCE_ENABLED;
  if (!enabled || hasChosenAppearance(local) || localBackground.kind !== "none" || !workspaceDefault) {
    return { appearance: local, background: localBackground, following: false };
  }
  const theme = resolveWorkspaceDefaultThemeRef(workspaceDefault.theme, options.hasCatalogEntry);
  const signal = resolveWorkspaceDefaultSignal(workspaceDefault.accent);
  const background = resolveWorkspaceDefaultMobileBackground(workspaceDefault.wallpaper);
  const appearance = normalizeAppearance<ThemeRef>({
    ...local,
    theme,
    signal,
  });
  return { appearance, background, following: true };
}
