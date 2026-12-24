import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  Animated, useWindowDimensions, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollView,
} from 'react-native';

import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import {HOME_PANES, type HomePaneKey} from './homeColumns';

// =============================================================================
// 홈에서 어느 칸을 보는가 (#8126, 확정 시안 phone-home-3).
//
// - 앱을 새로 켜면 「사람」이고, 켜져 있는 동안은 보던 칸을 기억한다. 목록이 잠깐 비켜도(불러오는 중 · 실패) 남도록 화면이 든다.
// - 넘기기는 iOS 의 페이지 스크롤이다. 넘어간 만큼(`x`)이 네이티브에서 제목의 색까지 이어진다.
// - 칸마다 굴린 자리(`offsets`)를 따로 지킨다.
// =============================================================================

export interface HomePanes {
  pane: HomePaneKey;
  width: number;
  /** 가로로 넘어간 만큼(pt). */
  x: Animated.Value;
  /** 그 칸으로. 동작 줄이기면 바로 바뀐다. */
  go: (next: HomePaneKey) => void;
  /** 보던 칸의 자리에 움직임 없이 맞춘다. */
  settle: () => void;
  offsets: React.MutableRefObject<Record<HomePaneKey, number>>;
  pagerRef: React.RefObject<ScrollView | null>;
  /** 가로로 넘기는 그릇이 그대로 펼친다. */
  pager: {
    onLayout: (event: LayoutChangeEvent) => void;
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
    onScrollBeginDrag: () => void;
  };
}

export function useHomePanes(active: boolean): HomePanes {
  const reduceMotion = useReduceMotionRef();
  const screen = useWindowDimensions().width;
  const [width, setWidth] = useState(screen);
  const [pane, setPane] = useState<HomePaneKey>('people');
  const x = useRef(new Animated.Value(0)).current;
  const pagerRef = useRef<ScrollView | null>(null);
  const offsets = useRef<Record<HomePaneKey, number>>({people: 0, rooms: 0});
  const now = useRef({active, width, pane});
  now.current = {active, width, pane};
  /** 제목을 눌러 가는 중인 칸. 지나가는 자리가 칸을 되돌리지 않게 한다. */
  const aim = useRef<HomePaneKey | null>(null);

  /** 보던 칸의 자리에 움직임 없이 맞춘다. */
  const settle = useCallback(() => {
    const to = HOME_PANES.indexOf(now.current.pane) * now.current.width;
    aim.current = null;
    x.setValue(to);
    pagerRef.current?.scrollTo({x: to, y: 0, animated: false});
  }, [x]);
  // 숨은 탭은 접힌 그릇이라 넘긴 자리가 풀릴 수 있고, 폭이 바뀌면 자리의 뜻이 바뀐다.
  useEffect(() => {
    if (active) settle();
  }, [active, width, settle]);

  const go = useCallback((next: HomePaneKey) => {
    const to = HOME_PANES.indexOf(next) * now.current.width;
    const pager = pagerRef.current;
    const animated = pager !== null && !reduceMotion.current;
    aim.current = animated ? next : null;
    setPane(next);
    if (!animated) x.setValue(to);
    pager?.scrollTo({x: to, y: 0, animated});
  }, [reduceMotion, x]);

  const pager = useMemo(() => {
    const follow = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const {contentOffset, layoutMeasurement} = event.nativeEvent;
      const {active: here, width: full} = now.current;
      // 탭이 숨으며 그릇이 접힌 순간의 값은 넘긴 것이 아니다.
      if (!here || Math.abs(layoutMeasurement.width - full) > 1) return;
      const next = HOME_PANES[Math.max(0, Math.min(HOME_PANES.length - 1, Math.round(contentOffset.x / full)))] ?? 'people';
      if (aim.current !== null) {
        if (Math.abs(contentOffset.x - HOME_PANES.indexOf(aim.current) * full) > 1) return;
        aim.current = null;
      }
      setPane(next);
    };
    return {
      onLayout: (event: LayoutChangeEvent) => {
        const next = event.nativeEvent.layout.width;
        if (next > 0) setWidth(next);
      },
      onScroll: Animated.event([{nativeEvent: {contentOffset: {x}}}], {useNativeDriver: true, listener: follow}),
      onScrollBeginDrag: () => {
        aim.current = null;
      },
    };
  }, [x]);

  return {pane, width, x, go, settle, offsets, pagerRef, pager};
}
