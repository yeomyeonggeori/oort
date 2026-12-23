import React, {useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject} from 'react';
import {Animated, Image, PanResponder, Pressable, StyleSheet, Text, useWindowDimensions, View, type ImageSourcePropType} from 'react-native';

import {haptics} from '../lib/haptics';
import {useReduceMotionRef} from '../lib/useReduceMotion';
import {BAR_CONTROL_MAX_SCALE} from './atoms';
import {EASE_OUT, PRESS_MENU_OPEN_MS} from './motion';
import {claimsSwipe, SWIPE, swipeAt, swipeEnd, type SwipeEnd} from './swipeModel';
import {useStyles} from './theme';
import {font, line, PRESSED_OPACITY, space, type Palette} from './tokens';

// =============================================================================
// 옆으로 밀면 뒤의 단추가 나오는 줄 (#8126, 확정 시안 phone-ui-b2 06 · 07).
//
//   오른쪽   한 가지(읽음). 손가락이 문턱을 넘으면 톡 하고, 놓으면 한다.
//   왼쪽     단추 둘. 열린 채 남고, 끝까지 밀면 끝 단추다.
//
// - 터치가 내려앉는 순간에는 가져가지 않는다. 옆으로 분명히 갈 때만(capture) 가져오고, 가져온 뒤에는 목록도 길게 누르기도 놓는다
//   (`EdgeSwipeBack` 과 같은 길).
// - 열린 줄은 화면에 하나다(`openRef`). 다른 줄을 밀거나 목록이 움직이면 닫힌다.
// - 손가락에만 있는 길이 아니다: 같은 일이 줄의 낭독 동작과 꾹 누르기 메뉴에 있다. 그래서 뒤의 단추는 낭독에서 숨는다.
// =============================================================================

export interface SwipeAction {
  key: string;
  label: string;
  icon: ImageSourcePropType;
  tone: 'agent' | 'quiet' | 'ink';
  onPress: () => void;
}

/** 지금 열린 줄을 닫는 손. */
export type OpenSwipeRef = MutableRefObject<(() => void) | null>;

