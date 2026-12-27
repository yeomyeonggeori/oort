import type {ComettoExpression} from '@momo/core/features/onboarding/guide';
import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Animated, Dimensions, Easing, Image, StyleSheet, View, type ImageSourcePropType} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {useBackgroundA11yFlags} from '../../design/background/accessibility';
import {
  ENTRY_APPEAR_MS,
  ENTRY_BLINK,
  ENTRY_BLINK_MS,
  ENTRY_BREATH,
  ENTRY_BREATH_MS,
  ENTRY_EYES_MS,
  ENTRY_LOOK_MS,
  ENTRY_LOOKS,
  ENTRY_MOON_MS,
  ENTRY_STAR_GLOW,
  ENTRY_STAR_MS,
} from '../../design/motion';
import {useTheme, type ColorScheme} from '../../design/theme';
import {ENTRY_SCENE} from '../../design/tokens';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {useAppForeground} from '../readState/useViewingBeat';
import {
  ENTRY_COMETTO,
  ENTRY_MOON,
  ENTRY_RING,
  ENTRY_SKY,
  ENTRY_STAR,
  ENTRY_STARS,
  entrySceneAt,
} from './entrySceneLayout';
import {PHONE_OB} from './OnboardingControls';

// =============================================================================
// 폰 첫 화면의 장면 (#8126, owner 확정 시안 「하늘 가득」 2026-12-25). 화면 전체의 하늘 한 장, 별먼지 고리, 큰 oort 글자와 거기 걸터앉은 코메토다.
//
// - 하늘은 그라데이션과 고리까지 구운 그림 한 장이다. 그 위에서 큰 별이 반짝이고 위성이 고리를 돌고, 코메토가 숨 쉬고 눈을 옮기고 깜박인다.
//   폰에는 SVG도 휘는 그림도 없어 옮기기 · 돌리기 · 키우기 · 투명도만 쓰고, 모두 네이티브가 돌린다.
// - 도는 것은 저마다의 칸(하늘 1000칸 · 코메토 820칸)으로 그리고 바깥 상자가 통째로 줄인다. 화면의 크기가 바뀌어도 네이티브에 넘긴
//   움직임은 바뀌지 않는다(돌기 시작한 뒤에 바꾸면 굳는 일이 있다, `ComettoLoader` 머리말).
// - **멈추는 때**: 「동작 줄이기」 · 앱이 뒤에 있을 때 · 카메라가 덮은 동안(`paused`). 그때는 멈춘 한 장이고, 다시 켜면 서 있던 자리에서 잇는다.
//   다른 걸음으로 가면 장면째 내려간다.
// - **나타나는 때**: 큰 그림(하늘 · 글자 · 코메토)을 다 읽은 뒤 한꺼번에 차오른다. 그 전에는 앱을 켤 때의 바탕이 그대로 보이고, 단추와 언어는
//   기다리지 않는다.
// - **그림을 거는 때**: 앱을 켠 링크를 읽는 동안과 받은 링크가 다음 걸음을 여는 동안(`hold`)에는 걸지 않는다(`useHung`).
// - 「대비 높이기」에서는 무늬를 걷고 한 색 위에 글자와 코메토만 선다(웹과 같다).
// - 모두 장식이라 읽기에서 감춘다. 화면의 이름과 알림은 `EntryWelcome` 이 말한다.
// =============================================================================

const SKY: Record<ColorScheme, ImageSourcePropType> = {
  light: require('../../design/brand/entry/sky-light.webp') as ImageSourcePropType,
  dark: require('../../design/brand/entry/sky-dark.webp') as ImageSourcePropType,
};
const MOON: Record<ColorScheme, ImageSourcePropType> = {
  light: require('../../design/brand/entry/sky-moon-light.webp') as ImageSourcePropType,
  dark: require('../../design/brand/entry/sky-moon-dark.webp') as ImageSourcePropType,
};
const GLOW = require('../../design/brand/entry/glow.webp') as ImageSourcePropType;
const STAR = require('../../design/brand/entry/star.webp') as ImageSourcePropType;
const WORD = require('../../design/brand/entry/word.webp') as ImageSourcePropType;
const BODY = require('../../design/brand/entry/cometto-perch.webp') as ImageSourcePropType;
const EYES = require('../../design/brand/entry/cometto-perch-eyes.webp') as ImageSourcePropType;

/** 눈 그림은 표정 여섯이 한 줄이다. */
const EYE_ORDER: readonly ComettoExpression[] = ['idle', 'happy', 'working', 'thinking', 'sleepy', 'flustered'];

