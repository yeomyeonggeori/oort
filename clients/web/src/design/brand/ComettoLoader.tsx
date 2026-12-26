import { useEffect, useRef, useState } from "react";
import { COMETTO_LAP_MS, type ComettoMove } from "@momo/core/features/cometto/motion";
import { WAIT_LEAVE_MS, WAIT_PLAY, WAIT_ROLL, type WaitAct } from "@momo/core/features/waiting/ladder";
import { BALL, FLOOR_TRACKS, HOP, HOP_TRACK, LEAVE, ROLL_LAPS } from "@momo/core/features/waiting/roller";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { cn } from "@/design/lib/cn";
import { COMETTO_BALL_ART, COMETTO_STAND_ART } from "./comettoMotionArt";
import { ComettoSprite } from "./ComettoSprite";
import { keyframes, useComettoStage } from "./comettoStage";

// =============================================================================
// 별을 굴리며 기다리는 코메토 (#8097, 확정 시안 logo-motion B 「굴러와요」). 본문 가운데의 큰 자리(156)다.
//
// 무엇을 언제 하는지는 코어의 차례(`features/waiting/ladder`)가 정하고, 움직이는 선은 `features/waiting/roller` 에 있다. 여기는 그 선을 브라우저에
// 넘기기만 한다.
//   roll · play  그림 재생기가 돌고, 별을 굴리는 동안만 바닥의 점선이 흐른다
//   off          눈을 감고 별 곁에 서 있다. 움직이지 않는다
//   leave        별이 굴러 나간다. 옅어지는 것은 이 그림을 품은 층의 몫이다
// 「움직임 줄이기」에서는 멈춘 첫 칸이 옅어졌다 돌아올 뿐이다. 누르면 한 번 뛴다 — 장난이라 화면을 읽어 주는 기능에는 없다.
//
// **첫 묶음에 싣지 않는다.** 0.3초를 넘겨 기다릴 때 받는다(`app/WaitLayer`).
// =============================================================================

/** 3초부터 쓸 그림을 미리 받는 때. 짧은 기다림은 이 그림을 받지 않는다. */
const WARM_MS = 1_500;
const PLAY_FIRST: readonly ComettoMove[] = ["curious"];

const hopFrames = (rise: number) => keyframes(HOP_TRACK, (up) => ({ transform: `translateY(${-up * rise * 100}%)` }));
const FLOOR_MS = COMETTO_LAP_MS.roll * ROLL_LAPS;
/** 1초에 60번만 옮긴다. 주사율이 더 높은 화면에서 두 배로 그리지 않는다(120Hz에서 탭의 처리 장치 몫이 1.7%에서 1.4%로 준다). */
const FLOOR_TIMING = { duration: FLOOR_MS, iterations: Infinity, easing: `steps(${Math.round((FLOOR_MS / 1_000) * 60)})` };
/** 토막마다 상자 폭의 띠 하나를 옆으로 민다. 비율이라 크기와 상관없다. */
const DASH_FRAMES = FLOOR_TRACKS.map(({ x, ink }) =>
  x.map(([offset, at], step) => ({ offset, transform: `translateX(${at * 100}%)`, opacity: ink[step]?.[1] ?? 0 }))
);
/** 별은 제 지름에 견준 비율로 민다. */
const BALL_AWAY = LEAVE.ballX.map(([offset, x], step) => ({
  offset,
  transform: `translateX(${(x / BALL.size) * 100}%) rotate(${LEAVE.ballTurn[step]?.[1] ?? 0}deg)`,
}));

export function ComettoLoader({
  act,
  onShown,
  className,
}: {
  act: Exclude<WaitAct, "none">;
  /** 첫 그림이 화면에 섰다. */
  onShown?: () => void;
  className?: string;
}) {
  const reduced = usePrefersReducedMotion();
  const box = useRef<HTMLSpanElement>(null);
  const body = useRef<HTMLSpanElement>(null);
  const floor = useRef<HTMLSpanElement>(null);
  const ball = useRef<HTMLImageElement>(null);
  const stage = useComettoStage(box, !reduced);
  const moving = act === "roll" || act === "play";
  /** 지금 도는 움직임. 아직 첫 그림이 풀리지 않았으면 없다. */
  const [move, setMove] = useState<ComettoMove | null>(null);
  const [standing, setStanding] = useState(false);
  const [warm, setWarm] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setWarm(true), WARM_MS);
    return () => window.clearTimeout(timer);
  }, []);

  // 별을 굴리는 그림이 시작될 때마다 바닥이 처음부터 흐른다.
  const rolling = moving && move === "roll";
  useEffect(() => {
    if (!stage || !rolling || !floor.current) return;
    const dashes = [...floor.current.children].map((dash, order) => stage.animate(dash, DASH_FRAMES[order] ?? [], FLOOR_TIMING));
    return () => dashes.forEach((dash) => dash.cancel());
  }, [stage, rolling]);

  const was = useRef(act);
  useEffect(() => {
    const before = was.current;
    was.current = act;
    if (!stage) return;
    // 다시 붙었다: 폴짝 한 번.
    if (before === "off" && moving && body.current) stage.animate(body.current, hopFrames(HOP.back), { duration: HOP.ms });
    if (act !== "leave" || !ball.current) return;
    const timing = { duration: WAIT_LEAVE_MS, fill: "forwards" } as const;
    stage.animate(ball.current, BALL_AWAY, timing);
    stage.animate(ball.current, keyframes(LEAVE.ballInk, (opacity) => ({ opacity })), timing);
  }, [act, moving, stage]);

  // 서 있는 그림이 아직 오지 않았으면 돌던 그림 그대로 물러난다. 「움직임 줄이기」에서는 늘 서 있던 그림 그대로다.
  const asleep = useRef(false);
  if (act !== "leave") asleep.current = act === "off";
  const stands = standing && !moving && (!reduced || asleep.current);
  const shown = reduced || stands || move !== null;
  const told = useRef(onShown);
  told.current = onShown;
  useEffect(() => {
    if (shown) told.current?.();
  }, [shown]);

  return (
    <span
      ref={box}
      aria-hidden="true"
      data-cometto-loader=""
      data-act={act}
      data-motion={act === "off" ? "still" : reduced ? "reduced" : "full"}
      data-shown={shown}
      className={cn("cometto-loader size-loader-hero", className)}
      onPointerDown={() => {
        if (stage && body.current && act !== "leave") stage.animate(body.current, hopFrames(HOP.press), { duration: HOP.ms });
      }}
    >
      <span ref={floor} className="cometto-floor" data-on={rolling || stands}>
        {FLOOR_TRACKS.map(({ wide }, order) => (
          <span key={order} className="cometto-dash" data-order={order} data-short={wide !== 1} />
        ))}
      </span>
      <img ref={ball} alt="" draggable={false} src={COMETTO_BALL_ART} className="cometto-ball" data-on={stands} />
      <span ref={body} className="cometto-loader-body">
        <span className="cometto-sprite-pane" data-move="roll" data-shown={stands}>
          <img
            alt=""
            draggable={false}
            src={COMETTO_STAND_ART}
            className="cometto-stand"
            data-asleep={asleep.current && (reduced || act === "off")}
            onLoad={() => setStanding(true)}
          />
        </span>
        {!stands && (
          <ComettoSprite
            script={act === "play" && !reduced ? WAIT_PLAY : WAIT_ROLL}
            reduced={reduced}
            still={0}
            warm={warm ? PLAY_FIRST : undefined}
            onStep={setMove}
            className="absolute inset-0"
          />
        )}
      </span>
    </span>
  );
}
