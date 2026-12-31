import type {ProjectNews} from '@momo/core/features/projects/news';
import React, {useCallback, useSyncExternalStore} from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';

import {PressSurface} from '../../design/huddleParts';
import {SHEET_ICONS, SHEET_ICON_SIZE} from '../../design/icons';
import {FEED_BADGE_ICONS, FEED_TILE_ICONS} from '../../design/icons/feedRowIcons';
import {useStyles} from '../../design/theme';
import {font, homeLook, line, radius, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {SystemLine} from './SystemLine';

export function ProjectNewsCard({news, messageId, onOpen}: {
  news: ProjectNews;
  messageId: string;
  onOpen?: (number: number) => void;
}) {
  const format = useFormatMessage();
  const styles = useStyles(buildStyles);
  const subscribe = useCallback((notify: () => void) => news.watch(messageId, notify), [news, messageId]);
  const card = useSyncExternalStore(subscribe, () => news.read(messageId));
  if (!card) return <SystemLine text={format('workItems.news.fallback')} />;

  const {title, stageName, result, item} = card;
  const label = [title, stageName ?? format('workItems.group.done'), result].filter(Boolean).join(', ');
  const content = (
    <>
      <Image source={stageName ? FEED_TILE_ICONS.workWaiting : FEED_BADGE_ICONS.done} style={[styles.mark, !stageName && styles.done]} />
      <View style={styles.body}>
        <View style={styles.head}>
          <Text numberOfLines={1} style={styles.title}>{title}</Text>
          {stageName && <Text numberOfLines={1} style={styles.detail}>{stageName}</Text>}
        </View>
        {result && <Text numberOfLines={1} style={styles.detail}>{result}</Text>}
      </View>
      {item && onOpen && <Image source={SHEET_ICONS.chevron} style={styles.next} />}
    </>
  );
  return (
    <View style={styles.row}>
      {item && onOpen ? (
        <PressSurface accessibilityRole="button" accessibilityLabel={label} onPress={() => onOpen(item.number)} style={styles.card}>
          {content}
        </PressSurface>
      ) : <View accessible accessibilityLabel={label} style={styles.card}>{content}</View>}
    </View>
  );
}

// #8080 확정 시안 B의 두 줄. 한 줄만 있어도 같은 높이에서 시작한다.
const buildStyles = (color: Palette) => StyleSheet.create({
  row: {alignItems: 'center', paddingHorizontal: SAFE_GUTTER, paddingVertical: space.sm},
  card: {
    flexDirection: 'row', alignItems: 'center', gap: space.md, width: '100%', maxWidth: 330, minHeight: 60,
    paddingVertical: space.sm, paddingLeft: space.lg, paddingRight: space.md, borderRadius: radius.card,
    backgroundColor: color.surface, boxShadow: color.elevationRest, borderWidth: StyleSheet.hairlineWidth, borderColor: homeLook(color).line,
  },
  mark: {width: 20, height: 20, tintColor: color.icon},
  done: {tintColor: color.ok},
  body: {flex: 1},
  head: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
  title: {flexShrink: 1, color: color.text, fontSize: font.body, lineHeight: line.body, fontWeight: '600'},
  detail: {flexShrink: 1, color: color.textMuted, fontSize: font.label, lineHeight: line.label},
  next: {width: SHEET_ICON_SIZE.chevron, height: SHEET_ICON_SIZE.chevron, tintColor: color.icon},
});
