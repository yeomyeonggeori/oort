import { rowOf } from "@momo/core/lib/accountSet";
import type { LoginResponse } from "@momo/core/lib/api";
import { useSyncExternalStore } from "react";
import { currentQueryClient } from "@/app/queryClient";
import {
  getAccountLedger,
  getCurrentSlot,
  subscribeAccountAdded,
  subscribeAccountErased,
  subscribeAccountSwitch,
  switchAccount,
} from "@/lib/session";

// =============================================================================
// 워크스페이스 전환 상태 기계 (ADR-0227 D4 · 시안 5 K1 · #6657).
//
// 메모리에만 산다(브라우저 저장소 접근 0): 탭이 살아 있는 동안 한 번에 한 건의 전환을
// 추적하고, <AccountQueryProvider>(<Fragment key={slot}>)의 언마운트·재마운트를 넘어
// 「어디서 왔는지(실패 시 복귀 대상)」와 「20초 경과 안내」를 지킨다.
//
// 차례 (ADR-0227 D4):
//   ① 에포크 올리기 · ② 앞 화면 즉시 비우고 뼈대 표시 · ③ 앞 실시간 연결 해제 ·
//   ④ 떠 있던 읽기 요청 취소(쓰기는 유지) · ⑤ 지금 칸 변경 · ⑥ 새 칸 접근 토큰 복원 ·
//   ⑦ 실시간 재연결 + 첫 내용 수신. 20초를 넘기면 안내 문장을 세우고, 실패하면 앞 칸으로 돌아온다.
//   전환 중 다른 타일을 누르면 마지막에 고른 칸이 이긴다(원래 출발 칸은 유지).
// =============================================================================

/** ADR-0227 상한 표 · 시안 5 K1: 전환이 이 시간을 넘기면 안내 문장을 세운다. */
export const WORKSPACE_SWITCH_SLOW_MS = 20_000;

export type WorkspaceSwitchErrorReason = "unreachable" | "reauth";

export interface WorkspaceSwitchError {
  readonly targetSlot: number;
  readonly targetLabel: string;
  readonly reason: WorkspaceSwitchErrorReason;
}

export type WorkspaceSwitchState =
  | {
      readonly phase: "idle";
      readonly error: WorkspaceSwitchError | null;
      /** 실패 복귀 세션을 기다리는 표지(AccountQueryProvider 없는 단위 시험용). */
      readonly revertSeq: number;
    }
  | {
      readonly phase: "switching";
      readonly requestId: number;
      readonly fromSlot: number;
      readonly fromSession: LoginResponse;
      readonly targetSlot: number;
      readonly targetLabel: string;
      readonly slow: boolean;
      readonly error: null;
      readonly revertSeq: number;
    }
  | {
      readonly phase: "reauth";
      readonly fromSlot: number;
      readonly fromSession: LoginResponse;
      readonly targetSlot: number;
      readonly targetLabel: string;
      readonly serverBase: string;
      readonly workspaceId: string;
      readonly error: null;
      readonly revertSeq: number;
    };

export interface RequestWorkspaceSwitchInput {
  readonly targetSlot: number;
  readonly targetLabel: string;
  readonly fromSlot?: number;
  readonly fromSession?: LoginResponse;
  /** 키보드 Enter로 전환했을 때 전환 완료 뒤 해당 타일에 초점을 돌려준다. */
  readonly focusTarget?: boolean;
  /** 이 전환이 끝나면(성공만) 열 화면(해시 경로). 레일 메뉴의 쉬는 타일 「워크스페이스 설정」(#7188). 실패 · 취소 · 다른 타일로 바뀜이면 버린다. */
  readonly thenRoute?: string;
}

export type RequestWorkspaceSwitchOutcome =
  | "switching"
  | "reauth"
  | "reverted"
  | "failed"
  | "noop";

let state: WorkspaceSwitchState = { phase: "idle", error: null, revertSeq: 0 };
let nextRequestId = 0;
let revertSeq = 0;
let slowTimer: ReturnType<typeof setTimeout> | null = null;
let pendingRevert: { slot: number; session: LoginResponse } | null = null;
let pendingFocusSlot: number | null = null;
let pendingRoute: { requestId: number; route: string } | null = null;
/**
 * 로그인한 채 「워크스페이스 추가」가 계정을 더하는 중(ADR-0227 D8 · I-8, #6849). 더하기가 이 탭의 칸을
 * 바꾸는 바로 그 순간(`subscribeAccountSwitch`) 전환 상태로 올라가, 앞 워크스페이스의 화면이 새 칸의
 * 토큰으로 한 프레임도 그려지지 않는다. 실패하면 칸이 바뀌지 않으므로 여기에 닿지 않는다.
 */
