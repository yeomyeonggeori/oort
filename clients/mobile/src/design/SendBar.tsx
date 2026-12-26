import React, {forwardRef} from 'react';
import {Image, Pressable, StyleSheet, TextInput, View, type TextInputProps} from 'react-native';

import {CONV_ICONS, CONV_ICON_SIZE} from './icons';
import {useKeyboardAppearance, usePalette, useStyles} from './theme';
import {ASK_LAYER, DISABLED_OPACITY, font, PRESSED_OPACITY, radius, slopTo, space, TOUCH_TARGET, type Palette} from './tokens';

// =============================================================================
// 한 줄 보내기 막대 (#8125 · #8126): 한 줄 입력과 끝에 잉크 원의 ↑. 대화 입력창과 같은 알약(반경 27 · 원 36)이고 첨부 · 멘션 · 여러 줄이
// 필요 없는 자리가 쓴다. 자판의 보내기도 같은 `onSubmit` 을 부른다.
// =============================================================================

/** 보내기 원(대화 입력창 `CONV.composerCircle` 과 같은 값). 누르는 자리는 44 다. */
const SEND_SIZE = 36;

export const SendBar = forwardRef<
  TextInput,
  {
    value: string;
    onChangeText: (text: string) => void;
    onSubmit: (text: string) => void;
    placeholder: string;
    accessibilityLabel: string;
    sendLabel: string;
    /** 보낼 상대가 없으면 통째로 잠긴다. 쓰던 글은 흐려진 채 남는다. */
    locked?: boolean;
    /** 지금은 보내지 못한다. 쓰는 것은 그대로 되고 보내기만 꺼진다. */
    waiting?: boolean;
    /** 흐린 바탕 위에 떠 있다(「시키기」 층, #8126): 그림자를 진다. */
    raised?: boolean;
    autoFocus?: TextInputProps['autoFocus'];
    testID: string;
  }
>(function SendBarView(
  {
    value,
    onChangeText,
    onSubmit,
    placeholder,
    accessibilityLabel,
    sendLabel,
    locked = false,
    waiting = false,
    raised = false,
    autoFocus,
    testID,
  },
  ref,
) {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const keyboardAppearance = useKeyboardAppearance();
  const canSend = !locked && !waiting && value.trim() !== '';
  return (
    <View style={[styles.pill, raised && styles.raised]}>
      <TextInput
        ref={ref}
        autoFocus={autoFocus}
        editable={!locked}
        accessibilityState={{disabled: locked}}
        value={value}
        onChangeText={onChangeText}
        onSubmitEditing={event => onSubmit(event.nativeEvent.text)}
        submitBehavior="submit"
        returnKeyType="send"
        enablesReturnKeyAutomatically
        accessibilityLabel={accessibilityLabel}
        placeholder={placeholder}
        placeholderTextColor={palette.textMuted}
        keyboardAppearance={keyboardAppearance}
        style={[styles.input, locked && styles.off]}
        testID={`${testID}-input`}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={sendLabel}
        accessibilityState={{disabled: !canSend}}
        disabled={!canSend}
        hitSlop={slopTo(SEND_SIZE)}
        onPress={() => onSubmit(value)}
        style={({pressed}) => [styles.send, !canSend && styles.off, pressed && styles.pressed]}
        testID={`${testID}-send`}>
        <Image source={CONV_ICONS.up} style={styles.sendGlyph} />
      </Pressable>
    </View>
  );
});

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    pill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      minHeight: radius.composer * 2,
      paddingLeft: ASK_LAYER.inputPad,
      paddingRight: space.sm,
      borderRadius: radius.composer,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
    },
    raised: {boxShadow: color.elevationFloat},
    input: {flex: 1, minHeight: TOUCH_TARGET, paddingVertical: 0, fontSize: font.body, color: color.text},
    send: {
      width: SEND_SIZE,
      height: SEND_SIZE,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.primary,
    },
    off: {opacity: DISABLED_OPACITY},
    sendGlyph: {width: CONV_ICON_SIZE.up, height: CONV_ICON_SIZE.up, tintColor: color.onPrimary},
    pressed: {opacity: PRESSED_OPACITY},
  });
