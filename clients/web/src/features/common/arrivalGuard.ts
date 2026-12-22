import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";

// 결정 단추가 손 밑에 막 섰을 때의 막기. 「작업」 화면(#5738)과 입력창 위 줄(#8066)이 같은 값을 쓴다.

/** 결정 단추가 서거나 옮겨진 뒤 포인터 누름을 받지 않는 시간. */
export const ARRIVAL_GUARD_MS = 1000;

/** 결정 단추(승인·거부)의 표지(`ApprovalActions`의 `data-decision`). */
export const DECISION_CONTROL = "[data-decision]";

/**
 * 감싼 결정 단추가 **마운트된 때부터** 1초 동안 포인터 누름을 버린다. 물음이 바뀌면 부르는 쪽이 `key`로 새로 세운다.
 *
 * - 막힌 동안 시작한 누름은 풀린 뒤에 떼도 결정하지 않는다.
 * - 다른 곳에서 시작해 단추 위에서 뗀 누름도 결정하지 않는다.
 * - 키보드(Enter·Space, `detail === 0`)는 초점이 고른 단추라 막지 않는다.
 */
export function useArrivalGuard() {
  const arrivedAt = useRef<number | null>(null);
  const press = useRef<{ control: Element | null; blocked: boolean } | null>(null);
  const [guarded, setGuarded] = useState(true);

  useEffect(() => {
    arrivedAt.current = performance.now();
    const timer = setTimeout(() => setGuarded(false), ARRIVAL_GUARD_MS + 1);
    return () => clearTimeout(timer);
  }, []);

  const blockedNow = useCallback(
    () => arrivedAt.current === null || performance.now() - arrivedAt.current < ARRIVAL_GUARD_MS,
    []
  );
  const controlOf = (target: EventTarget) =>
    target instanceof Element ? target.closest(DECISION_CONTROL) : null;

  const onPointerDownCapture = useCallback(
    (event: PointerEvent) => {
      press.current = { control: controlOf(event.target), blocked: blockedNow() };
    },
    [blockedNow]
  );
  const onClickCapture = useCallback(
    (event: MouseEvent) => {
      if (event.detail === 0) return;
      const control = controlOf(event.target);
      if (control === null) return;
      const started = press.current;
      press.current = null;
      if (started !== null && started.control === control && !started.blocked && !blockedNow()) return;
      event.preventDefault();
      event.stopPropagation();
    },
    [blockedNow]
  );

  return { guarded, onPointerDownCapture, onClickCapture };
}
