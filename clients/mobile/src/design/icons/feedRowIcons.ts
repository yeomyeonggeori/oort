import type {ImageSourcePropType} from 'react-native';

// =============================================================================
// 인박스 · 검색 공용 줄의 Lucide 아이콘 (#7511 IFS-1, 12-15 확정 시안 P1 규격).
//
// 출처: 웹 `lucide-react` 0.454.0 (ISC, 기존 NOTICE) 경로 그대로.
// 폰에는 SVG 렌더러가 없으므로(ADR-0137 D1) `index.ts`와 같은 방식으로 1·2·3배 PNG를 두고
// `tintColor`로 칠한다.
//
// 다시 만드는 법(rsvg-convert, viewBox `0 0 24 24`, round caps/joins, 색 `#000000`):
//   종류 배지(12pt, 12·24·36px, stroke-width 2.2):
//     at-sign · reply · messages-square · circle-check
//   처리할 일 타일(22pt, 22·44·66px, stroke-width 1.8):
//     hand · smile · brain · webhook · git-pull-request · list-todo
// =============================================================================

export const FEED_BADGE_ICONS = {
  mention: require('./at-sign12.png') as ImageSourcePropType,
  reply: require('./reply12.png') as ImageSourcePropType,
  thread: require('./messages-square12.png') as ImageSourcePropType,
  done: require('./circle-check12.png') as ImageSourcePropType,
  renotify: require('./bell.png') as ImageSourcePropType,
} as const;

export type FeedBadgeKind = keyof typeof FEED_BADGE_ICONS;

export const FEED_TILE_ICONS = {
  approval: require('./hand22.png') as ImageSourcePropType,
  expression: require('./smile22.png') as ImageSourcePropType,
  teamMemory: require('./brain22.png') as ImageSourcePropType,
  signal: require('./webhook22.png') as ImageSourcePropType,
  pullRequest: require('./git-pull-request22.png') as ImageSourcePropType,
  work: require('./list-todo22.png') as ImageSourcePropType,
  file: require('./file22.png') as ImageSourcePropType,
} as const;

export type FeedTileIconName = keyof typeof FEED_TILE_ICONS;
