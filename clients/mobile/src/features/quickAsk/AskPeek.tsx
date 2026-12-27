import {isDefaultIdentity} from '@momo/core/features/workspace/avatar';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useRef, useState} from 'react';
import {Animated, Easing, StyleSheet, View} from 'react-native';

import {ComettoSprite} from '../../design/brand/ComettoSprite';
import {
  COMETTO_SPRING,
  PEEK_BUSY_MS,
  PEEK_DOT_MS,
  PEEK_GREET_MS,
  PEEK_HELLO_MS,
  PEEK_HELLO_TIMES,
  PEEK_RISE,
  PEEK_SINK_MS,
  PEEK_SWAY_DEG,
  PEEK_SWAY_MS,
  PEEK_SWAY_RISE,
  PEEK_TILT_MS,
} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {ASK_LAYER, ASK_PEEK, PEEK_SKY, radius, type Palette} from '../../design/tokens';
import {useLoop} from '../../lib/useLoop';
import {useComettoFloor} from '../agents/comettoFloor';
import {AgentPlate} from './AgentPlate';
import type {AskCrew, AskMate} from './useAskCrew';

// =============================================================================
// 하단 줄에서 고개 내밀기 (#8126, 확정 시안 ask-cometto 2 C · ask-other 3 A 「그 얼굴」).
//
// 층을 닫은 뒤에도 하는 일은 계속된다. 일하는 쪽이 부르기 칸에서 고개를 내민다: 코메토는 몸으로, 다른 에이전트는 제 얼굴이 칸에 끼운 판으로 솟는다. **둘이
// 함께 일하면 둘 다 보인다**(셋 이상이면 코메토와 나중에 시킨 쪽, 코메토가 없으면 나중에 시킨 둘). 답이 오면 한 번 반기고 → 점이 서고 → 내려간다. 점은 그 답을 볼 때까지 남는다.
//
// - 칸의 폭도 누르는 자리도 그대로다. 그림만 줄 위로 나오고 옆 단추를 밀지 않는다.
// - 바로 위에 되돌리기 줄이 서 있으면(`low`) 솟지 않고 칸 안에서 일한다: 그 줄의 단추를 가리지 않게.
// - 되풀이하는 것은 일하는 동안뿐이고, 1분이 지나면 고개를 내민 채 멈춰 선다. 앱이 뒤에 있거나 · 대화가 덮었거나 · 「동작 줄이기」면 처음부터 서 있다.
// =============================================================================

type Pose = AskMate['state'] | 'greet' | 'sink';
interface Peeker {
  readonly key: string;
  readonly agent: RosterMember;
  readonly pose: Pose;
  /** 반기다가 점을 세울 때가 됐다. */
  readonly dotted: boolean;
}

/** 일이 끝난 쪽은 바로 사라지지 않는다: 답을 가져왔으면 반기고, 아니면 내려간다. */
function reconcile(line: readonly Peeker[], crew: AskCrew, still: boolean): readonly Peeker[] {
  if (crew.out) return line.length === 0 ? line : [];
  const next: Peeker[] = [];
  for (const each of line) {
    const mate = crew.mates.find(({key}) => key === each.key);
    if (mate !== undefined) next.push(mate.state === each.pose ? each : {...each, pose: mate.state, dotted: false});
    else if (still) continue;
    else if (each.pose === 'greet' || each.pose === 'sink') next.push(each);
    else next.push({...each, pose: crew.answered.has(each.key) ? 'greet' : 'sink', dotted: false});
  }
  for (const {key, agent, state} of crew.mates) {
    if (!line.some(each => each.key === key)) next.push({key, agent, pose: state, dotted: false});
  }
  return next.length === line.length && next.every((each, at) => each === line[at]) ? line : next;
}

/** 고개를 내민 줄. `still` 이면 반기지도 내려가지도 않고 바로 바뀐다(동작 줄이기). */
export function usePeekers(crew: AskCrew, still: boolean): {line: readonly Peeker[]; dot: boolean} {
  const [line, setLine] = useState<readonly Peeker[]>([]);
  const next = reconcile(line, crew, still);
  if (next !== line) setLine(next);
  const poses = next.map(({key, pose}) => `${key}:${pose}`).join();
  useEffect(() => {
    const change = (key: string, to: (each: Peeker) => Peeker | null) =>
      setLine(all => all.flatMap(each => (each.key === key ? to(each) ?? [] : each)));
    const timers = poses.split(',').flatMap(each => {
      const [key = '', pose] = each.split(':');
      if (pose === 'greet') {
        return [
          setTimeout(() => change(key, now => ({...now, dotted: true})), PEEK_DOT_MS),
          setTimeout(() => change(key, now => ({...now, pose: 'sink'})), PEEK_GREET_MS),
        ];
      }
      return pose === 'sink' ? [setTimeout(() => change(key, () => null), PEEK_SINK_MS)] : [];
    });
    return () => timers.forEach(clearTimeout);
  }, [poses]);
  // 점은 반기는 얼굴이 고개를 끄덕인 다음에 선다.
  return {line: next, dot: crew.dot && !next.some(({pose, dotted}) => pose === 'greet' && !dotted)};
}

