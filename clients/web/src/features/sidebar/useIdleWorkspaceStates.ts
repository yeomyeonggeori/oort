import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  createIdleAccountChecker,
  IDLE_UNKNOWN,
  type IdleAccountChecker,
  type IdleCheckState,
  type IdleForegroundPort,
} from "@momo/core/features/workspace/idleAccountCheck";
import { accountPortOf, getAccountLedger, getCurrentSlot, subscribeSession } from "@/lib/session";

// =============================================================================
// 쉬는 워크스페이스 확인기의 웹 · 데스크탑 호스트 (ADR-0227 D10 · #7200, 확인기는 코어 #6829 · #6876).
//
// 이 파일은 요청을 만들지 않는다. 코어 확인기에 장부 · 지금 칸 · 칸의 포트 · 앞/뒤를 넘기고, 장부나 지금 칸이
// 바뀌면 `sync()`를 부를 뿐이다. 주기 · 읽는 길 · 갱신 규칙은 모두 확인기의 것 그대로다.
// 레일이 여러 자리에 서도(사이드바 · 전환 뼈대) 확인기는 하나다: 쓰는 곳이 하나라도 있으면 켜고, 없으면 끈다.
// =============================================================================

/**
 * 앞에 있다 = 탭이 보이고 창에 초점이 있다(D10 「창에 초점」). 초점은 focus · blur로 따라가고, 처음 값은
 * `document.hasFocus()`다. 값이 바뀔 때만 알린다.
 */
export function documentForegroundPort(doc: Document = document, win: Window = window): IdleForegroundPort {
  let focused: boolean | null = null;
  /** 듣는 쪽이 아는 마지막 값. */
  let last: boolean | null = null;
  // 물어볼 때 이미 뒤에 있었으면 그것도 알린 것으로 친다: 사건 없이 초점을 잃은 창이 돌아올 때 「바뀐 것 없음」으로 지나가면 확인이 다시
  // 켜지지 않는다(#8183).
  const isForeground = (): boolean => {
    const now = doc.visibilityState === "visible" && (focused ?? doc.hasFocus());
    if (!now && last !== null) last = false;
    return now;
  };
  return {
    isForeground,
    subscribe(onChange) {
      last = isForeground();
      const report = (): void => {
        const before = last;
        const now = isForeground();
        if (now === before) return;
        last = now;
        onChange(now);
      };
      const onFocus = (): void => {
        focused = true;
        report();
      };
      const onBlur = (): void => {
        focused = false;
        report();
      };
      doc.addEventListener("visibilitychange", report);
      win.addEventListener("focus", onFocus);
      win.addEventListener("blur", onBlur);
      return () => {
        doc.removeEventListener("visibilitychange", report);
        win.removeEventListener("focus", onFocus);
        win.removeEventListener("blur", onBlur);
        focused = null;
        last = null;
      };
    },
  };
}

let checker: IdleAccountChecker | null = null;
let users = 0;
let version = 0;
let stopSessionSync: (() => void) | null = null;
let stopVersion: (() => void) | null = null;
let pendingStop: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function bump(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

function checkerOf(): IdleAccountChecker {
  checker ??= createIdleAccountChecker({
    ledger: getAccountLedger,
    currentSlot: getCurrentSlot,
    accountOf: accountPortOf,
    foreground: documentForegroundPort(),
  });
  return checker;
}

/** 쓰는 곳 하나를 더한다. 처음이면 확인기를 켜고 세션 바뀜에 `sync()`를 건다. 돌려주는 함수가 뺀다. */
function retain(): () => void {
  const active = checkerOf();
  users += 1;
  if (pendingStop !== null) {
    // 사이드바 → 전환 뼈대처럼 한 커밋 안에서 쓰는 곳이 바뀌었다: 끄지 않고 이어 간다(준비된 수를 버리지 않게).
    clearTimeout(pendingStop);
    pendingStop = null;
    return release(active);
  }
  if (users === 1) {
    stopVersion = active.subscribe(bump);
    stopSessionSync = subscribeSession(() => active.sync());
    active.start();
    active.sync();
  }
  return release(active);
}

function release(active: IdleAccountChecker): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    users -= 1;
    if (users > 0) return;
    // 같은 커밋에서 다른 레일이 곧 다시 쓰면 그대로 둔다. 정말 아무도 없을 때만 끈다.
    pendingStop = setTimeout(() => {
      pendingStop = null;
      if (users > 0) return;
      stopSessionSync?.();
      stopSessionSync = null;
      active.stop();
      stopVersion?.();
      stopVersion = null;
    }, 0);
  };
}

function subscribeVersion(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const versionSnapshot = (): number => version;

/**
 * 레일이 읽는 쉬는 칸의 상태. 돌려주는 함수는 확인기의 `stateOf`를 그 자리에서 부른다: 지금 칸 · 세대가 바뀐 칸은
 * 같은 렌더에서 「모름」이라 앞 워크스페이스의 수가 새 타일에 서지 않는다.
 */
export function useIdleWorkspaceStates(): (slot: number) => IdleCheckState {
  useEffect(() => retain(), []);
  const seen = useSyncExternalStore(subscribeVersion, versionSnapshot, versionSnapshot);
  // 확인기의 상태가 바뀔 때마다(`seen`) 새 함수라 레일이 다시 그린다. 값은 부를 때 확인기에서 읽는다.
  return useCallback(
    (slot: number): IdleCheckState => (seen >= 0 && checker !== null ? checker.stateOf(slot) : IDLE_UNKNOWN),
    [seen]
  );
}

/** 시험 전용: 모듈의 확인기를 비운다. */
export function resetIdleWorkspaceStatesForTest(): void {
  if (pendingStop !== null) clearTimeout(pendingStop);
  pendingStop = null;
  checker?.stop();
  checker = null;
  users = 0;
  stopSessionSync?.();
  stopSessionSync = null;
  stopVersion?.();
  stopVersion = null;
  listeners.clear();
  version = 0;
}
