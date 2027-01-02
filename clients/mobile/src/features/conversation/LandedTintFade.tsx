import React, {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import {Animated, StyleSheet, type StyleProp, type ViewStyle} from 'react-native';

import {EASE_OUT, LANDED_TINT_FADE_MS} from '../../design/motion';
import {useStyles} from '../../design/theme';
import type {Palette} from '../../design/tokens';
import {landedFace, ROW_FACE} from './rowFace';

// =============================================================================
// 찾아간 글을 한 번 물들이는 면 (#3921, #8092 owner 2027-01-02).
//
// 검색이나 알림으로 옛 글을 찾아간 때만, 그 글의 **말풍선에만** 선다. 말풍선이 없는 모양이면 글자 바탕이다. 날짜 · 대화의 시작 · 들어오고 나간 줄에는
// 서지 않는다(언제 서는지는 `Timeline`이 정한다).
//
// 면 하나가 서고, `landed` 가 거짓이 되는 순간부터 제자리에서 녹는다. 부모의 배경을 움직이지 않는 것은 부모의 종류를 바꾸면 줄의 하위 트리가 통째로 다시
// 만들어지기 때문이다. 부모의 **첫 자식**이라 내용 뒤에 깔린다.
//
// ## 「동작 줄이기」
//
// 머무는 시간(`LANDED_HOLD_MS`, 약 1.5초)은 그대로이고 **전환만** 즉시다 — 설정이 막는 것은 움직임이지 사람이 면을 볼 시간이 아니다. 머문 뒤
// 0.24초(`LANDED_TINT_FADE_MS`)에 걸쳐 녹고, 동작 줄이기면 바로 걷힌다. 설정은 목록(`Timeline`)이 이미 들고 있는 ref 를 컨텍스트로 받는다. 행마다
// `useReduceMotionRef` 를 부르면 마운트된 행 수만큼 네이티브 호출이 목록이 뜨는 순간에 몰린다. 컨텍스트가 없는 표면은 움직임을 줄이지 않은 것으로 읽는다.
// =============================================================================

/**
 * 목록이 든 「동작 줄이기」 ref. 읽는 순간의 값이 정본이라 상태가 아니라 ref 이고,
 * 한 마운트 동안 동일성이 변하지 않는다(`useReduceMotionRef`).
 */
export const ReduceMotionRefContext =
  createContext<MutableRefObject<boolean> | null>(null);

interface TintProps {
  landed: boolean;
  /** 내 글의 말풍선처럼 경고색이 안 보이는 바닥의 면 색. 안 주면 경고색 면이다(`landedFace`). */
  fill?: string;
  /** 부모의 모서리 · 자리. */
  shape?: StyleProp<ViewStyle>;
}

/** 모든 글이 하나씩 지는 얇은 구독자다. 일하지 않는 동안에는 `null` 을 그린다. */
export function LandedTintFade({landed, ...face}: TintProps): React.JSX.Element | null {
  const [stands, setStands] = useState(landed);
  if (landed && !stands) setStands(true);
  return stands ? <Tint landed={landed} {...face} onDone={() => setStands(false)} /> : null;
}

function Tint({landed, fill, shape, onDone}: TintProps & {onDone: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const reduceMotionRef = useContext(ReduceMotionRefContext);
  const [opacity] = useState(() => new Animated.Value(1));
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useLayoutEffect(() => {
    if (landed) {
      opacity.setValue(1);
      return undefined;
    }
    if (reduceMotionRef?.current === true) {
      doneRef.current();
      return undefined;
    }
    const run = Animated.timing(opacity, {
      toValue: 0,
      duration: LANDED_TINT_FADE_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
    // `finished` 가 거짓이면 중간에 멈춘 것이다(다시 찾아왔거나 걷혔다).
    run.start(({finished}) => {
      if (finished) doneRef.current();
    });
    return () => run.stop();
  }, [landed, opacity, reduceMotionRef]);
  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.tint, fill !== undefined && {backgroundColor: fill}, shape, {opacity}]}
      testID={landed ? 'message-landed' : 'message-landed-fade'}
    />
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    tint: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      borderRadius: ROW_FACE.radius,
      // 테두리는 없다(owner 2026-10-31, #4949).
      backgroundColor: landedFace(color),
    },
  });
