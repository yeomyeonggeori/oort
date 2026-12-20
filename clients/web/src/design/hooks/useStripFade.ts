import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type RefObject,
} from "react";

// =============================================================================
// 가로 스크롤 줄(`tray-strip` · `underline-tab-strip`)의 가장자리 흐림 · 휠 · 노출 훅.
//
// `AttachmentTray`(#5200)와 `UnderlineTabs`(#6488)가 같은 `data-fade` 규격과
// 세로 휠 → 가로 이동 처리를 공유한다: 넘치는 쪽만 흐리고(`start` | `end` | `both`),
// 넘치지 않으면 속성을 찍지 않는다(`undefined`). 크기가 바뀌면 `ResizeObserver`로 다시 잰다.
// =============================================================================

export type StripFade = "none" | "start" | "end" | "both";
export type StripFadeAttr = "start" | "end" | "both" | undefined;

const STRIP_SCROLL_SLACK = 2;

/**
 * 어느 쪽이 넘치는가. **넘치는 쪽만** 흐리다: 끝까지 밀었을 때 마지막 칸이 흐려지면 안 된다.
 * 2px의 오차는 소수점 스크롤이 만드는 가짜 넘침이다.
 */
export function stripFade(metrics: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): StripFade {
  const start = metrics.scrollLeft > STRIP_SCROLL_SLACK;
  const end = metrics.scrollLeft + metrics.clientWidth < metrics.scrollWidth - STRIP_SCROLL_SLACK;
  if (start && end) return "both";
  if (start) return "start";
  if (end) return "end";
  return "none";
}

/**
 * 가로 스크롤 줄의 흐림 폭(px)을 계산된 스타일에서 읽는다.
 * CSS 유틸리티의 `--strip-fade`(같은 값을 `scroll-padding-inline`에도 둔다) 한 곳만 정본으로 쓴다.
 */
export function stripFadeWidth(el: HTMLElement): number {
  if (typeof getComputedStyle === "undefined") return 0;
  const style = getComputedStyle(el);
  const fromScrollPadding = Number.parseFloat(style.scrollPaddingLeft);
  if (Number.isFinite(fromScrollPadding) && fromScrollPadding > 0) {
    return fromScrollPadding;
  }
  const fromCustomProp = Number.parseFloat(style.getPropertyValue("--strip-fade"));
  if (Number.isFinite(fromCustomProp) && fromCustomProp > 0) {
    return fromCustomProp;
  }
  return 0;
}

/**
 * 가로 스크롤 줄의 갈매기 투명 구획 폭(px)을 계산된 스타일(`--strip-chevron`)에서 읽는다.
 */
