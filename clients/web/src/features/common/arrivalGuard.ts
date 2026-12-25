import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type RefObject } from "react";

// 결정 단추가 손 밑에 막 섰을 때의 막기. 「작업」 화면(#5738)과 입력창 위 줄(#8066)이 같은 값을 쓴다.

/** 결정 단추가 서거나 옮겨진 뒤 포인터 누름을 받지 않는 시간. */
export const ARRIVAL_GUARD_MS = 1000;

/** 결정 단추(승인·거부)의 표지(`ApprovalActions`의 `data-decision`). */
export const DECISION_CONTROL = "[data-decision]";

const controlOf = (target: EventTarget) => (target instanceof Element ? target.closest(DECISION_CONTROL) : null);

/** `blockedNow`가 참인 동안의 누름을 버린다. 막힌 동안 시작했거나 다른 곳에서 시작한 누름도 버리고, 키보드(`detail === 0`)는 막지 않는다. */
function usePressGuard(blockedNow: (control: Element) => boolean) {
  const press = useRef<{ control: Element | null; blocked: boolean } | null>(null);
  const onPointerDownCapture = useCallback(
    (event: PointerEvent) => {
      const control = controlOf(event.target);
      press.current = { control, blocked: control !== null && blockedNow(control) };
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
      if (started !== null && started.control === control && !started.blocked && !blockedNow(control)) return;
      event.preventDefault();
      event.stopPropagation();
    },
    [blockedNow]
  );
  return { onPointerDownCapture, onClickCapture };
}

/**
 * 감싼 결정 단추가 **마운트된 때부터** 1초 동안 포인터 누름을 버린다. 물음이 바뀌면 부르는 쪽이 `key`로 새로 세운다.
 *
 * - 막힌 동안 시작한 누름은 풀린 뒤에 떼도 결정하지 않는다.
 * - 다른 곳에서 시작해 단추 위에서 뗀 누름도 결정하지 않는다.
 * - 키보드(Enter·Space, `detail === 0`)는 초점이 고른 단추라 막지 않는다.
 */
export function useArrivalGuard() {
  const arrivedAt = useRef<number | null>(null);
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
  return { guarded, ...usePressGuard(blockedNow) };
}

/** 이보다 적게 움직인 단추는 여전히 누르려던 손 밑에 있다. */
const STILL_PX = 4;

/**
 * 결정 단추가 줄마다 선 목록의 막기 (#8202). 윗줄이 빠지거나 끼거나 **낮아지면** 아랫줄의 단추가 손 밑으로 온다. 방금 움직인 단추와 방금 선 단추는
 * 1초 동안 누름을 버린다. 목록을 그리는 부품이 `list`를 쥐고 부르고, 돌려준 처리기를 그 목록에 단다.
 *
 * - 무엇이 줄을 움직였는지 묻지 않고 그릴 때마다 단추의 자리를 잰다. 움직이지 않은 줄은 이어서 누를 수 있고, 단추를 새로 세우지 않아 초점이 남는다.
 * - 목록 바깥에서 띠가 서거나 빠져도 줄은 밀린다. 그때 이 목록은 다시 그려지지 않아서, 높이가 바뀌는 바깥 틀을 함께 본다. 틀의 알림은 다음
 *   프레임에 오므로 누를 때 한 번 더 잰다.
 * - 사람이 굴려서 옮겨진 것은 움직인 것이 아니다. 굴린 뒤의 자리에서 다시 잰다.
 */
export function useMovedGuard(list: RefObject<HTMLElement | null>) {
  const places = useRef(new WeakMap<Element, { top: number; since: number }>());
  const measure = useCallback((scrolled: boolean) => {
    const now = performance.now();
    for (const control of list.current?.querySelectorAll(DECISION_CONTROL) ?? []) {
      const { top } = control.getBoundingClientRect();
      const place = places.current.get(control);
      if (place === undefined) places.current.set(control, { top, since: now });
      else if (scrolled) place.top = top;
      else if (Math.abs(top - place.top) >= STILL_PX) places.current.set(control, { top, since: now });
    }
  }, [list]);
  const frames = useRef<{ of: HTMLElement | null; watch: ResizeObserver | null }>({ of: null, watch: null });
  useLayoutEffect(() => {
    measure(false);
    // 목록은 비었다가 나중에 서기도 한다. 선 목록이 바뀔 때만 그 바깥을 새로 본다.
    if (frames.current.of === list.current || typeof ResizeObserver === "undefined") return;
    frames.current.watch?.disconnect();
    const watch = new ResizeObserver(() => measure(false));
    for (let at = list.current; at !== null; at = at.parentElement) watch.observe(at);
    frames.current = { of: list.current, watch };
  });
  useEffect(() => () => {
    frames.current.watch?.disconnect();
    frames.current = { of: null, watch: null };
  }, []);
  useEffect(() => {
    const onScroll = () => measure(true);
    const how = { capture: true, passive: true };
    window.addEventListener("scroll", onScroll, how);
    return () => window.removeEventListener("scroll", onScroll, how);
  }, [measure]);

  const blockedNow = useCallback((control: Element) => {
    measure(false);
    const place = places.current.get(control);
    return place !== undefined && performance.now() - place.since < ARRIVAL_GUARD_MS;
  }, [measure]);
  return usePressGuard(blockedNow);
}
