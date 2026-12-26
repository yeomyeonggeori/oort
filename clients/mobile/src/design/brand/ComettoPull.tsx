import {ARCH_TRACK, PING, PULL, STAND, WAIT_SIZE} from '@momo/core/features/waiting/roller';
import type {Track} from '@momo/core/features/waiting/curves';
import React, {useEffect, useMemo, useRef} from 'react';
import {Animated, Easing, StyleSheet, View} from 'react-native';

import {useComettoFloor, type ComettoPullPlace} from '../../features/agents/comettoFloor';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {along, degrees, type Clock} from './clock';
import {ballAt, ComettoLoader} from './ComettoLoader';
import {COMETTO_COLUMNS, COMETTO_SHEETS, COMETTO_WAIT_ART} from './comettoMotion';
import {ComettoPane} from './ComettoSprite';

// =============================================================================
// 당기는 코메토 (#8097, 확정 시안 logo-motion B 「당길 때」 · 「맨 아래에서」). 지난 글과 같은 작은 판(58)이다.
//
// 당긴 만큼(`pull` 0 ~ 1) 별이 굴러와 코메토 앞에 선다. 거의 다 오면(`PULL.held`) 별을 짚은 그림이 되고, 새로고침이 서는 순간 한 번 들리며 구르기로 이어진다.
// 서 있는 동안(당기기 시작한 때부터 물러날 때까지) 그 화면의 일하는 코메토는 가만히 있는다(`comettoFloor`).
// 「동작 줄이기」에서는 별이 굴러오지 않는다: 멈춘 첫 칸이 당긴 만큼 짙어지고(부르는 쪽의 투명도), 새로고침이 서면 숨을 쉰다.
// =============================================================================

const {roll, stand, ball} = COMETTO_WAIT_ART.band;
const SIDE = WAIT_SIZE.band;
const ROWS = Math.ceil(COMETTO_SHEETS.roll.ms.length / COMETTO_COLUMNS);
const HELD: Track = [[0, 0], [PULL.held, 0], [PULL.held, 1], [1, 1]];
const FREE: Track = HELD.map(([at, value]) => [at, 1 - value]);

export function ComettoPull({pull, rolling, ink, place, live, testID}: {
  /** 당긴 만큼. 1이 새로고침이 서는 자리다. */
  pull: Clock;
  /** 새로고침이 섰다. */
  rolling: boolean;
  /** 바닥 점선의 색. */
  ink: string;
  place: ComettoPullPlace;
  /** 이 화면이 보이는가. 떠난 화면에서 새로고침이 아직 돌아도, 보이는 코메토를 멈추지 않는다. */
  live: boolean;
  testID?: string;
}): React.JSX.Element {
  const still = useReduceMotion();
  useComettoFloor(place, live);
  const ping = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!rolling || still) return;
    ping.setValue(0);
    Animated.timing(ping, {toValue: 1, duration: PING.ms, easing: Easing.linear, isInteraction: false, useNativeDriver: true}).start();
  }, [rolling, still, ping]);
  const lines = useMemo(
    () => ({
      hop: {transform: [{translateY: along(ping, ARCH_TRACK, -PING.rise * SIDE)}]},
      body: {opacity: along(pull, FREE), transform: [{translateX: along(pull, PULL.bodyX, SIDE)}]},
      ball: {opacity: along(pull, PULL.ballInk), transform: [{translateX: along(pull, PULL.ballX, SIDE)}, {rotate: degrees(pull, PULL.ballTurn)}]},
      held: {opacity: along(pull, HELD)},
    }),
    [pull, ping],
  );
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[layout.box, lines.hop]}
      testID={testID}>
      <View style={[StyleSheet.absoluteFill, rolling && layout.hidden]} testID={testID && `${testID}-pose`}>
        {still ? (
          <ComettoPane source={roll} rows={ROWS} side={SIDE} aside x={0} y={0} />
        ) : (
          <>
            <Animated.Image source={ball} fadeDuration={0} resizeMode="stretch" style={[ballAt(SIDE), lines.ball]} testID={testID && `${testID}-ball`} />
            <Animated.View style={[StyleSheet.absoluteFill, lines.body]} testID={testID && `${testID}-body`}>
              <ComettoPane source={stand} columns={STAND.columns} rows={1} side={SIDE} aside x={0} y={0} />
            </Animated.View>
            <Animated.View style={[StyleSheet.absoluteFill, lines.held]}>
              <ComettoPane
                source={roll}
                rows={ROWS}
                side={SIDE}
                aside
                x={-(PULL.heldFrame % COMETTO_COLUMNS) * SIDE}
                y={-Math.floor(PULL.heldFrame / COMETTO_COLUMNS) * SIDE}
              />
            </Animated.View>
          </>
        )}
      </View>
      <ComettoLoader act="roll" size="band" ink={ink} carried hold={!rolling} testID={testID && `${testID}-roll`} />
    </Animated.View>
  );
}

const layout = StyleSheet.create({
  box: {width: SIDE, height: SIDE},
  hidden: {opacity: 0},
});
