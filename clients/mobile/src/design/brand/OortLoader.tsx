import React, {useEffect, useMemo, useRef} from 'react';
import {
  Animated,
  Easing,
  StyleSheet,
  type ImageSourcePropType,
  type ViewStyle,
} from 'react-native';
import {useAppForeground} from '../../features/readState/useViewingBeat';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {PULL_LOADER_SIZE, PULL_SEEN} from '../pullRefresh';
import {usePalette} from '../theme';
import type {Clock} from './clock';
import {
  LOADER_PERIOD_MS,
  OPTICAL,
  opticalFor,
  PHASE,
  TRAILS,
  TRAIL_MIN_SIZE,
  scrubTablesFor,
  tablesFor,
  type Knot,
} from './oortLoaderTimeline';

// =============================================================================
// 오르트 작은 혜성 로더 (#3961 · #8126). 당겨서 새로 받기(위 · 아래)가 쓰는 크기 34의
// 로더다: 고리 하나와 도는 점 셋.
//
// 링(사람·팀)은 가만히 있고, 위성(에이전트)이 홈에서 나와 한 바퀴 돌고 다시 꽂힌다.
// 당기는 만큼 점이 돌고(`progress`), 문턱을 넘어 시작하면 계속 돌며(`spinning`),
// 끝나면 사라진다. 앱이 뒤에 있는 동안은 루프를 멈추고, 동작 줄이기에서는 회전 대신
// 정지한 마크의 투명도만 채우고 숨 쉰다.
//
// 항상 장식이다(접근성 트리에서 숨김). 로더가 서는 자리의 띠(`pullBusyProps`)가 이름을 진다.
// =============================================================================

const RING: Record<'small' | 'display', ImageSourcePropType> = {
  small: require('./oort-loader-ring-small.png') as ImageSourcePropType,
  display: require('./oort-loader-ring-display.png') as ImageSourcePropType,
};

interface OortLoaderProps {
  /** 정사각 무대의 한 변(pt). 32 이하는 small 마크, 그보다 크면 display 마크(34 부터 점 셋). */
  size?: number;
  /** 진행 중이 아니다: 위성을 홈에 꽂은 정지 마크. */
  still?: boolean;
  /**
   * 당긴 거리(0~1). 주면 `spinning` 이 켜지기 전까지 돌지 않고 거리에 따라 위성이 궤도를 돈다.
   * 0 이면 홈에 꽂혀 있고 1 이면 한 바퀴 돌아 시작 자세에 선다.
   */
  progress?: Clock;
  /** `progress` 와 함께: 새로고침이 시작됐다. 당긴 자세에서 이어 돈다. 기본 false. */
  spinning?: boolean;
  /** 링 색. 기본은 본문 잉크. 위성은 항상 신호색이다. */
  color?: string;
  testID?: string;
}

const ranges = (knots: readonly Knot[], scale = 1) => ({
  inputRange: knots.map(k => k[0]),
  outputRange: knots.map(k => k[1] * scale),
});

type LoaderMode = 'still' | 'scrub' | 'fill' | 'breathe' | 'spin';

export function OortLoader(loader: OortLoaderProps): React.JSX.Element {
  const reduceMotion = useReduceMotion();
  const scrubbing = loader.progress !== undefined && !(loader.spinning ?? false);
  const mode: LoaderMode = loader.still
    ? 'still'
    : scrubbing
      ? reduceMotion
        ? 'fill'
        : 'scrub'
      : reduceMotion
        ? 'breathe'
        : 'spin';
  // 모드가 바뀌면 새 `Animated` 노드를 세워 네이티브 드라이버 그래프 연결이 굳지 않게 한다.
  return <LoaderBody key={mode} mode={mode} {...loader} />;
}

