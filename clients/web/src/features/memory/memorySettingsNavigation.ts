import type { NavigateFunction } from "react-router-dom";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { settingsHasInAppBack } from "@/features/settings/settingsReturn";

// =============================================================================
// 기억 화면 ↔ 기억 설정 하위 화면 내비게이션과 초점 인계 (QA 시안 12-09 Q6, #6679).
//
// 기억 설정(`/memory/settings`)은 기억 화면(`/memory`)의 하위 화면이다.
// - 들어가기: 새 항목 1칸 push (출발지 `memorySettingsOrigin`을 location.state에 적는다).
// - 나오기: 앱 안에 뒤로 갈 항목이 있으면 `navigate(-1)` 한 칸만 움직여 왕복해도
//   브라우저 · 앱 기록이 쌓이지 않는다. 첫 항목(딥링크 · 북마크 직접 진입)이면
//   앱 밖으로 나가지 않고 대체 경로(`/memory` 또는 `/settings`)로 바꿔 끼운다.
// - 초점: 기억 설정에 들어가면 설정의 첫 조절로, 나오면 기억 화면의 「설정」 단추
//   (또는 설정 화면에서 들어왔으면 목차의 기억 줄)로 되돌린다.
// =============================================================================

export const MEMORY_BROWSER_PATH = "/memory";
export const MEMORY_SETTINGS_PATH = "/memory/settings";
export const MEMORY_SETTINGS_FALLBACK_SETTINGS_PATH = "/settings";

export type MemorySettingsOrigin = "memory" | "settings" | "previous";

export interface MemorySettingsNavState {
  readonly memorySettingsOrigin: MemorySettingsOrigin;
  readonly memorySettingsCanGoBack?: boolean;
}

export interface MemorySettingsBackCopy {
  readonly labelKey: PlainMessageKey;
  readonly ariaLabelKey: PlainMessageKey;
}

