import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ASSISTANT_COLUMNS,
  ASSISTANT_LATE_MS,
  ASSISTANT_OVERHANG,
  ASSISTANT_SHEETS,
  assistantLapMs,
  assistantRows,
  assistantTracks,
  type AssistantBrand,
  type AssistantMood,
  type AssistantSheet,
} from "@momo/core/features/agents/assistantMotion";
import { useComettoStage, type ComettoStage } from "@/design/brand/comettoStage";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { ASSISTANT_ART } from "./assistantMotionArt";

// =============================================================================
// 비서들의 움직임 재생기 (#8092). 그림 한 장을 상자의 배경으로 깔고 자리를 칸마다 옮긴다. 칸은 브라우저의 애니메이션이 넘기고 React는 다시 그리지 않는다.
//
// - 코메토처럼 큰 그림을 `transform` 으로 밀지 않는다. 이 그림은 칸이 많아(최대 104) 크롬이 층을 조각으로 나눠 칠하고, 칸을 뛸 때 아직 칠하지 않은
//   조각이 빈 채로 보였다(2026-12-31 크롬 실측). 배경은 보이는 상자만큼만, 늘 통째로 칠한다.
// - 모습이 바뀌면 다음 장이 다 풀린 뒤에 바꾼다. 그동안 앞 장이 계속 돈다(빈 칸이 보이지 않게).
// - 화면 밖 · 뒤에 있는 창에서는 멈춰 서고 돌아오면 잇는다(`useComettoStage`). 움직임 줄이기에서는 첫 칸이 서 있다.
// - `style` 속성은 쓰지 않는다. 배경의 크기와 주소는 CSSOM으로 넣는다.
// =============================================================================

function sheetFrames(sheet: AssistantSheet): Keyframe[] {
  const { column, row } = assistantTracks(sheet);
  const lastRow = assistantRows(sheet) - 1;
  return column.map(([offset, x], point) => ({
    offset,
    backgroundPosition: `${(-x * 100) / (ASSISTANT_COLUMNS - 1)}% ${(-(row[point]?.[1] ?? 0) * 100) / lastRow}%`,
  }));
}

function Sheet({
  brand,
  mood,
  shown,
  stage,
  onReady,
  onLost,
  onEnd,
}: {
  brand: AssistantBrand;
  mood: AssistantMood;
  shown: boolean;
  stage: ComettoStage | null;
  onReady: (mood: AssistantMood) => void;
  onLost: (mood: AssistantMood) => void;
  onEnd: () => void;
}) {
  const pane = useRef<HTMLSpanElement>(null);
  const told = useRef({ onReady, onLost, onEnd });
  told.current = { onReady, onLost, onEnd };
  useLayoutEffect(() => {
    const src = ASSISTANT_ART[brand][mood];
    pane.current?.style.setProperty("background-size", `${ASSISTANT_COLUMNS * 100}% ${assistantRows(ASSISTANT_SHEETS[brand][mood]) * 100}%`);
    pane.current?.style.setProperty("background-image", `url("${src}")`);
    let here = true;
    const image = new Image();
    image.src = src;
    // 그림을 풀 줄 모르는 곳에서도 장식이 입력창을 무너뜨리지 않는다: 얼굴이 대신 선다.
    const ready = typeof image.decode === "function" ? image.decode() : Promise.reject(new Error("decode"));
    ready.then(
      () => here && told.current.onReady(mood),
      () => here && told.current.onLost(mood)
    );
    return () => {
      here = false;
    };
  }, [brand, mood]);
  useEffect(() => {
    if (!shown || !stage || !pane.current) return;
    const sheet = ASSISTANT_SHEETS[brand][mood];
    const turning = stage.animate(pane.current, sheetFrames(sheet), {
      duration: assistantLapMs(sheet),
      iterations: mood === "done" ? 1 : Infinity,
      fill: "forwards",
    });
    turning.onfinish = () => told.current.onEnd();
    return () => {
      turning.onfinish = null;
      turning.cancel();
    };
  }, [brand, mood, shown, stage]);
  return <span ref={pane} data-assistant-sheet={mood} data-shown={shown} className={shown ? "absolute inset-0" : "invisible absolute inset-0"} />;
}

export function AssistantMotionPlayer({
  brand,
  mood,
  fallback,
  onDone,
}: {
  brand: AssistantBrand;
  mood: AssistantMood;
  fallback: ReactNode;
  onDone: () => void;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const stage = useComettoStage(box, !usePrefersReducedMotion());
  // 칸의 여분은 상자 밖으로 나가 보이지 않는다.
  useLayoutEffect(() => {
    box.current?.style.setProperty("inset", `${-ASSISTANT_OVERHANG * 100}%`);
  }, []);
  const [shown, setShown] = useState<AssistantMood | null>(null);
  const [lost, setLost] = useState<AssistantMood | null>(null);
  // 다른 모습을 다녀오면 못 받은 장을 다시 받는다.
  if (lost !== null && lost !== mood) setLost(null);
  // 답함에 들어갈 때마다 새 장이다: 끝난 채 서 있던 답함을 다시 부르면 처음부터 돈다.
  const [visit, setVisit] = useState({ mood, done: 0 });
  if (visit.mood !== mood) setVisit({ mood, done: visit.done + (mood === "done" ? 1 : 0) });
  const failed = lost === mood;
  const wanted = useRef(mood);
  wanted.current = mood;

  // 움직임이 끝을 알려 주지 못하는 때: 멈춘 그림은 한 바퀴만큼 서 있고, 그림이 늦으면 오래 기다리지 않는다.
  const plays = stage !== null && shown === mood && !failed;
  const late = stage !== null && !failed;
  const told = useRef(onDone);
  told.current = onDone;
  useEffect(() => {
    if (mood !== "done" || plays) return;
    const timer = window.setTimeout(() => told.current(), late ? ASSISTANT_LATE_MS : assistantLapMs(ASSISTANT_SHEETS[brand].done));
    return () => window.clearTimeout(timer);
  }, [brand, mood, plays, late]);

  const sheets = failed ? [] : [...new Set(shown === null ? [mood] : [shown, mood])];
  return (
    <>
      <span ref={box} className="absolute overflow-hidden">
        {sheets.map((each) => (
          <Sheet
            key={each === "done" ? `done-${visit.done}` : each}
            brand={brand}
            mood={each}
            shown={each === shown}
            stage={stage}
            onReady={(ready) => {
              if (ready === wanted.current) setShown(ready);
            }}
            onLost={(gone) => {
              if (gone === wanted.current) setLost(gone);
            }}
            // 다음 그림을 기다리는 동안 끝난 옛 답함은 알리지 않는다.
            onEnd={() => {
              if (wanted.current === "done") told.current();
            }}
          />
        ))}
      </span>
      {(failed || shown === null) && fallback}
    </>
  );
}
