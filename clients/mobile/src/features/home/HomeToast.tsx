import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {Sentence} from '../../design/atoms';
import {LiftedPressable} from '../../design/LiftedPress';
import {EASE_OUT, TAB_FADE_MS} from '../../design/motion';
import {useStyles} from '../../design/theme';
import {font, homeLook, line, PRESSED_OPACITY, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {haptics} from '../../lib/haptics';
import {useReduceMotionRef} from '../../lib/useReduceMotion';

// 홈이 탭바 바로 위에서 잠깐 말하는 줄 (#8126): 무엇이 됐는지, 되돌릴 수 있으면 「되돌리기」까지. 바탕은 메뉴와 같은 떠 있는 흰 면이다(#4353 확정 시안 2장 A).
// 글 앞의 그림(`mark`)도 이 면 위의 색을 쓴다.

const TOAST_MS = 5_000;

interface Toast {
  id: number;
  text: string;
  undo?: () => void;
  /** 글 앞의 작은 그림. */
  mark?: React.ReactNode;
}
type Say = (text: string, undo?: () => void, mark?: React.ReactNode) => void;

export function useHomeToast(visible: boolean): {toast: Toast | null; say: Say; clear: () => void} {
  const [toast, setToast] = useState<Toast | null>(null);
  const turn = useRef(0);
  const say = useCallback<Say>((text, undo, mark) => {
    turn.current += 1;
    setToast({id: turn.current, text, undo, mark});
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
      {toast.mark === undefined ? null : <View style={styles.mark}>{toast.mark}</View>}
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

/** 탭바가 없는 페이지에서 같은 줄을 화면 아래에 띄운다(「저장했어요」). 부르는 쪽의 층 안에서 절대 자리로 선다. */
export function SavedToast({toast}: {toast: Toast | null}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const {bottom} = useSafeAreaInsets();
  if (toast === null) return null;
  return (
    <View pointerEvents="box-none" style={[styles.seat, {bottom: Math.max(bottom, space.lg)}]}>
      <ToastBar key={toast.id} toast={toast} label="" />
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    seat: {position: 'absolute', left: 0, right: 0, alignItems: 'center'},
    toast: {maxWidth: '92%', flexDirection: 'row', alignItems: 'center', minHeight: TOUCH_TARGET, paddingHorizontal: space.lg, borderRadius: radius.sheet, borderWidth: StyleSheet.hairlineWidth, borderColor: color.border, backgroundColor: homeLook(color).lift, boxShadow: color.elevationFloat},
    mark: {marginRight: space.sm},
    toastWord: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    undo: {minHeight: TOUCH_TARGET, justifyContent: 'center', paddingLeft: space.lg},
    undoWord: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.textMuted},
    pressed: {opacity: PRESSED_OPACITY},
  });
