import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, StyleSheet, Text, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {LiftedPressable} from '../../design/LiftedPress';
import {EASE_OUT, TAB_FADE_MS} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {font, line, PRESSED_OPACITY, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {haptics} from '../../lib/haptics';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {useHomeDock} from '../../shell/HomeDock';

// 홈이 탭바 바로 위에서 잠깐 말하는 줄 (#8126): 무엇이 됐는지, 되돌릴 수 있으면 「되돌리기」까지.

const TOAST_MS = 5_000;

interface Toast {
  id: number;
  text: string;
  undo?: () => void;
}
type Say = (text: string, undo?: () => void) => void;

export function useHomeToast(visible: boolean): {toast: Toast | null; say: Say; clear: () => void} {
  const [toast, setToast] = useState<Toast | null>(null);
  const turn = useRef(0);
  const say = useCallback<Say>((text, undo) => {
    turn.current += 1;
    setToast({id: turn.current, text, undo});
    AccessibilityInfo.announceForAccessibility(text);
  }, []);
  const clear = useCallback(() => setToast(null), []);
  useEffect(() => {
    if (toast === null) return undefined;
    const timer = setTimeout(clear, TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast, clear]);
  useEffect(() => {
    if (!visible) clear();
  }, [visible, clear]);
  return {toast, say, clear};
}

/** 채널 · DM 묶음의 홈이 쓰는 자리: 말할 것이 있을 때만 선다. */
export function HomeReceipt({sayRef, visible}: {sayRef: React.MutableRefObject<Say | null>; visible: boolean}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {toast, say} = useHomeToast(visible);
  sayRef.current = say;
  const dock = useHomeDock(toast === null ? null : <View pointerEvents="box-none" style={styles.dock}><ToastBar key={toast.id} toast={toast} label="" /></View>);
  return <>{dock}</>;
}

export function ToastBar({toast, label}: {toast: Toast; label: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const reduceMotion = useReduceMotionRef();
  const show = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduceMotion.current) show.setValue(1);
    else Animated.timing(show, {toValue: 1, duration: TAB_FADE_MS, easing: EASE_OUT, useNativeDriver: true}).start();
  }, [show, reduceMotion]);
  return (
    <Animated.View style={[styles.toast, {opacity: show, transform: [{translateY: show.interpolate({inputRange: [0, 1], outputRange: [space.md, 0]})}]}]} testID="home-toast">
      <Sentence style={styles.toastWord}>{toast.text}</Sentence>
      {toast.undo === undefined ? null : (
        <LiftedPressable
          accessibilityRole="button"
          onPress={() => {
            haptics.light();
            toast.undo?.();
          }}
          style={({pressed}) => [styles.undo, pressed && styles.pressed]}
          testID="home-toast-undo">
          <Text style={styles.undoWord}>{label}</Text>
        </LiftedPressable>
      )}
    </Animated.View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    dock: {alignItems: 'center', paddingBottom: space.xs},
    toast: {maxWidth: '92%', flexDirection: 'row', alignItems: 'center', minHeight: TOUCH_TARGET, paddingHorizontal: space.lg, borderRadius: radius.sheet, backgroundColor: color.primary, boxShadow: color.elevationFloat},
    toastWord: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.onPrimary},
    undo: {minHeight: TOUCH_TARGET, justifyContent: 'center', paddingLeft: space.lg},
    undoWord: {fontSize: font.label, lineHeight: line.label, fontWeight: '700', color: color.onPrimary, textDecorationLine: 'underline'},
    pressed: {opacity: PRESSED_OPACITY},
  });
