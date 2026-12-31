import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { ASSISTANT_LATE_MS, isAssistantBrand, type AssistantMood } from "@momo/core/features/agents/assistantMotion";
import type { AgentBrand } from "@momo/core/features/workspace/avatar";
import { createLazyPart } from "@/lib/lazyPart";

// =============================================================================
// 일하는 비서가 서는 자리 (#8092). 뮤즈 · 닷츠 · 그록봇 · 피클 · Hermes 가 부르는 중 · 일하는 중 · 정리하는 중 · 답함의 모습으로 움직인다.
//
// 여기는 자리만 지킨다: 재생기와 그림은 비서가 처음 일할 때 받고(첫 묶음에 싣지 않는다), 오기 전과 받지 못했을 때는 `fallback` 이 같은 자리에 선다.
// 상자의 크기는 어느 때에도 바뀌지 않는다. 장식이라 화면 읽기에는 없다: 무엇을 하는지는 곁의 글자가 말한다.
// =============================================================================

export type { AssistantMood };

const player = createLazyPart(() => import("./AssistantMotionPlayer").then(({ AssistantMotionPlayer }) => AssistantMotionPlayer));

/** 이 비서에게 움직임이 있는가. */
export function assistantMoves(brand: AgentBrand | null): boolean {
  return isAssistantBrand(brand);
}

export function AssistantMotion({
  brand,
  mood,
  size,
  fallback,
  onDone,
}: {
  brand: AgentBrand;
  mood: AssistantMood;
  /** 상자의 한 변(px). */
  size: number;
  fallback: ReactNode;
  /**
   * `done` 이 끝났다. `done` 에 들어갈 때마다 꼭 한 번 부른다: 움직임 줄이기 · 그림이 없을 때 · 움직임이 없는 비서에게도 온다(기다리는 화면이 멈추지
   * 않게). 화면 밖이나 뒤에 있는 창에서는 움직임이 멈춰 있으므로 돌아온 뒤에 온다.
   */
  onDone?: () => void;
}): ReactElement {
  const box = useRef<HTMLSpanElement>(null);
  const { Part } = useSyncExternalStore(player.subscribe, player.getState, player.getState);
  const moving = isAssistantBrand(brand) ? brand : null;
  const known = moving !== null;
  useEffect(() => {
    if (known) player.need();
  }, [known]);
  useLayoutEffect(() => {
    box.current?.style.setProperty("inline-size", `${size}px`);
    box.current?.style.setProperty("block-size", `${size}px`);
  }, [size]);

  const told = useRef(onDone);
  told.current = onDone;
  const over = useRef(false);
  const end = useCallback(() => {
    if (over.current) return;
    over.current = true;
    told.current?.();
  }, []);
  useLayoutEffect(() => {
    over.current = false;
  }, [mood, brand]);
  const absent = !known || Part === null;
  useEffect(() => {
    if (mood !== "done" || !absent) return;
    const timer = window.setTimeout(end, ASSISTANT_LATE_MS);
    return () => window.clearTimeout(timer);
  }, [mood, brand, absent, end]);

  return (
    <span
      ref={box}
      aria-hidden="true"
      data-testid="assistant-motion"
      data-brand={brand}
      data-mood={mood}
      className="relative grid shrink-0 place-items-center overflow-hidden rounded-agent-face"
    >
      {moving && Part ? <Part key={moving} brand={moving} mood={mood} fallback={fallback} onDone={end} /> : fallback}
    </span>
  );
}
