import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type RefObject,
} from "react";

// =============================================================================
// 가로 스크롤 줄(`tray-strip` · `underline-tab-strip`)의 가장자리 흐림 훅.
//
// `AttachmentTray`(#5200)와 `UnderlineTabs`(#6488)가 같은 `data-fade` 규격을
// 공유한다: 넘치는 쪽만 흐리고(`start` | `end` | `both`), 넘치지 않으면
// 속성을 찍지 않는다(`undefined`). 크기가 바뀌면 `ResizeObserver`로 다시 잰다.
// =============================================================================

export type StripFade = "none" | "start" | "end" | "both";
export type StripFadeAttr = "start" | "end" | "both" | undefined;

/**
 * 어느 쪽이 넘치는가. **넘치는 쪽만** 흐리다: 끝까지 밀었을 때 마지막 칸이 흐려지면 안 된다.
 * 2px의 오차는 소수점 스크롤이 만드는 가짜 넘침이다.
 */
export function stripFade(metrics: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): StripFade {
  const slack = 2;
  const start = metrics.scrollLeft > slack;
  const end = metrics.scrollLeft + metrics.clientWidth < metrics.scrollWidth - slack;
  if (start && end) return "both";
  if (start) return "start";
  if (end) return "end";
  return "none";
}

/**
 * 가로 스크롤 상자의 현재 넘침 방향을 `data-fade` 속성 값으로 유지한다.
 * `observeKey`는 자식이 바뀌는 시점을 알려 주는 값(배열 참조나 직렬화 키)이다.
 */
export function useStripFade(
  ref: RefObject<HTMLElement | null>,
  observeKey: unknown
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
  }, [ref]);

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
