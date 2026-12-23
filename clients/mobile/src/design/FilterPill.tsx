import React from 'react';
import {Image, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle} from 'react-native';

import {haptics} from '../lib/haptics';
import {BAR_CONTROL_MAX_SCALE} from './atoms';
import {GlassSurface} from './glass';
import {SHELL_ICONS} from './icons';
import {useStyles} from './theme';
import {DISABLED_OPACITY, font, line, PRESSED_OPACITY, radius, slopTo, space, type Palette} from './tokens';

// 떠 있는 거르기 알약 (#8126, 확정 시안 phone-ui-b2 02 · 04). 하단 줄과 같은 또렷한 유리라 글자도 수도 잉크다 — 신호색은 비치는 사진 위에서 읽히지 않는다. 켜면 잉크로 차고 × 가 선다 — 다시 누르면 풀린다. 보이는 높이 38, 누르는 자리 44.

const HEIGHT = 38;
const CLOSE = 14;

export function FilterPill({label, count, selected, faded = false, accessibilityLabel, tuck, onPress, testID}: {
  label: string;
  count: number;
  selected: boolean;
  /** 눌러도 볼 것이 없다. 흐리지만 눌린다. */
  faded?: boolean;
  accessibilityLabel: string;
  /** 목록의 얼굴이 이 알약의 왼쪽 끝 밑으로 들어오는 폭(`GlassSurface` 의 `tuck`). */
  tuck?: number;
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
      style={styles.pill}
      testID={testID}>
      {/* 옅어지는 것은 글자뿐이다. 유리의 조상에 투명도를 걸면 iOS 가 유리를 빼 버린다. */}
      {({pressed}) => (
      <Face selected={selected} tuck={tuck} ink={[styles.ink, pressed && styles.pressed, faded && !selected && styles.faded]}>
        <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.label, selected && styles.labelOn]}>{label}</Text>
        {count > 0 ? (
          <Text maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.count, selected && styles.labelOn]}>{count}</Text>
        ) : null}
        {selected ? <Image source={SHELL_ICONS.x} style={styles.close} /> : null}
      </Face>
      )}
    </Pressable>
  );
}

/** 켜진 알약은 유리가 아니라 잉크다 — 유리 층이 채움을 덮는다. */
function Face({selected, tuck, ink, children}: {selected: boolean; tuck?: number; ink: StyleProp<ViewStyle>; children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const words = <View style={ink}>{children}</View>;
  return selected ? <View style={[styles.face, styles.on]}>{words}</View> : <GlassSurface clear tuck={tuck} radius={HEIGHT / 2} style={styles.face}>{words}</GlassSurface>;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    pill: {borderRadius: radius.pill, boxShadow: color.elevationRest},
    pressed: {opacity: PRESSED_OPACITY},
    faded: {opacity: DISABLED_OPACITY},
    ink: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
    face: {minHeight: HEIGHT, justifyContent: 'center', paddingHorizontal: space.md, borderRadius: radius.pill, borderWidth: 1, borderColor: 'transparent'},
    on: {backgroundColor: color.primary, borderColor: color.primary},
    label: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    count: {fontSize: font.label, lineHeight: line.label, fontWeight: '700', color: color.text, fontVariant: ['tabular-nums']},
    labelOn: {color: color.onPrimary},
    close: {width: CLOSE, height: CLOSE, tintColor: color.onPrimary},
  });
