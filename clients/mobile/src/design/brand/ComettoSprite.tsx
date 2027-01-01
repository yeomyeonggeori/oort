import type {ComettoPlan} from '@momo/core/features/cometto/doing';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Animated, Easing, Image, StyleSheet, View, type ImageSourcePropType} from 'react-native';

import {useAppForeground} from '../../features/readState/useViewingBeat';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {between, ComettoDmEyes} from './ComettoDmEyes';
import {COMETTO_HOP_MS, COMETTO_HOP_RISE} from '../motion';
import {
  COMETTO_ASLEEP_FRAME,
  COMETTO_CHORE,
  COMETTO_COLUMNS,
  COMETTO_LINES,
  COMETTO_PAD,
  COMETTO_ROLL_AT,
  COMETTO_SHEETS,
  type ComettoChore,
  type ComettoMove,
} from './comettoMotion';

// =============================================================================
// 코메토의 그림 재생기 (#8126 · #8097). 그림 한 장을 창(한 칸) 뒤에서 밀어 가며 차례로 보여 준다. 새 의존이 없다.
//
// 「시키기」 층 · 하단 줄의 고개가 쓴다. 크기(`size`)는 사방의 여백까지 담은 정사각형의 한 변이고, 그림의 칸은 그 안에 선다. 기다리는 자리의 코메토는
// `ComettoLoader` 다: 같은 표와 같은 창(`ComettoPane`)을 쓰고 시계만 네이티브에 있다 — 앱이 켜지며 자바스크립트가 바쁜 바로 그때 돌아야 하고, 바닥의
// 점선이 어차피 매 장 움직인다.
//
// - **도는 시계는 하나다.** 지금 보이는 장이 서 있을 시간만큼의 타이머 하나이고, 그 시간이 지나면 이 부품만 다시 그린다(초당 여섯에서 여덟 번).
//   화면 주사율로 도는 애니메이션을 걸지 않는다 — 가만히 있는 1초에 60번 깨우지 않으려는 것이다.
// - **멈추는 때**: 앱이 뒤에 있을 때 · 「동작 줄이기」 · 쉬는 코메토(눈을 감은 한 장). 그때 타이머는 없다.
// - **일하는 자리는 대본(`plan`)을 넘긴다** (#8097). 무엇을 몇 바퀴 하는지는 코어의 규칙(`features/cometto/doing`)이 정하고, 대본이 바뀌면 바퀴를 기다리지 않고
//   넘어간다. 서 있는 그림인 굴리기를 드나들 때만 뛴다: 나머지는 앉은 자세에서 시작하고 끝나서 이어진다. 「시키기」 층의 움직임은 그대로다.
// - **보이는 한 장만 푼다.** 움직임이 바뀔 때만 다음 장이 뒤에서 풀리고, 다 풀린 뒤에 바꾼다(빈 칸이 보이지 않게). 앞의 장은 바로 내린다.
// =============================================================================

/** 한 번 하고 하던 일로 돌아가는 움직임. 같은 움직임을 다시 시키려면 `id` 를 바꾼다. */
export interface ComettoAct {
  readonly move: ComettoMove;
  readonly id: number;
}

interface Play {
  readonly move: ComettoMove;
  readonly id: number;
  readonly step: number;
  readonly loops: number;
  /** 톡톡 ↔ 굴리기를 바꾸려고 뛰는 중. */
  readonly hop: boolean;
}

const NO_ACT = 0;
const FIRST: ComettoChore = 'tap';
const from = (move: ComettoMove, id: number): Play => ({move, id, step: 0, loops: 0, hop: false});
const isChore = (move: ComettoMove): move is ComettoChore => move in COMETTO_CHORE;
/** 앉은 그림과 서 있는 그림(굴리기) 사이인가. */
const stands = (one: ComettoMove, other: ComettoMove) => (one === 'roll') !== (other === 'roll');

