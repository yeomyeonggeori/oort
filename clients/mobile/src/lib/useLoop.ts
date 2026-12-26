import {useEffect, useRef} from 'react';
import {Animated, Easing} from 'react-native';

/** 꺼질 때 제자리로 돌아오는 길이. */
const SETTLE_MS = 200;

/**
 * 되풀이하는 움직임 하나 (#8126, ADR-0179 증보 2026-12-25). 0에서 1로 갔다가 돌아오거나(`swing`) 한 방향으로 돈다(`turn`).
 *
 * `on` 이 거짓이면 아무것도 돌지 않는다. **언제 켜는지는 부르는 쪽이 정한다**: 「동작 줄이기」 · 앱이 뒤에 있음 · 덮인 화면에서는 꺼야 한다.
 */
export function useLoop(on: boolean, ms: number, kind: 'swing' | 'turn'): Animated.Value {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!on) return undefined;
    const go = (toValue: number, duration: number, easing: (at: number) => number) =>
      Animated.timing(value, {toValue, duration, easing, isInteraction: false, useNativeDriver: true});
    const half = Easing.inOut(Easing.sin);
    const loop = Animated.loop(kind === 'turn' ? go(1, ms, Easing.linear) : Animated.sequence([go(1, ms / 2, half), go(0, ms / 2, half)]));
    loop.start();
    return () => {
      loop.stop();
      // 도는 것은 그 자리에서 멈추고(곧 빛째 꺼진다), 오르내리던 것은 제자리로 돌아온다.
      if (kind === 'swing') go(0, SETTLE_MS, Easing.out(Easing.sin)).start();
    };
  }, [on, ms, kind, value]);
  return value;
}