const native = {useNativeDriver: true} as const;

/** 솟고 내려가는 몸. `sway` 면 일하는 동안 흔들리고 반길 때 세 번 폴짝인다. 흔들림은 되풀이라 `goes` 가 거짓이면 서 있다. */
function Rise({pose, moving, goes, sway, children}: {pose: Pose; moving: boolean; goes: boolean; sway: boolean; children: React.ReactNode}): React.JSX.Element {
  const up = useRef(new Animated.Value(moving ? 0 : 1)).current;
  const hello = useRef(new Animated.Value(0)).current;
  const swaying = goes && sway && pose === 'work';
  const swing = useLoop(swaying, PEEK_SWAY_MS, 'swing');
  // 흔들리지 않을 때는 똑바로 선다.
  const tilt = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(tilt, {...native, toValue: swaying ? 1 : 0, duration: PEEK_TILT_MS, easing: Easing.inOut(Easing.sin)}).start();
  }, [swaying, tilt]);
  const sinking = pose === 'sink';
  useEffect(() => {
    if (sinking) Animated.timing(up, {...native, toValue: 0, duration: PEEK_SINK_MS, easing: Easing.bezier(0.4, 0, 0.7, 0.2)}).start();
    else if (moving) Animated.spring(up, {...COMETTO_SPRING, ...native, toValue: 1}).start();
    else up.setValue(1);
    // 자세가 바뀔 때만이다. 멈췄다 다시 도는 것으로 다시 솟지 않는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sinking, up]);
  useEffect(() => {
    if (pose !== 'greet' || !moving) return;
    hello.setValue(0);
    Animated.timing(hello, {...native, toValue: PEEK_HELLO_TIMES, duration: PEEK_HELLO_MS * PEEK_HELLO_TIMES, easing: Easing.linear}).start();
  }, [pose, moving, hello]);
  const nod = Animated.modulo(hello, 1);
  const wave = (outputRange: number[] | string[]) => nod.interpolate({inputRange: [0, 0.22, 0.5, 0.74, 1], outputRange});
  const {y, scale} = PEEK_RISE;
  return (
    <Animated.View
      style={{
        transformOrigin: ['50%', '96%', 0],
        transform: [
          {translateY: Animated.add(up.interpolate({inputRange: [0, 1], outputRange: [y, 0]}), sway ? wave([0, -7, 1, -5, 0]) : 0)},
          {translateY: Animated.multiply(tilt, swing.interpolate({inputRange: [0, 1], outputRange: [0, -PEEK_SWAY_RISE]}))},
          {scale: up.interpolate({inputRange: [0, 1], outputRange: [scale, 1]})},
          {rotate: Animated.multiply(tilt, Animated.subtract(swing, 0.5)).interpolate({inputRange: [-0.5, 0.5], outputRange: [`-${PEEK_SWAY_DEG}deg`, `${PEEK_SWAY_DEG}deg`]})},
          {rotate: sway ? wave(['0deg', '-9deg', '0deg', '9deg', '0deg']) : '0deg'},
        ],
      }}>
      {children}
    </Animated.View>
  );
}

/** 오래 걸리는 일은 1분 뒤부터 서서 기다린다. 자세가 바뀌면 다시 센다. */
function useBusy(poses: string): boolean {
  const [tired, setTired] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setTired(poses), PEEK_BUSY_MS);
    return () => clearTimeout(timer);
  }, [poses]);
  return tired !== poses;
}

