import {agentBrandFace, avatarIdentity} from '@momo/core/features/workspace/avatar';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import React, {memo, useEffect, useRef, useState} from 'react';
import {Animated, Easing, StyleSheet, View, type ImageSourcePropType} from 'react-native';

import {
  COMETTO_SPRING,
  EASE_OUT,
  PLATE_BEATS,
  PLATE_BREATH,
  PLATE_BREATH_MS,
  PLATE_FLASH_MS,
  PLATE_HAZE_BREATH,
  PLATE_LEAN,
  PLATE_LIGHT_MS,
  PLATE_TURN_MS,
  SEAT_LAND_DELAY_MS,
} from '../../design/motion';
import {usePalette} from '../../design/theme';
import {ASK_LAYER, PLATE_SIDE, platePaint, plateShade} from '../../design/tokens';
import {useLoop} from '../../lib/useLoop';
import {Avatar, useAvatarSource} from '../conversation/Avatar';

// =============================================================================
// 다른 에이전트의 앉은 모습 (#8126, 확정 시안 ask-other 2 A 「얼굴에 숨」).
//
// 도톰한 판 하나다: 바닥 그늘 · 뒤에서 도는 빛 · 옆면 · 얼굴 · 가장자리. 앞면은 앱이 그 얼굴을 그리는 그대로이고(`Avatar`: 올린 사진 → 공식 표시 →
// 첫 글자), 그림이 없는 에이전트도 첫 글자가 판에 새겨져 앉는다. 「시키기」 층과 하단 줄이 크기만 다르게 같은 것을 쓴다.
//
//   rest  떠서 숨 쉰다        wait  빛이 둘레에 옅게 서 있다      work  빛이 둘레를 돈다
//   late  흐려지고 숨이 느려진다   cut   얼굴이 옅어지고 숨이 없다      glad  빛이 한 번 번쩍 퍼진다
//
// 되풀이하는 것은 네이티브가 돌리고, `moving` 이 거짓이면(동작 줄이기 · 앱이 뒤에 있음 · 덮임) 아무것도 돌지 않는다. 그때 일하는 중은 둘레의 빛이
// 켜져 있는 것으로 남는다. 머리 위의 말이 같은 것을 글로 한다.
// =============================================================================

export type PlateMood = 'rest' | 'wait' | 'work' | 'late' | 'cut' | 'glad';

/** 판이 한 번 하는 움직임. 같은 것을 다시 시키려면 `id` 를 바꾼다. */
export interface PlateBeat {
  readonly kind: keyof typeof PLATE_BEATS;
  readonly id: number;
}

const SWEEP = require('../../design/brand/agent-light/sweep.webp') as ImageSourcePropType;
/** 판의 크기에 대한 몫(시안 원본): 모서리 · 둘레의 빛이 나가는 만큼 · 빛 그림 · 새는 빛 · 작은 글쇠 값의 기준. */
const CORNER = 0.28;
const RIM_OUT = 0.03;
const RIM_CORNER = 1.1;
const SWEEP_SIZE = 1.7;
const LEAK_OUT = 0.46;
const LATE = 0.62;
const FADED = 0.42;
/** 뒤로 번지는 빛의 지름. */
const HAZE = 330;

const native = {useNativeDriver: true} as const;
const turned = (value: Animated.Value) => value.interpolate({inputRange: [0, 1], outputRange: ['0deg', '360deg']});

