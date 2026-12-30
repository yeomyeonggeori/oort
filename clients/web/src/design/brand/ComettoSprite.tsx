import { useEffect, useRef } from "react";
import {
  COMETTO_COLUMNS,
  COMETTO_LAP_MS,
  COMETTO_SHEET,
  type ComettoMove,
  type ComettoStep,
} from "@momo/core/features/cometto/motion";
import type { ComettoPlan } from "@momo/core/features/cometto/doing";
import { ARCH_TRACK, frameTracks, SEAM } from "@momo/core/features/waiting/roller";
import { cn } from "@/design/lib/cn";
import { COMETTO_MOTION_ART } from "./comettoMotionArt";
import { keyframes, useComettoStage, type ComettoStage } from "./comettoStage";

// =============================================================================
// 웹의 코메토 그림 재생기 (#8097). 폰의 `design/brand/ComettoSprite` 와 짝이고, 칸의 차례와 시간은 코어의 같은 표를 읽는다.
//
// - **대본대로 돈다.** 대본은 「무엇을 몇 바퀴」의 목록이고, 끝나면 `then` 이 말하는 줄로 돌아가거나 서거나 끝났다고 알린다. 대본이 바뀌면 지금 바퀴를
//   마친 뒤에 넘어간다. `prompt` 면 바퀴를 기다리지 않는다(일하는 자리: 끝났는데 1초 넘게 별을 굴리고 있지 않게).
// - **칸은 브라우저가 넘긴다.** 그림 한 장을 창(한 칸) 뒤에서 미는 애니메이션 하나이고, 타이머도 다시 그리기도 없다. 자바스크립트는 움직임이
//   바뀌는 1~3초에 한 번만 깬다.
// - **보이는 한 장과 다음 한 장만 둔다.** 다음 장은 앞 장이 도는 동안 뒤에서 받아 풀고, 다 풀리지 않았으면 앞 장을 한 바퀴 더 돈다(빈 칸이 보이지 않게).
//   못 받은 장은 대본이 바뀔 때 다시 받는다.
// - **원래 얼굴로 돌아가는 대본(`then: "face"`)은 그림을 오래 기다리지 않는다.** 끝난 일을 하고 있는 것으로 보이므로, 그 그림 없이 돌아간다.
// - 움직임이 바뀌는 자리에서는 한 번 뛰고 꼭대기에서 그림을 바꾼다. 겹쳐 비추면 꼬리가 둘로 보인다. 일하는 자리(`seams="roll"`)는 서 있는 그림인
//   굴리기를 드나들 때만 뛴다: 나머지는 앉은 자세에서 시작하고 끝나서 이어진다.
//
// 크기는 부르는 쪽의 클래스가 정한다(그림 칸의 한 변). 뛰는 머리와 별이 잘리지 않게 사방 10%를 비워 둔다.
// 언제 멈추는지는 `useComettoStage` 다. 「움직임 줄이기」에서는 정해 둔 한 칸(`still`)이 선다.
// =============================================================================

/** 보이는 한 칸. 그림의 폭은 칸의 네 배이고, 미는 만큼은 그림 자신에 견준 비율이라 크기와 상관없다. */
const rowsOf = (move: ComettoMove) => Math.ceil(COMETTO_SHEET[move].ms.length / COMETTO_COLUMNS);

function sheetFrames(move: ComettoMove): Keyframe[] {
  const { column, row } = frameTracks(move);
  const place = (x: number, y: number) => `translate(${(x * 100) / COMETTO_COLUMNS}%, ${(y * 100) / rowsOf(move)}%)`;
  return column.map(([offset, x], step) => ({ offset, transform: place(x, row[step]?.[1] ?? 0) }));
}

/** 뛰는 높이의 앞 절반과 뒤 절반. */
const RISE = ARCH_TRACK.filter(([to]) => to <= 0.5).map(([to, value]) => [to * 2, value] as const);
const FALL = ARCH_TRACK.filter(([to]) => to >= 0.5).map(([to, value]) => [to * 2 - 1, value] as const);


