import {ARRIVAL_GUARD_MS} from '@momo/core/features/timeline/requestBundle';
import {useCallback, useLayoutEffect, useRef} from 'react';
import type {LayoutChangeEvent} from 'react-native';

/** 줄 안의 이동은 layout으로, 윗줄 교체는 place로 잡는다. 굴림은 layout을 바꾸지 않는다. */
export function useDecisionGuard(place: string) {
  const since = useRef(0);
  const started = useRef<number | undefined>(undefined);
  const restart = useCallback(() => {
    since.current = Date.now();
  }, []);
  useLayoutEffect(restart, [place, restart]);
  const positions = useRef(new Map<LayoutChangeEvent['target'], string>());
  const onLayout = useCallback(
    ({target, nativeEvent: {layout}}: LayoutChangeEvent) => {
      const next = [layout.x, layout.y, layout.width, layout.height].join('/');
      if (positions.current.get(target) !== next) restart();
      positions.current.set(target, next);
    },
    [restart],
  );
  // 막힌 동안 누르고 있다가 풀린 뒤 손을 떼도 결정하지 않는다.
  const onTouchStart = useCallback(() => {
    started.current = Date.now();
  }, []);
  const ready = useCallback(() => {
    const at = started.current ?? Date.now();
    started.current = undefined;
    return at - since.current >= ARRIVAL_GUARD_MS;
  }, []);
  return {onLayout, onTouchStart, ready};
}