function LoaderBody({
  mode,
  size = PULL_LOADER_SIZE,
  progress,
  color,
  testID = 'oort-loader',
}: OortLoaderProps & {mode: LoaderMode}): React.JSX.Element {
  const palette = usePalette();
  const foreground = useAppForeground();
  const optical = opticalFor(size);
  const geometry = OPTICAL[optical];
  const tables = useMemo(() => tablesFor(optical), [optical]);

  /** 시계가 도는 모드: 앱이 앞에 있고 움직임 또는 동작 줄이기 숨인 동안만 돈다. */
  const running = foreground && (mode === 'spin' || mode === 'breathe');
  const full = mode === 'spin';
  const breathing = mode === 'breathe';
  const scrubbing = mode === 'scrub';
  const filling = mode === 'fill';
  /**
   * 당김에서 이어 도는 로더는 위성이 다 나온 14% 에서 시작한다. 동작 줄이기의 숨(투명도)은
   * 당김의 끝(투명도 1)에서 이어야 하므로 처음(0)에서 시작한다.
   */
  const startPhase = full && progress !== undefined ? PHASE.popEnd : 0;

  const clock = useRef(new Animated.Value(0)).current;
  const zero = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!running) return;
    clock.setValue(startPhase);
    const loop = Animated.loop(
      Animated.timing(clock, {
        toValue: startPhase + 1,
        duration: LOADER_PERIOD_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [running, startPhase, clock]);

  const scrubClock = useMemo(
    () =>
      progress
        ? progress.interpolate({
            inputRange: [0, 1],
            outputRange: [0, 1],
            extrapolate: 'clamp',
          })
        : null,
    [progress],
  );

  const poseClock = full ? clock : scrubbing && scrubClock ? scrubClock : zero;
  const opacityClock = breathing ? clock : filling && scrubClock ? scrubClock : zero;

  const dotDiameter = (size * 2 * geometry.satelliteRadius) / geometry.units;
  const withTrails = full && size >= TRAIL_MIN_SIZE;

  const motion = useMemo(() => {
    const scrub = scrubTablesFor(optical);
    const pose = scrubbing ? scrub : tables;
    const radial = ranges(pose.radial, size);
    const angle = ranges(pose.angle);
    const trailAngle = (offset: number) => ({
      inputRange: angle.inputRange,
      outputRange: angle.outputRange.map(v => `${v - offset}deg`),
    });
    return {
      translateX: poseClock.interpolate(radial),
      rotate: poseClock.interpolate({
        inputRange: angle.inputRange,
        outputRange: angle.outputRange.map(v => `${v}deg`),
      }),
      scale: scrubbing ? 1 : poseClock.interpolate(ranges(tables.ring)),
      opacity: opacityClock.interpolate(ranges(filling ? scrub.fill : tables.breathe)),
      trails: TRAILS.map(trail => ({
        rotate: poseClock.interpolate(trailAngle(trail.offset)),
        opacity: poseClock.interpolate(ranges(tables.trail(trail.opacity))),
        diameter: dotDiameter * trail.scale,
      })),
    };
  }, [poseClock, opacityClock, tables, scrubbing, filling, optical, size, dotDiameter]);

  const dot = (
    diameter: number,
    extra: Animated.WithAnimatedValue<ViewStyle>,
    key: string,
  ) => (
    <Animated.View
      key={key}
      testID={`${testID}-${key}`}
      style={[
        dotBase,
        {
          width: diameter,
          height: diameter,
          borderRadius: diameter / 2,
          left: (size - diameter) / 2,
          top: (size - diameter) / 2,
          backgroundColor: palette.accent,
        },
        extra,
      ]}
    />
  );

  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      testID={testID}
      style={{width: size, height: size, opacity: motion.opacity}}>
      {withTrails &&
        motion.trails.map((trail, index) =>
          dot(
            trail.diameter,
            {
              opacity: trail.opacity,
              transform: [{rotate: trail.rotate}, {translateX: motion.translateX}],
            },
            `trail-${index}`,
          ),
        )}
      {dot(
        dotDiameter,
        {transform: [{rotate: motion.rotate}, {translateX: motion.translateX}]},
        'satellite',
      )}
      <Animated.Image
        source={RING[optical]}
        testID={`${testID}-ring`}
        style={[
          StyleSheet.absoluteFill,
          {
            width: size,
            height: size,
            tintColor: color ?? palette.text,
            transform: [{scale: motion.scale}],
          },
        ]}
      />
    </Animated.View>
  );
}

/**
 * 당긴 만큼(`pull` 0~1)의 불투명도. 조금 당긴 것으로는 나타나지 않고(`PULL_SEEN`),
 * 새로고침이 열린 동안(`open = 1`)은 손을 놓아 오프셋이 줄어도 온전히 보인다.
 */
export function pullCometOpacity(
  pull: Clock,
  open: Animated.Value,
): Animated.AnimatedInterpolation<number> {
  const {from, whole} = PULL_SEEN;
  return Animated.add(
    open,
    pull.interpolate({inputRange: [0, from, whole, 1], outputRange: [0, 0, 1, 1], extrapolate: 'clamp'}),
  ).interpolate({inputRange: [0, 1], outputRange: [0, 1], extrapolate: 'clamp'});
}

/** 위성 원의 공통 자리: 무대 안에 떠서 transform 만 움직인다. */
const dotBase: ViewStyle = {position: 'absolute'};