export function AskPeek({line, directory, moving, low}: {
  /** 비어 있으면 부르는 쪽이 쉬는 얼굴을 그린다. */
  line: readonly Peeker[];
  directory: Directory;
  /** 되풀이해도 되는가. */
  moving: boolean;
  /** 바로 위에 되돌리기 줄이 서 있다. */
  low: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const cometto = line.find(({agent}) => isDefaultIdentity(agent));
  const others = line.filter(({agent}) => !isDefaultIdentity(agent));
  // 코메토 곁에는 한 자리, 코메토가 없으면 두 자리다. 나중에 시킨 쪽이 오른쪽 앞에 선다.
  const plates = others.slice(cometto === undefined ? -2 : -1);
  const two = plates.length + (cometto === undefined ? 0 : 1) > 1;
  const goes = useBusy(line.map(({key, pose}) => `${key}:${pose}`).join()) && moving;
  // 고개가 나와 있는 동안 화면의 다른 코메토는 가만히 있는다(#8097).
  useComettoFloor('ask', moving);
  /** 혼자 선 판은 앞턱에 끼워져 솟는다. 아직 아무도 받지 않았으면 솟지 않고 제자리에 흐리게 있다. */
  const slotted = !two && plates[0] !== undefined && plates[0].pose !== 'late';
  const plate = two ? ASK_PEEK.plateOfTwo : ASK_PEEK.plate;
  const bot = low ? ASK_PEEK.botInside : two ? ASK_PEEK.botOfTwo : ASK_PEEK.bot;
  const side = two ? ASK_PEEK.sideOfTwo : ASK_PEEK.side;
  const lift = low ? 0 : two ? ASK_PEEK.plateLiftOfTwo : slotted ? ASK_PEEK.plateLift : 0;
  const leftOf = (at: number) => (!two ? 0 : at < plates.length - 1 ? ASK_PEEK.plateLeftOfPair : ASK_PEEK.plateLeftOfTwo);
  return (
    <View style={styles.tile} testID="ask-peek">
      {cometto !== undefined || two ? <View style={[styles.ground, styles.sky]} /> : slotted ? <View style={[styles.ground, styles.slot]} /> : null}
      {cometto === undefined ? null : (
        <View
          style={low ? styles.inside : [styles.window, {left: -side, right: -side}]}
          testID={`ask-peek-cometto-${cometto.pose}`}>
          <View
            style={[
              {position: 'absolute', width: bot, height: bot},
              low
                ? {left: (ASK_PEEK.tile - bot) / 2, top: (ASK_PEEK.tile - bot) / 2}
                : {bottom: -ASK_PEEK.botSink, left: two ? 0 : side + ASK_PEEK.tile / 2 - ASK_PEEK.botShift},
            ]}>
            <Rise pose={cometto.pose} moving={moving} goes={goes} sway={false}>
              <View style={{width: bot, height: bot}}>
                <View style={[styles.sprite, {transform: [{scale: bot / ASK_LAYER.bot}]}]}>
                  <ComettoSprite
                    size={ASK_LAYER.bot}
                    doing={cometto.pose === 'work' ? 'work' : 'idle'}
                    act={cometto.pose === 'greet' ? HELLO : null}
                    paused={!goes}
                  />
                </View>
              </View>
            </Rise>
          </View>
        </View>
      )}
      {plates.map(({key, agent, pose}, at) => (
        <View
          key={key}
          pointerEvents="none"
          style={[styles.pop, {left: leftOf(at), bottom: lift}, pose === 'wait' && !low && {transform: [{translateY: ASK_PEEK.waitSink}]}]}
          testID={`ask-peek-${agent.handle}-${pose}`}>
          <Rise pose={pose} moving={moving} goes={goes} sway>
            <AgentPlate
              directory={directory}
              memberId={agent.id}
              size={plate}
              thick={pose === 'late' ? 0 : two ? ASK_PEEK.plateThickOfTwo : ASK_PEEK.plateThick}
              mood={pose === 'greet' ? 'glad' : pose === 'sink' ? 'rest' : pose}
              moving={goes}
              breathing={false}
              shade={false}
            />
          </Rise>
        </View>
      ))}
      {slotted ? <View pointerEvents="none" style={styles.lip} /> : null}
    </View>
  );
}
const HELLO = {move: 'greeting', id: 1} as const;

const buildStyles = (_color: Palette) =>
  StyleSheet.create({
    tile: {width: ASK_PEEK.tile, height: ASK_PEEK.tile},
    ground: {position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderRadius: radius.badge},
    sky: {experimental_backgroundImage: PEEK_SKY.tile},
    slot: {experimental_backgroundImage: PEEK_SKY.slot, boxShadow: PEEK_SKY.slotShade},
    inside: {position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderRadius: radius.badge, overflow: 'hidden'},
    window: {
      position: 'absolute',
      top: -ASK_PEEK.rise,
      bottom: 0,
      borderBottomLeftRadius: ASK_PEEK.foot,
      borderBottomRightRadius: ASK_PEEK.foot,
      overflow: 'hidden',
    },
    sprite: {position: 'absolute', left: 0, top: 0, width: ASK_LAYER.bot, height: ASK_LAYER.bot, transformOrigin: [0, 0, 0]},
    pop: {position: 'absolute'},
    lip: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      height: ASK_PEEK.lip,
      borderTopLeftRadius: radius.badge / 3,
      borderTopRightRadius: radius.badge / 3,
      borderBottomLeftRadius: radius.badge,
      borderBottomRightRadius: radius.badge,
      experimental_backgroundImage: PEEK_SKY.lip,
      boxShadow: PEEK_SKY.lipShade,
    },
  });
