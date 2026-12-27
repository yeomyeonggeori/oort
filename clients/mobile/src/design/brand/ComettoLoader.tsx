import {COMETTO_LAP_MS} from '@momo/core/features/cometto/motion';
import type {Track} from '@momo/core/features/waiting/curves';
import {WAIT_APPEAR_MS, WAIT_LEAVE_MS, WAIT_PLAY, type WaitAct} from '@momo/core/features/waiting/ladder';
import {
  BALL,
  FLOOR,
  FLOOR_TRACKS,
  frameTracks,
  HOP,
  HOP_TRACK,
  LEAP,
  LEAP_TRACKS,
  LEAVE,
  ROLL_LAPS,
  SEAM,
  SIGH,
  STAND,
  WAIT_SIZE,
} from '@momo/core/features/waiting/roller';
import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Animated, Easing, StyleSheet, View} from 'react-native';

import {useAppForeground} from '../../features/readState/useViewingBeat';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {along, degrees, type Clock} from './clock';
import {COMETTO_COLUMNS, COMETTO_SHEETS, COMETTO_WAIT_ART, type ComettoMove} from './comettoMotion';
import {ComettoPane} from './ComettoSprite';

// =============================================================================
// 별을 굴리며 기다리는 코메토 (#8097, 확정 시안 logo-motion B 「굴러와요」). 본문 가운데의 큰 자리(156)와 지난 글의 띠(58)다.
//
// 무엇을 언제 하는지는 코어의 차례(`features/waiting/ladder`)가 정하고, 움직이는 선은 `features/waiting/roller` 에 있다.
//   roll   별을 굴리고 바닥의 점선이 흐른다
//   play   궁금 → 톡톡 두 번 → 굴리기 두 번. 바뀌는 자리에서 한 번 뛰고 꼭대기에서 그림을 바꾼다
//   off    눈을 감고 별 곁에 서 있다. 움직이지 않는다
//   leave  별이 굴러 나가고 코메토가 옅어진다(0.3초). 갈 자리(`seat`)가 있으면 그리로 뛰어든다(0.46초)
//
// ## 도는 것은 모두 네이티브다
//
// 칸을 넘기는 것까지 네이티브 드라이버가 한다. 앱이 켜지며 자바스크립트가 가장 바쁜 때에 도는 그림이라, 타이머로 넘기면 바로 그때 멈춰 선다. 자바스크립트는
// 움직임이 바뀌는 1~3초에 한 번만 깨고, 그때 늦으면 하던 움직임이 한 바퀴 더 돈다.
//
// ## 그림 하나에 선은 하나로 끝까지
//
// 네이티브 드라이버로 돌기 시작한 뒤 **같은** `Animated.View` 의 스타일 그래프를 바꾸면 네이티브의 노드 연결이 갱신되지 않고 굳는 일이 있다(2026-10-17
// 시뮬레이터에서 발견, jest 는 자바스크립트로 돌아 못 본다). 그래서 모습이 바뀌어도 선을 갈아 끼우지 않는다: 모든 선을 처음부터 걸어 두고 시계만 돌리거나
// 0에 세운다. 무엇이 보이는지는 선이 아니라 평범한 `View` 의 투명도가 가른다.
//
// ## 멈추는 때
//
// 앱이 뒤에 있을 때 · 「동작 줄이기」 · `off`. 「동작 줄이기」에서는 멈춘 첫 칸이 옅어졌다 돌아올 뿐이고, 뛰지도 구르지도 뛰어들지도 않는다.
// 장식이라 화면을 읽어 주는 기능에는 없다. 이름은 이 그림이 선 자리의 문장이 진다.
// =============================================================================

const run = (clock: Animated.Value, duration: number, easing: (at: number) => number = Easing.linear) =>
  Animated.timing(clock, {toValue: 1, duration, easing, isInteraction: false, useNativeDriver: true});

/** 뛰기 전에 잠깐 머무는 것까지 한 곡선에 담는다. `delay` 는 자바스크립트의 타이머라, 앱이 켜지며 바쁜 때에는 뛰기가 0.15초 더 늦게 시작했다. */
const LEAP_MS = LEAP.delayMs + LEAP.ms;
const rested = (at: number) => Math.max(0, at * LEAP_MS - LEAP.delayMs) / LEAP.ms;

/** 한 시계가 도는 토막: 굴리기는 바닥의 점선까지 이음새가 없는 세 바퀴다. */
const lapsOf = (move: ComettoMove) => (move === 'roll' ? ROLL_LAPS : 1);
/** 3초부터 쓸 그림을 미리 세워 푸는 때. 짧은 기다림은 이 그림을 풀지 않는다. */
const WARM_MS = 1_500;
const ROLLING = {move: 'roll' as ComettoMove, line: -1};

