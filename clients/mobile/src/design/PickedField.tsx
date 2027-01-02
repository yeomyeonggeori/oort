import React from 'react';
import {Image, Pressable, StyleSheet, Text, TextInput, type ImageSourcePropType, type TextInputProps} from 'react-native';

import {CONV_ICON_SIZE, SHELL_ICONS} from './icons';
import {useKeyboardAppearance, useStyles} from './theme';
import {BUTTON, font, PRESSED_OPACITY, radius, space, TOUCH_TARGET, type Palette} from './tokens';

// 고른 것이 칩으로 쌓이고 그 끝에서 이어 찾는 칸(ADR-0221, 새 대화의 받는 사람). 상자와 줄바꿈은 부르는 쪽이 그린다.

/** 고른 하나. 어디를 눌러도 빠진다. */
export function PickedChip({face, name, wrap, agent = false, label, disabled, onPress, testID}: {
  wrap?: boolean;
  face: React.ReactNode;
  name: string;
  agent?: boolean;
  label: string;
  disabled: boolean;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress}
      style={({pressed}) => [styles.chip, wrap && styles.wrapped, pressed && styles.pressed]} testID={testID}>
      {face}
      <Text numberOfLines={wrap ? undefined : 1} style={[styles.name, agent && styles.agent]}>{name}</Text>
      <Image source={SHELL_ICONS.x} style={styles.x} />
    </Pressable>
  );
}

/** 칩 뒤에서 이어 찾는 글 칸. 자리가 모자라면 다음 줄로 내려간다. */
export function PickedInput(input: Omit<TextInputProps, 'style' | 'keyboardAppearance'> & {accessibilityLabel: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const keyboardAppearance = useKeyboardAppearance();
  return <TextInput autoCapitalize="none" autoCorrect={false} {...input} keyboardAppearance={keyboardAppearance} style={styles.input} />;
}

/** 글 옆에 서는 그림 하나짜리 조용한 단추. */
export function QuietIconButton({icon, size, filled, label, onPress, testID}: {
  filled?: boolean;
  icon: ImageSourcePropType;
  size: number;
  label: string;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={({pressed}) => [styles.quiet, filled && styles.filled, pressed && styles.pressed]} testID={testID}>
      <Image source={icon} style={[styles.quietIcon, filled && styles.onFill, {width: size, height: size}]} />
    </Pressable>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  chip: {maxWidth: '100%', minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingHorizontal: space.sm, backgroundColor: color.surfaceMuted, borderRadius: radius.pill},
  name: {flexShrink: 1, color: color.text, fontSize: font.label, fontWeight: '600'},
  agent: {color: color.agent},
  x: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.textMuted},
  input: {flexGrow: 1, flexShrink: 1, minWidth: TOUCH_TARGET, minHeight: TOUCH_TARGET, fontSize: font.body, color: color.text},
  quiet: {width: TOUCH_TARGET, height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
  wrapped: {backgroundColor: color.surface, paddingVertical: space.xs, paddingLeft: space.md},
  filled: {width: BUTTON.smallHeight, height: BUTTON.smallHeight, borderRadius: radius.pill, backgroundColor: color.primary},
  onFill: {tintColor: color.onPrimary},
  quietIcon: {tintColor: color.textMuted},
  pressed: {opacity: PRESSED_OPACITY},
});