export function stripChevronWidth(el: HTMLElement): number {
  if (typeof getComputedStyle === "undefined") return 0;
  const parsed = Number.parseFloat(getComputedStyle(el).getPropertyValue("--strip-chevron"));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * 가로 스크롤 줄(`strip`) 안의 항목(`target`)이 넘치는 쪽 흐림 폭까지 비켜
 * 통째로 보이도록 `scrollLeft`만 즉시 맞춘다(세로 스크롤 · 부드러운 움직임 없음).
 */
export function revealStripItem(
  strip: HTMLElement,
  target: HTMLElement,
  fadeWidth = stripFadeWidth(strip)
): boolean {
  const stripRect = strip.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (stripRect.width <= 0 || targetRect.width <= 0) return false;

  const clientWidth = strip.clientWidth > 0 ? strip.clientWidth : stripRect.width;
  const scrollWidth = strip.scrollWidth;
  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  if (maxScroll <= STRIP_SCROLL_SLACK) return false;

  const visibleWidth = Math.min(clientWidth, stripRect.width);
  const current = strip.scrollLeft;
  const targetStart = current + (targetRect.left - stripRect.left);
  const targetEnd = targetStart + targetRect.width;
  const fade = Math.max(0, fadeWidth);

  // 시작/끝 흐림이 켜질지까지 포함해 항목이 양쪽 흐림 띠와 겹치지 않는 `scrollLeft` 범위를 구한다.
  // 끝까지 밀면 끝 흐림이 꺼지고, 0까지 밀면 시작 흐림이 꺼진다.
  const rawMinScroll =
    targetEnd + fade >= scrollWidth - STRIP_SCROLL_SLACK
      ? maxScroll
      : Math.ceil(targetEnd + fade - visibleWidth);
  const rawMaxScroll =
    targetStart - fade <= STRIP_SCROLL_SLACK
      ? 0
      : Math.floor(targetStart - fade);

  const minScroll = Math.max(0, Math.min(maxScroll, rawMinScroll));
  const maxAllowed = Math.max(0, Math.min(maxScroll, rawMaxScroll));

  let next = current;
  if (minScroll <= maxAllowed) {
    if (current < minScroll) next = minScroll;
    else if (current > maxAllowed) next = maxAllowed;
  } else {
    // 항목이 너무 넓어 양쪽 흐림을 동시에 비킬 수 없을 때는, 항목 자체가 그릇 밖으로 잘리지 않게만 맞춘다.
    const fitMin = Math.max(0, Math.min(maxScroll, Math.ceil(targetEnd - visibleWidth)));
    const fitMax = Math.max(0, Math.min(maxScroll, Math.floor(targetStart)));
    if (current < fitMin) next = Math.min(fitMin, fitMax);
    else if (current > fitMax) next = fitMax;
  }

  if (next === current) return false;
  strip.scrollLeft = next;
  return true;
}

/**
 * 마우스 세로 휠로 가로 스크롤 줄을 민다. 가로 휠이 없는 마우스는 스크롤바를 숨긴 줄을
 * 달리 밀 방법이 없다. 넘치지 않거나 더 밀 데가 없으면 가로채지 않는다(페이지 스크롤 그대로).
 * `eventTargetRef`를 주면 스크롤 줄 바깥 형제(예: 넘침 갈매기) 위에서 시작한 가로 · 세로 휠도
 * 함께 줄을 민다(#6582).
 */
export function useStripWheel(
  ref: RefObject<HTMLElement | null>,
  bindKey?: unknown,
  onScroll?: () => void,
  eventTargetRef?: RefObject<HTMLElement | null>
): void {
  useEffect(() => {
    const strip = ref.current;
    const listenerTarget = eventTargetRef?.current ?? strip;
    if (strip === null || listenerTarget === null) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      const target = event.target instanceof Node ? event.target : null;
      const insideStrip = target !== null && strip.contains(target);
      const horizontal = Math.abs(event.deltaX) >= Math.abs(event.deltaY);
      if (insideStrip && horizontal) return;
      const rawDelta = horizontal ? event.deltaX : event.deltaY;
      const max = strip.scrollWidth - strip.clientWidth;
      const next = Math.max(
        0,
        Math.min(max, strip.scrollLeft + rawDelta * (event.deltaMode === 1 ? 16 : 1))
      );
      if (max <= 0 || next === strip.scrollLeft) return;
      strip.scrollLeft = next;
      onScroll?.();
      event.preventDefault();
    };
    // React의 onWheel은 수동(passive)이라 기본 세로 스크롤을 막지 못한다.
    listenerTarget.addEventListener("wheel", onWheel, { passive: false });
    return () => listenerTarget.removeEventListener("wheel", onWheel);
  }, [bindKey, eventTargetRef, onScroll, ref]);
}

/**
 * 가로 스크롤 상자의 현재 넘침 방향을 `data-fade` 속성 값으로 유지한다.
 * `observeKey`는 자식이 바뀌는 시점을 알려 주는 값(배열 참조나 직렬화 키)이다.
 */
export function useStripFade(
  ref: RefObject<HTMLElement | null>,
  observeKey: unknown,
  onMeasure?: (fade: StripFade) => void
): {
  fade: StripFade;
  fadeAttr: StripFadeAttr;
  syncFade: () => void;
} {
  const [fade, setFade] = useState<StripFade>("none");

  const syncFade = useCallback(() => {
    const el = ref.current;
    const next: StripFade =
      el === null
        ? "none"
        : stripFade({
            scrollLeft: el.scrollLeft,
            clientWidth: el.clientWidth,
            scrollWidth: el.scrollWidth,
          });
    setFade((prev) => (prev === next ? prev : next));
    onMeasure?.(next);
  }, [onMeasure, ref]);

  useLayoutEffect(() => {
    syncFade();
  }, [observeKey, syncFade]);

  useEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncFade);
    observer.observe(el);
    for (const child of Array.from(el.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [observeKey, ref, syncFade]);

  return {
    fade,
    fadeAttr: fade === "none" ? undefined : fade,
    syncFade,
  };
}