/** 마지막 모습의 그림을 기다려 주는 때(ms). */
const LAST_LOOK_MS = 800;

type Script = readonly ComettoStep[];
type Then = ComettoPlan["then"];
type Art = Readonly<Partial<Record<ComettoMove, string>>>;

/** 같은 그림에서 특정 칸을 더 오래 보여 줄 때도 재생 · 정지 · 장 교체는 이 재생기가 맡는다. */
export interface SpriteTiming {
  jump: number;
  rise: number;
  lap(move: ComettoMove, image: HTMLImageElement, stage: ComettoStage, iterations: number):
    { duration: number; frames: Keyframe[]; clear?: () => void } | undefined;
}

interface Player {
  play(script: Script, then: Then): void;
  warm(moves: readonly ComettoMove[]): void;
  stop(): void;
}

/** `box` 안에서 대본을 돌린다. 화면이 그린 첫 장(`first`)을 이어받는다. */
function playComettoScript(
  box: HTMLElement,
  stage: ComettoStage,
  first: { script: Script; then: Then },
  { art, seams, prompt, timing, onStep, onEnd }: { timing?: SpriteTiming; art: Art; seams: "all" | "roll"; prompt: boolean; onStep: (move: ComettoMove) => void; onEnd: () => void }
): Player {
  const sheets = new Map<ComettoMove, { pane: HTMLElement; ready: Promise<boolean>; done: boolean; lost: boolean }>();
  let { script, then } = first;
  let next: { script: Script; then: Then } | null = null;
  let line = 0;
  let turning: Animation | null = null;
  let rising: Animation | null = null;
  let alive = true;

  /** 이 줄 다음의 번호. 끝이면 없다. */
  const following = () => (line + 1 < script.length ? line + 1 : typeof then === "number" ? then : null);
  const hops = (from: ComettoMove, to: ComettoMove) => seams === "all" || (from !== to && (from === "roll" || to === "roll"));

  const sheet = (move: ComettoMove) => {
    const known = sheets.get(move);
    if (known) return known;
    const pane = document.createElement("span");
    pane.className = "cometto-sprite-pane";
    pane.dataset.move = move;
    const image = document.createElement("img");
    image.alt = "";
    image.draggable = false;
    image.className = "cometto-sprite-sheet";
    // 화면이 서는 데 쓰는 것보다 먼저 받지 않는다.
    image.setAttribute("fetchpriority", "low");
    image.dataset.rows = String(rowsOf(move));
    image.src = art[move] ?? "";
    pane.append(image);
    box.append(pane);
    const made = { pane, done: false, lost: false, ready: Promise.resolve(false) };
    made.ready = image.decode().then(
      () => (made.done = true),
      () => {
        made.lost = true;
        return false;
      }
    );
    sheets.set(move, made);
    return made;
  };
  const drop = (move: ComettoMove) => {
    sheets.get(move)?.pane.remove();
    sheets.delete(move);
  };

  const half = (timing?.jump ?? SEAM.ms) / 2;
  const lifted = (value: number): Keyframe => ({ transform: `translateY(${-value * (timing?.rise ?? SEAM.rise) * 100}%)` });
  let clearLap: (() => void) | undefined;
  /** `left` 뒤에 꼭대기에 닿는다. 남은 때가 짧으면 그만큼 빨리 뛴다. */
  const rise = (left: number) => {
    rising = stage.animate(box, keyframes(RISE, lifted), {
      duration: Math.min(half, left),
      delay: Math.max(0, left - half),
      fill: "forwards",
    });
  };
  const fall = () => stage.animate(box, keyframes(FALL, lifted), { duration: half, fill: "forwards" });

  /** `laps` 바퀴를 돌고 다음 줄로. 한 줄로 돌아오는 대본은 바뀔 때까지 돈다. */
  const turn = (step: ComettoStep, hop: boolean) => {
    clearLap?.();
    const image = sheet(step.move).pane.querySelector("img")!;
    const at = following();
    const after = (next ? next.script[0] : at === null ? undefined : script[at]) ?? step;
    sheet(after.move);
    for (const [move, { pane }] of [...sheets]) {
      pane.dataset.shown = String(move === step.move);
      if (move !== step.move && move !== after.move) drop(move);
    }
    const endless = at === line && next === null;
    const iterations = endless ? Infinity : step.laps;
    const custom = timing?.lap(step.move, image, stage, iterations);
    clearLap = custom?.clear;
    const lap = custom?.duration ?? COMETTO_LAP_MS[step.move];
    turning = stage.animate(image, custom?.frames ?? sheetFrames(step.move), {
      duration: lap,
      iterations,
      // 다음 그림으로 바뀔 때까지 마지막 칸에 서 있다.
      fill: "forwards",
    });
    turning.onfinish = advance;
    if (hop) fall();
    if (!endless && hops(step.move, after.move)) rise(lap * step.laps);
    onStep(step.move);
  };

  const advance = () => {
    if (!alive) return;
    const at = next !== null ? 0 : following();
    if (at === null) {
      // 대본이 끝났다. 마지막 칸에 서 있고, 원래 얼굴로 돌아갈지는 부른 쪽이 정한다.
      if (then === "face") onEnd();
      return;
    }
    const step = (next?.script ?? script)[at];
    const now = script[line];
    if (!step || !now) return;
    if (!sheet(step.move).done) {
      // 마지막 모습은 섰다. 남은 줄의 그림은 기다리지 않는다.
      if (next === null && then === "face") return onEnd();
      // 아직 풀리지 않았다: 지금 하던 것을 한 바퀴 더.
      turn({ move: now.move, laps: 1 }, hops(now.move, step.move));
      return;
    }
    if (next) ({ script, then } = next);
    next = null;
    line = at;
    turn(step, hops(now.move, step.move));
  };

  /** 첫 장이 풀리는 대로 돌기 시작한다. 그사이 대본이 바뀌었으면 새 대본의 첫 장이 연다. */
  const open = () => {
    const mine = script;
    const [begin] = mine;
    if (!begin) return;
    void sheet(begin.move).ready.then((ok) => {
      if (ok && alive && !turning && script === mine) turn(begin, false);
    });
  };
  open();
  return {
    play(to, end) {
      if (to === (next?.script ?? script)) return;
      for (const [move, { lost }] of [...sheets]) if (lost) drop(move);
      if (!turning && prompt) {
        // 아직 아무 장도 서지 않았다: 기다릴 바퀴가 없으니 지금 하는 일로 연다.
        ({ script, then } = { script: to, then: end });
        return open();
      }
      next = { script: to, then: end };
      const [begin] = to;
      const now = script[line];
      if (!begin || !now) return;
      const { ready } = sheet(begin.move);
      // 기다리는 자리는 처음 받던 장으로 연다. 새 대본의 장을 기다리면 그만큼 늦게 선다.
      if (!turning) return;
      if (end === "face") {
        const late = new Promise<boolean>((done) => setTimeout(done, LAST_LOOK_MS, false));
        void Promise.race([ready, late]).then((ok) => {
          if (!ok && alive && next?.script === to) onEnd();
        });
      }
      if (turning.playState === "finished") return advance();
      if (prompt && begin.move !== now.move) {
        // 바퀴 가운데서 넘어간다. 그림이 풀리는 대로, 뛰어야 하면 뛰어오르는 만큼만 더 돈다.
        void ready.then((ok) => {
          if (!ok || !alive || next?.script !== to || !turning || turning.playState === "finished") return;
          const from = script[line];
          const left = from && hops(from.move, begin.move) ? half : 0;
          rising?.cancel();
          turning.effect?.updateTiming({
            iterations: (Number(turning.currentTime ?? 0) + left) / Number(turning.effect.getComputedTiming().duration),
          });
          if (left > 0) rise(left);
        });
        return;
      }
      const timing = turning.effect?.getComputedTiming();
      if (!timing) return;
      const hop = hops(now.move, begin.move);
      // 지금 바퀴까지만 돌고 끝난다.
      if (timing.iterations !== Infinity) return;
      const lap = Number(timing.duration);
      const passed = Number(turning.currentTime ?? 0);
      const laps = Math.floor(passed / lap) + 1;
      turning.effect?.updateTiming({ iterations: laps });
      if (hop) rise(laps * lap - passed);
    },
    warm(moves) {
      moves.forEach((move) => void sheet(move));
    },
    stop() {
      alive = false;
      clearLap?.();
      stage.clear();
      sheets.forEach(({ pane }) => pane.remove());
      sheets.clear();
    },
  };
}

