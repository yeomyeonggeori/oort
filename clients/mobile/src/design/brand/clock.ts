import type {Track} from '@momo/core/features/waiting/curves';
import type {Animated} from 'react-native';

// 0에서 1로 가는 시계와, 그 위의 꺾인 선(코어의 `Track`)을 네이티브가 읽는 표로 옮기는 두 줄. 기다리는 코메토들이 함께 쓴다(#8097).
// 시계는 시간만이 아니다: 당긴 만큼(0 ~ 1)도 같은 표를 읽는다.

export type Clock = Animated.Value | Animated.AnimatedInterpolation<number>;

export const along = (clock: Clock, track: Track, by = 1): Animated.AnimatedInterpolation<number> =>
  clock.interpolate({inputRange: track.map(([at]) => at), outputRange: track.map(([, value]) => value * by), extrapolate: 'clamp'});

export const degrees = (clock: Clock, track: Track): Animated.AnimatedInterpolation<string> =>
  clock.interpolate({inputRange: track.map(([at]) => at), outputRange: track.map(([, value]) => `${value}deg`), extrapolate: 'clamp'});
