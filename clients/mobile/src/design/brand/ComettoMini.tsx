import {SIGH, SWAY, SWAY_SHUT, WAIT_SIZE} from '@momo/core/features/waiting/roller';
import React, {useEffect, useMemo, useRef} from 'react';
import {Animated, Easing, Image, StyleSheet, View, type ImageSourcePropType} from 'react-native';

import {useAppForeground} from '../../features/readState/useViewingBeat';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {usePalette} from '../theme';
import {along, degrees} from './clock';

// =============================================================================
// 줄 안의 한 색 코메토 (#8097, 확정 시안 logo-motion B 「작은 자리」). 무엇을 불러오거나 다시 붙는 자리에서 좌우로 구르듯 기운다.
//
// 쓰는 곳은 닫힌 목록이다(ADR-0179 증보 2026-12-26): 셸의 연결 띠 · 대화 머리의 연결 표시 · 대화 안 찾기에서 더 오래된 결과를 받는 줄. **단추 안의 「하는
// 중」과 사진 · 동영상 위의 표시에는 쓰지 않는다** — 거기서 일하는 것은 코메토가 아니라 그 단추와 그 파일이다.
//
// 폰에는 벡터 그림이 없으므로(새 네이티브 의존은 범위 밖) 두건은 메뉴 막대의 얼굴에서 떠낸 그림에 곁의 글자색을 입히고(`docs/brand/cometto/render-wait.py`),
// 눈과 방울은 `View` 다. 신호색은 움직이는 방울에만 쓴다. 장식이라 이름은 곁의 문장이 진다.
//
//   sway   좌우로 기운다. 방울이 반 박자 늦는다
//   sigh   멈춘 얼굴이 옅어졌다 돌아온다(「동작 줄이기」)
//   still  눈을 감고 서 있다: 지금 하는 일이 없다
//
// 모습이 바뀌면 새로 세운다(`key`): 네이티브로 돌기 시작한 그림의 스타일을 갈아 끼우면 굳는 일이 있다(`ComettoLoader` 머리말).
// =============================================================================

const HOOD = require('./cometto-mini.png') as ImageSourcePropType;
/** 그림이 그려진 격자. 아래의 자리는 모두 이 격자의 값이다(메뉴 막대의 얼굴과 같다). */
const GRID = 24;
const EYES = [
  {x: 6.255, y: 16.2, wide: 1.9, high: 2.84},
  {x: 11.71, y: 16.2, wide: 2.7, high: 2.9},
] as const;
const TIP = {x: 21.33, y: 4, size: 3.8};

type Mode = 'sway' | 'sigh' | 'still';

interface ComettoMiniProps {
  size?: number;
  still?: boolean;
  /** 두건과 눈의 색. 기본은 본문 글자색. */
  color?: string;
  testID?: string;
}

export function ComettoMini({still = false, ...face}: ComettoMiniProps): React.JSX.Element {
  const reduceMotion = useReduceMotion();
  const mode: Mode = still ? 'still' : reduceMotion ? 'sigh' : 'sway';
  return <Face key={mode} mode={mode} {...face} />;
}

function Face({mode, size = WAIT_SIZE.mark, color, testID}: Omit<ComettoMiniProps, 'still'> & {mode: Mode}): React.JSX.Element {
  const palette = usePalette();
  const foreground = useAppForeground();
  const clock = useRef(new Animated.Value(0)).current;
  const running = mode !== 'still' && foreground;
  useEffect(() => {
    if (!running) return undefined;
    clock.setValue(0);
    const loop = Animated.loop(
      Animated.timing(clock, {toValue: 1, duration: mode === 'sway' ? SWAY.ms : SIGH.ms, easing: Easing.linear, isInteraction: false, useNativeDriver: true}),
    );
    loop.start();
    return () => loop.stop();
  }, [running, mode, clock]);

  const lines = useMemo(() => {
    const sways = mode === 'sway';
    return {
      sigh: mode === 'sigh' ? {opacity: along(clock, SIGH.track)} : null,
      body: sways ? {transform: [{translateY: along(clock, SWAY.lift, size)}, {rotate: degrees(clock, SWAY.turn)}]} : null,
      tip: sways ? {transform: [{translateX: along(clock, SWAY.lag, size / GRID)}]} : null,
    };
  }, [clock, mode, size]);
  const ink = color ?? palette.text;
  const at = (x: number, y: number, wide: number, high: number) => ({
    left: ((x - wide / 2) * size) / GRID,
    top: ((y - high / 2) * size) / GRID,
    width: (wide * size) / GRID,
    height: (high * size) / GRID,
    borderRadius: size,
  });
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[{width: size, height: size}, lines.sigh]}
      testID={testID}>
      <Animated.View style={[StyleSheet.absoluteFill, layout.body, lines.body]} testID={testID && `${testID}-${mode}`}>
        <Image source={HOOD} fadeDuration={0} style={{width: size, height: size, tintColor: ink}} />
        {EYES.map(({x, y, wide, high}) => (
          <View key={x} style={[layout.part, at(x, y, wide, mode === 'still' ? high * SWAY_SHUT : high), {backgroundColor: ink}]} />
        ))}
        <Animated.View style={[layout.part, at(TIP.x, TIP.y, TIP.size, TIP.size), {backgroundColor: palette.accent}, lines.tip]} />
      </Animated.View>
    </Animated.View>
  );
}

const layout = StyleSheet.create({
  /** 구르는 바닥에 닿은 자리에서 기운다. */
  body: {transformOrigin: [`${(SWAY.pivot.x * 100) / GRID}%`, `${(SWAY.pivot.y * 100) / GRID}%`, 0]},
  part: {position: 'absolute'},
});
