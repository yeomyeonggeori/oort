import { useEffect, useRef, useState, type RefObject } from "react";
import type { ComettoExpression } from "@momo/core/features/onboarding/guide";
import { COMETTO_EYES } from "./comettoArt";

// =============================================================================
// 살아 있는 코메토의 박자 (#8179). 규격: docs/brand/cometto/faces/expressions.md 「움직임」
//
// 숨 · 꼬리 빛 · 알갱이는 CSS(`design/styles/cometto.css`)가 돌리고, 여기는 두 가지만 한다:
//   1. 언제 도는가 — 상자의 `data-run`
//        on     보이고, 움직임 줄이기가 꺼져 있다
//        calm   온몸이 30초를 넘겼다. 눈만 움직인다(숨은 한 번을 다 쉬고 멎는다: `data-rest`)
//        off    화면 밖 · 다른 탭
//      속성이 없으면(움직임 줄이기 · 정적 렌더) 멈춘 그림이다.
//   2. 불규칙한 것 — 눈 깜박임과 시선. CSS 주기로 돌리면 기계처럼 보인다.
//
// 그리는 값을 React 상태로 두지 않는다. 깜박일 때마다 화면을 다시 그리지 않기 위해서다.
// `IntersectionObserver`가 없는 환경(jsdom)에서는 아무 타이머도 걸지 않는다.
// =============================================================================

/** 온몸의 큰 움직임이 멎는 때. 처리 장치 사용이 8%에서 1%로 내려간다. */
export const COMETTO_CALM_AFTER_MS = 30_000;
/** 멈춘 알갱이 그림을 미리 받는 때. 쉴 때 처음 받으면 알갱이가 잠깐 사라진다. */
const STILL_READY_MS = 20_000;
const EYES_READY_MS = 1_500;
const BLINK_MS = 220;
const GAZE_MOVE_MS = 280;
/** 얼굴 창 안에서 눈이 옮겨 가는 네 곳(눈 층의 %). */
const GAZES = [
  [1.1, -0.3],
  [-0.7, 0.1],
  [0.6, 0.5],
  [0, -0.8],
] as const;

const between = (min: number, max: number) => min + Math.random() * (max - min);

let eyesRequested = false;
/** 나머지 표정의 눈을 미리 받는다. 연결이 끊긴 뒤에 「당황」을 받으러 가면 눈이 없는 얼굴이 선다. */
function requestAllEyes() {
  if (eyesRequested) return;
  eyesRequested = true;
  for (const src of Object.values(COMETTO_EYES)) new Image().src = src;
}

export function useComettoMotion({
  box,
  gaze,
  full,
  reduced,
  expression,
}: {
  box: RefObject<HTMLElement | null>;
  /** 눈 층을 품은 상자. 시선은 이 상자를, 깜박임은 그 안의 지금 눈을 움직인다. */
  gaze: RefObject<HTMLElement | null>;
  full: boolean;
  reduced: boolean;
  expression: ComettoExpression;
}): {
  /** 멈춘 알갱이 그림을 그려 둘 때가 됐는가. */
  stillReady: boolean;
} {
  const [stillReady, setStillReady] = useState(false);
  const now = useRef(expression);
  const wake = useRef<() => void>(() => {});

  useEffect(() => {
    now.current = expression;
    wake.current();
  }, [expression]);

  useEffect(() => {
    const host = box.current;
    if (!host || typeof IntersectionObserver === "undefined") return;
    const eyesTimer = window.setTimeout(requestAllEyes, EYES_READY_MS);
    if (reduced) return () => window.clearTimeout(eyesTimer);

    let seen = false;
    let timers: number[] = [];
    const later = (run: () => void, ms: number) => {
      timers.push(window.setTimeout(run, ms));
    };

    const blink = () => {
      if (now.current === "idle" || now.current === "thinking") {
        gaze.current
          ?.querySelector('.cometto-face-layer:not([data-phase="leaving"])')
          ?.animate(
            [
              { transform: "scaleY(1)" },
              { transform: "scaleY(0.08)", offset: 0.32 },
              { transform: "scaleY(0.08)", offset: 0.5 },
              { transform: "scaleY(1)" },
            ],
            { duration: BLINK_MS, easing: "ease-in-out" }
          );
      }
      // 여섯에 한 번은 두 번 깜박인다.
      later(blink, Math.random() < 0.17 ? 300 : between(3200, 6400));
    };

    const look = () => {
      if (now.current === "idle") {
        const [x, y] = GAZES[Math.floor(Math.random() * GAZES.length)] ?? GAZES[0];
        const there = `translate(${x}%, ${y}%)`;
        const total = between(900, 1800) + GAZE_MOVE_MS * 2;
        const move = GAZE_MOVE_MS / total;
        gaze.current?.animate(
          [
            { transform: "none", easing: "ease-out" },
            { transform: there, offset: move },
            { transform: there, offset: 1 - move, easing: "ease-in-out" },
            { transform: "none" },
          ],
          { duration: total }
        );
      }
      later(look, between(7000, 12_000));
    };

    const stop = () => {
      timers.forEach((id) => window.clearTimeout(id));
      timers = [];
    };
    const sync = () => {
      stop();
      delete host.dataset.rest;
      const on = seen && !document.hidden;
      host.dataset.run = on ? "on" : "off";
      if (!on) return;
      later(blink, between(1400, 2900));
      later(look, between(3200, 6200));
      if (!full) return;
      later(() => setStillReady(true), STILL_READY_MS);
      later(() => {
        host.dataset.run = "calm";
      }, COMETTO_CALM_AFTER_MS);
    };
    // 쉬는 중에 손을 대거나 표정이 바뀌면 다시 움직인다.
    const rouse = () => {
      if (host.dataset.run === "calm") sync();
    };
    // 숨 한 번이 끝난 자리(제 크기)에서 멎는다. 가운데서 끊으면 몸이 튄다.
    const settle = (event: AnimationEvent) => {
      if (event.animationName === "cometto-breath" && host.dataset.run === "calm") host.dataset.rest = "done";
    };

    wake.current = rouse;
    host.addEventListener("pointerenter", rouse);
    host.addEventListener("animationiteration", settle);
    document.addEventListener("visibilitychange", sync);
    const watcher = new IntersectionObserver((entries) => {
      const next = entries[entries.length - 1]?.isIntersecting ?? false;
      if (next === seen && host.dataset.run !== undefined) return;
      seen = next;
      sync();
    });
    watcher.observe(host);
    return () => {
      stop();
      window.clearTimeout(eyesTimer);
      wake.current = () => {};
      watcher.disconnect();
      host.removeEventListener("pointerenter", rouse);
      host.removeEventListener("animationiteration", settle);
      document.removeEventListener("visibilitychange", sync);
      delete host.dataset.run;
      delete host.dataset.rest;
    };
  }, [box, gaze, full, reduced]);

  return { stillReady };
}