export const AgentPlate = memo(function PlateView({directory, memberId, size, thick, mood, moving, leaning = false, beat = null, shade = true, breathing = true}: {
  directory: Directory;
  memberId: string;
  size: number;
  thick: number;
  mood: PlateMood;
  /** 되풀이해도 되는가. */
  moving: boolean;
  /** 글을 치는 동안 입력칸 쪽으로 기운다. */
  leaning?: boolean;
  beat?: PlateBeat | null;
  /** 바닥 그늘. 끼워 둔 판에는 바닥이 없다. */
  shade?: boolean;
  /** 숨. 하단 줄의 판은 숨 대신 좌우로 흔들린다(`AskPeek`). */
  breathing?: boolean;
}): React.JSX.Element {
  const palette = usePalette();
  const member = memberFor(directory, memberId);
  const {identity, source} = useAvatarSource(directory, memberId);
  const mark = agentBrandFace(member, identity) !== null;
  const paint = platePaint(palette, mark);
  const shadow = plateShade(palette);
  const corner = size * CORNER;
  const alive = mood !== 'cut';
  const breath = useLoop(moving && alive && breathing, PLATE_BREATH_MS[mood === 'work' ? 'work' : mood === 'late' ? 'late' : 'rest'], 'swing');
  const turning = moving && mood === 'work';
  const turn = useLoop(turning, PLATE_TURN_MS, 'turn');

  const lit = mood === 'work' || mood === 'wait' || mood === 'glad';
  const light = useRef(new Animated.Value(lit ? 1 : 0)).current;
  const flash = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (mood === 'glad' && moving) {
      light.setValue(1);
      flash.setValue(0);
      Animated.parallel([
        Animated.timing(flash, {...native, toValue: 1, duration: PLATE_FLASH_MS, easing: Easing.out(Easing.quad)}),
        Animated.timing(light, {...native, toValue: 0, duration: PLATE_FLASH_MS, easing: Easing.out(Easing.quad)}),
      ]).start();
      return;
    }
    flash.setValue(0);
    Animated.timing(light, {...native, toValue: lit && mood !== 'glad' ? 1 : 0, duration: PLATE_LIGHT_MS, easing: EASE_OUT}).start();
  }, [mood, moving, lit, light, flash]);

  const lean = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!moving) return lean.setValue(0);
    Animated.spring(lean, {...COMETTO_SPRING, ...native, toValue: leaning ? 1 : 0}).start();
  }, [lean, leaning, moving]);

  const run = useRef(new Animated.Value(1)).current;
  const [kind, setKind] = useState<PlateBeat['kind']>('land');
  const lastBeat = useRef(beat?.id ?? 0);
  useEffect(() => {
    if (beat === null || beat.id === lastBeat.current) return;
    lastBeat.current = beat.id;
    if (!moving) return;
    setKind(beat.kind);
    run.setValue(0);
    // 내려앉는 무게는 얼굴이 자리에 닿을 때 온다.
    const delay = beat.kind === 'land' ? SEAT_LAND_DELAY_MS : 0;
    Animated.timing(run, {...native, toValue: 1, delay, duration: PLATE_BEATS[beat.kind].ms, easing: Easing.linear}).start();
  }, [beat, moving, run]);
  const {at, y, sx, sy, deg} = PLATE_BEATS[kind];
  const k = size / ASK_LAYER.plate;
  const over = (outputRange: readonly number[]) => run.interpolate({inputRange: [...at], outputRange: [...outputRange]});

  const ring = {
    position: 'absolute' as const,
    left: -size * RIM_OUT,
    right: -size * RIM_OUT,
    top: -size * RIM_OUT,
    bottom: -size * RIM_OUT - thick,
    borderRadius: corner * RIM_CORNER,
    overflow: 'hidden' as const,
    // 도는 빛이 있으면 바탕은 옅게, 없으면(반김 · 동작 줄이기로 일하는 중) 테두리째 켜진다.
    backgroundColor: mood === 'glad' || (mood === 'work' && !turning) ? paint.light : `${paint.light}4d`,
  };
  const sweep = size * SWEEP_SIZE;
  const leak = size * (1 + 2 * LEAK_OUT);
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{
        width: size,
        height: size,
        transformOrigin: ['50%', '80%', 0],
        transform: [
          {perspective: 560},
          {translateY: Animated.add(over(y.map(each => each * k)), lean.interpolate({inputRange: [0, 1], outputRange: [0, PLATE_LEAN.y * k]}))},
          {rotateX: lean.interpolate({inputRange: [0, 1], outputRange: ['0deg', `-${PLATE_LEAN.deg}deg`]})},
          {rotate: run.interpolate({inputRange: [...at], outputRange: deg.map(each => `${each}deg`)})},
          {scaleX: over(sx)},
          {scaleY: over(sy)},
        ],
      }}
      testID={`agent-plate-${mood}`}>
      {shade ? (
        <View style={[parts.shade, {bottom: -thick * 2.5}, !alive && parts.faded]}>
          <Animated.View
            style={[
              StyleSheet.absoluteFill,
              {
                experimental_backgroundImage: `radial-gradient(ellipse closest-side at 50% 50%, ${shadow[0]} 0%, ${shadow[1]} 58%, ${shadow[2]} 100%)`,
                opacity: breath.interpolate({inputRange: [0, 1], outputRange: [1, 0.7]}),
                transform: [{scale: breath.interpolate({inputRange: [0, 1], outputRange: [1, 0.88]})}],
              },
            ]}
          />
        </View>
      ) : null}
      <Animated.View
        style={[
          StyleSheet.absoluteFill,
          {
            opacity: mood === 'late' ? LATE : 1,
            transform: [
              {translateY: breath.interpolate({inputRange: [0, 1], outputRange: [0, -size * PLATE_BREATH.rise]})},
              {scale: breath.interpolate({inputRange: [0, 1], outputRange: [1, 1 + PLATE_BREATH.swell]})},
            ],
          },
        ]}>
        <Animated.View
          style={[StyleSheet.absoluteFill, {opacity: light, transform: [{scale: flash.interpolate({inputRange: [0, 1], outputRange: [1, 1.16]})}]}]}>
          {turning ? (
            <Animated.View style={[parts.middle, {width: leak, height: leak, marginLeft: -leak / 2, marginTop: -leak / 2, transform: [{rotate: turned(turn)}]}]}>
              <View
                style={{
                  position: 'absolute',
                  left: '16%',
                  top: '8%',
                  width: '54%',
                  height: '46%',
                  experimental_backgroundImage: `radial-gradient(ellipse closest-side at 50% 50%, ${paint.light}cc 0%, ${paint.light}66 45%, ${paint.light}00 100%)`,
                }}
              />
            </Animated.View>
          ) : null}
          <View style={ring}>
            {turning ? (
              <Animated.Image
                source={SWEEP}
                fadeDuration={0}
                style={[parts.middle, {width: sweep, height: sweep, marginLeft: -sweep / 2, marginTop: -sweep / 2, transform: [{rotate: turned(turn)}]}]}
              />
            ) : null}
          </View>
        </Animated.View>
        <View style={[StyleSheet.absoluteFill, mood === 'cut' && parts.faded]}>
          <View style={[parts.side, {bottom: -thick, borderRadius: corner, backgroundColor: paint.side}]}>
            {/* 올린 사진이면 옆면이 그 사진의 아래쪽을 이어받아 짙게 선다. */}
            {source === null || mark ? null : (
              <>
                <Animated.Image source={{uri: source}} style={parts.sidePhoto} />
                <View style={parts.sideDark} />
              </>
            )}
          </View>
          <Avatar directory={directory} memberId={memberId} size={size} squareRadius={corner} />
          <View
            style={[
              StyleSheet.absoluteFill,
              {borderRadius: corner, boxShadow: `inset 0px ${size * 0.014}px 0px ${paint.top}, inset 0px ${-size * 0.012}px 0px ${paint.bottom}`},
            ]}
          />
        </View>
      </Animated.View>
    </Animated.View>
  );
});

