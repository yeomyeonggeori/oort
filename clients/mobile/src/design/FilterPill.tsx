import React from 'react';
import {Image, Pressable, StyleSheet, Text, View} from 'react-native';

import {haptics} from '../lib/haptics';
import {BAR_CONTROL_MAX_SCALE} from './atoms';
import {GlassSurface} from './glass';
import {SHELL_ICONS} from './icons';
import {useStyles} from './theme';
import {DISABLED_OPACITY, font, line, PRESSED_OPACITY, radius, slopTo, space, type Palette} from './tokens';

// 떠 있는 거르기 알약 (#8126, 확정 시안 phone-ui-b2 02 · 04). 켜면 잉크로 차고 × 가 선다 — 다시 누르면 풀린다. 보이는 높이 38, 누르는 자리 44.

const HEIGHT = 38;
const CLOSE = 14;

export function FilterPill({label, count, selected, faded = false, accessibilityLabel, onPress, testID}: {
  label: string;
  count: number;
  selected: boolean;
  /** 눌러도 볼 것이 없다. 흐리지만 눌린다. */
  faded?: boolean;
  accessibilityLabel: string;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{selected}}
      accessibilityLabel={accessibilityLabel}
      hitSlop={{top: slopTo(HEIGHT), bottom: slopTo(HEIGHT)}}
      onPress={() => {
        haptics.selection();
        onPress();
      }}
      style={({pressed}) => [styles.pill, pressed && styles.pressed, faded && !selected && styles.faded]}
      testID={testID}>
      <Face selected={selected}>
        <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.label, selected && styles.labelOn]}>{label}</Text>
        {count > 0 ? (
          <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.count, selected && styles.labelOn]}>{count}</Text>
        ) : null}
        {selected ? <Image source={SHELL_ICONS.x} style={styles.close} /> : null}
      </Face>
    </Pressable>
  );
}

/** 켜진 알약은 유리가 아니라 잉크다 — 유리 층이 채움을 덮는다. */
function Face({selected, children}: {selected: boolean; children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return selected ? <View style={[styles.face, styles.on]}>{children}</View> : <GlassSurface radius={HEIGHT / 2} style={styles.face}>{children}</GlassSurface>;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    pill: {borderRadius: radius.pill, boxShadow: color.elevationRest},
    pressed: {opacity: PRESSED_OPACITY},
    faded: {opacity: DISABLED_OPACITY},
    face: {minHeight: HEIGHT, flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingHorizontal: space.md, borderRadius: radius.pill, borderWidth: 1, borderColor: color.glassLine},
    on: {backgroundColor: color.primary, borderColor: color.primary},
    label: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.textMuted},
    count: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.accentText, fontVariant: ['tabular-nums']},
    labelOn: {color: color.onPrimary},
    close: {width: CLOSE, height: CLOSE, tintColor: color.onPrimary},
  });