const makeClocks = () => ({
  roll: new Animated.Value(0),
  curious: new Animated.Value(0),
  tap: new Animated.Value(0),
  appear: new Animated.Value(0),
  sigh: new Animated.Value(0),
  seam: new Animated.Value(0),
  press: new Animated.Value(0),
  back: new Animated.Value(0),
  leave: new Animated.Value(0),
  fade: new Animated.Value(0),
  leap: new Animated.Value(0),
  seatX: new Animated.Value(0),
  seatY: new Animated.Value(0),
});
type Clocks = ReturnType<typeof makeClocks>;
const clockOf = (clocks: Clocks, move: ComettoMove): Animated.Value => (move === 'curious' ? clocks.curious : move === 'tap' ? clocks.tap : clocks.roll);

/** 창 뒤에서 그림을 미는 선. */
function useSheet(clock: Clock, move: ComettoMove, side: number) {
  return useMemo(() => {
    const {column, row} = frameTracks(move, lapsOf(move));
    return {x: along(clock, column, side), y: along(clock, row, side)};
  }, [clock, move, side]);
}

export interface ComettoLoaderProps {
  act: Exclude<WaitAct, 'none'>;
  size?: 'hero' | 'band';
  /** 바닥 점선의 색(곁의 흐린 글자색). */
  ink: string;
  /** 이미 서 있던 그림을 이어받는다(켜는 화면): 옅게 나타나지 않는다. */
  carried?: boolean;
  /** 풀기만 하고 아직 보이지 않는다. 이어받을 그림을 덮는 바로 그 장에 함께 바뀌어야 테두리가 겹쳐 짙어지지 않는다. */
  hold?: boolean;
  /** 물러날 때 뛰어들 자리. 로더의 가운데에서 그 자리의 가운데까지(pt). */
  seat?: {readonly x: number; readonly y: number} | null;
  /** 첫 그림이 화면에 섰다. */
  onShown?: () => void;
  /** 뛰어든 자리에 내려앉았다. */
  onLanded?: () => void;
  testID?: string;
}

