import { useEffect, useRef, useState, type RefObject } from "react";
import type { Track } from "@momo/core/features/waiting/curves";

// =============================================================================
// 코메토가 움직이는 무대 (#8097). 브라우저의 애니메이션(`Element.animate`)에 선을 한 번 넘기고, 도는 동안 화면을 다시 그리지 않는다.
//
// 언제 도는지는 `useComettoMotion`(#8179)과 같은 규칙이다: 화면 밖과 다른 탭에서는 멈춰 서고(`data-run="off"`), 돌아오면 그 자리에서 잇는다.
// 멈춰 있는 동안에는 끝나는 때도 오지 않으므로 다음 움직임으로 넘어가지 않는다. 「움직임 줄이기」에서는 부르는 쪽이 아예 걸지 않는다.
// =============================================================================

/** 0~1 위의 선을 브라우저가 받는 꼴로. 같은 자리의 두 점은 그 자리에서 뛴다. */
export const keyframes = (track: Track, css: (value: number) => Keyframe): Keyframe[] =>
  track.map(([offset, value]) => ({ offset, ...css(value) }));

export interface ComettoStage {
  animate(target: Element, frames: Keyframe[], timing: KeyframeAnimationOptions): Animation;
  run(on: boolean): void;
  clear(): void;
}

export function createComettoStage(): ComettoStage {
  const live = new Set<Animation>();
  let on = true;
  return {
    animate(target, frames, timing) {
      const each = target.animate(frames, timing);
      if (!on) each.pause();
      live.add(each);
      const forget = () => void live.delete(each);
      each.finished.then(forget, forget);
      return each;
    },
    run(next) {
      if (next === on) return;
      on = next;
      live.forEach((each) => (on ? each.play() : each.pause()));
    },
    clear() {
      live.forEach((each) => each.cancel());
      live.clear();
    },
  };
}

/** 무대 하나를 세우고 보이는 동안만 돌린다. `paused` 면 보여도 멈춰 선다(한 화면에 큰 움직임은 하나). 브라우저가 무대를 만들 수 없으면(jsdom) `null` 이고, 그때는 멈춘 그림이다. */
export function useComettoStage(box: RefObject<HTMLElement | null>, moving: boolean, paused = false): ComettoStage | null {
  const [stage, setStage] = useState<ComettoStage | null>(null);
  const held = useRef(paused);
  held.current = paused;
  const again = useRef(() => {});
  useEffect(() => again.current(), [paused]);
  useEffect(() => {
    const host = box.current;
    if (!host || !moving || typeof IntersectionObserver === "undefined" || typeof host.animate !== "function") return;
    const next = createComettoStage();
    let seen = true;
    const sync = () => {
      const on = seen && !document.hidden && !held.current;
      host.dataset.run = on ? "on" : "off";
      next.run(on);
    };
    again.current = sync;
    sync();
    const watcher = new IntersectionObserver((entries) => {
      seen = entries[entries.length - 1]?.isIntersecting ?? seen;
      sync();
    });
    watcher.observe(host);
    document.addEventListener("visibilitychange", sync);
    setStage(next);
    return () => {
      again.current = () => {};
      watcher.disconnect();
      document.removeEventListener("visibilitychange", sync);
      next.clear();
      delete host.dataset.run;
      setStage(null);
    };
  }, [box, moving]);
  return stage;
}