/**
 * 창: 그림의 한 칸. 그림을 창 뒤에서 민다. `x` · `y` 는 민 거리(pt)이고, 수이면 그 자리에 서 있고 선이면 네이티브가 민다.
 * 굴리기는 서 있는 그림이라 앉은 그림의 자리에 맞춰 비켜 선다(`COMETTO_ROLL_AT`).
 */
export function ComettoPane({source, columns = COMETTO_COLUMNS, rows, side, inset = 0, aside = false, x, y, shown = true, onLoad, onError, testID}: {
  source: ImageSourcePropType;
  columns?: number;
  rows: number;
  /** 칸의 한 변. */
  side: number;
  /** 품은 상자 안에서 칸이 시작하는 자리. */
  inset?: number;
  aside?: boolean;
  x: number | Animated.AnimatedInterpolation<number>;
  y: number | Animated.AnimatedInterpolation<number>;
  shown?: boolean;
  onLoad?: () => void;
  onError?: () => void;
  testID?: string;
}): React.JSX.Element {
  const Picture = typeof x === 'number' && typeof y === 'number' ? Image : Animated.Image;
  const at = {left: inset + (aside ? COMETTO_ROLL_AT.x * side : 0), top: inset + (aside ? COMETTO_ROLL_AT.y * side : 0), width: side, height: side};
  return (
    <View style={[layout.pane, at, !shown && layout.waiting]}>
      <Picture
        source={source}
        fadeDuration={0}
        onLoad={onLoad}
        onError={onError}
        resizeMode="stretch"
        style={{width: columns * side, height: rows * side, transform: [{translateX: x}, {translateY: y}]}}
        testID={testID}
      />
    </View>
  );
}

