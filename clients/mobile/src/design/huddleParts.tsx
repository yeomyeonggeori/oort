import React from 'react';
import {Image, StyleSheet, Text, type ImageSourcePropType, type PressableProps} from 'react-native';
import {BUTTON_MAX_SCALE} from './atoms';
import {LiftedPressable} from './LiftedPress';
import {useStyles} from './theme';
import {DISABLED_OPACITY, PRESSED_OPACITY, ds2Radius, font, line, space, type Palette} from './tokens';

// =============================================================================
// 폰 허들 표면이 쓰는 공용 눌림 부품 셋 (#2768). `features/huddle`이 손으로 `<LiftedPressable`을 그리면 design/ 밖의 잔량이 늘어서(designSystemResidue),
// 눌림 · 모양을 여기 한 곳에 둔다. 눌림은 `PRESSED_OPACITY`, 모서리는 `ds2Radius.pill`(원 · 알약), 간격은 토큰이다.
// =============================================================================

/** 눌림 투명도만 얹은 눌림 표면. 모양은 호출자의 `style`이 정한다(띠 · 타일처럼 안이 복합인 단추). */
export function PressSurface({style, ...rest}: PressableProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <LiftedPressable
      {...rest}
      style={state => [
        typeof style === 'function' ? style(state) : style,
        state.pressed && styles.pressed,
      ]}
    />
  );
}

export type RoundTone = 'plain' | 'danger' | 'none';

/** 아이콘 하나의 원 단추. `size`는 눈에 보이는 지름이고 눌리는 자리는 `hitSlop`으로 채운다. */
export function HuddleRoundButton({
  source,
  glyph,
  size,
  tone,
  tint,
  label,
  selected = false,
  hitSlop,
  onPress,
  testID,
}: {
  source: ImageSourcePropType;
  glyph: number;
  size: number;
  tone: RoundTone;
  tint: string;
  label: string;
  selected?: boolean;
  hitSlop?: number;
  onPress: () => void;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <PressSurface
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={selected ? {selected: true} : undefined}
      hitSlop={hitSlop}
      onPress={onPress}
      style={[
        styles.round,
        {width: size, height: size},
        tone === 'plain' && styles.roundPlain,
        tone === 'danger' && styles.roundDanger,
      ]}
      testID={testID}>
      <Image source={source} style={{width: glyph, height: glyph, tintColor: tint}} />
    </PressSurface>
  );
}

export type CapsuleTone = 'accent' | 'ok' | 'muted';

/** 글자 하나의 알약 단추(「취소」 「다시 참가」 「마이크 허용」 「참가」 · 잠긴 「가득 찼어요」). */
export function HuddleCapsule({
  label,
  tone = 'accent',
  disabled = false,
  onPress,
  testID,
}: {
  label: string;
  tone?: CapsuleTone;
  disabled?: boolean;
  onPress?: () => void;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <PressSurface
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={disabled ? {disabled: true} : undefined}
      disabled={disabled}
      hitSlop={space.sm}
      onPress={disabled ? undefined : onPress}
      style={[
        styles.capsule,
        tone === 'ok'
          ? styles.capsuleOk
          : tone === 'muted'
            ? styles.capsuleMuted
            : styles.capsuleAccent,
        disabled && styles.capsuleDisabled,
      ]}
      testID={testID}>
      <Text
        maxFontSizeMultiplier={BUTTON_MAX_SCALE}
        numberOfLines={1}
        style={[
          styles.capsuleText,
          tone === 'ok'
            ? styles.capsuleTextOk
            : tone === 'muted'
              ? styles.capsuleTextMuted
              : styles.capsuleTextAccent,
        ]}>
        {label}
      </Text>
    </PressSurface>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    pressed: {opacity: PRESSED_OPACITY},
    round: {alignItems: 'center', justifyContent: 'center', borderRadius: ds2Radius.pill},
    roundPlain: {backgroundColor: color.surfaceMuted},
    roundDanger: {backgroundColor: color.dangerSurface},
    capsule: {
      flexShrink: 0,
      paddingHorizontal: space.md,
      paddingVertical: space.sm,
      borderRadius: ds2Radius.pill,
    },
    capsuleAccent: {backgroundColor: color.accentSurface},
    capsuleOk: {backgroundColor: color.okSurface},
    capsuleMuted: {
      backgroundColor: color.surfaceMuted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
    },
    capsuleDisabled: {opacity: DISABLED_OPACITY},
    capsuleText: {fontSize: font.meta, lineHeight: line.meta, fontWeight: '600'},
    capsuleTextAccent: {color: color.accentText},
    capsuleTextOk: {color: color.ok},
    capsuleTextMuted: {color: color.textMuted},
  });
