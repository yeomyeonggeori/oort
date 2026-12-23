import React from 'react';
import {Animated, StyleSheet} from 'react-native';
import {EASE_OUT, HOLD_DIM_IN_MS, HOLD_DIM_OUT_MS} from '../../design/motion';
import {useStyles} from '../../design/theme';
import type {Palette} from '../../design/tokens';

/**
 * 글을 누르고 있는 동안 둘레가 서서히 어두워진다 (#8126, 확정 시안). 메뉴가 열리면 흐린 바탕이 이어받고, 손을 떼거나 밀면 걷힌다.
 * 화면 하나에 한 겹이고 손을 받지 않는다. 줄은 값만 움직여서 목록이 다시 그려지지 않는다.
 */
const dim = new Animated.Value(0);

export function holdDim(on: boolean): void {
  Animated.timing(dim, {toValue: on ? 1 : 0, duration: on ? HOLD_DIM_IN_MS : HOLD_DIM_OUT_MS, easing: EASE_OUT, useNativeDriver: true}).start();
}

/** 가장 어두울 때의 불투명도. */
const DIM = 0.09;
const opacity = dim.interpolate({inputRange: [0, 1], outputRange: [0, DIM]});

export function HoldDimLayer(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <Animated.View pointerEvents="none" style={[styles.layer, {opacity}]} testID="hold-dim" />;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({layer: {...StyleSheet.absoluteFill, backgroundColor: color.shadow}});
