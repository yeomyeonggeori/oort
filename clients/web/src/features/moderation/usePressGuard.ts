import { useCallback, useLayoutEffect, useRef, type MouseEvent } from "react";

/** 방금 누른 자리에 다른 결정 단추가 들어선 뒤 누르지 않은 것으로 치는 시간(ADR-0241 D11). */
export const PRESS_GUARD_MS = 400;

/**
 * 두 번 눌러 확인을 건너뛰지 않게 한다. `step`이 바뀐 때(새 단추가 선 때)부터 0.4초 동안의 누름을 삼킨다. Enter와 Space도 `click`으로 오므로
 * 같은 문에 걸린다. 단추를 흐리게 하지 않는다: 사람이 읽고 누르는 데는 이보다 오래 걸린다.
 */
export function usePressGuard(step: unknown): (event: MouseEvent) => void {
  const since = useRef(0);
  useLayoutEffect(() => {
    since.current = performance.now();
  }, [step]);
  return useCallback((event) => {
    if (performance.now() - since.current >= PRESS_GUARD_MS) return;
    event.preventDefault();
    event.stopPropagation();
  }, []);
}
