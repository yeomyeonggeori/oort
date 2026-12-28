import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, findNodeHandle, ScrollView, StyleSheet, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {ASK_MENU, EASE_OUT} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, homeLook, SAFE_GUTTER, type Palette} from '../../design/tokens';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {CONV} from './convDesign';
import type {MenuOrigin} from './MoreMenu';

// =============================================================================
// 대화 머리 바로 아래에 펴지는 판의 그릇 (#8126, 확정 시안 phone-1228 2 B · 5 B). 이름을 누르면 뜨는 판(`DmAgentsPanel`)과 ＋를 누르면 펴지는 고르는
// 목록(`AgentAddDrop`)이 같은 자리 · 같은 모양 · 같은 움직임이다. 무엇이 담기는지와 어떻게 닫히는지는 여는 쪽의 것이다.
// =============================================================================

export interface HeadDropPlace {
  top: number;
  left: number;
  width: number;
  /** 누른 것의 가로 가운데. 판은 여기서 자란다. */
  middle: number;
  /** 담긴 것의 가장 큰 높이. 넘치면 안에서 구른다. */
  room: number;
}

/** `head` 는 누른 것의 자리(창 좌표). 재지 못했으면 `null` 이고 머리 줄 아래 가운데에 선다. `keyboard` 는 자판이 가린 높이다. */
export function useHeadDropPlace(head: MenuOrigin['anchor'] | null, wanted: number, keyboard = 0): HeadDropPlace {
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const grown = Math.min(BAR_CONTROL_MAX_SCALE, Math.max(1, window.fontScale));
  const width = Math.min(window.width - 2 * SAFE_GUTTER, wanted * grown);
  const middle = head === null ? window.width / 2 : head.x + head.width / 2;
  const left = Math.min(Math.max(middle - width / 2, SAFE_GUTTER), window.width - SAFE_GUTTER - width);
  const rowBottom = head === null ? insets.top + CONV.headHeight : head.y + head.height / 2 + CONV.headHeight / 2;
  const top = rowBottom + DM_AGENTS.panelGap;
  const below = keyboard > 0 ? keyboard + DM_AGENTS.panelGap : Math.max(insets.bottom, SAFE_GUTTER);
  return {top, left, width, middle, room: Math.max(DM_AGENTS.agentRow, window.height - top - below - 2 * DM_AGENTS.panelPad)};
}

export function HeadDrop({place, open, stage, stageTestID, testID, children}: {
  place: HeadDropPlace;
  /** 펴진 만큼(0 ~ 1). */
  open: Animated.Value;
  /** 단계의 이름. 바뀌면 높이가 따라가고, 화면을 읽어 주는 기능은 그 첫 줄에서 다시 시작한다. */
  stage: string;
  stageTestID: string;
  testID: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const reduceMotion = useReduceMotionRef();
  const {room} = place;
  // 처음에는 잰 높이로 바로 선다.
  const tall = useRef(new Animated.Value(0)).current;
  const [measured, setMeasured] = useState<number | null>(null);
  const stood = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (measured === null) return;
    const next = Math.min(measured, room);
    if (stood.current === next) return;
    if (stood.current === null || reduceMotion.current) tall.setValue(next);
    else Animated.timing(tall, {toValue: next, duration: ASK_MENU.openMs, easing: EASE_OUT, useNativeDriver: false}).start();
    stood.current = next;
  }, [measured, room, tall, reduceMotion]);
  const first = useRef<View>(null);
  useEffect(() => {
    const node = first.current === null ? null : findNodeHandle(first.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }, [stage]);
  const rolls = measured !== null && measured > room;
  return (
    <Animated.View
      style={[
        styles.panel,
        {
          top: place.top,
          left: place.left,
          width: place.width,
          opacity: open,
          transform: [
            {translateY: open.interpolate({inputRange: [0, 1], outputRange: [ASK_MENU.y, 0]})},
            {scale: open.interpolate({inputRange: [0, 1], outputRange: [ASK_MENU.scale, 1]})},
          ],
          transformOrigin: [place.middle - place.left, 0, 0],
        },
      ]}
      testID={testID}>
      <Animated.View style={[styles.window, measured === null ? null : {height: tall}]}>
        <ScrollView bounces={false} keyboardShouldPersistTaps="always" scrollEnabled={rolls} showsVerticalScrollIndicator={rolls}>
          <View key={stage} ref={first} onLayout={event => setMeasured(event.nativeEvent.layout.height)} testID={stageTestID}>
            {children}
          </View>
        </ScrollView>
      </Animated.View>
    </Animated.View>
  );
}

const buildStyles = (color: Palette) => {
  const {lift, line: edge} = homeLook(color);
  return StyleSheet.create({
    panel: {
      position: 'absolute',
      padding: DM_AGENTS.panelPad,
      borderRadius: DM_AGENTS.panelRadius,
      backgroundColor: lift,
      boxShadow: `${color.elevationFloat}, 0px 0px 0px 0.5px ${edge}`,
    },
    window: {overflow: 'hidden', borderRadius: DM_AGENTS.rowRadius},
  });
};
