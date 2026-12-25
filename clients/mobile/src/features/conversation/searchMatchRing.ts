import {useContext, useEffect, useState} from 'react';
import {Animated, Easing} from 'react-native';
import type {Palette} from '../../design/tokens';
import {conversationFloor} from './bubble';
import {ReduceMotionRefContext} from './LandedTintFade';

// =============================================================================
// 대화 안 찾기에서 지금 보는 결과의 고리 (#8126, 시안 4판 A): 말풍선 둘레에 바닥색 틈을 두고 신호색 선을 두른다. 배치는 바뀌지 않는다(그림자로 그린다).
// =============================================================================

export const MATCH_RING = {
  /** 말풍선과 선 사이의 바닥색 틈. */
  clear: 2,
  /** 선의 바깥 끝(틈 포함). */
  reach: 4,
  /** 시각이 비켜서는 거리. */
  nudge: 5,
} as const;

export function matchRing(palette: Palette): string {
  return `0 0 0 ${MATCH_RING.clear}px ${conversationFloor(palette)}, 0 0 0 ${MATCH_RING.reach}px ${palette.accent}`;
}

const HOP = 1.035;
const HOP_MS = 420;
const HOP_EASE = Easing.bezier(0.2, 1.3, 0.4, 1);

/** 결과를 고르는 순간 말풍선이 한 번 톡 커졌다 돌아온다. 「동작 줄이기」면 움직이지 않는다. */
export function useMatchHop(current: boolean): Animated.Value {
  const [scale] = useState(() => new Animated.Value(1));
  const reduceMotion = useContext(ReduceMotionRefContext);
  useEffect(() => {
    if (!current || reduceMotion?.current !== false) return undefined;
    const run = Animated.sequence([
      Animated.timing(scale, {toValue: HOP, duration: HOP_MS * 0.4, easing: HOP_EASE, useNativeDriver: true}),
      Animated.timing(scale, {toValue: 1, duration: HOP_MS * 0.6, easing: HOP_EASE, useNativeDriver: true}),
    ]);
    run.start();
    return () => {
      run.stop();
      scale.setValue(1);
    };
  }, [current, reduceMotion, scale]);
  return scale;
}