type Picture = 'sky' | 'word' | 'body' | 'eyes';

export function EntryScene({
  expression,
  actions,
  notice,
  paused,
  hold,
}: {
  expression: ComettoExpression;
  /** 바닥에 붙은 단추 묶음의 높이. 글자와 코메토가 그 위에 선다. */
  actions: number;
  /** 단추 위에 선 안내 카드의 높이. 없으면 0. */
  notice: number;
  /** 다른 화면이 덮고 있다. 멈춘 한 장으로 선다. */
  paused: boolean;
  /** 곧 다른 걸음으로 떠날 수 있다. 그림을 아직 걸지 않는다. */
  hold: boolean;
}): React.JSX.Element {
  const {scheme} = useTheme();
  const hung = useHung(hold);
  const {top} = useSafeAreaInsets();
  const [{width, height}, setRoom] = useState<{width: number; height: number}>(() => Dimensions.get('window'));
  const reduceMotion = useReduceMotion();
  const foreground = useAppForeground();
  const {increaseContrast} = useBackgroundA11yFlags();
  const {sky, shade, stars, figure} = entrySceneAt({width, height, top: top + PHONE_OB.topBar, actions, notice});
  const moving = !reduceMotion && foreground && !paused;

  const needed: readonly Picture[] = [...(increaseContrast ? [] : (['sky'] as const)), ...(figure ? (['word', 'body', 'eyes'] as const) : [])];
  const {opacity, settle} = useAppear(scheme, needed);

  return (
    <View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onLayout={({nativeEvent}) => setRoom(nativeEvent.layout)}
      style={sceneStyles.scene}
      testID="entry-scene">
      <Animated.View key={scheme} style={[sceneStyles.fill, {opacity}]}>
        {!hung ? null : increaseContrast ? (
          <View style={[sceneStyles.fill, {backgroundColor: ENTRY_SCENE[scheme].plain}]} testID="entry-sky-plain" />
        ) : (
          <>
            <View style={[sceneStyles.part, sky]} testID="entry-sky">
              <Image {...settle('sky')} source={SKY[scheme]} resizeMode="stretch" style={sceneStyles.whole} />
              <View style={[sceneStyles.cells, {transform: [{scale: sky.width / ENTRY_SKY.width}]}]}>
                {scheme === 'dark' ? <Stars shown={stars} moving={moving} /> : null}
                <Moon scheme={scheme} moving={moving} />
              </View>
            </View>
            {scheme === 'dark' && shade.top > 0 ? <View style={[sceneStyles.shadeTop, {opacity: shade.top}]} testID="entry-shade-top" /> : null}
            {scheme === 'dark' && shade.bottom > 0 ? (
              <View style={[sceneStyles.shadeBottom, {opacity: shade.bottom}]} testID="entry-shade-bottom" />
            ) : null}
          </>
        )}
        {hung && figure ? (
          <>
            <Image
              {...settle('word')}
              source={WORD}
              resizeMode="stretch"
              style={[sceneStyles.part, figure.word, {tintColor: ENTRY_SCENE[scheme].word}]}
              testID="entry-word"
            />
            <View
              style={[
                sceneStyles.cometto,
                {left: figure.cometto.left, top: figure.cometto.top, transform: [{scale: figure.cometto.width / ENTRY_COMETTO.width}]},
              ]}
              testID="entry-cometto">
              <Cometto expression={expression} moving={moving} settle={settle} />
            </View>
          </>
        ) : null}
      </Animated.View>
    </View>
  );
}

// ---- 나타나기 -----------------------------------------------------------------

/**
 * 그림을 걸어도 되는가. 한 번 걸면 내려갈 때까지 그대로다.
 *
 * 걸자마자 내려가는 장면은 읽던 그림을 남긴다. React Native는 내려간 그림 칸을 다음 화면에 다시 쓰는데, 늦게 도착한 그림이 어느 요청의
 * 것인지 보지 않는다(`RCTImageComponentView`). 그래서 꺼진 앱을 초대 링크로 열면 참여 폼의 코메토 자리에 oort 글자가 서기도 했다(32번에 8번).
 * 한 장면 기다리는 것은, 링크를 받는 화면의 효과가 먼저 돌아 `hold` 를 세우거나 이 장면을 내리게 하려는 것이다.
 */
function useHung(hold: boolean): boolean {
  const [hung, setHung] = useState(false);
  useEffect(() => {
    if (hold || hung) return undefined;
    const frame = requestAnimationFrame(() => setHung(true));
    return () => cancelAnimationFrame(frame);
  }, [hold, hung]);
  return hung;
}

