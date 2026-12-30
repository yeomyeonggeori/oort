import React, {useEffect, useRef} from 'react';
import {Animated, Easing, Image, StyleSheet, View} from 'react-native';
import {COMETTO_COLUMNS, COMETTO_SHEETS} from './comettoMotion';

// Phone A keeps the body seated. The only moving parts on idle 0 and tap 10
// are crops of those frames. Cover the originals with the dark strip just
// above each eye, from the same sheet (no new artwork or palette).
const EYES = {
  idle: [[0.237, 0.4583, 0.2812, 0.5234], [0.3854, 0.4557, 0.4505, 0.526]],
  tap: [[0.25, 0.4661, 0.2943, 0.5286], [0.3984, 0.474, 0.4635, 0.5417]],
} as const;

export const between = (low: number, high: number) => low + Math.random() * (high - low);

export function ComettoDmEyes({side, move, hold, waiting, asking}: {
  side: number;
  move: keyof typeof EYES;
  hold: number;
  waiting: boolean;
  asking: boolean;
}) {
  const look = useRef(new Animated.Value(0)).current;
  const lid = useRef(new Animated.Value(1)).current;
  const tap = move === 'tap';
  useEffect(() => {
    let blink: ReturnType<typeof setTimeout> | undefined;
    let glance: ReturnType<typeof setTimeout> | undefined;
    let blinking: Animated.CompositeAnimation | undefined;
    const change = (value: Animated.Value, toValue: number, duration: number) =>
      Animated.timing(value, {toValue, duration, easing: Easing.linear, useNativeDriver: true});
    const close = () => {
      const ms = between(100, 170);
      blinking = Animated.sequence([change(lid, 0.12, ms * 0.25), Animated.delay(ms * 0.45), change(lid, 1, ms * 0.3)]);
      blinking.start();
      if (!tap) blink = setTimeout(close, Math.random() < 0.18 ? between(280, 380) :
        asking ? between(3200, 7000) : waiting ? between(1500, 3000) : between(2300, 6200));
    };
    const seek = (away: boolean) => {
      change(look, away ? 1 : 0, 60).start();
      if (!tap) glance = setTimeout(() => seek(!away), away ? between(520, 900) : between(420, 1100));
      else if (away) glance = setTimeout(() => seek(false), hold * 0.66);
    };
    if (!tap || Math.random() < 0.35) blink = setTimeout(close, tap ? between(40, 90) : between(700, 2600));
    if (tap || waiting) glance = setTimeout(() => seek(true), tap ? hold * 0.14 : between(180, 420));
    return () => {
      clearTimeout(blink);
      clearTimeout(glance);
      look.stopAnimation();
      blinking?.stop();
      lid.stopAnimation();
    };
  }, [tap, waiting, asking, look, lid, hold]);
  const {source, ms} = COMETTO_SHEETS[move];
  const sheet = {width: side * COMETTO_COLUMNS, height: side * Math.ceil(ms.length / COMETTO_COLUMNS)};
  const translateY = Animated.multiply(look, side * (0.032 - (tap ? 0.046 : 0)));
  return <View pointerEvents="none" style={StyleSheet.absoluteFill} testID="dm-eyes">
    {EYES[move].map(([a, b, d, f]) => {
      const left = (a - 0.012) * side;
      const top = (b - 0.012) * side;
      const box = {left, top, width: (d - a + 0.024) * side, height: (f - b + 0.024) * side};
      const crop = {...sheet, left: -left - (tap ? 2 * side : 0), top: -top - (tap ? 2 * side : 0)};
      return <React.Fragment key={a}>
        <View style={[cut, box]}>
          <Image source={source} fadeDuration={0} resizeMode="stretch" style={[crop, {top: crop.top + side * 0.108}]} />
        </View>
        <Animated.View style={[cut, box, {transform: [{translateY}, {scaleY: lid}]}]}>
          <Image source={source} fadeDuration={0} resizeMode="stretch" style={crop} />
        </Animated.View>
      </React.Fragment>;
    })}
  </View>;
}

const cut = {position: 'absolute', overflow: 'hidden'} as const;