export function ComettoLoader({act, size = 'hero', ink, carried = false, hold = false, seat = null, onShown, onLanded, testID}: ComettoLoaderProps): React.JSX.Element {
  const side = WAIT_SIZE[size];
  const art = COMETTO_WAIT_ART[size];
  const reduceMotion = useReduceMotion();
  const foreground = useAppForeground();
  const clocks = useRef<Clocks | null>(null);
  const v = (clocks.current ??= makeClocks());
  const moving = act === 'roll' || act === 'play';

  const [play, setPlay] = useState(ROLLING);
  const [shown, setShown] = useState(false);
  const [standing, setStanding] = useState(false);
  const [warm, setWarm] = useState(false);
  const loaded = useRef(new Set<ComettoMove>());
  const began = useRef(0);
  const told = useRef({onShown, onLanded});
  told.current = {onShown, onLanded};

  const running = moving && shown && !hold && !reduceMotion && foreground;
  const next = WAIT_PLAY[(play.line + 1) % WAIT_PLAY.length]?.move ?? 'roll';
  const sheets = size === 'band' ? [play.move] : [...new Set([play.move, ...(warm || act === 'play' ? [next] : [])])];

  // 첫 그림이 섰다. 옅게 나타나고, 그 뒤에야 서 있는 그림과 다음 그림을 풀기 시작한다.
  useEffect(() => {
    if (!shown) return undefined;
    if (carried) v.appear.setValue(1);
    else run(v.appear, WAIT_APPEAR_MS).start();
    told.current.onShown?.();
    const timer = setTimeout(() => setWarm(true), WARM_MS);
    return () => clearTimeout(timer);
  }, [shown, carried, v]);

  // 멈췄다 다시 도는 것은 늘 굴리기의 첫 칸부터다.
  useEffect(() => {
    if (act === 'off' || act === 'roll') setPlay(now => (now.line < 0 ? now : ROLLING));
  }, [act]);

  // 지금 움직임의 시계.
  useEffect(() => {
    const clock = clockOf(v, play.move);
    clock.setValue(0);
    if (!running) return undefined;
    began.current = Date.now();
    const loop = Animated.loop(run(clock, COMETTO_LAP_MS[play.move] * lapsOf(play.move)));
    loop.start();
    return () => loop.stop();
  }, [running, play, v]);

  // 다음 움직임으로: 지금 하던 것의 마지막 바퀴가 끝나는 때에 뛰고, 꼭대기에서 바꾼다. 아직 풀리지 않았으면 한 바퀴 더 돈다.
  const wantsPlay = act === 'play' && size === 'hero';
  useEffect(() => {
    if (!running || !wantsPlay) return undefined;
    const lap = COMETTO_LAP_MS[play.move];
    const passed = Date.now() - began.current;
    const total = lap * (WAIT_PLAY[play.line]?.laps ?? Math.floor(passed / lap) + 1);
    const left = Math.max(0, total - passed);
    const half = SEAM.ms / 2;
    const hop = setTimeout(() => {
      v.seam.setValue(0);
      Animated.sequence([
        Animated.timing(v.seam, {toValue: 1, duration: Math.min(half, left), easing: Easing.out(Easing.sin), isInteraction: false, useNativeDriver: true}),
        Animated.timing(v.seam, {toValue: 0, duration: half, easing: Easing.in(Easing.sin), isInteraction: false, useNativeDriver: true}),
      ]).start();
    }, Math.max(0, left - half));
    const swap = setTimeout(() => {
      const line = (play.line + 1) % WAIT_PLAY.length;
      const move = WAIT_PLAY[line]?.move ?? 'roll';
      setPlay(loaded.current.has(move) ? {move, line} : {...play});
    }, left);
    return () => {
      clearTimeout(hop);
      clearTimeout(swap);
    };
  }, [running, wantsPlay, play, v]);

  // 「동작 줄이기」의 숨. 진행 중인 동안만이다. 물러날 때는 쉬던 그 진하기에서 옅어진다.
  const breathing = reduceMotion && moving && shown && foreground;
  const leaving = act === 'leave';
  useEffect(() => {
    if (!leaving) v.sigh.setValue(0);
    if (!breathing) return undefined;
    const loop = Animated.loop(run(v.sigh, SIGH.ms));
    loop.start();
    return () => loop.stop();
  }, [breathing, leaving, v]);

  // 다시 붙으면 폴짝 한 번. 물러날 때는 별이 먼저 굴러 나간다. 내용이 서는 그 장에서 바로 시작한다.
  const was = useRef(act);
  useLayoutEffect(() => {
    const before = was.current;
    was.current = act;
    if (before === 'off' && moving && !reduceMotion) {
      v.back.setValue(0);
      run(v.back, HOP.ms).start();
    }
    if (act !== 'leave' || before === 'leave') return;
    if (reduceMotion || seat === null) run(v.fade, WAIT_LEAVE_MS).start();
    if (reduceMotion) return;
    run(v.leave, WAIT_LEAVE_MS).start();
    if (seat === null) return;
    v.seatX.setValue(seat.x);
    v.seatY.setValue(seat.y);
    run(v.leap, LEAP_MS, rested).start(({finished}) => {
      if (finished) told.current.onLanded?.();
    });
  }, [act, moving, reduceMotion, seat, v]);
  useEffect(() => () => Object.values(v).forEach(clock => clock.stopAnimation()), [v]);

  // 서 있는 그림이 아직 풀리지 않았으면 돌던 그림 그대로 물러난다. 「동작 줄이기」에서는 늘 서 있던 그림 그대로다.
  const asleep = useRef(false);
  if (!leaving) asleep.current = act === 'off';
  const stands = standing && !moving && (!reduceMotion || asleep.current);
  const lines = useMemo(() => bodyLines(v, side), [v, side]);
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onTouchStart={() => {
        if (reduceMotion || act === 'leave') return;
        v.press.setValue(0);
        run(v.press, HOP.ms).start();
      }}
      pointerEvents={act === 'leave' || size === 'band' ? 'none' : 'auto'}
      style={{width: side, height: side, opacity: lines.opacity}}
      testID={testID}>
      <Floor
        clock={v.roll}
        leave={v.leave}
        side={side}
        ink={ink}
        // 「동작 줄이기」에는 바닥이 없다. 이어받은 그림에는 이미 그려져 있으므로 그대로 둔다.
        shown={shown && !hold && (stands || (play.move === 'roll' && (!reduceMotion || carried)))}
        dim={act === 'off' ? FLOOR.off : 1}
      />
      {shown ? (
        <View style={[ballAt(side), !stands && layout.waiting]}>
          <Animated.Image source={art.ball} fadeDuration={0} resizeMode="stretch" style={[layout.ball, lines.ball]} testID={testID && `${testID}-ball`} />
        </View>
      ) : null}
      <Animated.View style={[StyleSheet.absoluteFill, lines.body]} testID={testID && `${testID}-body`}>
        {sheets.map(move => (
          <Moving
            key={move}
            clock={clockOf(v, move)}
            move={move}
            side={side}
            source={size === 'band' ? art.roll : COMETTO_SHEETS[move].source}
            shown={!stands && !hold && move === play.move}
            onLoad={() => {
              loaded.current.add(move);
              if (move === play.move) setShown(true);
            }}
            testID={testID && `${testID}-${move}`}
          />
        ))}
        {shown ? (
          <ComettoPane
            source={art.stand}
            columns={STAND.columns}
            rows={1}
            side={side}
            aside
            x={asleep.current && (!leaving || reduceMotion) ? -STAND.asleep * side : 0}
            y={0}
            shown={stands}
            onLoad={() => setStanding(true)}
            testID={testID && `${testID}-stand`}
          />
        ) : null}
      </Animated.View>
    </Animated.View>
  );
}

