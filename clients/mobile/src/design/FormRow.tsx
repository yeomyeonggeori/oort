import React, {forwardRef, useImperativeHandle, useRef} from 'react';
import {Image, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View, type ImageSourcePropType, type TextInputProps} from 'react-native';

import {STACK_PILL_SCALE} from './atoms';
import {SecretInput} from './SecretInput';
import {useKeyboardAppearance, usePalette, useStyles} from './theme';
import {DISABLED_OPACITY, ds2Radius, font, line, SHEET, space, TOUCH_TARGET, WORKSPACE_PANE, type Palette} from './tokens';

// 흰 묶음(`GroupCard`) 안에서 값을 적는 줄들 (#4289, 확정 시안 phone-home-3 의 `hm-blank` · `hm-paste`). 칸마다 상자를 두르지 않는다: 묶음이 상자다.

type FormRowProps = Omit<TextInputProps, 'style' | 'accessibilityLabel' | 'keyboardAppearance'> & {label: string; secret?: boolean};

/** 왼쪽에 이름, 오른쪽에 값. 줄의 어디를 눌러도 적기 시작한다. 큰 글자에서는 값이 이름 아래로 내려온다. */
export const FormRow = forwardRef<{focus: () => void}, FormRowProps>(function FormRowField({label, secret = false, testID, ...input}, ref) {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const stacked = useWindowDimensions().fontScale >= STACK_PILL_SCALE;
  const keyboardAppearance = useKeyboardAppearance();
  const field = useRef<TextInput>(null);
  useImperativeHandle(ref, () => ({focus: () => field.current?.focus()}), []);
  const props = {
    ...input,
    ref: field,
    accessibilityLabel: label,
    placeholderTextColor: palette.textMuted,
    autoCapitalize: input.autoCapitalize ?? ('none' as const),
    autoCorrect: false,
    style: [styles.value, stacked && styles.valueStacked],
    testID,
  };
  return (
    <Pressable accessible={false} onPress={() => field.current?.focus()} style={[styles.row, stacked && styles.rowStacked]}>
      <Text accessibilityElementsHidden style={styles.label}>{label}</Text>
      {secret ? <SecretInput {...props} revealable={false} /> : <TextInput {...props} keyboardAppearance={keyboardAppearance} />}
    </Pressable>
  );
});

/** 값이 정해져 있어 고치지 않는 줄. */
export function FormRowTold({label, value, testID}: {label: string; value: string; testID: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const stacked = useWindowDimensions().fontScale >= STACK_PILL_SCALE;
  return (
    <View accessible accessibilityLabel={`${label}, ${value}`} style={[styles.row, stacked && styles.rowStacked]} testID={testID}>
      <Text style={styles.label}>{label}</Text>
      <Text style={[styles.value, styles.told, stacked && styles.valueStacked]}>{value}</Text>
    </View>
  );
}

/** 이름이 위에 있고 값이 그 아래 한 줄을 다 쓰는 칸(링크처럼 긴 값). 이름은 부르는 쪽이 그린다. */
export function FormLine(input: Omit<TextInputProps, 'style' | 'keyboardAppearance'> & {accessibilityLabel: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const keyboardAppearance = useKeyboardAppearance();
  return <TextInput autoCapitalize="none" autoCorrect={false} {...input} keyboardAppearance={keyboardAppearance} style={styles.line} />;
}

/** 이름이 위에 있고 제 상자를 갖는 칸. 흰 묶음 없이 페이지 바닥에 홀로 선다(확정 시안 3 A 「표시 이름」). */
export function FormBox({label, locked = false, invalid = false, ...input}: Omit<TextInputProps, 'style' | 'accessibilityLabel' | 'editable' | 'keyboardAppearance'> & {
  label: string;
  /** 저장하는 중. 잠긴 행과 같은 흐림이고 자판이 오르지 않는다. */
  locked?: boolean;
  invalid?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const keyboardAppearance = useKeyboardAppearance();
  return (
    <View style={styles.boxed}>
      <Text accessibilityElementsHidden style={styles.boxLabel}>{label}</Text>
      <TextInput
        autoCapitalize="none"
        autoCorrect={false}
        {...input}
        accessibilityLabel={label}
        accessibilityState={{disabled: locked}}
        editable={!locked}
        keyboardAppearance={keyboardAppearance}
        style={[styles.box, invalid && styles.boxInvalid, locked && styles.boxLocked]}
      />
    </View>
  );
}

/** `FormBox` 사이에 서는, 여기서 고치지 않는 값. 상자가 없어 누를 수 있어 보이지 않는다. */
export function FormBoxTold({label, value, testID}: {label: string; value: string; testID: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View accessible accessibilityLabel={`${label}, ${value}`} style={styles.boxed} testID={testID}>
      <Text style={styles.boxLabel}>{label}</Text>
      <Text lineBreakStrategyIOS="hangul-word" style={styles.boxTold}>{value}</Text>
    </View>
  );
}

/** 넣은 값을 지우는 ✕. 줄의 오른쪽 여백까지 눌린다. */
export function FormClear({icon, size, label, disabled, onPress, testID}: {
  icon: ImageSourcePropType;
  size: number;
  label: string;
  disabled: boolean;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} style={styles.clear} testID={testID}>
      <Image source={icon} style={[styles.clearIcon, {width: size, height: size}]} />
    </Pressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      minHeight: WORKSPACE_PANE.field,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.md,
      paddingHorizontal: SHEET.cardInset,
    },
    rowStacked: {flexDirection: 'column', alignItems: 'stretch', gap: 0, paddingVertical: space.sm},
    label: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.textMuted},
    // 줄 높이를 정하지 않는다: 한 줄 입력에 `lineHeight` 를 주면 iOS 가 글자를 칸의 아래로 민다.
    value: {flex: 1, minWidth: 0, paddingVertical: space.md, textAlign: 'right', fontSize: font.body, color: color.text},
    valueStacked: {flex: 0, textAlign: 'left', paddingVertical: space.xs},
    told: {color: color.textMuted},
    line: {flex: 1, minWidth: 0, minHeight: TOUCH_TARGET, fontSize: font.body, color: color.text},
    boxed: {gap: space.xs},
    boxLabel: {fontSize: font.label, lineHeight: line.label, fontWeight: '500', color: color.textMuted},
    // 입력 그릇의 선은 `textFaint`(3:1, ADR-0189 D6)이고 못 쓰는 값이면 `dangerText` 다.
    box: {minHeight: TOUCH_TARGET, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: ds2Radius.row, borderWidth: 1, borderColor: color.textFaint, backgroundColor: color.surface, fontSize: font.body, color: color.text},
    boxInvalid: {borderColor: color.dangerText},
    boxTold: {fontSize: font.body, lineHeight: line.body, color: color.text},
    boxLocked: {opacity: DISABLED_OPACITY},
    clear: {width: TOUCH_TARGET, height: TOUCH_TARGET, marginRight: -space.md, alignItems: 'center', justifyContent: 'center'},
    clearIcon: {tintColor: color.icon},
  });

/** 글을 고치는 여러 줄 입력칸. */
export function EditorInput(input: Omit<TextInputProps, 'keyboardAppearance'>) {
  const palette = usePalette();
  const keyboardAppearance = useKeyboardAppearance();
  return (
    <TextInput {...input} multiline autoFocus lineBreakStrategyIOS="hangul-word" submitBehavior="newline"
      textAlignVertical="top" placeholderTextColor={palette.textFaint} keyboardAppearance={keyboardAppearance} />
  );
}
