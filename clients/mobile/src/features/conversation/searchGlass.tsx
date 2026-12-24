import React, {useEffect, useState} from 'react';
import {Animated, Easing, StyleSheet, View} from 'react-native';
import {GlassSurface} from '../../design/glass';
import {usePalette} from '../../design/theme';
import type {Palette} from '../../design/tokens';
import {useReduceMotionRef} from '../../lib/useReduceMotion';

// =============================================================================
// 대화 안 찾기의 유리 알약 (#8126, 확정 시안 4판 A 「알약만 유리」): 뒤로 · 찾는 칸 · 좁히기 · 넘기기가 같은 재료다.
//
// 뒤의 대화가 비쳐야 하므로 또렷한 유리(`GlassSurface clear`)이고, 위의 글자와 아이콘은 흐린 잉크가 아니라 `text` 다. 나타나고 사라질 때 알약이나 그 조상에
// 투명도를 걸지 않는다 — 리퀴드 글래스는 알파가 낮은 동안 효과를 건너뛰고 다시 그리지 않는다(`glass.tsx` 머리말). 크기와 자리로만 움직인다.
// =============================================================================

/** 알약 바닥. `on` 이면 신호색이 유리를 덮는다(고른 조건). */
export function SearchGlass({radius, on = false, testID}: {radius: number; on?: boolean; testID?: string}): React.JSX.Element {
  const palette = usePalette();
  return (
    <>
      <GlassSurface clear radius={radius} style={StyleSheet.absoluteFill} testID={testID} />
      {on ? <View pointerEvents="none" style={[StyleSheet.absoluteFill, {borderRadius: radius, backgroundColor: palette.accent}]} /> : null}
    </>
  );
}

export const searchGlassEdge = (color: Palette) => ({
  borderWidth: StyleSheet.hairlineWidth,
  borderColor: color.border,
  boxShadow: color.elevationRest,
});

const POP = Easing.bezier(0.2, 1.5, 0.4, 1);

/** 알약이 설 때 작게 시작해 제 크기로 선다. */
export function usePopIn(): {transform: [{scale: Animated.Value}]} {
  const reduceMotion = useReduceMotionRef();
  const [scale] = useState(() => new Animated.Value(reduceMotion.current ? 1 : 0.7));
  useEffect(() => {
    const run = Animated.timing(scale, {toValue: 1, duration: 300, easing: POP, useNativeDriver: true});
    run.start();
    return () => run.stop();
  }, [scale]);
  const [style] = useState<{transform: [{scale: Animated.Value}]}>(() => ({transform: [{scale}]}));
  return style;
}
