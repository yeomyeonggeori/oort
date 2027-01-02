import {blockedNotice} from '@momo/core/features/moderation/wordFilter';
import React from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';
import {MODERATION_ICONS, MODERATION_ICON_SIZE} from '../../design/icons/moderationIcons';
import {useStyles} from '../../design/theme';
import {font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';

export function WordNotice({words}: {words?: readonly string[]}) {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  if (!words) return null;
  return (
    <View style={styles.notice}>
      <Image source={MODERATION_ICONS.ban} style={styles.icon} accessibilityElementsHidden />
      <Text accessibilityRole="alert" style={styles.text}>{blockedNotice(formatMessage, words)}</Text>
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  notice: {flexDirection: 'row', alignItems: 'center', gap: space.sm, marginBottom: space.sm, paddingHorizontal: space.md,
    paddingVertical: space.sm, borderRadius: radius.row, backgroundColor: color.dangerSurface},
  icon: {width: MODERATION_ICON_SIZE.ban, height: MODERATION_ICON_SIZE.ban, tintColor: color.danger},
  text: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, color: color.dangerText},
});
