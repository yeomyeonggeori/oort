import React, {useLayoutEffect, useState} from 'react';
import {Animated, PixelRatio, StyleSheet, Text, View, type StyleProp, type TextStyle, type ViewStyle} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {
  REACTION_ARRIVE_MS,
  REACTION_COUNT_MS,
  REACTION_EMOJI_BUMP,
  REACTION_EMOJI_BUMP_MS,
  REACTION_LEAVE_MS,
  REACTION_POP_FADE_MS,
  REACTION_POP_FROM,
  REACTION_SETTLE_SCALE,
  REACTION_SHAPE_EASING,
  REACTION_SPRING,
  REACTION_SPRING_REST,
} from '../../design/motion';
import type {ReactionChipPlay} from './reactionChipMotion';

// =============================================================================
// 반응 칩의 움직이는 부품 (#8030). 값은 전부 `design/motion.ts` 의 이름에서 온다(웹 `motion.css` 와 같은 값).
//
// 크기 · 자리 · 불투명도의 변형뿐이라 줄 높이와 이웃 칩의 자리는 움직이지 않고, 전부 네이티브 드라이버로 돈다. 움직이지 않는
// 칩은 지금까지와 같은 평범한 `View` · `Text` 다: `Animated.Value` 는 움직일 때만 만들고, 끝난 글자는 평범한 글자로 돌아간다.
// =============================================================================

/** 끝난 뒤 새로 붙은 칩(접었다 편 줄)은 지난 움직임을 다시 틀지 않는다. */
function useFresh(play: ReactionChipPlay | undefined): boolean {
  const [fresh] = useState(() => play !== undefined && Date.now() <= play.untilMs);
  return fresh;
}

/**
 * 칩의 자리. 새 칩이면 튀어 나오거나(R-1) 조용히 뜬다(R-4). 움직이는 상자인지는 붙는 순간에 한 번 정하고 떼어질 때까지 바꾸지
 * 않는다 — 움직임이 끝났다고 상자를 갈면 그때 누르고 있던 손을 놓친다. `bare` 는 자리 상자가 없는 줄 보기의 칩이다.
 */
export function ReactionChipSlot({
  play,
  bare = false,
  style,
  originY,
  testID,
  children,
}: {
  play: ReactionChipPlay | undefined;
  bare?: boolean;
  style?: StyleProp<ViewStyle>;
  /** 커지는 중심의 높이(pt). 누르는 자리의 위아래 여백이 다른 줄에서 칩의 가운데를 가리킨다. */
  originY?: number;
  testID?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const fresh = useFresh(play);
  const [enter] = useState(() => (fresh ? play : undefined));
  if (enter?.enter !== undefined) {
    return (
      <Entering kind={enter.enter} delayMs={enter.delayMs} style={style} originY={originY} testID={testID}>
        {children}
      </Entering>
    );
  }
  if (bare) return <>{children}</>;
  return (
    <View style={style} testID={testID}>
      {children}
    </View>
  );
}

function Entering({
  kind,
  delayMs,
  style,
  originY,
  testID,
  children,
}: {
  kind: 'pop' | 'arrive';
  delayMs: number;
  style?: StyleProp<ViewStyle>;
  originY?: number;
  testID?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const [{progress, opacity}] = useState(() => ({progress: new Animated.Value(0), opacity: new Animated.Value(0)}));
  useLayoutEffect(() => {
    const pop = kind === 'pop';
    const run = Animated.parallel([
      pop
        ? Animated.spring(progress, {
            ...REACTION_SPRING,
            ...REACTION_SPRING_REST,
            toValue: 1,
            delay: delayMs,
            useNativeDriver: true,
          })
        : Animated.timing(progress, {
            toValue: 1,
            duration: REACTION_ARRIVE_MS,
            delay: delayMs,
            easing: REACTION_SHAPE_EASING,
            useNativeDriver: true,
          }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: pop ? REACTION_POP_FADE_MS : REACTION_ARRIVE_MS,
        delay: delayMs,
        easing: REACTION_SHAPE_EASING,
        useNativeDriver: true,
      }),
    ]);
    run.start();
    return () => run.stop();
  }, [kind, delayMs, progress, opacity]);
  const scale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [kind === 'pop' ? REACTION_POP_FROM : REACTION_SETTLE_SCALE, 1],
  });
  return (
    <Animated.View style={[style, origin(originY), {opacity, transform: [{scale}]}]} testID={testID}>
      {children}
    </Animated.View>
  );
}

function origin(originY: number | undefined): ViewStyle | undefined {
  return originY === undefined ? undefined : {transformOrigin: ['50%', originY, 0]};
}

/** 사라지는 칩(R-3): 제자리에서 줄어들며 옅어진다. 누를 수도 읽을 수도 없다. 자리를 걷는 것은 줄의 일이다. */
export function ReactionChipLeaving({
  style,
  originY,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  originY?: number;
  children: React.ReactNode;
}): React.JSX.Element {
  const [left] = useState(() => new Animated.Value(1));
  useLayoutEffect(() => {
    const run = Animated.timing(left, {
      toValue: 0,
      duration: REACTION_LEAVE_MS,
      easing: REACTION_SHAPE_EASING,
      useNativeDriver: true,
    });
    run.start();
    return () => run.stop();
  }, [left]);
  const scale = left.interpolate({inputRange: [0, 1], outputRange: [REACTION_SETTLE_SCALE, 1]});
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[style, origin(originY), {opacity: left, transform: [{scale}]}]}
      testID="reaction-chip-leaving">
      {children}
    </Animated.View>
  );
}

