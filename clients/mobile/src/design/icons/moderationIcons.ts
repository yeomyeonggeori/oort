import type {ImageSourcePropType} from 'react-native';

// 가린 글 · 신고 · 차단 · 처리함의 표지(ADR-0241). Lucide `flag` · `ban` · `message-square` · `check` · `eye-off` · `external-link` · `pencil` · `trash-2`(ISC, 웹 `lucide-react` 0.454.0의 경로
// 그대로)를 이 앱의 레시피(선 1.8, viewBox 24, 색 `#000`, `rsvg-convert -w <pt|2pt|3pt>`)로 옮겨 담았다. 새로 그린 것이 아니다. 쓰는 크기마다 따로
// 굽는다(20pt 래스터를 줄이면 흐려진다).
export const MODERATION_ICONS = {
  /** 펼친 가린 글의 이름 옆. */
  flagSmall: require('./flag12.png') as ImageSourcePropType,
  /** 가린 글의 얼굴 자리. */
  flag: require('./flag16.png') as ImageSourcePropType,
  /** 메뉴 줄. */
  flagRow: require('./flag20.png') as ImageSourcePropType,
  /** 차단의 표시(원에 빗금). 자리는 깃발과 같다. */
  banSmall: require('./ban12.png') as ImageSourcePropType,
  ban: require('./ban16.png') as ImageSourcePropType,
  banRow: require('./ban20.png') as ImageSourcePropType,
  /** 「차단할까요?」의 머리. */
  banBig: require('./ban28.png') as ImageSourcePropType,
  message: require('./message-square16.png') as ImageSourcePropType,
  check: require('./check16.png') as ImageSourcePropType,
  hide: require('./eye-off16.png') as ImageSourcePropType,
  external: require('./external-link16.png') as ImageSourcePropType,
  note: require('./pencil14.png') as ImageSourcePropType,
  trash: require('./trash16.png') as ImageSourcePropType,
} as const;

export const MODERATION_ICON_SIZE: Readonly<Record<keyof typeof MODERATION_ICONS, number>> = {
  flagSmall: 12,
  flag: 16,
  flagRow: 20,
  banSmall: 12,
  ban: 16,
  banRow: 20,
  banBig: 28,
  message: 16,
  check: 16,
  hide: 16,
  external: 16,
  note: 14,
  trash: 16,
};
