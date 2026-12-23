import { useEffect, useRef } from "react";
import type { ComettoExpression } from "@momo/core/features/onboarding/guide";
import perch from "@/assets/brand/entry/cometto-perch.webp";

/**
 * 큰 oort 글자에 걸터앉은 코메토 (#8155). 앱 안의 코메토 부품과 따로 선다: 이 자세는 여기에만 있고, 몸 한 장 위에
 * 눈만 바꿔 얹는다(`cometto-perch-eyes.webp`, 표정 여섯이 한 줄). 그림은 장식이고 상태는 옆의 문장이 말한다.
 *
 * 쉬는 동안의 움직임(#8097)은 `perchMotion`이 셈하고 `perchStage`가 그린다. 화면이 뜬 뒤에 따로 받으며, 움직임 줄이기나
 * WebGL이 없는 곳에서는 `<img>` 한 장이 그대로 선다.
 */
export function ComettoPerch({ expression }: { expression: ComettoExpression }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const art = useRef<HTMLImageElement>(null);
  const gaze = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const [host, stage, image, eyes] = [box.current, canvas.current, art.current, gaze.current];
    if (!host || !stage || !image || !eyes) return;
    if (typeof matchMedia === "undefined" || typeof IntersectionObserver === "undefined" || typeof ResizeObserver === "undefined") return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let running: AbortController | null = null;
    const sync = () => {
      running?.abort();
      running = null;
      if (reduced.matches) return;
      const run = new AbortController();
      running = run;
      const sparks = [...host.querySelectorAll<HTMLElement>(".entry-cometto-spark")];
      // 받지 못하면 멈춘 그림이 남는다. 장식이라 알릴 일이 아니다.
      void import("./perchStage").then(({ startPerch }) => startPerch({ box: host, canvas: stage, art: image, gaze: eyes, sparks }, run.signal), () => undefined);
    };
    sync();
    reduced.addEventListener("change", sync);
    return () => {
      reduced.removeEventListener("change", sync);
      running?.abort();
    };
  }, []);

  return (
    <div ref={box} className="entry-cometto" data-expression={expression} data-testid="cometto-face" data-size="scene">
      <img ref={art} src={perch} alt="" draggable={false} />
      <canvas ref={canvas} className="entry-cometto-stage" />
      <span className="entry-cometto-spark" />
      <span className="entry-cometto-spark" />
      <span className="entry-cometto-spark" />
      <span ref={gaze} className="entry-cometto-gaze">
        {/* 표정이 바뀌면 새 눈이 나타난다: 같은 자리에서 다시 마운트해 나타남을 한 번 돌린다. */}
        <span key={expression} className="entry-cometto-eyes" />
      </span>
    </div>
  );
}
