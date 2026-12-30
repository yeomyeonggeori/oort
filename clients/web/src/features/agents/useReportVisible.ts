import { useEffect, type RefObject } from "react";
import { closestToolbarScrollContainer } from "@/features/timeline/hoverToolbarModel";
import { readTalkInsets, talkSpaces } from "@/features/timeline/talkInsets";
import { setRequestCardVisible } from "./requestCardStore";

/** 이 상자가 화면에 다 보이는 동안 입력창 위 줄이 비켜 준다. `id`는 run의 것(부른 글 아래 장)이거나 승인의 것(1:1의 승인 카드)이다. */
export function useReportVisible(ref: RefObject<HTMLElement | null>, id: string | null): void {
  useEffect(() => {
    const node = ref.current;
    if (id === null || node === null || typeof IntersectionObserver === "undefined") return;
    const scroller = closestToolbarScrollContainer(node);
    let observer: IntersectionObserver | null = null;
    let seen = "";
    // 떠 있는 머리와 입력칸 뒤에 걸친 장은 다 보이는 것이 아니다. 덮인 높이가 바뀌면 다시 건다(`talkInsets.ts`).
    const watch = () => {
      const { top, bottom } = scroller === null ? { top: 0, bottom: 0 } : readTalkInsets(scroller);
      const rootMargin = `-${top}px 0px -${bottom}px 0px`;
      if (rootMargin === seen) return;
      seen = rootMargin;
      observer?.disconnect();
      observer = new IntersectionObserver(
        (entries) => {
          const last = entries[entries.length - 1];
          if (last !== undefined) setRequestCardVisible(id, last.intersectionRatio >= 0.99);
        },
        { root: scroller, rootMargin, threshold: [0, 0.99, 1] }
      );
      observer.observe(node);
    };
    watch();
    const sizes = scroller === null || typeof ResizeObserver === "undefined" ? null : new ResizeObserver(watch);
    if (scroller !== null) for (const space of talkSpaces(scroller)) sizes?.observe(space);
    return () => {
      sizes?.disconnect();
      observer?.disconnect();
      setRequestCardVisible(id, false);
    };
  }, [ref, id]);
}