/** 얼굴 뒤로 번지는 빛. 대화보다 뒤에 그려서 말풍선을 물들이지 않는다. */
export function PlateHaze({directory, memberId, mood, moving}: {directory: Directory; memberId: string; mood: PlateMood; moving: boolean}): React.JSX.Element {
  const palette = usePalette();
  const member = memberFor(directory, memberId);
  const mark = agentBrandFace(member, avatarIdentity(member, '')) !== null;
  const {haze} = platePaint(palette, mark);
  const on = mood !== 'cut' && mood !== 'late';
  const breath = useLoop(moving && on, mood === 'work' ? PLATE_TURN_MS : PLATE_BREATH_MS.rest, 'swing');
  // 끄고 켜는 값과 숨 쉬는 값을 두 자리에 나눠 둔다. 네이티브가 돌리던 투명도에 고정값을 덮으면 옛 값이 남는다.
  const shown = useRef(new Animated.Value(on ? 1 : 0)).current;
  useEffect(() => {
    Animated.timing(shown, {...native, toValue: on ? 1 : 0, duration: PLATE_LIGHT_MS, easing: EASE_OUT}).start();
  }, [on, shown]);
  const [strong, soft, faint] = palette.mode === 'dark' ? ['61', '26', '12'] : ['e0', '75', '1f'];
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[
        parts.haze,
        {
          experimental_backgroundImage: `radial-gradient(circle closest-side at 50% 50%, ${haze}${strong} 0%, ${haze}${soft} 46%, ${haze}${faint} 74%, ${haze}00 100%)`,
          opacity: Animated.multiply(shown, breath.interpolate({inputRange: [0, 1], outputRange: [1, PLATE_HAZE_BREATH.least]})),
          transform: [{scale: breath.interpolate({inputRange: [0, 1], outputRange: [1, PLATE_HAZE_BREATH.swell]})}],
        },
      ]}
      testID="agent-plate-haze"
    />
  );
}

const parts = StyleSheet.create({
  middle: {position: 'absolute', left: '50%', top: '50%'},
  shade: {position: 'absolute', left: '5%', right: '5%', height: '26%'},
  side: {position: 'absolute', left: 0, right: 0, top: 0, overflow: 'hidden', boxShadow: PLATE_SIDE.foot},
  sidePhoto: {width: '100%', height: '100%'},
  sideDark: {position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: PLATE_SIDE.photo},
  faded: {opacity: FADED},
  haze: {
    position: 'absolute',
    left: (ASK_LAYER.bot - HAZE) / 2,
    top: ASK_LAYER.bot * ASK_LAYER.botMiddle - HAZE / 2,
    width: HAZE,
    height: HAZE,
  },
});
