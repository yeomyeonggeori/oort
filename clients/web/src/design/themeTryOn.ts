import { useSyncExternalStore } from "react";
import type { ThemeFileApplyPlan } from "@momo/core/design/themeFile";
import {
  THEME_TRY_ON_DURATION_MS,
  appearanceSnapshotFields,
  buildTryOnPreview,
  type TryOnPreviewResult,
} from "@momo/core/design/themeTryOn";
import type { UserTheme, UserThemeOrigin } from "@momo/core/design/userTheme";
import { subscribeAccountErased } from "@/lib/session";
import {
  getAppearance,
  setAppearancePreview,
  subscribeTheme,
  updateAppearance,
  type AppearanceState,
} from "./theme";

// =============================================================================
// 세팅 입어 보기 · 적용 뒤 한 번 되돌리기 저장소 (#6245, ADR-0186 C10-3 9 · C10-22 3 · 4 · C10-24 1).
//
// 1. **입어 보기는 메모리에만 둔다.** `localStorage`(`momo.web.appearance.v2` · `userThemes.v1` · `theme.cache.v1`)와
//    서버 쓰기가 모두 0건이다. 10분 만료 · 창 닫기(`pagehide`) · 그만두기 · 계정 전환 중 먼저 온 때 원래 모양으로 돌아온다.
// 2. **기준은 늘 마지막으로 저장한 모양이다.** 입어 보기 중 다른 카드를 입어 보거나 적용해도 `getAppearance()`(저장된 모양)를
//    기준으로 삼는다. 임시 표시 위에서 덮어쓰지 않는다.
// 3. **적용 뒤 되돌리기.** 적용 직전 저장된 모양을 스냅샷으로 들고 있다가 「되돌리기」 한 번으로 복원한다(저장한 내 테마 항목은
//    목록에 그대로 남는다, C10-22 4).
// 4. **가벼운 모듈이다.** 파생 엔진이나 판정기를 정적으로 가져오지 않는다(메인 번들 예산 보호).
// =============================================================================

export interface TryOnSource {
  /** 이 입어 보기를 시작한 자리의 열쇠(예: `card:<attachmentId>` · `file:<name>`). */
  readonly key: string;
  /** 적용 시 다시 판정할 원문 텍스트. */
  readonly text: string;
  readonly fileName: string;
  readonly bytes: number;
  /** 남의 카드에서 시작했으면 `true`(글자 크기 지킴). */
  readonly keepFontSize: boolean;
  /** 적용할 때 내 테마에 남길 출처(이 기기에만 저장). */
  readonly origin: UserThemeOrigin;
}

export interface ActiveTryOn {
  readonly source: TryOnSource;
  readonly name: string;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
  readonly appearance: AppearanceState;
  readonly userTheme: UserTheme | null;
  readonly pillOpen: boolean;
}

export interface AppliedUndo {
  readonly sourceKey: string;
  readonly appliedName: string;
  /** 적용 직전 저장된 모양의 전체 필드 스냅샷. */
  readonly previous: Partial<Omit<AppearanceState, "v" | "marks">>;
  /** 알약 등 전역 자리에서 적용했을 때 전역 안내를 띄운다. */
  readonly showBar: boolean;
}

let active: ActiveTryOn | null = null;
let appliedUndo: AppliedUndo | null = null;
let revertedNotice = false;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
let suppressThemeReset = false;

const listeners = new Set<() => void>();
const undoListeners = new Set<() => void>();
const revertedListeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function notifyUndo(): void {
  for (const listener of undoListeners) listener();
}

function notifyReverted(): void {
  for (const listener of revertedListeners) listener();
}

function clearTimer(): void {
  if (expiryTimer !== null) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
}

/** 입어 보기를 끝내고 저장된 원래 모양으로 되돌린다(저장소 쓰기 0건). */
export function endThemeTryOn(): void {
  clearTimer();
  if (active === null) return;
  active = null;
  setAppearancePreview(null);
  notify();
}

/**
 * 세팅을 메모리에만 입어 본다(저장 0건).
 * 기준은 늘 마지막으로 저장한 모양(`getAppearance()`)이고, 10분이 지나면 자동으로 원래 모양으로 돌아온다.
 */
export function startThemeTryOn(
  plan: ThemeFileApplyPlan,
  name: string,
  source: TryOnSource,
  nowMs: number = Date.now()
): ActiveTryOn {
  clearTimer();
  const saved = getAppearance();
  const preview: TryOnPreviewResult = buildTryOnPreview(saved, plan, nowMs);
  const expiresAtMs = nowMs + THEME_TRY_ON_DURATION_MS;
  active = {
    source,
    name,
    startedAtMs: nowMs,
    expiresAtMs,
    appearance: preview.appearance,
    userTheme: preview.userTheme,
    pillOpen: true,
  };
  // 새 입어 보기를 시작하면 이전 적용의 되돌리기 안내는 접는다.
  if (appliedUndo !== null) {
    appliedUndo = null;
    notifyUndo();
  }
  if (revertedNotice) {
    revertedNotice = false;
    notifyReverted();
  }
  setAppearancePreview({ state: preview.appearance, userTheme: preview.userTheme });
  expiryTimer = setTimeout(() => {
    endThemeTryOn();
  }, THEME_TRY_ON_DURATION_MS);
  notify();
  return active;
}