type Settle = (picture: Picture) => {onLoad: () => void; onError: () => void};

/** 지금 서 있는 큰 그림을 다 읽은 뒤 한꺼번에 차오른다. 낮과 밤이 바뀌면 처음부터다. 읽지 못한 그림도 다 읽은 것으로 친다. */
function useAppear(scheme: ColorScheme, needed: readonly Picture[]): {opacity: Animated.Value; settle: Settle} {
  const opacity = useMemo(() => new Animated.Value(0), [scheme]); // eslint-disable-line react-hooks/exhaustive-deps -- 낮 · 밤마다 새 값
  const [read, setRead] = useState<{scheme: ColorScheme; pictures: readonly Picture[]}>({scheme, pictures: []});
  const ready = needed.every(picture => read.scheme === scheme && read.pictures.includes(picture));
  useEffect(() => {
    if (!ready) return undefined;
    const run = Animated.timing(opacity, {toValue: 1, duration: ENTRY_APPEAR_MS, easing: Easing.linear, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [ready, opacity]);
  const settle: Settle = picture => {
    const mark = () =>
      setRead(now => {
        const pictures = now.scheme === scheme ? now.pictures : [];
        return pictures.includes(picture) ? now : {scheme, pictures: [...pictures, picture]};
      });
    return {onLoad: mark, onError: mark};
  };
  return {opacity, settle};
}

// ---- 도는 시계 ----------------------------------------------------------------

/** 한 방향으로 도는 시계. 멈추면 서 있던 자리에 남고, 다시 켜면 거기서 한 바퀴씩 돈다. 그래서 값은 0에서 2 사이다. */
function useTurn(on: boolean, ms: number): Animated.Value {
  const clock = useRef(new Animated.Value(0)).current;
  const stood = useRef(0);
  useEffect(() => {
    if (!on) return undefined;
    const from = stood.current;
    const started = Date.now();
    clock.setValue(from);
    const loop = Animated.loop(
      Animated.timing(clock, {toValue: from + 1, duration: ms, easing: Easing.linear, isInteraction: false, useNativeDriver: true}),
    );
    loop.start();
    return () => {
      loop.stop();
      stood.current = (from + (Date.now() - started) / ms) % 1;
    };
  }, [on, ms, clock]);
  return clock;
}

/** 한 바퀴(0 ~ 1)의 모양을 시계가 읽는 표로 뜬다. 네이티브에는 식을 넘길 수 없다. */
function table(steps: number, read: (at: number) => number): {inputRange: number[]; outputRange: number[]} {
  const inputRange = Array.from({length: steps * 2 + 1}, (_, n) => n / steps);
  return {inputRange, outputRange: inputRange.map(at => read(at % 1))};
}

const smooth = (t: number) => t * t * (3 - 2 * t);
const wave = (at: number, phase: number) => Math.sin(at * 2 * Math.PI + phase);

// ---- 하늘 --------------------------------------------------------------------

/** 큰 별. 박자 다섯을 나눠 갖고 저마다 다른 때에 밝아진다. */
function Stars({shown, moving}: {shown: readonly number[]; moving: boolean}): React.JSX.Element {
  return (
    <View style={sceneStyles.fill} testID="welcome-stars">
      {ENTRY_STAR_MS.map((ms, beat) => (
        <StarBeat key={ms} ms={ms} beat={beat} shown={shown} moving={moving} />
      ))}
    </View>
  );
}

function StarBeat({ms, beat, shown, moving}: {ms: number; beat: number; shown: readonly number[]; moving: boolean}): React.JSX.Element {
  const clock = useTurn(moving, ms);
  const stars = useMemo(
    () =>
      ENTRY_STARS.flatMap(([x, y, size, tint], n) => {
        if (n % ENTRY_STAR_MS.length !== beat) return [];
        const reach = ENTRY_STAR.reach * size;
        const opacity = clock.interpolate(table(16, at => ENTRY_STAR_GLOW.middle + ENTRY_STAR_GLOW.swing * wave(at, n * ENTRY_STAR.stagger)));
        return [{n, look: {left: x - reach, top: y - reach, width: reach * 2, height: reach * 2, tintColor: ENTRY_SCENE.starTints[tint], opacity}}];
      }),
    [clock, beat],
  );
  return (
    <>
      {stars.map(({n, look}) => (shown.includes(n) ? <Animated.Image key={n} source={STAR} style={[sceneStyles.part, look]} /> : null))}
    </>
  );
}

const MOON_REACH = ENTRY_MOON.r * ENTRY_MOON.glow;
const MOON_INSET = MOON_REACH - ENTRY_MOON.r * ENTRY_MOON.art;

/**
 * 위성. 고리는 기울여 눕힌 원이다: 하늘을 기울이고 눕힌 채 돌려서 밀어내고 같은 만큼 되돌리면, 그림은 똑바로 선 채 고리 위의 자리로만 옮겨 간다.
 */
function Moon({scheme, moving}: {scheme: ColorScheme; moving: boolean}): React.JSX.Element {
  const clock = useTurn(moving, ENTRY_MOON_MS);
  const transform = useMemo(() => {
    const {q, from, near} = ENTRY_MOON;
    const {r, squash, tilt} = ENTRY_RING;
    const start = (from * 180) / Math.PI;
    const turn = (way: 1 | -1) =>
      clock.interpolate({inputRange: [0, 2], outputRange: [`${way * start}deg`, `${way * (start + 720)}deg`]});
    return [
      {rotate: `${tilt}rad`},
      {scaleY: squash},
      {rotate: turn(1)},
      {translateX: q * r},
      {rotate: turn(-1)},
      {scaleY: 1 / squash},
      {rotate: `${-tilt}rad`},
      // 앞쪽(아래)을 지날 때 조금 가깝다.
      {scale: clock.interpolate(table(24, at => 1 + near * wave(at, from)))},
    ];
  }, [clock]);
  return (
    <Animated.View style={[sceneStyles.moon, {transform}]} testID="entry-moon">
      <Image source={GLOW} style={[sceneStyles.whole, {tintColor: ENTRY_SCENE[scheme].moonGlow, opacity: ENTRY_SCENE[scheme].moonHaze}]} />
      <Image source={MOON[scheme]} style={sceneStyles.moonFace} />
    </Animated.View>
  );
}

// ---- 코메토 -------------------------------------------------------------------

/** 들이쉬고 내쉬고 잠깐 멈춘다. */
const BREATHING = table(20, at => {
  const {inhaled, exhaled, swell} = ENTRY_BREATH;
  const full = at < inhaled ? smooth(at / inhaled) : at < exhaled ? 1 - smooth((at - inhaled) / (exhaled - inhaled)) : 0;
  return 1 + swell * full;
});

function Cometto({expression, moving, settle}: {expression: ComettoExpression; moving: boolean; settle: Settle}): React.JSX.Element {
  const breath = useTurn(moving, ENTRY_BREATH_MS);
  const swell = useMemo(() => [{scaleY: breath.interpolate(BREATHING)}], [breath]);
  // 눈은 기다리는 동안에만 돌아다니고 깜박인다. 당황한 눈은 사람을 바로 본다(웹과 같다).
  const glance = useGlance(moving && expression === 'idle');

  // 표정은 눈만 제자리에서 바뀐다.
  const fresh = useRef(new Animated.Value(1)).current;
  const shown = useRef(expression);
  useLayoutEffect(() => {
    if (shown.current === expression) return undefined;
    shown.current = expression;
    fresh.setValue(0);
    const run = Animated.timing(fresh, {toValue: 1, duration: ENTRY_EYES_MS, easing: Easing.linear, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [expression, fresh]);

  return (
    <Animated.View style={[sceneStyles.body, {transform: swell}]}>
      <Image {...settle('body')} source={BODY} style={sceneStyles.whole} />
      <Animated.View style={[sceneStyles.face, {opacity: fresh, transform: glance}]} testID="entry-eyes">
        <Image {...settle('eyes')} source={EYES} resizeMode="stretch" style={[sceneStyles.eyes, {left: -EYE_ORDER.indexOf(expression) * ENTRY_COMETTO.face.width}]} />
      </Animated.View>
    </Animated.View>
  );
}

const between = ([least, most]: readonly [number, number]) => least + (most - least) * Math.random();
/** 긴 쪽이 드문 사이. 고르게 뽑으면 박자처럼 보인다. */
const seldom = ([least, most]: readonly [number, number]) => least + (most - least) * Math.random() ** 1.7;

/** 눈: 한곳을 보다가 짧게 옮기고, 가끔 깜박인다. 멈추면 앞을 보는 뜬 눈으로 돌아온다. */
function useGlance(on: boolean) {
  const look = useRef(new Animated.ValueXY({x: 0, y: 0})).current;
  const lid = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!on) return undefined;
    let glance: ReturnType<typeof setTimeout>;
    let blink: ReturnType<typeof setTimeout>;
    const move = () => {
      const [x, y] = ENTRY_LOOKS[Math.floor(ENTRY_LOOKS.length * Math.random() ** 1.6)] ?? ENTRY_LOOKS[0];
      Animated.timing(look, {
        toValue: {x: x * ENTRY_COMETTO.face.width, y: y * ENTRY_COMETTO.face.height},
        duration: ENTRY_LOOK_MS.move,
        easing: Easing.out(Easing.quad),
        isInteraction: false,
        useNativeDriver: true,
      }).start();
      glance = setTimeout(move, seldom(ENTRY_LOOK_MS.hold));
    };
    const shut = (again: boolean) => {
      const to = (toValue: number, duration: number) =>
        Animated.timing(lid, {toValue, duration, easing: Easing.inOut(Easing.quad), isInteraction: false, useNativeDriver: true});
      Animated.sequence([to(1, ENTRY_BLINK_MS.shut), to(0, ENTRY_BLINK_MS.open)]).start();
      const twice = !again && Math.random() < ENTRY_BLINK.again;
      const length = ENTRY_BLINK_MS.shut + ENTRY_BLINK_MS.open;
      blink = setTimeout(() => shut(twice), length + (twice ? ENTRY_BLINK_MS.again : seldom(ENTRY_BLINK_MS.gap)));
    };
    glance = setTimeout(move, between(ENTRY_LOOK_MS.hold));
    blink = setTimeout(() => shut(false), between(ENTRY_BLINK_MS.gap));
    return () => {
      clearTimeout(glance);
      clearTimeout(blink);
      look.stopAnimation();
      lid.stopAnimation();
      look.setValue({x: 0, y: 0});
      lid.setValue(0);
    };
  }, [on, look, lid]);
  return useMemo(
    () => [{translateX: look.x}, {translateY: look.y}, {scaleY: lid.interpolate({inputRange: [0, 1], outputRange: [1, ENTRY_BLINK.shut]})}],
    [look, lid],
  );
}

/** 화면의 끝에서 `solid` 까지(언어 · 링크가 선 곳)는 다 어둡고, 그 너머로 옅어진다. */
const closing = (turn: 0 | 180, color: string, solid: number) => ({
  experimental_backgroundImage: `linear-gradient(${turn}deg, ${color}${Math.round(ENTRY_SCENE.shade.alpha * 255).toString(16)} ${solid}%, ${color}00 100%)`,
});

const sceneStyles = StyleSheet.create({
  scene: {...StyleSheet.absoluteFill, overflow: 'hidden'},
  fill: StyleSheet.absoluteFill,
  part: {position: 'absolute'},
  whole: {width: '100%', height: '100%', position: 'absolute'},
  shadeTop: {top: 0, left: 0, right: 0, height: 160, position: 'absolute', ...closing(180, ENTRY_SCENE.shade.top, 40)},
  shadeBottom: {bottom: 0, left: 0, right: 0, height: 240, position: 'absolute', ...closing(0, ENTRY_SCENE.shade.bottom, 35)},
  cells: {width: ENTRY_SKY.width, height: ENTRY_SKY.height, position: 'absolute', transformOrigin: 'top left'},
  moon: {
    left: ENTRY_RING.x - MOON_REACH,
    top: ENTRY_RING.y - MOON_REACH,
    width: MOON_REACH * 2,
    height: MOON_REACH * 2,
    position: 'absolute',
  },
  moonFace: {left: MOON_INSET, top: MOON_INSET, width: (MOON_REACH - MOON_INSET) * 2, height: (MOON_REACH - MOON_INSET) * 2, position: 'absolute'},
  cometto: {width: ENTRY_COMETTO.width, height: ENTRY_COMETTO.height, position: 'absolute', transformOrigin: 'top left'},
  // 앉은 자리는 그대로 두고 그 위가 숨으로 조금 자란다. 축은 수로 적는다: RN 은 글로 적은 소수 퍼센트(`62.5%`)를 `5%` 로 읽는다.
  body: {...StyleSheet.absoluteFill, transformOrigin: ['50%', ENTRY_COMETTO.seat, 0]},
  face: {...ENTRY_COMETTO.face, position: 'absolute', overflow: 'hidden', transformOrigin: ['50%', ENTRY_COMETTO.lid, 0]},
  eyes: {top: 0, width: ENTRY_COMETTO.face.width * EYE_ORDER.length, height: ENTRY_COMETTO.face.height, position: 'absolute'},
});