export function SwipeRow({right = null, left = [], openRef, onSwiping, children}: {
  right?: SwipeAction | null;
  /** 차례대로 선다. 마지막이 끝까지 밀 때의 단추다. */
  left?: readonly SwipeAction[];
  openRef: OpenSwipeRef;
  /** 미는 동안 목록을 멈추고 다시 푼다. */
  onSwiping?: (on: boolean) => void;
  /** `moved` 면 줄이 제 면을 깔아 뒤가 비치지 않게 한다. */
  children: (moved: boolean) => React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const reduceMotion = useReduceMotionRef();
  const {width: windowWidth} = useWindowDimensions();
  const width = useRef(windowWidth);
  const x = useRef(new Animated.Value(0)).current;
  /** 놓은 뒤 줄이 가 있는 자리. */
  const rest = useRef(0);
  const at = useRef(0);
  const end = useRef<SwipeEnd>('close');
  const [side, setSide] = useState<'right' | 'left' | null>(null);
  const [armed, setArmed] = useState(false);
  const latest = useRef({right, left, onSwiping});
  latest.current = {right, left, onSwiping};

  // 하는 일은 움직임에 매달지 않는다 — 돌아오는 도중 줄이 걷히거나 다시 잡혀도 한 번 한다.
  const settle = useCallback((to: number) => {
    rest.current = to;
    const finish = () => {
      if (to === 0 && rest.current === 0) setSide(null);
      setArmed(false);
    };
    if (reduceMotion.current) {
      x.setValue(to);
      finish();
      return;
    }
    Animated.timing(x, {toValue: to, duration: PRESS_MENU_OPEN_MS, easing: EASE_OUT, useNativeDriver: true}).start(({finished}) => {
      if (finished) finish();
    });
  }, [x, reduceMotion]);
  const close = useCallback(() => {
    if (openRef.current === close) openRef.current = null;
    if (rest.current !== 0) settle(0);
  }, [openRef, settle]);
  useEffect(() => () => {
    if (openRef.current === close) openRef.current = null;
  }, [openRef, close]);

  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponderCapture: () => {
      if (openRef.current !== null && openRef.current !== close) openRef.current();
      return false;
    },
    onMoveShouldSetPanResponderCapture: (_event, {dx, dy, numberActiveTouches}) =>
      numberActiveTouches === 1 && claimsSwipe(dx, dy) && (dx > 0 ? rest.current < 0 || latest.current.right !== null : latest.current.left.length > 0),
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: () => {
      latest.current.onSwiping?.(true);
      at.current = rest.current;
      end.current = 'close';
    },
    onPanResponderMove: (_event, {dx}) => {
      const next = swipeAt(rest.current + dx, width.current, {right: latest.current.right !== null, left: latest.current.left.length > 0});
      at.current = next;
      x.setValue(next);
      if (next !== 0) setSide(next > 0 ? 'right' : 'left');
      const now = swipeEnd(next, width.current);
      if (now === end.current) return;
      const passes = now === 'right' || now === 'full';
      if (passes) haptics.event('reactionCandidateChanged');
      end.current = now;
      setArmed(passes);
    },
    onPanResponderRelease: () => {
      latest.current.onSwiping?.(false);
      const now = swipeEnd(at.current, width.current);
      if (now === 'open') {
        openRef.current = close;
        settle(-SWIPE.button * latest.current.left.length);
        return;
      }
      if (openRef.current === close) openRef.current = null;
      const act = now === 'right' ? latest.current.right : now === 'full' ? latest.current.left.at(-1) : null;
      settle(0);
      act?.onPress();
    },
    onPanResponderTerminate: () => {
      latest.current.onSwiping?.(false);
      settle(0);
    },
  }), [x, close, settle, openRef]);

  const shown = side === 'right' ? (right === null ? [] : [right]) : side === 'left' ? left : [];
  return (
    <View
      style={styles.clip}
      onLayout={event => {
        width.current = event.nativeEvent.layout.width;
      }}
      {...pan.panHandlers}>
      {shown.length === 0 ? null : (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.under, side === 'right' ? styles[right?.tone ?? 'agent'] : [styles.underLeft, styles.ink]]}
          testID="swipe-under">
          {shown.map((action, index) => (
            <Pressable
              key={action.key}
              onPress={() => {
                haptics.light();
                close();
                action.onPress();
              }}
              style={({pressed}) => [styles.button, styles[action.tone], pressed && styles.pressed]}
              testID={`swipe-${action.key}`}>
              <View style={[styles.face, armed && index === shown.length - 1 && styles.armed]}>
                <Image source={action.icon} style={[styles.icon, action.tone === 'agent' ? styles.onAgent : action.tone === 'quiet' ? styles.onQuiet : styles.onInk]} />
                <Text numberOfLines={2} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.label, action.tone === 'agent' ? styles.agentWord : action.tone === 'quiet' ? styles.quietWord : styles.inkWord]}>
                  {action.label}
                </Text>
              </View>
            </Pressable>
          ))}
        </View>
      )}
      <Animated.View style={{transform: [{translateX: x}]}}>{children(side !== null)}</Animated.View>
    </View>
  );
}

const ICON = 20;
const buildStyles = (color: Palette) =>
  StyleSheet.create({
    clip: {overflow: 'hidden'},
    under: {...StyleSheet.absoluteFill, flexDirection: 'row'},
    underLeft: {justifyContent: 'flex-end'},
    button: {width: SWIPE.button, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.xs},
    pressed: {opacity: PRESSED_OPACITY},
    agent: {backgroundColor: color.agent},
    quiet: {backgroundColor: color.surfacePressed},
    ink: {backgroundColor: color.primary},
    face: {alignItems: 'center', gap: space.xs},
    armed: {transform: [{scale: 1.14}]},
    icon: {width: ICON, height: ICON},
    onAgent: {tintColor: color.agentSurface},
    onQuiet: {tintColor: color.text},
    onInk: {tintColor: color.onPrimary},
    label: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '600', textAlign: 'center'},
    agentWord: {color: color.agentSurface},
    quietWord: {color: color.text},
    inkWord: {color: color.onPrimary},
  });
