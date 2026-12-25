import { useSyncExternalStore } from "react";
import { changeAppearance } from "@momo/core/design/appearance";
import type { AppearanceSuggestPatch } from "@momo/core/design/appearanceSuggestModel";
import type { ThemeFileApplyPlan } from "@momo/core/design/themeFile";
import {
  THEME_TRY_ON_DURATION_MS,
  buildTryOnPreview,
  type TryOnPreviewResult,
} from "@momo/core/design/themeTryOn";
import type { UserTheme, UserThemeOrigin } from "@momo/core/design/userTheme";
import type { AppearanceSuggestionEnvelope } from "@momo/core/features/timeline/commandSuggest";
import { subscribeAccountErased } from "@/lib/session";
import {
  APPEARANCE_STORAGE_KEY,
  getAppearance,
  refreshAppearance,
  restoreAppearance,
  setAppearancePreview,
  subscribeTheme,
  type AppearanceState,
  type SavedAppearance,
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

/** 테마 파일(가져오기 창 · 세팅 카드)에서 시작한 입어 보기. */
export interface ThemeFileTryOnSource {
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

/** 에이전트의 꾸미기 제안 카드에서 시작한 입어 보기(#8095). 적용할 때 이 제안을 그때의 모양 위에서 다시 판정한다. */
export interface SuggestionTryOnSource {
  /** `suggestionKey(messageId)`. 같은 글이 대화와 스레드에 함께 서도 한 열쇠다. */
  readonly key: string;
  readonly suggestion: AppearanceSuggestionEnvelope;
  readonly viewerMemberId: string;
  /** 알약과 카드가 부르는 이름(「성운」). */
  readonly name: string;
}

export type TryOnSource = ThemeFileTryOnSource | SuggestionTryOnSource;

const SUGGESTION_KEY_PREFIX = "suggest:";

export function suggestionKey(messageId: string): string {
  return SUGGESTION_KEY_PREFIX + messageId;
}

/** 받은 세팅이면 준 사람의 이름. 알약이 「{이름} 님의 세팅」으로 부른다. */
export function tryOnReceivedFrom(source: TryOnSource): string | null {
  return "origin" in source && source.origin.kind === "received" ? source.origin.from : null;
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
  /** 적용 직전의 저장 기록. */
  readonly previous: SavedAppearance;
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
  return wear(buildTryOnPreview(getAppearance(), plan, nowMs), name, source, nowMs);
}

/** 꾸미기 제안을 입어 본다(#8095). 제안이 말한 칸만 얹으므로 쓰던 내 테마와 나머지 모양은 그대로다. */
export function startSuggestionTryOn(patch: AppearanceSuggestPatch, source: SuggestionTryOnSource, nowMs: number = Date.now()): ActiveTryOn {
  return wear({ appearance: changeAppearance(getAppearance(), patch, "agent-card", nowMs), userTheme: null }, source.name, source, nowMs);
}

function wear(preview: TryOnPreviewResult, name: string, source: TryOnSource, nowMs: number): ActiveTryOn {
  clearTimer();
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

/**
 * 다른 창이 그 사이 저장한 모양을 따라잡는다(#8095). 적용의 판정과 되돌릴 직전 값은 이 창이 들고 있던 것이 아니라 마지막으로 저장한 모양에서
 * 읽는다(ADR-0186 C10-3 9). 입어 보던 중이면 입은 모양은 그대로 둔다: 여기서 끝내면 잠긴 까닭을 말할 알약이 먼저 사라진다.
 */
export function catchUpSavedAppearance(): void {
  suppressThemeReset = true;
  try {
    if (!refreshAppearance()) return;
    clearAppliedUndo();
    if (active !== null) setAppearancePreview({ state: active.appearance, userTheme: active.userTheme });
  } finally {
    suppressThemeReset = false;
  }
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

/** 되돌릴 직전 값을 버린다. */
export function clearAppliedUndo(): void {
  if (appliedUndo === null) return;
  appliedUndo = null;
  notifyUndo();
}

/** 머리의 적용 안내를 닫는다. 꾸미기 제안은 카드가 「되돌리기」를 그대로 들고 있으므로(시안 C) 안내만 접는다. */
export function closeAppliedBar(): void {
  if (appliedUndo === null) return;
  appliedUndo = appliedUndo.sourceKey.startsWith(SUGGESTION_KEY_PREFIX) ? { ...appliedUndo, showBar: false } : null;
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
  // 다른 창이 방금 바꿨는데 그 소식(`storage`)이 아직 오지 않았을 수 있다: 따라잡고, 바뀌었으면 그 창의 선택을 덮지 않는다.
  catchUpSavedAppearance();
  if (appliedUndo === null) return false;
  const target = appliedUndo.previous;
  const hadBar = appliedUndo.showBar;
  appliedUndo = null;
  notifyUndo();
  suppressThemeReset = true;
  try {
    restoreAppearance(target);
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
  // 다른 창이 이 기기의 모양을 바꿨으면 이 창이 들고 있던 직전 값은 더는 직전이 아니다: 되돌리면 그 창의 선택을 덮어쓴다(#8095).
  window.addEventListener("storage", (event) => {
    if (event.key === APPEARANCE_STORAGE_KEY || event.key === null) clearAppliedUndo();
  });
}

/** 시험 전용: 모듈 상태와 타이머를 깨끗이 비운다. */
export function resetThemeTryOnForTest(): void {
  endThemeTryOn();
  clearAppliedUndo();
  clearRevertedNotice();
}
