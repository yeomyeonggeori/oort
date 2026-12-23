import React from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';

import {SHEET_ICONS, SHEET_ICON_SIZE} from '../../design/icons';
import {FEED_TILE_ICONS} from '../../design/icons/feedRowIcons';
import {LiftedPressable} from '../../design/LiftedPress';
import {useStyles} from '../../design/theme';
import {font, line, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {MyWorkEntryState} from './useWorkItems';

/**
 * 「내 업무」로 가는 한 줄 (#8202, 확정 시안 B). 홈이 다시 설계되는 중이라 자리를 모르는 부품이다: 읽기는 `useMyWorkEntry`가, 여는 일은 부르는 쪽이 한다.
 * 기능이 꺼진 서버와 게스트에게는 서지 않는다.
 */
export function MyWorkEntry({entry, onPress}: {entry: MyWorkEntryState; onPress: () => void}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  if (!entry.shown) return null;
  return (
    <View style={styles.card}>
      <LiftedPressable accessibilityRole="button" onPress={onPress} style={({pressed}) => [styles.row, pressed && styles.pressed]} testID="home-my-work">
        <View style={styles.tile}><Image source={FEED_TILE_ICONS.work} style={styles.icon} /></View>
        <Text lineBreakStrategyIOS="hangul-word" style={styles.title}>
          {entry.count ? formatMessage('mobile.home.myWorkCount', {count: entry.count}) : formatMessage('mobile.home.myWork')}
        </Text>
        <Image source={SHEET_ICONS.chevron} style={styles.chevron} />
      </LiftedPressable>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 「나를 기다리는 일」(`WaitingCard`)과 같은 카드 · 같은 타일이다. 옆 여백은 세우는 쪽이 준다.
    card: {marginBottom: space.sm, borderRadius: radius.card, backgroundColor: color.surface, boxShadow: color.elevationRest, overflow: 'hidden'},
    row: {minHeight: TOUCH_TARGET + space.md, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.md},
    pressed: {backgroundColor: color.surfacePressed},
    tile: {width: 36, height: 36, borderRadius: radius.badge, backgroundColor: color.surfaceMuted, alignItems: 'center', justifyContent: 'center'},
    icon: {width: 18, height: 18, tintColor: color.icon},
    title: {flex: 1, paddingVertical: space.sm, fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    chevron: {width: SHEET_ICON_SIZE.chevron, height: SHEET_ICON_SIZE.chevron, tintColor: color.icon},
  });
