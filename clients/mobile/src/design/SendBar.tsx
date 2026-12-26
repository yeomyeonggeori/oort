import React, {forwardRef} from 'react';
import {Image, Pressable, StyleSheet, TextInput, View, type TextInputProps} from 'react-native';

import {CONV_ICONS, CONV_ICON_SIZE, HOME_ICONS} from './icons';
import {useKeyboardAppearance, usePalette, useStyles} from './theme';
import {DISABLED_OPACITY, font, PRESSED_OPACITY, radius, slopTo, space, TOUCH_TARGET, type Palette} from './tokens';

// =============================================================================
// 한 줄 보내기 막대 (#8125): 앞에 얼굴 하나, 가운데 한 줄 입력, 끝에 잉크 원의 ↑. 대화 입력창과 같은 알약(반경 27 · 원 36)이고
// 첨부 · 멘션 · 여러 줄이 필요 없는 시트가 쓴다. 자판의 보내기도 같은 `onSubmit` 을 부른다.
// =============================================================================

/** 보내기 원(대화 입력창 `CONV.composerCircle` 과 같은 값). 누르는 자리는 44 다. */
const SEND_SIZE = 36;
/** 얼굴 옆 아래 화살표. 누르면 고를 것이 있을 때만 선다. */
const MORE_SIZE = 14;

export const SendBar = forwardRef<
  TextInput,
  {
    value: string;
    onChangeText: (text: string) => void;
    onSubmit: (text: string) => void;
    /** 앞의 얼굴. 누르면 고를 것이 열리면 `onPressLeading` 과 이름을 함께 준다(얼굴 옆에 아래 화살표가 선다). */
    leading?: React.ReactNode;
    onPressLeading?: () => void;
    leadingLabel?: string;
    leadingExpanded?: boolean;
    leadingTestID?: string;
    placeholder: string;
    accessibilityLabel: string;
    sendLabel: string;
    /** 보낼 상대가 없으면 글이 있어도 잠긴다. */
    locked?: boolean;
    autoFocus?: TextInputProps['autoFocus'];
    testID: string;
  }
>(function SendBarView(
  {
    value,
    onChangeText,
    onSubmit,
    leading,
    onPressLeading,
    leadingLabel,
    leadingExpanded,
    leadingTestID,
    placeholder,
    accessibilityLabel,
    sendLabel,
    locked = false,
    autoFocus,
    testID,
  },
  ref,
) {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const keyboardAppearance = useKeyboardAppearance();
  const canSend = !locked && value.trim() !== '';
  return (
    <View style={styles.pill}>
      {onPressLeading === undefined ? (
        leading
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={leadingLabel}
          accessibilityState={{expanded: leadingExpanded}}
          hitSlop={space.sm}
          onPress={onPressLeading}
          style={({pressed}) => [styles.leading, pressed && styles.pressed]}
          testID={leadingTestID}>
          {leading}
          <Image
            source={HOME_ICONS.down}
            style={[styles.more, leadingExpanded && styles.moreOpen]}
            testID={leadingTestID ? `${leadingTestID}-more` : undefined}
          />
        </Pressable>
      )}
      <TextInput
        ref={ref}
        autoFocus={autoFocus}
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
        style={styles.input}
        testID={`${testID}-input`}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={sendLabel}
        accessibilityState={{disabled: !canSend}}
        disabled={!canSend}
        hitSlop={slopTo(SEND_SIZE)}
        onPress={() => onSubmit(value)}
        style={({pressed}) => [styles.send, !canSend && styles.sendOff, pressed && styles.pressed]}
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
      paddingHorizontal: space.sm,
      borderRadius: radius.composer,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
    },
    leading: {flexDirection: 'row', alignItems: 'center', gap: space.xs / 2},
    more: {width: MORE_SIZE, height: MORE_SIZE, tintColor: color.textMuted},
    moreOpen: {transform: [{rotate: '180deg'}]},
    input: {flex: 1, minHeight: TOUCH_TARGET, paddingVertical: 0, fontSize: font.body, color: color.text},
    send: {
      width: SEND_SIZE,
      height: SEND_SIZE,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.primary,
    },
    sendOff: {opacity: DISABLED_OPACITY},
    sendGlyph: {width: CONV_ICON_SIZE.up, height: CONV_ICON_SIZE.up, tintColor: color.onPrimary},
    pressed: {opacity: PRESSED_OPACITY},
  });
