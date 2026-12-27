import React from 'react';
import {StyleSheet, View} from 'react-native';

import {UNDER_DOCK} from './Timeline';

/**
 * 입력창 위 줄이 서 있는 동안 지나가는 글을 지우는 띠 (#8126). 줄에 닿기 전 `reach`에서 옅어지고 그 아래는 바탕색이다.
 *
 * 목록의 `bottomOverlay`에 「작성 중」 줄보다 먼저 선다: 도크에서 그리면 그 줄을 가린다. `reach`는 목록 꼬리의 높이다 — 맨 아래에 앉은 마지막 글에는 닿지 않는다.
 */
export function RailFade({floor, reach}: {floor: string; reach: number}): React.JSX.Element {
  return (
    <View
      pointerEvents="none"
      style={[layout.band, {height: reach + UNDER_DOCK, experimental_backgroundImage: `linear-gradient(180deg, ${floor}00 0px, ${floor} ${reach}px)`}]}
      testID="rail-fade"
    />
  );
}

const layout = StyleSheet.create({band: {position: 'absolute', left: 0, right: 0, bottom: -UNDER_DOCK}});
