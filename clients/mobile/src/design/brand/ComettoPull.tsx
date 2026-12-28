import React from 'react';
import {Animated} from 'react-native';

import {useComettoFloor, type ComettoPullPlace} from '../../features/agents/comettoFloor';
import {PULL_SEEN} from '../pullRefresh';
import type {Clock} from './clock';
import {ComettoSmall} from './ComettoSmall';

// =============================================================================
// 새로 받는 코메토 (#8126 · #8097, 확정 시안 phone-1228 4 A 「작은 코메토」). 위에서 당길 때와 맨 아래에서 끌어올릴 때가 같은 그림이다.
//
// 당기는 동안에는 앉은 그림이 가만히 짙어지고, 새로고침이 서면 흔들린다. 서 있는 동안 그 화면의 일하는 코메토는 가만히 있는다(`comettoFloor`).
// =============================================================================

export function ComettoPull({rolling, place, live, testID}: {
  /** 새로고침이 섰다. */
  rolling: boolean;
  place: ComettoPullPlace;
  /** 이 화면이 보이는가. 떠난 화면에서 새로고침이 아직 돌아도, 보이는 코메토를 멈추지 않는다. */
  live: boolean;
  testID?: string;
}): React.JSX.Element {
  useComettoFloor(place, live);
  return <ComettoSmall rocking={rolling} testID={testID} />;
}

/**
 * 당긴 만큼(`pull` 0 ~ 1)의 짙기와 크기. **조금 당긴 것으로는 아무것도 보이지 않는다**(`PULL_SEEN`). `open` 은 새로고침하는 동안 1이다: 손을 놓아
 * 목록이 돌아가도 온전히 보인다.
 */
export function pullLook(pull: Clock, open: Animated.Value): {ink: Animated.AnimatedInterpolation<number>; scale: Animated.AnimatedInterpolation<number>} {
  const {from, whole, small} = PULL_SEEN;
  const clamped = (value: Animated.AnimatedAddition<number>) => value.interpolate({inputRange: [0, 1], outputRange: [0, 1], extrapolate: 'clamp'});
  return {
    ink: clamped(Animated.add(open, pull.interpolate({inputRange: [0, from, whole, 1], outputRange: [0, 0, 1, 1], extrapolate: 'clamp'}))),
    scale: clamped(Animated.add(open, pull)).interpolate({inputRange: [0, 1], outputRange: [small, 1]}),
  };
}