export function ComettoSprite({
  size,
  pad = COMETTO_PAD,
  doing = 'idle',
  act = null,
  onActEnd,
  plan,
  onPlanEnd,
  art,
  onReady,
  paused = false,
  dm,
}: {
  /** 여백까지 담은 정사각형의 한 변. */
  size: number;
  /** 사방의 여백(그림 칸 한 변에 견준 비율). 굴리는 별과 폴짝 뛴 머리가 잘리지 않을 만큼이 기본이다. */
  pad?: number;
  /** 하던 일: 쉬기 · 일하기(톡톡 ↔ 굴리기) · 잠. */
  doing?: 'idle' | 'work' | 'asleep';
  act?: ComettoAct | null;
  onActEnd?: () => void;
  /** 일하는 자리의 대본. 넘기면 `doing` 은 읽지 않는다. 같은 대본이면 같은 것을 넘긴다. */
  plan?: ComettoPlan;
  /** 대본이 끝나 원래 얼굴로 돌아갈 때(`then: 'face'`). */
  onPlanEnd?: () => void;
  /** 이 자리의 크기에 맞는 그림. 없는 움직임은 큰 그림이다. */
  art?: Readonly<Partial<Record<ComettoMove, ImageSourcePropType>>>;
  /** 첫 그림이 풀렸다. */
  onReady?: () => void;
  /** 지금 서 있는 장에서 멈춰 선다(하단 줄이 덮였거나, 오래 걸리는 일). */
  paused?: boolean;
  /** 폰 1:1은 앉은 그림에서 눈만 대화 쪽으로 돌린다. */
  dm?: 'rest' | 'wait' | 'work' | 'ask' | 'done';
}): React.JSX.Element {
  /** 창(그림 한 칸)의 한 변. 나머지는 사방의 여백이다. */
  const side = size / (1 + 2 * pad);
  const reduceMotion = useReduceMotion();
  const foreground = useAppForeground();
  const [chore, setChore] = useState<ComettoChore>(FIRST);
  const still = reduceMotion || doing === 'asleep';
  /** 대본의 몇째 줄인가. 대본이 바뀌면 첫 줄부터다. */
  const [spot, setSpot] = useState({plan, at: 0});
  const at = spot.plan === plan ? spot.at : 0;
  const steps = plan?.steps;
  const wanted: ComettoMove =
    steps !== undefined ? steps[still ? 0 : at]?.move ?? 'idle' : act !== null && !still ? act.move : doing === 'work' ? (still ? FIRST : chore) : 'idle';
  const wantedId = act !== null && !still ? act.id : NO_ACT;
  const [play, setPlay] = useState<Play>(() => from(wanted, wantedId));
  const told = useRef(onReady);
  told.current = onReady;
  /** 지금 서 있는 장들 가운데 다 풀린 것. */
  const [ready, setReady] = useState<readonly ComettoMove[]>([]);
  const loaded = useRef(ready);
  loaded.current = ready;
  const drawn = ready.includes(play.move);
  useEffect(() => {
    if (drawn) told.current?.();
  }, [drawn]);

  const line = COMETTO_LINES[play.move];
  const lastLoop = steps !== undefined ? play.loops + 1 >= (steps[at]?.laps ?? 1) : isChore(play.move) && play.loops + 1 >= COMETTO_CHORE[play.move];
  const next: ComettoChore = play.move === 'tap' ? 'roll' : 'tap';
  /** 대본이 지금 부르는 움직임. */
  const cue = steps === undefined ? undefined : wanted;
  /** 대본의 다음 줄. 끝이면 없다. */
  const following = steps === undefined ? null : at + 1 < steps.length ? at + 1 : typeof plan?.then === 'number' ? plan.then : null;
  const coming = steps !== undefined ? (lastLoop && following !== null ? steps[following]?.move : undefined) : doing === 'work' && lastLoop ? next : undefined;
  // 보이는 장 · 바꾸려는 장 · 뛰어오르기 전에 미리 풀어 둘 장.
  const sheets = [...new Set([play.move, wanted, ...(coming !== undefined && !still ? [coming] : [])])];

  // 내려간 장은 잊는다 — 다시 세우면 처음부터 풀린다.
  const standing = sheets.join(' ');
  useEffect(() => {
    setReady(now => (now.every(move => standing.includes(move)) ? now : now.filter(move => standing.includes(move))));
  }, [standing]);
  // 바꿀 장이 다 풀렸으면 바꾼다. 같은 장을 다시 시키면 처음부터 돈다.
  const canShow = wanted === play.move ? wantedId !== play.id : ready.includes(wanted);
  const running = !still && foreground && !paused;
  const glance = useMemo(() => dm && play.move === 'tap' && play.step === 10 ? between(620, 980) : 0, [dm, play]);
  const resting = dm !== undefined && play.move === 'idle';
  /** 대본이 바뀌어 앉은 그림과 서 있는 그림을 오가면 한 번 뛰고 바꾼다. */
  const leaps = plan !== undefined && running && !play.hop && stands(play.move, wanted);
  useEffect(() => {
    if (!canShow) return;
    if (leaps) {
      setPlay(now => ({...now, hop: true}));
      return;
    }
    setPlay(from(wanted, wantedId));
    // 대본에서는 하던 그림이 다음 줄이기도 해서 내려가지 않을 수 있다. 서 있는 장은 풀렸다고 다시 알리지 않으므로 잊지 않는다(내려간 장은 위에서 잊는다).
    if (steps === undefined) setReady([wanted]);
    // 뛰는 동안에는 꼭대기의 타이머가 바꾼다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canShow, wanted, wantedId]);
  useEffect(() => {
    if (doing !== 'work') setChore(FIRST);
  }, [doing]);

  const rise = useRef(new Animated.Value(0)).current;
  useEffect(() => () => rise.stopAnimation(), [rise]);
  const ended = useRef({act: onActEnd, plan: onPlanEnd});
  ended.current = {act: onActEnd, plan: onPlanEnd};
  useEffect(() => {
    if (!running || resting) return undefined;
    if (play.hop) {
      const half = {duration: COMETTO_HOP_MS / 2, useNativeDriver: true} as const;
      Animated.sequence([
        Animated.timing(rise, {...half, toValue: 1, easing: Easing.out(Easing.sin)}),
        Animated.timing(rise, {...half, toValue: 0, easing: Easing.in(Easing.sin)}),
      ]).start();
      // 그림은 꼭대기에서 바꾼다. 겹쳐 비추면 꼬리가 둘로 보인다.
      const top = setTimeout(() => {
        if (steps === undefined) {
          setChore(next);
          return;
        }
        // 대본이 바뀌어 뛰었으면 새 대본의 첫 줄로, 아니면 다음 줄로. 그 그림이 아직 풀리지 않았으면 하던 그림으로 내려선다.
        const to = cue === play.move ? following ?? at : at;
        const move = steps[to]?.move ?? play.move;
        setSpot({plan, at: to});
        setPlay(loaded.current.includes(move) ? from(move, NO_ACT) : {...play, hop: false});
      }, half.duration);
      return () => clearTimeout(top);
    }
    const timer = setTimeout(() => {
      if (play.step + 1 < line.length) setPlay({...play, step: play.step + 1});
      else if (steps !== undefined) {
        // 바꿀 그림이 풀리기를 마지막 장에서 기다린다. 대본이 끝나도 그 장에 서 있고 타이머는 없다.
        if (cue !== play.move) return;
        if (!lastLoop) setPlay({...play, step: 0, loops: play.loops + 1});
        else if (following === null) {
          if (plan?.then === 'face') ended.current.plan?.();
        } else if (following === at) setPlay({...play, step: 0, loops: 0});
        else if (stands(play.move, steps[following]?.move ?? play.move)) setPlay({...play, step: 0, hop: true});
        else setSpot({plan, at: following});
      } else if (play.id !== NO_ACT) ended.current.act?.();
      else if (lastLoop) setPlay({...play, step: 0, hop: true});
      else setPlay({...play, step: 0, loops: play.loops + 1});
    }, (line[play.step]?.ms ?? 0) + glance);
    return () => clearTimeout(timer);
  }, [running, resting, glance, play, line, lastLoop, next, rise, plan, steps, at, following, cue]);

  const frame =
    doing === 'asleep' ? COMETTO_ASLEEP_FRAME : still ? COMETTO_SHEETS[play.move].still : line[play.step]?.frame ?? 0;
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{
        width: size,
        height: size,
        transform: [{translateY: rise.interpolate({inputRange: [0, 1], outputRange: [0, -COMETTO_HOP_RISE * side]})}],
      }}
      testID="cometto-sprite">
      {sheets.map(move => {
        const {source, ms} = COMETTO_SHEETS[move];
        const shown = move === play.move;
        const cell = shown ? frame : 0;
        return (
          <ComettoPane
            key={move}
            source={art?.[move] ?? source}
            rows={Math.ceil(ms.length / COMETTO_COLUMNS)}
            side={side}
            inset={pad * side}
            aside={move === 'roll'}
            x={-(cell % COMETTO_COLUMNS) * side}
            y={-Math.floor(cell / COMETTO_COLUMNS) * side}
            shown={shown}
            onLoad={() => setReady(now => (now.includes(move) ? now : [...now, move]))}
            testID={shown ? `cometto-${move}-${frame}` : `cometto-next-${move}`}
          />
        );
      })}
      {running && drawn && (resting || glance > 0) ? (
        <ComettoDmEyes key={play.move} move={resting ? 'idle' : 'tap'} side={side} hold={glance} waiting={dm === 'wait'} asking={dm === 'ask'} />
      ) : null}
    </Animated.View>
  );
}

const layout = StyleSheet.create({
  pane: {position: 'absolute', overflow: 'hidden'},
  waiting: {opacity: 0},
});
