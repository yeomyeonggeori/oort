import React from 'react';
import {Image, Pressable, StyleSheet, Text, View, type ImageSourcePropType} from 'react-native';
import {circleLook} from './sheetModel';
import {useStyles} from './theme';
import {font, line, PRESSED_OPACITY, radius, space, type Palette} from './tokens';

// =============================================================================
// 프로필의 빠른 동작 줄 (#8126) — 얼굴 아래 동그란 단추 넷(허들 · 검색 · 알림 · 더 보기).
//
// **되는 것만 선다.** 꺼진 기능이나 길이 없는 단추는 부르는 쪽이 아예 넘기지 않는다 — 흐린 단추로 「없다」를 말하지 않는다. 몇 개가 남든 줄은
// 가운데로 모인다. 큰 글자에서는 이름이 잘리지 않고 단추가 두 줄로 나뉜다.
// =============================================================================

/** 동그라미의 지름. 누르는 자리는 이름까지 함께라 최소 44 를 넘는다. */
const CIRCLE = 52;

export function QuickActions({children}: {children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.row} testID="quick-actions">
      {children}
    </View>
  );
}

export function QuickAction({
  icon,
  iconSize,
  label,
  accessibilityLabel,
  accessibilityHint,
  checked,
  filled = false,
  busy = false,
  disabled = false,
  onPress,
  testID,
}: {
  icon: ImageSourcePropType;
  iconSize: number;
  /** 동그라미 아래 이름. */
  label: string;
  /** 이름보다 더 말할 것이 있을 때(「허들 참가하기, 3명」). 생략하면 이름이다. */
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /** 켜고 끄는 단추(알림)면 지금 켜졌는가 — 보조기술에는 스위치로 읽힌다. */
  checked?: boolean;
  /** 채운 동그라미 — 평소와 다른 상태(알림 꺼짐 · 통화 중)를 말한다. */
  filled?: boolean;
  busy?: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      accessibilityRole={checked === undefined ? 'button' : 'switch'}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{busy, disabled, ...(checked === undefined ? null : {checked})}}
      disabled={disabled}
      onPress={onPress}
      style={({pressed}) => [styles.action, pressed && styles.pressed]}
      testID={testID}>
      <View style={[styles.circle, filled && styles.circleFilled]}>
        <Image
          source={icon}
          accessibilityElementsHidden
          style={[styles.glyph, {width: iconSize, height: iconSize}, filled && styles.glyphFilled]}
        />
      </View>
      <Text lineBreakStrategyIOS="hangul-word" style={styles.label}>
        {label}
      </Text>
    </Pressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      columnGap: space.lg,
      rowGap: space.md,
      paddingVertical: space.sm,
    },
    action: {minWidth: CIRCLE + space.md, alignItems: 'center', gap: space.sm},
    pressed: {opacity: PRESSED_OPACITY},
    circle: {
      width: CIRCLE,
      height: CIRCLE,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      // 머리의 ‹ 원과 같은 문법(라이트는 흰 면 + 그림자, 다크는 한 단 위 면 + 가장자리) — 다크에서 바닥에 녹지 않는다.
      backgroundColor: circleLook(color).fill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: circleLook(color).ring,
      boxShadow: color.elevationRest,
    },
    circleFilled: {backgroundColor: color.primary, borderColor: color.primary},
    glyph: {tintColor: color.text},
    glyphFilled: {tintColor: color.onPrimary},
    label: {
      fontSize: font.meta,
      lineHeight: line.meta,
      fontWeight: '500',
      color: color.text,
      textAlign: 'center',
    },
  });
