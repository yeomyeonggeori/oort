import {COMETTO_LAP_MS} from '@momo/core/features/cometto/motion';
import {frameTracks, ROCK, WAIT_SIZE} from '@momo/core/features/waiting/roller';
import React, {useMemo} from 'react';
import {Animated, StyleSheet} from 'react-native';

import {useAppForeground} from '../../features/readState/useViewingBeat';
import {useLoop} from '../../lib/useLoop';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {along, degrees} from './clock';
import {COMETTO_ASLEEP_FRAME, COMETTO_COLUMNS, COMETTO_SHEETS, COMETTO_SMALL_ART} from './comettoMotion';
import {ComettoPane} from './ComettoSprite';

// =============================================================================
// 작은 코메토 (#8126 · #8097, 확정 시안 phone-1228 4 A). 새로 받는 동안과 지난 글을 받는 동안 앉아서 좌우로 흔들린다.
//
// 도는 것은 그림의 칸까지 모두 네이티브다: 받은 글을 그리느라 자바스크립트가 바쁜 바로 그때 도는 그림이다. 선은 처음부터 걸어 두고 시계만 돌린다
// (`ComettoLoader` 머리의 까닭). 앱이 뒤에 있거나 「동작 줄이기」면 멈춘 그림이다. 장식이라 이름은 이 그림이 선 자리가 진다.
// =============================================================================

const SIDE = WAIT_SIZE.small;
const IDLE = frameTracks('idle');
const ROWS = Math.ceil(COMETTO_SHEETS.idle.ms.length / COMETTO_COLUMNS);
const ASLEEP = {
  x: -(COMETTO_ASLEEP_FRAME % COMETTO_COLUMNS) * SIDE,
  y: -Math.floor(COMETTO_ASLEEP_FRAME / COMETTO_COLUMNS) * SIDE,
} as const;

export function ComettoSmall({rocking, asleep = false, testID}: {
  /** 지금 받고 있다. */
  rocking: boolean;
  /** 끊겨서 받지 못하고 있다: 눈을 감는다. */
  asleep?: boolean;
  testID?: string;
}): React.JSX.Element {
  const still = useReduceMotion();
  const foreground = useAppForeground();
  const goes = rocking && !asleep && !still && foreground;
  const rock = useLoop(goes, ROCK.ms, 'turn');
  const breath = useLoop(goes, COMETTO_LAP_MS.idle, 'turn');
  const lines = useMemo(
    () => ({turn: {transform: [{rotate: degrees(rock, ROCK.turn)}]}, x: along(breath, IDLE.column, SIDE), y: along(breath, IDLE.row, SIDE)}),
    [rock, breath],
  );
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[layout.box, lines.turn]}
      testID={testID}>
      <ComettoPane
        source={COMETTO_SMALL_ART.idle ?? COMETTO_SHEETS.idle.source}
        rows={ROWS}
        side={SIDE}
        x={asleep ? ASLEEP.x : lines.x}
        y={asleep ? ASLEEP.y : lines.y}
        testID={testID && `${testID}-${asleep ? 'asleep' : 'seated'}`}
      />
    </Animated.View>
  );
}

const layout = StyleSheet.create({
  box: {width: SIDE, height: SIDE, transformOrigin: [`${ROCK.pivot.x * 100}%`, `${ROCK.pivot.y * 100}%`, 0]},
});
