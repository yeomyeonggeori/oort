import { useLayoutEffect, useState, type RefObject } from "react";

/** 그려진 격자가 한 칸인가. 계산된 값은 칸마다 폭 하나다("320px" · "300px 420px"). */
export const isOneColumn = (columns: string): boolean => /^\S+px$/.test(columns);

/**
 * 나란하던 칸이 한 줄로 쌓였나. 문턱은 CSS 한 곳이 갖고, 여기서는 그려진 칸의 수를 읽는다. 쌓였을 때 앞서는 칸을 DOM에서도 앞세우는 데 쓴다:
 * CSS의 `order`만으로는 읽는 차례와 Tab 차례가 보이는 차례와 어긋난다(#8126).
 */
export function useStacked(box: RefObject<HTMLElement>): boolean {
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return;
    const read = () => setStacked(isOneColumn(getComputedStyle(el).gridTemplateColumns));
    read();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [box]);
  return stacked;
}
