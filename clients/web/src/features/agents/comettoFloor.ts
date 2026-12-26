import { useEffect, useState, useSyncExternalStore, type RefObject } from "react";

// =============================================================================
// 한 화면에 큰 움직임은 하나 (#8097, ADR-0179 증보 2026-12-26 §5). 일하는 코메토가 설 수 있는 자리는 넷이고, 코메토와의 1:1을 열면 대화의 줄과
// 옆 목록의 얼굴이 늘 함께 선다. 그때 **보이는 것 가운데 가장 위의 것만** 돌고 나머지는 서 있던 칸에서 멈춘다.
//
// 「위」는 먼저 층이다: ⌘K는 대화를 덮고, 대화는 옆 목록보다 앞이다. 같은 층에 둘이면 화면에서 위에 있는 것이다.
// =============================================================================

export type ComettoPlace = "ask" | "talk" | "card" | "list";
const LAYER: Readonly<Record<ComettoPlace, number>> = { ask: 3, talk: 2, card: 1, list: 0 };

interface Standing {
  readonly el: Element;
  readonly layer: number;
  seen: boolean;
}

const all = new Set<Standing>();
const listeners = new Set<() => void>();
let top: Standing | null = null;

function settle(): void {
  const above = (a: Standing, b: Standing) =>
    b.layer - a.layer || (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  const next = [...all].filter(({ seen }) => seen).sort(above)[0] ?? null;
  if (next === top) return;
  top = next;
  listeners.forEach((listener) => listener());
}

let watcher: IntersectionObserver | null = null;
function watch(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  return (watcher ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      for (const each of all) if (each.el === target) each.seen = isIntersecting;
    }
    settle();
  }));
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const now = () => top;

/** 이 자리가 지금 움직여도 되는가. 서 있는 동안만 센다. */
export function useComettoFloor(box: RefObject<Element | null>, place: ComettoPlace): boolean {
  const [mine, setMine] = useState<Standing | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const standing: Standing = { el, layer: LAYER[place], seen: true };
    all.add(standing);
    watch()?.observe(el);
    setMine(standing);
    settle();
    return () => {
      all.delete(standing);
      watcher?.unobserve(el);
      settle();
    };
  }, [box, place]);
  const first = useSyncExternalStore(subscribe, now, now);
  return mine !== null && first === mine;
}
