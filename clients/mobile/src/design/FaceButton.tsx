import React from 'react';
import {Pressable, StyleSheet, View} from 'react-native';

import {useStyles} from './theme';
import {PRESSED_OPACITY, type Palette} from './tokens';

/** 떠 있는 둥근 얼굴 단추 (#8125). + 원과 같은 고도이고, 안은 부르는 쪽의 얼굴이 원을 꽉 채운다. */
export function FaceButton({
  size,
  accessibilityLabel,
  onPress,
  children,
  testID,
}: {
  size: number;
  accessibilityLabel: string;
  onPress: () => void;
  children: React.ReactNode;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const circle = {width: size, height: size, borderRadius: size / 2};
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={({pressed}) => [styles.button, circle, pressed && styles.pressed]}
      testID={testID}>
      <View style={[styles.face, circle]}>{children}</View>
    </Pressable>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    button: {backgroundColor: color.surface, boxShadow: color.elevationFloat},
    face: {overflow: 'hidden'},
    pressed: {opacity: PRESSED_OPACITY},
  });