function Moving({clock, move, side, source, shown, onLoad, testID}: {
  clock: Clock;
  move: ComettoMove;
  side: number;
  source: React.ComponentProps<typeof ComettoPane>['source'];
  shown: boolean;
  onLoad: () => void;
  testID?: string;
}): React.JSX.Element {
  const {x, y} = useSheet(clock, move, side);
  const rows = Math.ceil(COMETTO_SHEETS[move].ms.length / COMETTO_COLUMNS);
  return <ComettoPane source={source} rows={rows} side={side} aside={move === 'roll'} x={x} y={y} shown={shown} onLoad={onLoad} testID={testID} />;
}

/** 바닥의 점선 넷. 별을 굴리는 그림과 한 시계다. */
export function Floor({clock, leave, side, ink, shown, dim = 1}: {
  clock: Clock;
  leave: Clock;
  side: number;
  ink: string;
  shown: boolean;
  dim?: number;
}): React.JSX.Element {
  const dashes = useMemo(
    () =>
      FLOOR_TRACKS.map(({x, ink: seen, wide}) => ({
        opacity: Animated.multiply(along(clock, seen), along(leave, LEAVE.floor)),
        transform: [{translateX: along(clock, x, side)}, {scaleX: wide}],
      })),
    [clock, leave, side],
  );
  const strength = shown ? dim : 0;
  return (
    <View style={[layout.floor, {left: (side - FLOOR.dash) / 2, opacity: strength}]}>
      {dashes.map((moves, order) => (
        <Animated.View key={order} style={[layout.dash, {backgroundColor: ink}, moves]} />
      ))}
    </View>
  );
}

/** 별이 서는 자리. */
export const ballAt = (side: number) => ({
  position: 'absolute' as const,
  left: (BALL.x - BALL.size / 2) * side,
  top: (BALL.y - BALL.size / 2) * side,
  width: BALL.size * side,
  height: BALL.size * side,
});

/** 몸 · 별 · 전체의 선. 한 번 걸고 갈아 끼우지 않는다. */
function bodyLines(v: Clocks, side: number) {
  const up = (clock: Clock, track: Track, rise: number) => along(clock, track, -rise * side);
  const hops = Animated.add(
    v.seam.interpolate({inputRange: [0, 1], outputRange: [0, -SEAM.rise * side]}),
    Animated.add(up(v.press, HOP_TRACK, HOP.press), up(v.back, HOP_TRACK, HOP.back)),
  );
  const fall = Animated.subtract(Animated.multiply(along(v.leap, LEAP_TRACKS.down), v.seatY), along(v.leap, LEAP_TRACKS.up));
  return {
    opacity: Animated.multiply(Animated.multiply(v.appear, along(v.sigh, SIGH.track)), along(v.fade, LEAVE.body)),
    body: {
      // 내려앉으면 사라진다: 그 자리에는 단추의 얼굴이 있다.
      opacity: v.leap.interpolate({inputRange: [0, 0.999, 1], outputRange: [1, 1, 0]}),
      transform: [
        {translateX: Animated.multiply(along(v.leap, LEAP_TRACKS.across), v.seatX)},
        {translateY: Animated.add(hops, fall)},
        {rotate: degrees(v.leap, LEAP_TRACKS.turn)},
        {scale: along(v.leap, LEAP_TRACKS.scale)},
      ],
    },
    ball: {
      opacity: along(v.leave, LEAVE.ballInk),
      transform: [{translateX: along(v.leave, LEAVE.ballX, side)}, {rotate: degrees(v.leave, LEAVE.ballTurn)}],
    },
  };
}

const layout = StyleSheet.create({
  waiting: {opacity: 0},
  ball: {width: '100%', height: '100%'},
  floor: {position: 'absolute', bottom: FLOOR.lift, width: FLOOR.dash, height: FLOOR.thick},
  dash: {position: 'absolute', left: 0, top: 0, width: FLOOR.dash, height: FLOOR.thick, borderRadius: FLOOR.thick},
});
