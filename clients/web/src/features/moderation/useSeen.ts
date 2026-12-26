import { useEffect, useState, type RefObject } from "react";

/** 이만큼은 보여야 본 것으로 친다. 아래 끝에 한 줄 걸친 카드는 아직 보지 않은 것이다. */
const SHOWN = 0.3;
const NONE: ReadonlySet<string> = new Set();

/**
 * 화면에 보인 것만 연다 (ADR-0241 D7 「열어 본 것」). 한 번 연 것은 열린 채로 있다.
 *
 * `busy`인 동안에는 새로 열지 않고, `one`이면 맨 위의 하나만 연다. 카드의 키는 읽어야 안다: 보이는 것을 한꺼번에 열면 위의 카드가 자라며 화면
 * 밖으로 밀려난 카드까지 열어 본 것이 된다. 하나가 제 키로 선 다음에 그 아래가 아직 보이는지 새로 잰다.
 */
export function useSeen(list: RefObject<HTMLElement | null>, ids: readonly string[], { busy = false, one = false } = {}): ReadonlySet<string> {
  const [seen, setSeen] = useState(NONE);
  const all = ids.join();
  useEffect(() => {
    if (busy || typeof IntersectionObserver === "undefined") return;
    const waiting = all.split(",").filter((id) => id && !seen.has(id));
    const watch = new IntersectionObserver(
      (entries) => {
        const shown = new Set(entries.filter((entry) => entry.intersectionRatio >= SHOWN).map((entry) => (entry.target as HTMLElement).dataset.case));
        const fresh = waiting.filter((id) => shown.has(id));
        if (fresh.length > 0) setSeen((now) => new Set([...now, ...(one ? fresh.slice(0, 1) : fresh)]));
      },
      { threshold: SHOWN }
    );
    for (const id of waiting) {
      const node = list.current?.querySelector(`[data-case="${id}"]`);
      if (node) watch.observe(node);
    }
    return () => watch.disconnect();
  }, [list, all, seen, busy, one]);
  return seen;
}
