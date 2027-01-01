import React from 'react';
import {Image, Pressable, StyleSheet, View, type ImageSourcePropType, type StyleProp, type ViewStyle} from 'react-native';

import {useStyles} from './theme';
import {PRESSED_OPACITY, radius, type Palette} from './tokens';

// =============================================================================
// 누르는 큰 얼굴 (확정 시안 3 A) — 얼굴 오른쪽 아래의 동그란 표지가 무엇을 하는지 말한다: 연필은 「프로필 고치기」, 카메라는 「사진 바꾸기」.
//
// 얼굴은 부르는 쪽이 넘긴다(`design/` 은 명부를 모른다). 표지 둘레의 띠는 바닥색이라 사진 위에서도 표지가 얼굴과 갈린다.
// =============================================================================

/** 표지의 지름 · 그 안의 그림 · 둘레의 띠 · 얼굴 밖으로 나온 만큼. */
const BADGE = {size: 32, glyph: 16, ring: 3, out: 4} as const;

export function FaceButton({
  ref,
  icon,
  label,
  silent = false,
  disabled = false,
  onPress,
  style,
  children,
  testID,
}: {
  /** 자리를 재는 쪽이 준다 — 사진 메뉴가 이 얼굴 아래에서 자란다. */
  ref?: React.Ref<View>;
  icon: ImageSourcePropType;
  label: string;
  /** 같은 일을 하는 줄이 따로 있어 낭독에서 뺀다(같은 단추를 두 번 읽지 않는다). */
  silent?: boolean;
  disabled?: boolean;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      ref={ref}
      accessible={!silent}
      accessibilityElementsHidden={silent}
      importantForAccessibility={silent ? 'no-hide-descendants' : 'auto'}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{disabled}}
      disabled={disabled}
      onPress={onPress}
      style={({pressed}) => [style, pressed && styles.pressed]}
      testID={testID}>
      {children}
      <View pointerEvents="none" style={styles.badge} testID={`${testID}-badge`}>
        <Image accessibilityElementsHidden source={icon} style={styles.glyph} />
      </View>
    </Pressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    pressed: {opacity: PRESSED_OPACITY},
    badge: {
      position: 'absolute',
      right: -(BADGE.out + BADGE.ring),
      bottom: -(BADGE.out + BADGE.ring),
      width: BADGE.size + 2 * BADGE.ring,
      height: BADGE.size + 2 * BADGE.ring,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.pill,
      borderWidth: BADGE.ring,
      borderColor: color.bg,
      backgroundColor: color.primary,
    },
    glyph: {width: BADGE.glyph, height: BADGE.glyph, tintColor: color.onPrimary},
  });