const NOTHING = () => {};

export function ComettoSprite({
  script,
  then = 0,
  art = COMETTO_MOTION_ART,
  seams = "all",
  timing,
  prompt = false,
  paused = false,
  reduced,
  still,
  warm,
  onStep = NOTHING,
  onEnd = NOTHING,
  className,
}: {
  /** 대본. 같은 대본이면 같은 배열을 넘긴다(새 배열은 새 대본이다). */
  script: readonly ComettoStep[];
  /** 대본이 끝나면. 적지 않으면 처음으로 돌아간다. */
  then?: ComettoPlan["then"];
  /** 이 자리의 크기에 맞는 그림. 처음 것을 끝까지 쓴다. */
  art?: Readonly<Partial<Record<ComettoMove, string>>>;
  seams?: "all" | "roll";
  timing?: SpriteTiming;
  prompt?: boolean;
  /** 지금 서 있는 칸에서 멈춰 선다. */
  paused?: boolean;
  /** 「움직임 줄이기」: 멈춘 한 칸. */
  reduced: boolean;
  /** 멈춘 칸. 적지 않으면 그림마다 정해 둔 칸이다. */
  still?: number;
  /** 곧 쓸 움직임. 미리 받아 풀어 둔다. */
  warm?: readonly ComettoMove[];
  /** 움직임 하나가 시작될 때마다. */
  onStep?: (move: ComettoMove) => void;
  /** 원래 얼굴로 돌아갈 때(`then: "face"`). */
  onEnd?: () => void;
  className?: string;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const hop = useRef<HTMLSpanElement>(null);
  const stage = useComettoStage(box, !reduced, paused);
  const player = useRef<Player | null>(null);
  const told = useRef({ onStep, onEnd });
  told.current = { onStep, onEnd };
  const wanted = useRef({ script, then });
  wanted.current = { script, then };
  const how = useRef({ art, seams, prompt, timing });

  useEffect(() => {
    if (!stage || !hop.current) return;
    const made = playComettoScript(hop.current, stage, wanted.current, {
      ...how.current,
      onStep: (move) => told.current.onStep(move),
      onEnd: () => told.current.onEnd(),
    });
    player.current = made;
    return () => {
      player.current = null;
      made.stop();
    };
  }, [stage]);
  useEffect(() => player.current?.play(script, then), [script, then]);
  useEffect(() => {
    if (warm) player.current?.warm(warm);
  }, [warm, stage]);

  const first = script[0]?.move;
  return (
    <span ref={box} aria-hidden="true" data-cometto-sprite="" className={cn("cometto-sprite", className)}>
      <span ref={hop} className="cometto-sprite-hop">
        {reduced && first && <ComettoStill src={art[first]} move={first} frame={still ?? COMETTO_SHEET[first].still} />}
      </span>
    </span>
  );
}

/** 멈춘 한 칸. 칸의 자리는 CSS 가 안다(`data-column` · `data-row`). */
function ComettoStill({ src, move, frame }: { src: string | undefined; move: ComettoMove; frame: number }) {
  return (
    <span className="cometto-sprite-pane" data-move={move} data-shown="true">
      <img
        alt=""
        draggable={false}
        src={src}
        data-rows={rowsOf(move)}
        data-column={frame % COMETTO_COLUMNS}
        data-row={Math.floor(frame / COMETTO_COLUMNS)}
        className="cometto-sprite-sheet"
      />
    </span>
  );
}
