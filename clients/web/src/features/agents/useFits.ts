import { useLayoutEffect, useRef, useState } from "react";

/** 이 글이 한 줄에 다 들어가는가(잘리면 거짓). 결정 단추는 물음이 다 보일 때만 선다. */
export function useFits(text: string | null) {
  const ref = useRef<HTMLSpanElement>(null);
  const [fits, setFits] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const measure = () => setFits(node.clientWidth > 0 && node.scrollWidth <= node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);
  return { ref, fits };
}
