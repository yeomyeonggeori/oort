import React from 'react';
import {Pressable, StyleSheet, View} from 'react-native';

import {BUTTON_MAX_SCALE, Sentence} from './atoms';
import {useStyles} from './theme';
import {
  font,
  PRESSED_OPACITY,
  radius,
  space,
  TOUCH_TARGET,
  type Palette,
} from './tokens';

// =============================================================================
// 공용 세그먼트 탭 (폰 시트·화면 상단 2~3갈래 전환).
//
// `designSystemResidue.test.ts` 규율에 따라 `<Pressable>` 구현을 `design/` 아래에
// 모으고, 모든 치수는 `tokens.ts` 토큰(`space`, `radius`, `font`, `TOUCH_TARGET`)만
// 사용한다.
// =============================================================================

export interface SegmentedTabItem<V extends string> {
  value: V;
  label: string;
  testID?: string;
}

export function SegmentedTabs<V extends string>({
  items,
  value,
  onChange,
  testID,
}: {
  items: readonly SegmentedTabItem<V>[];
  value: V;
  onChange: (next: V) => void;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.track} accessibilityRole="tablist" testID={testID}>
      {items.map(item => {
        const selected = item.value === value;
        return (
          <Pressable
            key={item.value}
            accessibilityRole="tab"
            accessibilityState={{selected}}
            onPress={() => onChange(item.value)}
            style={({pressed}) => [
              styles.item,
              selected && styles.itemActive,
              pressed && !selected && styles.itemPressed,
            ]}
            testID={item.testID}>
            <Sentence
              style={[styles.label, selected && styles.labelActive]}
              maxFontSizeMultiplier={BUTTON_MAX_SCALE}>
              {item.label}
            </Sentence>
          </Pressable>
        );
      })}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    track: {
      flexDirection: 'row',
      padding: space.xs,
      borderRadius: radius.pill,
      backgroundColor: color.surfacePressed,
      gap: space.xs,
    },
    item: {
      flex: 1,
      minHeight: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.pill,
      paddingHorizontal: space.md,
      paddingVertical: space.xs,
    },
    itemActive: {
      backgroundColor: color.surface,
    },
    itemPressed: {
      opacity: PRESSED_OPACITY,
    },
    label: {
      fontSize: font.label,
      fontWeight: '600',
      color: color.textMuted,
      textAlign: 'center',
    },
    labelActive: {
      color: color.text,
    },
  });
