import React, {useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject} from 'react';
import {Animated, Modal, Platform, Pressable, StyleSheet} from 'react-native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import {blurSupported, glassMaterial, useReduceTransparency} from '../../design/glass';
import {HANDOFF_WATCHDOG_MS} from '../../design/PageSheet';
import {useStyles, useTheme} from '../../design/theme';
import type {Palette} from '../../design/tokens';
import {useDismissOnEntry} from '../../lib/useDismissOnEntry';

// =============================================================================
// 누른 것 곁에 서는 층의 공용 바탕 (#8126) — 꾹 누르기 · 더 보기 메뉴(`PressMenu`)와 얼굴 카드(`MemberFaceCard`)가 같은 흐린 바탕 · 같은 닫는 약속을 쓴다.
//
// - **흐린 바탕은 투명도로 나타나지 않는다.** 흐림을 품은 층의 조상에 알파를 걸면 iOS 가 흐림을 빼 버린다(`design/glass.tsx`). 세기만 0 에서
//   올린다. 투명도 줄이기가 켜져 있거나 흐림 모듈이 없으면 테마의 가림막 색 한 겹이다.
// - **닫는 길**은 시트(`PageSheet`)와 같은 약속이다: `onClose` 먼저, 행동 나중, 행동은 한 번. 다른 Modal 을 띄우는 행동은 iOS 가 이 Modal 을
//   다 내렸다고 알린 뒤에 부른다(#5417).
// =============================================================================

export interface PressMenuControl {
  close: () => void;
  /** 닫고 나서 한 번 부른다. */
  closeThen: (action: () => void) => void;
  /** 이 Modal 이 다 내려간 뒤에 부른다. `stay` 면 `onClose` 를 부르지 않는다(같은 주인이 다음 화면을 잇는다). */
  handoff: (action: () => void, stay?: boolean) => void;
}

type Lower = (run: () => void) => void;

const HAS_DISMISS_SIGNAL = Platform.select({ios: true, default: false});

export function PressModal({testID, locked = false, onClose, children}: {
  testID?: string;
  locked?: boolean;
  onClose: () => void;
  children: (lower: Lower) => React.ReactNode;
}): React.JSX.Element {
  const [shown, setShown] = useState(true);
  const after = useRef<(() => void) | null>(null);
  const handed = useRef(false);
  const watchdog = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finish = useCallback(() => {
    if (watchdog.current !== null) clearTimeout(watchdog.current);
    watchdog.current = null;
    const run = after.current;
    after.current = null;
    run?.();
  }, []);
  const lower = useCallback((run: () => void) => {
    after.current = run;
    handed.current = true;
    if (!HAS_DISMISS_SIGNAL) return finish();
    watchdog.current = setTimeout(finish, HANDOFF_WATCHDOG_MS);
    setShown(false);
  }, [finish]);
  // 알림이 새 입구로 들어오면 목적지를 가리지 않게 바로 걷는다(#4667).
  useDismissOnEntry(onClose);
  // 기다리는 도중 주인이 걷으면 신호는 오지 않는다. 뒷일은 그때 한 번 부른다.
  useEffect(() => finish, [finish]);
  return (
    <Modal
      visible={shown}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={locked ? undefined : onClose}
      onDismiss={() => {
        if (after.current !== null) finish();
        else if (!handed.current) onClose();
      }}
      testID={testID}>
      <SafeAreaProvider>{children(lower)}</SafeAreaProvider>
    </Modal>
  );
}

/** 닫는 길 셋. `play` 는 닫히는 움직임이고 끝나면 `done` 을 부른다(동작 줄이기면 바로). */
export function usePressControl({play, onClose, lower}: {
  play: (done: () => void) => void;
  onClose: () => void;
  lower: Lower;
}): {control: PressMenuControl; leaving: MutableRefObject<boolean>} {
  const leaving = useRef(false);
  const running = useRef<(() => void) | null>(null);
  // 닫는 도중 주인이 걷어도 행동은 한 번 불린다.
  useEffect(() => () => {
    const last = running.current;
    running.current = null;
    last?.();
  }, []);
  const latest = useRef({play, onClose, lower});
  latest.current = {play, onClose, lower};
  const control = useMemo<PressMenuControl>(() => {
    const leave = (run: () => void) => {
      if (leaving.current) return;
      leaving.current = true;
      running.current = run;
      latest.current.play(() => {
        const last = running.current;
        running.current = null;
        last?.();
      });
    };
    return {
      close: () => leave(() => latest.current.onClose()),
      closeThen: action => leave(() => {
        latest.current.onClose();
        action();
      }),
      handoff: (action, stay = false) => leave(() => latest.current.lower(() => {
        if (!stay) latest.current.onClose();
        action();
      })),
    };
  }, []);
  return {control, leaving};
}

/** 바탕의 흐림 세기(1~100). */
const BACKDROP_BLUR = 28;

/** 흐린 바탕과 그 위의 닫는 자리. */
export function PressBackdrop({amount, label, locked = false, onPress, testID}: {
  amount: Animated.Value;
  label: string;
  locked?: boolean;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  return (
    <>
      <Blur amount={amount} />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={locked ? {disabled: true} : undefined}
        // 화면을 읽어 주는 기능의 두 번 톡은 이 자리의 가운데를 누른 것이 되는데, 거기에는 말풍선이나 입력칸이 서 있다. 닫기를 바로 받는다.
        onAccessibilityTap={onPress}
        onPress={onPress}
        style={StyleSheet.absoluteFill}
        testID={testID}
      />
    </>
  );
}

function Blur({amount}: {amount: Animated.Value}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {scheme} = useTheme();
  const material = glassMaterial(useReduceTransparency(), blurSupported());
  const Native = useMemo(() => {
    if (material !== 'blur') return null;
    const {BlurView} = require('expo-blur') as typeof import('expo-blur');
    return Animated.createAnimatedComponent(BlurView);
  }, [material]);
  if (Native === null) {
    return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.scrim, {opacity: amount}]} testID="press-backdrop-scrim" />;
  }
  return (
    <Native
      pointerEvents="none"
      intensity={amount.interpolate({inputRange: [0, 1], outputRange: [0, BACKDROP_BLUR]})}
      tint={scheme === 'light' ? 'light' : 'dark'}
      style={StyleSheet.absoluteFill}
      testID="press-backdrop-blur"
    />
  );
}

/** 누른 것에서 자라는 상자. `originX` · `originY` 는 상자 안에서 자라기 시작하는 자리(0~1, 밖이어도 된다). */
export function growFrom(open: Animated.Value, from: number, width: number, height: number, originX: number, originY: number) {
  return {
    opacity: open.interpolate({inputRange: [0, 0.4, 1], outputRange: [0, 1, 1]}),
    transform: [
      {translateX: open.interpolate({inputRange: [0, 1], outputRange: [(1 - from) * (originX - 0.5) * width, 0]})},
      {translateY: open.interpolate({inputRange: [0, 1], outputRange: [(1 - from) * (originY - 0.5) * height, 0]})},
      {scale: open.interpolate({inputRange: [0, 1], outputRange: [from, 1]})},
    ],
  };
}

const buildStyles = (color: Palette) => StyleSheet.create({scrim: {backgroundColor: color.scrim}});