let adding: { fromSlot: number; fromSession: LoginResponse; targetLabel: string } | null = null;
/** 더하기로 시작한 전환의 요청 번호(더하기가 채택에 실패해 칸을 되돌릴 때만 쓴다). */
let addSwitchRequestId: number | null = null;
/** 더하기가 방금 받은 로그인. 그 전환의 복원이 회전을 한 번 더 하지 않고 이것을 쓴다. */
let addedSession: { requestId: number; slot: number; session: LoginResponse } | null = null;
/**
 * 레일 메뉴의 「{name}에서 로그아웃」이 지금 칸을 빼는 중(ADR-0227 D7 · #7173): 남은 칸으로 전환한 바로 뒤 앞 칸을
 * 지운다. 그 지움은 전환을 멈추지 않는다 — 돌아갈 곳만 없어진다(`revertToOrigin`이 지운 칸으로 돌아가지 않음).
 */
let retiringSlot: number | null = null;
const listeners = new Set<() => void>();

/** 다음 지움이 이 칸이면 진행 중인 전환을 이어 간다(레일 메뉴 전용). `null`이면 표시를 걷는다. */
export function retireSwitchOrigin(slot: number | null): void {
  retiringSlot = slot;
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function clearSlowTimer(): void {
  if (slowTimer !== null) {
    clearTimeout(slowTimer);
    slowTimer = null;
  }
}

function slotUsableInLedger(slot: number): boolean {
  const row = rowOf(getAccountLedger(), slot);
  return row !== null && !row.removing && row.state === "ok";
}

function revertToOrigin(
  fromSlot: number,
  fromSession: LoginResponse,
  error: WorkspaceSwitchError | null
): void {
  clearSlowTimer();
  addSwitchRequestId = null;
  addedSession = null;
  pendingRoute = null;
  const canRevert = slotUsableInLedger(fromSlot);
  if (canRevert) {
    pendingRevert = { slot: fromSlot, session: fromSession };
    revertSeq += 1;
  } else {
    pendingRevert = null;
  }
  // 돌아갈 칸이 없으면(지워짐) 「이전 워크스페이스로 돌아왔어요」 배너도 거짓이라 싣지 않는다(#7173).
  state = { phase: "idle", error: canRevert ? error : null, revertSeq };
  notify();
  if (canRevert && getCurrentSlot() !== fromSlot) {
    switchAccount(fromSlot);
  }
}

/**
 * 전환이 성공했을 때 워크스페이스 고유 ID를 담은 해시 경로(`/c/<id>` · `/workstreams/<id>`)는
 * 새 워크스페이스에 없는 ID이므로 `/`로 돌려 기본 채널에 안전하게 착지한다.
 */
function resetWorkspaceScopedHash(): void {
  if (typeof window === "undefined") return;
  const hash = window.location.hash;
  if (/^#\/(?:c|workstreams)\//.test(hash)) {
    window.location.hash = "#/";
  }
}

export function subscribeWorkspaceSwitch(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getWorkspaceSwitchState(): WorkspaceSwitchState {
  return state;
}

export function useWorkspaceSwitch(): WorkspaceSwitchState {
  return useSyncExternalStore(
    subscribeWorkspaceSwitch,
    getWorkspaceSwitchState,
    getWorkspaceSwitchState
  );
}

/** `requestId`가 지금 진행 중인 전환 요청과 같은지(중간에 다른 타일을 눌러 밀리지 않았는지). */
export function isCurrentSwitchRequest(requestId: number): boolean {
  return state.phase === "switching" && state.requestId === requestId;
}

/** `slot`이 지금 전환 중인 목적지 칸인지(만료 효과가 앱을 로그인 화면으로 튕기지 않게 가드). */
export function isActiveWorkspaceSwitchTarget(slot: number): boolean {
  return state.phase === "switching" && state.targetSlot === slot;
}

/** 실패 · 취소 복귀 직후 `slot`이 즉시 되살릴 앞 세션. */
export function peekRevertSession(slot: number): LoginResponse | null {
  if (!pendingRevert || pendingRevert.slot !== slot) return null;
  if (!slotUsableInLedger(slot)) {
    pendingRevert = null;
    return null;
  }
  return pendingRevert.session;
}

export function clearRevertSession(slot: number): void {
  if (pendingRevert?.slot === slot) pendingRevert = null;
}

/** 키보드 Enter로 전환한 뒤 타일 초점을 돌려받기 위한 1회성 슬롯. */
export function takePendingRailFocusSlot(currentSlot: number): number | null {
  if (pendingFocusSlot !== currentSlot) return null;
  const slot = pendingFocusSlot;
  pendingFocusSlot = null;
  return slot;
}

/**
 * 레일 타일을 눌러 다른 워크스페이스로 전환을 시작한다(ADR-0227 D4).
 *
 * 반환 전에 동기 단계를 모두 끝낸다:
 *   1) 이전 칸의 떠 있던 읽기 쿼리 취소(쓰기 뮤테이션은 건드리지 않음)
 *   2) 전환 상태 `phase: "switching"` 전환 → 앱이 즉시 앞 화면을 비우고 뼈대를 그림
 *   3) 20초 느림 안내 타이머 시작
 *   4) `switchAccount(targetSlot)` 호출(에포크 증가 · 현재 칸 변경 · 일회성 탭 메모리 비움)
 */
export function requestWorkspaceSwitch(
  input: RequestWorkspaceSwitchInput
): RequestWorkspaceSwitchOutcome {
  const { targetSlot, targetLabel } = input;
  const originSlot =
    state.phase === "switching"
      ? state.fromSlot
      : (input.fromSlot ?? getCurrentSlot());
  const originSession =
    state.phase === "switching" ? state.fromSession : input.fromSession;

  if (state.phase === "switching" && targetSlot === state.targetSlot) {
    return "noop";
  }
  if (state.phase === "idle" && targetSlot === originSlot) {
    return "noop";
  }
  if (!originSession) {
    return "noop";
  }

  // 전환 중에 원래 출발했던 칸을 다시 누르면 전환을 취소하고 즉시 돌아온다.
  if (state.phase === "switching" && targetSlot === originSlot) {
    nextRequestId += 1;
    pendingFocusSlot = input.focusTarget ? originSlot : null;
    revertToOrigin(originSlot, originSession, null);
    return "reverted";
  }

  const row = rowOf(getAccountLedger(), targetSlot);
  if (!row || row.removing) return "noop";
  if (row.state === "reauth") {
    const error: WorkspaceSwitchError = {
      targetSlot,
      targetLabel,
      reason: "reauth",
    };
    if (state.phase === "switching") {
      nextRequestId += 1;
      revertToOrigin(originSlot, originSession, error);
    } else {
      state = { phase: "idle", error, revertSeq };
      notify();
    }
    return "reauth";
  }

  // ADR-0227 D4 ④: 떠 있던 읽기 요청만 취소(쓰기 요청은 끊지 않는다).
  void currentQueryClient().cancelQueries();

  clearSlowTimer();
  const requestId = ++nextRequestId;
  pendingRevert = null;
  pendingFocusSlot = input.focusTarget ? targetSlot : null;
  pendingRoute = input.thenRoute ? { requestId, route: input.thenRoute } : null;
  // ADR-0227 D4 ②: 앞 화면을 즉시 비우고 뼈대를 보이게 전환 상태로 올린다.
  state = {
    phase: "switching",
    requestId,
    fromSlot: originSlot,
    fromSession: originSession,
    targetSlot,
    targetLabel,
    slow: false,
    error: null,
    revertSeq,
  };
  slowTimer = setTimeout(() => {
    slowTimer = null;
    if (state.phase === "switching" && state.requestId === requestId) {
      state = { ...state, slow: true };
      notify();
    }
  }, WORKSPACE_SWITCH_SLOW_MS);
  notify();

  // ADR-0227 D4 ① · ⑤: 에포크를 올리고 지금 칸을 바꾼다.
  const switched = switchAccount(targetSlot);
  if (!switched) {
    const reason: WorkspaceSwitchErrorReason =
      rowOf(getAccountLedger(), targetSlot)?.state === "reauth"
        ? "reauth"
        : "unreachable";
    revertToOrigin(originSlot, originSession, {
      targetSlot,
      targetLabel,
      reason,
    });
    return "failed";
  }

  return "switching";
}

/** 새 칸의 접근 토큰 복원이 성공해 전환을 마친다. */
export function completeWorkspaceSwitch(requestId: number): void {
  if (state.phase !== "switching" || state.requestId !== requestId) return;
  clearSlowTimer();
  pendingRevert = null;
  addSwitchRequestId = null;
  addedSession = null;
  resetWorkspaceScopedHash();
  if (pendingRoute?.requestId === requestId && typeof window !== "undefined") {
    window.location.hash = `#${pendingRoute.route}`;
  }
  pendingRoute = null;
  state = { phase: "idle", error: null, revertSeq };
  notify();
}

/** 새 칸의 접근 토큰 복원이 실패해 앞 워크스페이스로 돌아온다(Acceptance #5 · ADR-0227 D4). */
export function failWorkspaceSwitch(
  requestId: number,
  reasonOverride?: WorkspaceSwitchErrorReason
): void {
  if (state.phase !== "switching" || state.requestId !== requestId) return;
  const { fromSlot, fromSession, targetSlot, targetLabel } = state;
  const reason: WorkspaceSwitchErrorReason =
    reasonOverride ??
    (rowOf(getAccountLedger(), targetSlot)?.state === "reauth"
      ? "reauth"
      : "unreachable");
  pendingFocusSlot = null;
  revertToOrigin(fromSlot, fromSession, { targetSlot, targetLabel, reason });
}

/** 20초 안내 뒤 사람이 「이전 워크스페이스로 돌아가기」를 눌렀다. */
export function cancelSlowWorkspaceSwitch(): void {
  if (state.phase !== "switching") return;
  const { fromSlot, fromSession } = state;
  void currentQueryClient().cancelQueries();
  nextRequestId += 1;
  pendingFocusSlot = null;
  revertToOrigin(fromSlot, fromSession, null);
}

/**
 * 만료(reauth) 안내 배너에서 「다시 로그인」을 눌러 기존 로그인 화면(계정 더하기 흐름)을 연다.
 * 지금 계정의 토큰 · 주소 · 캐시는 로그인 성공 전까지 건드리지 않는다(ADR-0227 I-8 · D7).
 */
export function beginWorkspaceReauth(input: {
  readonly targetSlot: number;
  readonly targetLabel: string;
  readonly fromSlot?: number;
  readonly fromSession: LoginResponse;
}): boolean {
  const row = rowOf(getAccountLedger(), input.targetSlot);
  if (!row || row.removing) return false;
  clearSlowTimer();
  const fromSlot = input.fromSlot ?? getCurrentSlot();
  state = {
    phase: "reauth",
    fromSlot,
    fromSession: input.fromSession,
    targetSlot: input.targetSlot,
    targetLabel: input.targetLabel,
    serverBase: row.base ?? row.origin,
    workspaceId: row.workspaceId,
    error: null,
    revertSeq,
  };
  notify();
  return true;
}

/** 재로그인 화면에서 「뒤로」를 눌러 앞 워크스페이스로 돌아온다. */
export function cancelWorkspaceReauth(): void {
  if (state.phase !== "reauth") return;
  const { fromSlot, fromSession } = state;
  if (getCurrentSlot() !== fromSlot) {
    revertToOrigin(fromSlot, fromSession, null);
    return;
  }
  state = { phase: "idle", error: null, revertSeq };
  notify();
}

/**
 * `addAccount`가 이미 정상(`ok`)인 칸으로 바로 전환한 경우(예: 만료 타일 대신 기존 칸 계정으로
 * 로그인)에 재로그인 화면을 닫고 전환을 마무리한다.
 */
export function completeWorkspaceReauth(result: {
  readonly kind: "added" | "existing";
  readonly slot: number;
}): void {
  if (state.phase !== "reauth") return;
  const { fromSlot, fromSession } = state;
  if (result.slot === fromSlot) {
    revertToOrigin(fromSlot, fromSession, null);
    return;
  }
  pendingRevert = null;
  resetWorkspaceScopedHash();
  state = { phase: "idle", error: null, revertSeq };
  notify();
}

/** 전환 실패 배너를 닫는다. */
export function dismissWorkspaceSwitchError(): void {
  if (state.phase !== "idle" || state.error === null) return;
  state = { phase: "idle", error: null, revertSeq };
  notify();
}

// 재로그인(addAccount)으로 새 토큰이 채택되면 리마운트된 App이 추가 회전 없이 바로 열린다.
subscribeAccountAdded(({ slot, session }) => {
  if (
    state.phase === "switching" &&
    addSwitchRequestId === state.requestId &&
    state.targetSlot === slot
  ) {
    addedSession = { requestId: state.requestId, slot, session };
    return;
  }
  if (state.phase !== "reauth") return;
  clearSlowTimer();
  pendingRevert = { slot, session };
  revertSeq += 1;
  resetWorkspaceScopedHash();
  state = { phase: "idle", error: null, revertSeq };
  notify();
});

// 지워진 칸의 복귀 세션은 즉시 버린다(ADR-0227 I-5).
subscribeAccountErased(({ slot }) => {
  if (pendingRevert?.slot === slot) pendingRevert = null;
  if (pendingFocusSlot === slot) pendingFocusSlot = null;
  if (retiringSlot === slot) {
    retiringSlot = null;
    if (state.phase === "switching" && state.fromSlot === slot) return;
  }
  if ((state.phase === "switching" || state.phase === "reauth") && state.fromSlot === slot) {
    clearSlowTimer();
    nextRequestId += 1;
    pendingRoute = null;
    state = { phase: "idle", error: null, revertSeq };
    notify();
  }
});

/**
 * 「워크스페이스 추가」가 계정을 더하기 직전에 부른다(ADR-0227 D8, #6849). 더하기가 성공해 이 탭의 칸이
 * 바뀌면 그 순간 전환 상태로 올라가고(앞 화면을 비우고 뼈대), 실패하면 아무 일도 없다(I-8). 이미
 * 전환 · 재로그인 중이면 false: 더하지 않는다.
 */
export function beginWorkspaceAdd(input: {
  readonly fromSession: LoginResponse;
  readonly fromSlot?: number;
  readonly targetLabel: string;
}): boolean {
  if (state.phase !== "idle") return false;
  adding = {
    fromSlot: input.fromSlot ?? getCurrentSlot(),
    fromSession: input.fromSession,
    targetLabel: input.targetLabel,
  };
  return true;
}

/** 더하기가 끝났다(성공 · 실패 · 이미 있는 지금 계정). 다음 칸 바뀜은 더하기의 것이 아니다. */
export function endWorkspaceAdd(): void {
  adding = null;
}

/** 이 전환이 더하기의 것이면, 더하기가 받은 로그인(복원 회전 대신). 아니면 null. */
export function peekAddedWorkspaceSession(
  requestId: number,
  slot: number
): LoginResponse | null {
  if (!addedSession || addedSession.requestId !== requestId || addedSession.slot !== slot) {
    return null;
  }
  return addedSession.session;
}

// 더하기가 이 탭의 칸을 바꾼 순간: 전환 상태로 올린다(ADR-0227 D4 ② — 앞 화면을 즉시 비움).
// 더하기가 채택에 실패해 칸을 앞으로 되돌리면(`addAccount`의 마지막 catch) 전환도 되돌린다.
subscribeAccountSwitch(({ fromSlot, toSlot }) => {
  if (
    state.phase === "switching" &&
    addSwitchRequestId === state.requestId &&
    fromSlot === state.targetSlot &&
    toSlot === state.fromSlot
  ) {
    nextRequestId += 1;
    revertToOrigin(state.fromSlot, state.fromSession, null);
    return;
  }
  if (!adding || state.phase !== "idle" || fromSlot !== adding.fromSlot) return;
  const { fromSession, targetLabel } = adding;
  adding = null;
  clearSlowTimer();
  const requestId = ++nextRequestId;
  addSwitchRequestId = requestId;
  addedSession = null;
  pendingRevert = null;
  pendingFocusSlot = null;
  state = {
    phase: "switching",
    requestId,
    fromSlot,
    fromSession,
    targetSlot: toSlot,
    targetLabel: rowOf(getAccountLedger(), toSlot)?.workspaceName ?? targetLabel,
    slow: false,
    error: null,
    revertSeq,
  };
  slowTimer = setTimeout(() => {
    slowTimer = null;
    if (state.phase === "switching" && state.requestId === requestId) {
      state = { ...state, slow: true };
      notify();
    }
  }, WORKSPACE_SWITCH_SLOW_MS);
  notify();
});

/** 시험 전용: 모듈 상태를 초기 상태로 되돌린다. */
export function resetWorkspaceSwitchForTest(): void {
  clearSlowTimer();
  adding = null;
  addSwitchRequestId = null;
  addedSession = null;
  retiringSlot = null;
  pendingRoute = null;
  state = { phase: "idle", error: null, revertSeq: 0 };
  nextRequestId = 0;
  revertSeq = 0;
  pendingRevert = null;
  pendingFocusSlot = null;
  notify();
}
