import {agentBrandFace} from '@momo/core/features/workspace/avatar';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import React, {memo, useEffect, useRef} from 'react';
import {Animated, Easing, StyleSheet, View, type ImageSourcePropType} from 'react-native';

import {EASE_OUT, PLATE_FLASH_MS, PLATE_LIGHT_MS, PLATE_TURN_MS} from '../../design/motion';
import {usePalette} from '../../design/theme';
import {PLATE_SIDE, platePaint} from '../../design/tokens';
import {useLoop} from '../../lib/useLoop';
import {Avatar, useAvatarSource} from '../conversation/Avatar';

// =============================================================================
// 하단 줄에서 고개를 내미는 다른 에이전트의 얼굴 (#8126, 확정 시안 ask-other 3 A 「그 얼굴」).
//
// 도톰한 판 하나다: 뒤에서 도는 빛 · 옆면 · 얼굴 · 가장자리. 앞면은 앱이 그 얼굴을 그리는 그대로이고(`Avatar`: 올린 사진 → 공식 표시 → 첫 글자), 그림이
// 없는 에이전트도 첫 글자가 판에 새겨진다. 솟고 흔들리는 것은 부르는 쪽(`AskPeek`)이 한다.
//
//   rest  가만히 있다        wait  빛이 둘레에 옅게 서 있다      work  빛이 둘레를 돈다
//   late  흐려진다          glad  빛이 한 번 번쩍 퍼진다
//
// 도는 빛은 네이티브가 돌리고, `moving` 이 거짓이면(동작 줄이기 · 앱이 뒤에 있음 · 덮임) 돌지 않는다. 그때 일하는 중은 둘레의 빛이 켜져 있는 것으로 남는다.
// =============================================================================

export type PlateMood = 'rest' | 'wait' | 'work' | 'late' | 'glad';

const SWEEP = require('../../design/brand/agent-light/sweep.webp') as ImageSourcePropType;
/** 판의 크기에 대한 몫(시안 원본): 모서리 · 둘레의 빛이 나가는 만큼 · 빛 그림 · 새는 빛. */
const CORNER = 0.28;
const RIM_OUT = 0.03;
const RIM_CORNER = 1.1;
const SWEEP_SIZE = 1.7;
const LEAK_OUT = 0.46;
const LATE = 0.62;

const native = {useNativeDriver: true} as const;
const turned = (value: Animated.Value) => value.interpolate({inputRange: [0, 1], outputRange: ['0deg', '360deg']});

export const AgentPlate = memo(function PlateView({directory, memberId, size, thick, mood, moving}: {
  directory: Directory;
  memberId: string;
  size: number;
  thick: number;
  mood: PlateMood;
  /** 되풀이해도 되는가. */
  moving: boolean;
}): React.JSX.Element {
  const palette = usePalette();
  const member = memberFor(directory, memberId);
  const {identity, source} = useAvatarSource(directory, memberId);
  const mark = agentBrandFace(member, identity) !== null;
  const paint = platePaint(palette, mark);
  const corner = size * CORNER;
  const turning = moving && mood === 'work';
  const turn = useLoop(turning, PLATE_TURN_MS, 'turn');

  const lit = mood === 'work' || mood === 'wait' || mood === 'glad';
  const light = useRef(new Animated.Value(lit ? 1 : 0)).current;
  const flash = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (mood === 'glad' && moving) {
      light.setValue(1);
      flash.setValue(0);
      Animated.parallel([
        Animated.timing(flash, {...native, toValue: 1, duration: PLATE_FLASH_MS, easing: Easing.out(Easing.quad)}),
        Animated.timing(light, {...native, toValue: 0, duration: PLATE_FLASH_MS, easing: Easing.out(Easing.quad)}),
      ]).start();
      return;
    }
    flash.setValue(0);
    Animated.timing(light, {...native, toValue: lit && mood !== 'glad' ? 1 : 0, duration: PLATE_LIGHT_MS, easing: EASE_OUT}).start();
  }, [mood, moving, lit, light, flash]);

  const ring = {
    position: 'absolute' as const,
    left: -size * RIM_OUT,
    right: -size * RIM_OUT,
    top: -size * RIM_OUT,
    bottom: -size * RIM_OUT - thick,
    borderRadius: corner * RIM_CORNER,
    overflow: 'hidden' as const,
    // 도는 빛이 있으면 바탕은 옅게, 없으면(반김 · 동작 줄이기로 일하는 중) 테두리째 켜진다.
    backgroundColor: mood === 'glad' || (mood === 'work' && !turning) ? paint.light : `${paint.light}4d`,
  };
  const sweep = size * SWEEP_SIZE;
  const leak = size * (1 + 2 * LEAK_OUT);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{width: size, height: size, opacity: mood === 'late' ? LATE : 1}}
      testID={`agent-plate-${mood}`}>
      <Animated.View
        style={[StyleSheet.absoluteFill, {opacity: light, transform: [{scale: flash.interpolate({inputRange: [0, 1], outputRange: [1, 1.16]})}]}]}>
        {turning ? (
          <Animated.View style={[parts.middle, {width: leak, height: leak, marginLeft: -leak / 2, marginTop: -leak / 2, transform: [{rotate: turned(turn)}]}]}>
            <View
              style={{
                position: 'absolute',
                left: '16%',
                top: '8%',
                width: '54%',
                height: '46%',
                experimental_backgroundImage: `radial-gradient(ellipse closest-side at 50% 50%, ${paint.light}cc 0%, ${paint.light}66 45%, ${paint.light}00 100%)`,
              }}
            />
          </Animated.View>
        ) : null}
        <View style={ring}>
          {turning ? (
            <Animated.Image
              source={SWEEP}
              fadeDuration={0}
              style={[parts.middle, {width: sweep, height: sweep, marginLeft: -sweep / 2, marginTop: -sweep / 2, transform: [{rotate: turned(turn)}]}]}
            />
          ) : null}
        </View>
      </Animated.View>
      <View style={[parts.side, {bottom: -thick, borderRadius: corner, backgroundColor: paint.side}]}>
        {/* 올린 사진이면 옆면이 그 사진의 아래쪽을 이어받아 짙게 선다. */}
        {source === null || mark ? null : (
          <>
            <Animated.Image source={{uri: source}} style={parts.sidePhoto} />
            <View style={parts.sideDark} />
          </>
        )}
      </View>
      <Avatar directory={directory} memberId={memberId} size={size} squareRadius={corner} />
      <View
        style={[
          StyleSheet.absoluteFill,
          {borderRadius: corner, boxShadow: `inset 0px ${size * 0.014}px 0px ${paint.top}, inset 0px ${-size * 0.012}px 0px ${paint.bottom}`},
        ]}
      />
    </View>
  );
});

const parts = StyleSheet.create({
  middle: {position: 'absolute', left: '50%', top: '50%'},
  side: {position: 'absolute', left: 0, right: 0, top: 0, overflow: 'hidden', boxShadow: PLATE_SIDE.foot},
  sidePhoto: {width: '100%', height: '100%'},
  sideDark: {position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: PLATE_SIDE.photo},
});
