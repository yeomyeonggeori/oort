import { useLayoutEffect, useSyncExternalStore } from "react";

// =============================================================================
// 첫 로딩의 기다림 하나 (#8097).
//
// 세션을 되살리는 화면(`RestoringScreen`)은 따로따로 두 번 선다: 되살리는 동안(`App`)과, 셸을 받는 동안(`screens`). 시계를 그 안에 두면 두 번째가 설 때
// 0.3초를 다시 비우고 코메토가 처음부터 다시 구른다. 또 앱이 서는 순간 그 화면은 내려가므로 물러나는 0.3초를 보일 데가 없다. 그래서 시계는 여기 하나고,
// 그림은 앱 바깥의 층(`WaitLayer`)이 그린다. 이 파일은 첫 묶음에 실리므로 시각 둘만 안다: 언제부터 기다렸고 언제 준비됐나.
// =============================================================================

export interface BootWait {
  readonly since: number;
  readonly done: number | null;
}

/** 준비된 뒤 층이 물러나는 길이. 코어의 `WAIT_LEAVE_MS` 와 같다(`bootWait.test` 가 견준다). */
export const LEAVE_MS = 300;

let holders = 0;
let now: BootWait | null = null;
const listeners = new Set<() => void>();
const say = (next: BootWait | null) => {
  now = next;
  listeners.forEach((listener) => listener());
};

/** 기다리는 화면이 서 있는 동안 붙든다. 놓은 자리에서 곧바로 다른 화면이 이어 붙들면(같은 그리기 안) 시계도 그림도 끊기지 않는다. */
export function holdBootWait(): () => void {
  holders += 1;
  if (!now || now.done !== null) say({ since: performance.now(), done: null });
  return () => {
    holders -= 1;
    queueMicrotask(() => {
      if (holders > 0 || !now || now.done !== null) return;
      const left = { ...now, done: performance.now() };
      say(left);
      window.setTimeout(() => now === left && say(null), LEAVE_MS);
    });
  };
}

/** 앱이 서는 그 그리기에서 놓는다. 그린 뒤의 효과로 놓으면 느린 기계에서는 앱이 선 뒤 한두 프레임 동안 코메토가 가운데의 누름을 받는다(#8126). */
export const useHoldBootWait = (): void => useLayoutEffect(holdBootWait, []);

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useBootWait = (): BootWait | null => useSyncExternalStore(subscribe, () => now, () => null);