/** 이모지 튐(R-2). 끝나면 평범한 글자로 돌아간다. 새 움직임마다 `key` 로 새로 붙인다. */
export function ReactionEmojiBump({
  play,
  style,
  capped = false,
  children,
}: {
  play: ReactionChipPlay;
  style?: StyleProp<TextStyle>;
  /** 알약의 글자인가. 알약은 면과 함께 배율 끝에서 멈춘다 — 멈춘 칩의 글자와 같아야 끝날 때 크기가 바뀌지 않는다. */
  capped?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const fresh = useFresh(play);
  const [done, setDone] = useState(!fresh);
  const [progress] = useState(() => (fresh ? new Animated.Value(0) : null));
  useLayoutEffect(() => {
    if (progress === null) return undefined;
    const run = Animated.timing(progress, {
      toValue: 1,
      duration: REACTION_EMOJI_BUMP_MS,
      easing: REACTION_SHAPE_EASING,
      useNativeDriver: true,
    });
    run.start(({finished}) => {
      if (finished) setDone(true);
    });
    return () => run.stop();
  }, [progress]);
  if (done || progress === null) return <Text style={style} maxFontSizeMultiplier={capped ? BAR_CONTROL_MAX_SCALE : undefined}>{children}</Text>;
  const scale = progress.interpolate({
    inputRange: [...REACTION_EMOJI_BUMP.inputRange],
    outputRange: [...REACTION_EMOJI_BUMP.outputRange],
  });
  return (
    <Animated.Text style={[style, {transform: [{scale}]}]} maxFontSizeMultiplier={capped ? BAR_CONTROL_MAX_SCALE : undefined} testID="reaction-emoji-bump">
      {children}
    </Animated.Text>
  );
}

/** 글자 한 줄의 높이 어림. 숫자가 넘어가는 거리에만 쓰고 자리에는 쓰지 않는다. */
const LINE_RATIO = 1.2;

/**
 * 숫자 한 칸(R-2 · R-3 · R-4): 새 숫자가 자리를 잡고 앞 숫자는 자리 없이 겹쳐 나간다. 칸의 크기는 처음부터 새 숫자의 크기다.
 * 끝나면 평범한 글자로 돌아간다. 새 움직임마다 `key` 로 새로 붙인다.
 */
export function ReactionCountRoll({
  play,
  from,
  dir,
  count,
  style,
  capped = false,
}: {
  play: ReactionChipPlay;
  from: number;
  dir: 'up' | 'down';
  count: number;
  style?: StyleProp<TextStyle>;
  /** `ReactionEmojiBump` 의 것과 같다. */
  capped?: boolean;
}): React.JSX.Element {
  const fresh = useFresh(play);
  const [done, setDone] = useState(!fresh);
  const [progress] = useState(() => (fresh ? new Animated.Value(0) : null));
  useLayoutEffect(() => {
    if (progress === null) return undefined;
    const run = Animated.timing(progress, {
      toValue: 1,
      duration: REACTION_COUNT_MS,
      easing: REACTION_SHAPE_EASING,
      useNativeDriver: true,
    });
    run.start(({finished}) => {
      if (finished) setDone(true);
    });
    return () => run.stop();
  }, [progress]);
  if (done || progress === null) return <Text style={style} maxFontSizeMultiplier={capped ? BAR_CONTROL_MAX_SCALE : undefined}>{count}</Text>;
  const size = StyleSheet.flatten(style)?.fontSize ?? 0;
  const travel = Math.ceil(size * LINE_RATIO * Math.min(PixelRatio.getFontScale(), capped ? BAR_CONTROL_MAX_SCALE : Infinity)) * (dir === 'up' ? 1 : -1);
  const coming = progress.interpolate({inputRange: [0, 1], outputRange: [travel, 0]});
  const going = progress.interpolate({inputRange: [0, 1], outputRange: [0, -travel]});
  const fading = progress.interpolate({inputRange: [0, 1], outputRange: [1, 0]});
  return (
    <View style={layout.roll} testID="reaction-count-roll">
      <Animated.Text maxFontSizeMultiplier={capped ? BAR_CONTROL_MAX_SCALE : undefined} style={[style, {opacity: progress, transform: [{translateY: coming}]}]}>{count}</Animated.Text>
      <Animated.Text
        numberOfLines={1}
        maxFontSizeMultiplier={capped ? BAR_CONTROL_MAX_SCALE : undefined}
        style={[style, layout.rollOut, {opacity: fading, transform: [{translateY: going}]}]}>
        {from}
      </Animated.Text>
    </View>
  );
}

const layout = StyleSheet.create({
  roll: {overflow: 'hidden'},
  // 자릿수가 줄 때(10 → 9) 앞 숫자가 새 칸의 폭에 갇혀 말줄임되지 않게 넉넉히 둔다. 칸 밖은 잘린다.
  rollOut: {position: 'absolute', top: 0, left: 0, minWidth: 64},
});
