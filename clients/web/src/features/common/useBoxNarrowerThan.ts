import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * 이 상자의 폭이 `px`에 모자란가. 창이 아니라 **자리**의 폭을 본다: 사이드바를 펴거나 대화 옆에 터미널을 세우면
 * 같은 창에서도 본문이 좁다(#5754 · #8091). 폭을 모르면(0 · ResizeObserver 없음) 모자라다고 하지 않는다.
 */
export function useBoxNarrowerThan(ref: RefObject<HTMLElement | null>, px: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const read = () => {
      const width = node.getBoundingClientRect().width;
      if (width > 0) setNarrow(width < px);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, px]);
  return narrow;
}
