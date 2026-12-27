import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Animated, Easing, StyleSheet, type NativeScrollEvent, type NativeSyntheticEvent} from 'react-native';

import {useReduceMotionRef} from '../lib/useReduceMotion';
import {ComettoPull} from './brand/ComettoPull';
import {EASE_OUT, PULL_FOOT} from './motion';
import {PULL_HEADER_HEIGHT, PULL_TRIGGER} from './pullRefresh';
import {pullBusyProps} from './refresh';
import {usePalette} from './theme';

// =============================================================================
// 맨 아래에서 끌어올려 새로고침 (#8097, owner 2026-12-24 「맨아래에서 위로 올릴 때 새로고침」, 확정 시안 logo-motion B 「맨 아래에서」).
//
// 대화가 맨 아래에 닿은 채로 손가락이 더 끌어올리면 입력칸 위의 틈에서 위 당김과 같은 로더가 올라오고, 위와 같은 거리(`PULL_TRIGGER`)에서 새로고침이 선다.
// 여기는 **거리와 그림**만 안다: 요청 · 햅틱 · 상한 · 실패 안내는 `usePullRefresh` 한 벌이 두 끝을 함께 맡는다(`begin`).
//
// ## 손이 넘긴 것만 센다
//
// 끌기가 시작되고 손을 뗄 때까지(`onDragBegin` ~ `onDragEnd`)만 센다. 관성으로 튕긴 것과 새 글이 밀어 올린 것은 세지 않고, 한 번의 끌기에 한 번이다.
//
// ## 틈은 목록의 여백으로 열지 않는다
//
// `contentInset` 이나 꼬리 칸으로 열면 목록이 아는 끝이 움직여, 맨 아래 따라가기 · 진입 때 앉는 자리 · 위 보정(`maintainVisibleContentPosition`)이 모두 그
// 틈을 새 글로 읽는다. 그래서 목록을 감싼 뷰를 통째로 든다(`lift`): 목록이 보기에는 아무 일도 없었다. 드는 만큼은 네이티브가 **넘친 거리에서 바로** 셈한다 —
// 손을 놓아 목록이 튕겨 돌아오는 동안 넘침과 든 만큼의 합이 64 아래로 내려가지 않는다. 자바스크립트가 따라가며 들면 한두 장 늦어 틈이 닫혔다 다시 열린다.
// =============================================================================

/** `Animated` 에 있지만 형 선언에는 빠진 문(RN 0.86). `bubbleFlow.tsx` 와 같은 길이다. */
type AttachNativeEvent = (view: unknown, event: 'onScroll', mapping: readonly object[]) => {detach: () => void};

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

export interface PullFoot {
  /** 목록을 감싼 뷰가 올라가는 만큼(pt). */
  readonly lift: Animated.AnimatedNode;
  /** 스크롤 뷰를 잇는다. 돌려주는 함수로 뗀다. */
  readonly attach: (scroller: unknown) => (() => void) | undefined;
  readonly onScroll: (event: ScrollEvent) => void;
  readonly onDragBegin: () => void;
  readonly onDragEnd: () => void;
  /** 목록 **뒤**에 그린다. 감싼 뷰와 같은 상자 안이고, 상자의 아랫변이 입력칸의 윗변이다. */
  readonly loader: React.JSX.Element | null;
}

const makeNodes = () => {
  const offset = new Animated.Value(0);
  const window = new Animated.Value(0);
  const content = new Animated.Value(0);
  /** 새로고침하는 동안 1. */
  const open = new Animated.Value(0);
  /** 물러날 때 0으로. */
  const fade = new Animated.Value(1);
  const over = Animated.subtract(Animated.add(offset, window), content);
  const lift = Animated.multiply(open, over.interpolate({inputRange: [0, PULL_HEADER_HEIGHT], outputRange: [PULL_HEADER_HEIGHT, 0], extrapolate: 'clamp'}));
  const gap = Animated.add(over.interpolate({inputRange: [0, 1], outputRange: [0, 1], extrapolateLeft: 'clamp', extrapolateRight: 'extend'}), lift);
  const pull = over.interpolate({inputRange: [0, PULL_TRIGGER], outputRange: [0, 1], extrapolate: 'clamp'});
  return {
    offset,
    window,
    content,
    open,
    fade,
    lift,
    pull,
    look: {
      // 조금 끌어올리면 곧 보이고(25%), 새로고침 중에는 넘친 거리와 무관하게 온전히 보인다.
      opacity: Animated.multiply(
        fade,
        Animated.add(open, pull.interpolate({inputRange: [0, 0.25, 1], outputRange: [0, 1, 1]})).interpolate({inputRange: [0, 1], outputRange: [0, 1], extrapolate: 'clamp'}),
      ),
      // 틈의 가운데에 선다.
      transform: [{translateY: Animated.multiply(gap, -0.5)}],
    },
  };
};