/** 빛줄기를 눌러 알약을 열거나 접는다. */
export function toggleTryOnPill(open?: boolean): void {
  if (active === null) return;
  const next = open ?? !active.pillOpen;
  if (next === active.pillOpen) return;
  active = { ...active, pillOpen: next };
  notify();
}

export function getThemeTryOn(): ActiveTryOn | null {
  return active;
}

export function subscribeThemeTryOn(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useThemeTryOn(): ActiveTryOn | null {
  return useSyncExternalStore(subscribeThemeTryOn, getThemeTryOn, getThemeTryOn);
}

/** 적용 직전 저장된 모양을 스냅샷으로 기억해 「되돌리기」 한 번으로 복원할 수 있게 한다. */
export function captureSavedAppearanceSnapshot(): Partial<Omit<AppearanceState, "v" | "marks">> {
  return appearanceSnapshotFields(getAppearance());
}

/** 적용이 끝난 뒤 「되돌리기」 대상을 등록한다. */
export function recordAppliedUndo(entry: AppliedUndo): void {
  appliedUndo = entry;
  notifyUndo();
  if (revertedNotice) {
    revertedNotice = false;
    notifyReverted();
  }
}

/** 「되돌리기」 안내를 닫는다. */
export function clearAppliedUndo(): void {
  if (appliedUndo === null) return;
  appliedUndo = null;
  notifyUndo();
}

/** 「원래 모양으로 되돌렸어요」 안내를 닫는다. */
export function clearRevertedNotice(): void {
  if (!revertedNotice) return;
  revertedNotice = false;
  notifyReverted();
}

/**
 * 적용 전 모양으로 한 번에 되돌린다.
 * 저장한 내 테마 목록(`momo.web.userThemes.v1`)은 건드리지 않는다(C10-22 4: 모양만 돌아가고 저장한 항목은 남는다).
 */
export function undoLastAppliedTheme(): boolean {
  if (appliedUndo === null) return false;
  const target = appliedUndo.previous;
  const hadBar = appliedUndo.showBar;
  appliedUndo = null;
  notifyUndo();
  suppressThemeReset = true;
  try {
    updateAppearance(target);
  } finally {
    suppressThemeReset = false;
  }
  if (hadBar) {
    revertedNotice = true;
    notifyReverted();
  }
  return true;
}

export function getRevertedNotice(): boolean {
  return revertedNotice;
}

export function subscribeRevertedNotice(listener: () => void): () => void {
  revertedListeners.add(listener);
  return () => {
    revertedListeners.delete(listener);
  };
}

export function useRevertedNotice(): boolean {
  return useSyncExternalStore(subscribeRevertedNotice, getRevertedNotice, getRevertedNotice);
}

export function getAppliedUndo(): AppliedUndo | null {
  return appliedUndo;
}

export function subscribeAppliedUndo(listener: () => void): () => void {
  undoListeners.add(listener);
  return () => {
    undoListeners.delete(listener);
  };
}

export function useAppliedUndo(): AppliedUndo | null {
  return useSyncExternalStore(subscribeAppliedUndo, getAppliedUndo, getAppliedUndo);
}

/** 적용 함수가 실제 저장을 마칠 때 호출: 입어 보기를 먼저 걷고 테마 구독이 새 undo를 지우지 않게 감싼다. */
export function runWithApplyGuard<T>(fn: () => T): T {
  endThemeTryOn();
  suppressThemeReset = true;
  try {
    return fn();
  } finally {
    suppressThemeReset = false;
  }
}

// 저장된 모양을 사람이 직접 바꾸면(예: 설정에서 다른 테마 선택) 입어 보기와 지난 되돌리기를 끝낸다.
subscribeTheme(() => {
  if (suppressThemeReset) return;
  if (active !== null) endThemeTryOn();
  if (appliedUndo !== null) clearAppliedUndo();
  if (revertedNotice) clearRevertedNotice();
});

// 계정 전환 · 로그아웃 시 입어 보기와 되돌리기를 즉시 비운다(계정 격리).
subscribeAccountErased(() => {
  endThemeTryOn();
  clearAppliedUndo();
  clearRevertedNotice();
});

// 창 닫기 · 페이지 이탈 시 입어 보기를 정리한다(저장 0건이므로 다시 열어도 원래 모양).
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    endThemeTryOn();
  });
}

/** 시험 전용: 모듈 상태와 타이머를 깨끗이 비운다. */
export function resetThemeTryOnForTest(): void {
  endThemeTryOn();
  clearAppliedUndo();
  clearRevertedNotice();
}
