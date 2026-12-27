import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * 접히며 사라지는 상자(`.fold-away`)에 지금 높이를 건넨다. CSS는 `auto`인 높이를 움직이지 못한다. 접힘의 시간과 곡선은 CSS가 갖고, 상자를 언제
 * 빼는지는 부르는 쪽이 정한다.
 */
export function useFoldAway<T extends HTMLElement>(folding: boolean): RefObject<T> {
  const box = useRef<T>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (folding && el !== null) el.style.setProperty("--fold-from", `${el.getBoundingClientRect().height}px`);
  }, [folding]);
  return box;
}