const native = {isInteraction: false, useNativeDriver: true} as const;

export function usePullFoot({enabled, refreshing, onRefresh}: {
  enabled: boolean;
  /** 맨 아래에서 부른 새로고침이 도는 중이다. */
  refreshing: boolean;
  onRefresh: () => void;
}): PullFoot {
  const [nodes] = useState(makeNodes);
  const reduceMotion = useReduceMotionRef();
  /** 손이 넘겼거나, 새로고침 중이거나, 물러나는 중이다: 로더를 그린다. */
  const [shown, setShown] = useState(false);
  const finger = useRef(false);
  /** 이 끌기에서 아직 부르지 않았다. */
  const armed = useRef(false);
  const busy = useRef(false);

  const attach = useCallback(
    (scroller: unknown) => {
      if (!enabled || scroller === null || scroller === undefined) return undefined;
      const wire = (Animated as unknown as {attachNativeEvent: AttachNativeEvent}).attachNativeEvent(scroller, 'onScroll', [
        {nativeEvent: {contentOffset: {y: nodes.offset}, contentSize: {height: nodes.content}, layoutMeasurement: {height: nodes.window}}},
      ]);
      return () => wire.detach();
    },
    [enabled, nodes],
  );
  const onScroll = useCallback(
    ({nativeEvent: {contentOffset, contentSize, layoutMeasurement}}: ScrollEvent) => {
      const over = contentOffset.y + layoutMeasurement.height - contentSize.height;
      if (over <= 0 && !busy.current) setShown(false);
      if (!enabled || !finger.current || over <= 0) return;
      setShown(true);
      if (over < PULL_TRIGGER || !armed.current) return;
      armed.current = false;
      onRefresh();
    },
    [enabled, onRefresh],
  );
  const onDragBegin = useCallback(() => {
    finger.current = true;
    armed.current = true;
  }, []);
  const onDragEnd = useCallback(() => {
    finger.current = false;
  }, []);

  useEffect(() => {
    if (refreshing) {
      busy.current = true;
      nodes.fade.setValue(1);
      nodes.open.setValue(1);
      setShown(true);
      return;
    }
    if (!busy.current) return;
    Animated.parallel([
      Animated.timing(nodes.fade, {toValue: 0, delay: PULL_FOOT.fadeDelay, duration: PULL_FOOT.fade, easing: Easing.linear, ...native}),
      Animated.timing(nodes.open, {toValue: 0, delay: PULL_FOOT.closeDelay, duration: reduceMotion.current ? 0 : PULL_FOOT.close, easing: EASE_OUT, ...native}),
    ]).start(({finished}) => {
      // 닫히는 동안 다시 부르면 그쪽이 이어받는다.
      if (!finished) return;
      busy.current = false;
      nodes.fade.setValue(1);
      setShown(false);
    });
  }, [refreshing, nodes, reduceMotion]);

  const loader = useMemo(() => (shown ? <Foot nodes={nodes} refreshing={refreshing} /> : null), [shown, nodes, refreshing]);
  return useMemo(() => ({lift: nodes.lift, attach, onScroll, onDragBegin, onDragEnd, loader}), [nodes, attach, onScroll, onDragBegin, onDragEnd, loader]);
}

function Foot({nodes, refreshing}: {nodes: ReturnType<typeof makeNodes>; refreshing: boolean}): React.JSX.Element {
  const palette = usePalette();
  // 한 번 구르기 시작했으면 걷힐 때까지 구른다(`PullHeader` 와 같은 걸쇠).
  const spun = useRef(false);
  if (refreshing) spun.current = true;
  return (
    <Animated.View {...pullBusyProps(refreshing)} pointerEvents="none" style={[layout.foot, nodes.look]} testID="pull-refresh-foot">
      <ComettoPull pull={nodes.pull} rolling={spun.current} ink={palette.textMuted} place="talkPull" live testID="pull-refresh-foot-loader" />
    </Animated.View>
  );
}

const layout = StyleSheet.create({
  foot: {
    position: 'absolute',
    left: 0,
    right: 0,
    // 가운데가 상자의 아랫변에 걸린다. 틈이 열린 만큼의 절반을 올라가면 틈의 가운데다.
    bottom: -PULL_HEADER_HEIGHT / 2,
    height: PULL_HEADER_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