const VALID_ORIGINS = new Set<MemorySettingsOrigin>(["memory", "settings", "previous"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

export function isMemorySettingsNavState(value: unknown): value is MemorySettingsNavState {
  if (!isRecord(value)) return false;
  const origin = value.memorySettingsOrigin;
  return typeof origin === "string" && VALID_ORIGINS.has(origin as MemorySettingsOrigin);
}

/** 기억 설정으로 들어갈 때 `location.state`에 싣는 진입 표지. */
export function memorySettingsLinkState(
  origin: MemorySettingsOrigin,
  canGoBack = true,
): MemorySettingsNavState {
  return {
    memorySettingsOrigin: origin,
    memorySettingsCanGoBack: canGoBack,
  };
}

/**
 * 현재 `location.state`에서 출발지를 읽는다.
 * 표지가 없으면 `"previous"`로 둔다: 앱 내 뒤로 기록(`idx > 0`)이 있으면 「← 돌아가기」로
 * 솔직하게 이전 화면으로 돌아가고, 직접 진입(`idx === 0`)이면 「← 기억」으로 `/memory`에 닿는다.
 */
export function readMemorySettingsOrigin(state: unknown): MemorySettingsOrigin {
  return isMemorySettingsNavState(state) ? state.memorySettingsOrigin : "previous";
}

/**
 * `navigate(-1)`로 앱 안의 이전 화면으로 돌아갈 수 있는가.
 *
 * 실제 브라우저 · Tauri(`HashRouter`)에서는 React Router가 `window.history.state.idx`를
 * 기록하므로 `idx > 0`이 정본이다. `idx`가 없는 테스트 환경(`MemoryRouter`)에서는
 * `location.state.memorySettingsCanGoBack` 표지를 따른다.
 */
export function memorySettingsCanGoBack(state: unknown): boolean {
  if (isMemorySettingsNavState(state) && state.memorySettingsCanGoBack === false) {
    return false;
  }
  const historyState: unknown = typeof window !== "undefined" ? window.history.state : null;
  const idx = isRecord(historyState) ? historyState.idx : undefined;
  if (typeof idx === "number") {
    return idx > 0;
  }
  if (isMemorySettingsNavState(state) && state.memorySettingsCanGoBack === true) {
    return true;
  }
  return settingsHasInAppBack();
}

/** 기억 설정 머리의 뒤로 단추 문구 · 낭독 이름. */
export function memorySettingsBackCopy(
  origin: MemorySettingsOrigin,
  canGoBack: boolean,
): MemorySettingsBackCopy {
  if (origin === "settings") {
    return {
      labelKey: "settings.memory.backToSettings",
      ariaLabelKey: "settings.memory.backToSettingsAria",
    };
  }
  if (origin === "previous" && canGoBack) {
    return {
      labelKey: "settings.memory.backToPrevious",
      ariaLabelKey: "settings.memory.backToPrevious",
    };
  }
  return {
    labelKey: "settings.memory.backToMemory",
    ariaLabelKey: "settings.memory.backToMemoryAria",
  };
}

/** 기억 설정에서 나가기: 앱 내 뒤로가 있으면 한 칸 뒤로, 없으면 대체 경로로 바꿔 끼운다. */
export function leaveMemorySettings(navigate: NavigateFunction, state: unknown): void {
  const origin = readMemorySettingsOrigin(state);
  if (memorySettingsCanGoBack(state)) {
    navigate(-1);
    return;
  }
  const fallback =
    origin === "settings" ? MEMORY_SETTINGS_FALLBACK_SETTINGS_PATH : MEMORY_BROWSER_PATH;
  navigate(fallback, { replace: true });
}

// ---- 복귀 초점 표지 (기억 설정을 떠난 직후의 커밋에서만 소비) --------------------

type ReturnFocusTarget = "memory" | "settings";

let pendingReturnFocus: ReturnFocusTarget | null = null;
let expireTimer: ReturnType<typeof setTimeout> | null = null;

function clearExpireTimer(): void {
  if (expireTimer !== null) {
    clearTimeout(expireTimer);
    expireTimer = null;
  }
}

/**
 * 기억 설정 화면이 언마운트될 때 복귀 초점 대상을 짧게 남긴다.
 * 같은 라우트 전환에서 기억 화면(또는 설정 화면)이 마운트되면 즉시 소비하고,
 * 사이드바 등으로 전혀 다른 화면으로 이동했다면 다음 틱 뒤 자동으로 만료된다.
 */
export function markLeftMemorySettings(target: ReturnFocusTarget = "memory"): void {
  pendingReturnFocus = target;
  clearExpireTimer();
  expireTimer = setTimeout(() => {
    pendingReturnFocus = null;
    expireTimer = null;
  }, 100);
}

/** 방금 기억 설정에서 돌아왔다면 표지를 소비하고 `true`를 돌려준다. */
export function consumeLeftMemorySettings(target: ReturnFocusTarget): boolean {
  if (pendingReturnFocus !== target) return false;
  pendingReturnFocus = null;
  clearExpireTimer();
  return true;
}

export function resetMemorySettingsReturnFocusForTest(): void {
  pendingReturnFocus = null;
  clearExpireTimer();
}

// ---- 진입 초점 (설정의 첫 조절) -------------------------------------------------

const FIRST_CONTROL_SELECTOR = [
  'button:not([disabled]):not([aria-disabled="true"]):not([aria-hidden="true"])',
  '[role="switch"]:not([disabled]):not([aria-disabled="true"])',
  'input:not([disabled]):not([aria-disabled="true"]):not([type="hidden"])',
  'select:not([disabled]):not([aria-disabled="true"])',
  'textarea:not([disabled]):not([aria-disabled="true"])',
  'a[href]:not([aria-disabled="true"])',
].join(", ");

/**
 * 기억 설정 본문 안의 첫 번째 활성 조절로 초점을 옮긴다.
 * 오프라인 · 권한 없음 등으로 활성 조절이 없으면 페이지 제목(`h1`)으로 안전하게 폴백한다.
 */
export function focusFirstMemorySettingControl(
  container: HTMLElement | null,
  fallbackHeading?: HTMLElement | null,
): boolean {
  const first = container?.querySelector<HTMLElement>(FIRST_CONTROL_SELECTOR) ?? null;
  if (first !== null && first.isConnected) {
    first.focus({ preventScroll: true });
    return true;
  }
  if (fallbackHeading !== undefined && fallbackHeading !== null && fallbackHeading.isConnected) {
    fallbackHeading.focus({ preventScroll: true });
    return true;
  }
  return false;
}
