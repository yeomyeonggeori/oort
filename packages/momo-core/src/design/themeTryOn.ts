// =============================================================================
// 세팅 입어 보기 · 적용 전 모양 되돌리기 코어 규칙 (#6245, ADR-0186 증보 2026-12-03 A C10-3 9 · C10-22 3 · 4 · C10-24 1).
//
// 입어 보기는 이 기기 메모리에만 둔다(저장 0건 · 서버 쓰기 0건). 10분이 지나거나 창을 닫거나 그만두기를 누르면
// 원래 모양으로 돌아온다. 다른 세팅을 입어 보거나 적용할 때의 기준은 늘 **마지막으로 저장한 모양**이다(임시 표시 위가 아니다).
// =============================================================================

import { changeAppearance, type WebAppearance } from "./appearance";
import { themeFileOverrideCount, type ThemeFileApplyPlan } from "./themeFile";
import { userThemeRef, type UserTheme } from "./userTheme";

/** 입어 보기 유지 시간: 10분(ADR-0186 C10-3 9 · C10-22 3). */
export const THEME_TRY_ON_DURATION_MS = 10 * 60 * 1000;

/** 입어 보기 중인 임시 내 테마의 메모리 전용 id(`momo.web.userThemes.v1`에는 절대 쓰지 않는다). */
export const THEME_TRY_ON_USER_ID = "tryon-preview";

/** 남은 시간(ms). 이미 지났으면 0이다. */
export function tryOnRemainingMs(expiresAtMs: number, nowMs: number): number {
  return Math.max(0, expiresAtMs - nowMs);
}

/** 만료 여부. `nowMs >= expiresAtMs`이면 만료다. */
export function isTryOnExpired(expiresAtMs: number, nowMs: number): boolean {
  return nowMs >= expiresAtMs;
}

/** 알약에 표시할 남은 시간(`mm:ss`, 올림 초). */
export function formatTryOnRemaining(remainingMs: number): { minutes: number; seconds: number; text: string } {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return { minutes, seconds, text: `${minutes}:${String(seconds).padStart(2, "0")}` };
}

export interface TryOnPreviewResult {
  readonly appearance: WebAppearance;
  /** 고친 색이 있는 세팅을 입어 볼 때만 메모리 전용 `UserTheme`를 돌려준다. 없으면 `null`. */
  readonly userTheme: UserTheme | null;
}

/**
 * 마지막으로 저장한 모양(`saved`) 위에 입어 보기 계획(`plan`)을 메모리에만 얹는다.
 * 저장소에 쓰지 않으며, `saved`를 변경하지 않는다.
 */
export function buildTryOnPreview(
  saved: WebAppearance,
  plan: ThemeFileApplyPlan,
  nowMs: number
): TryOnPreviewResult {
  const hasOverrides = themeFileOverrideCount(plan.theme.overrides) > 0;
  const userTheme: UserTheme | null = hasOverrides ? { id: THEME_TRY_ON_USER_ID, ...plan.theme } : null;
  const selected = userTheme ? userThemeRef(userTheme.id) : plan.theme.base;
  const appearance = changeAppearance(saved, { theme: selected, ...plan.patch }, "theme-file", nowMs);
  return { appearance, userTheme };
}

/**
 * 적용 직전 저장된 모양의 모든 변경 가능 칸을 스냅샷으로 뽑는다.
 * 「되돌리기」 한 번으로 `updateAppearance(snapshot)`에 넘기면 직전 모양으로 그대로 돌아온다(옵션 칸의 `undefined` 포함).
 */
export function appearanceSnapshotFields(state: WebAppearance): Partial<Omit<WebAppearance, "v" | "marks">> {
  return {
    scheme: state.scheme,
    theme: state.theme,
    signal: state.signal,
    density: state.density,
    fontSize: state.fontSize,
    threadLayout: state.threadLayout,
    prominentActive: state.prominentActive,
    glass: state.glass,
    wallpaper: state.wallpaper,
    animateWallpaper: state.animateWallpaper,
    fontSans: state.fontSans,
    fontMono: state.fontMono,
    bubble: state.bubble,
    overrides: state.overrides,
  };
}
