import type {ImageSourcePropType} from 'react-native';

// =============================================================================
// 폰 허들 아이콘 (#2768) — Lucide(ISC, 웹이 `lucide-react`로 쓰는 같은 집합)의 경로를 기존 절차로 구운 PNG.
//
// 다시 만드는 법(rsvg-convert): viewBox `0 0 24 24`, `stroke-width="1.8"`, `stroke-linecap/linejoin="round"`, 크기는 아래 이름 끝 숫자(pt)의
// 1·2·3배(`-w <px> -h <px>`). 색은 `tintColor`로 칠한다. 새로 그린 것이 없다.
//
// 헤드폰은 대화 머리 묶음(#6423)도 구워 `design/icons`에 둔다 — 그 칸이 트랙에 오르면 같은 모양이 두 벌이 되니 그때 이 한 벌을 지운다.
// =============================================================================

export const HUDDLE_ICONS = {
  headphones18: require('./icons/huddle-headphones18.png') as ImageSourcePropType,
  mic20: require('./icons/huddle-mic20.png') as ImageSourcePropType,
  micOff20: require('./icons/huddle-micOff20.png') as ImageSourcePropType,
  phoneOff20: require('./icons/huddle-phoneOff20.png') as ImageSourcePropType,
  mic24: require('./icons/huddle-mic24.png') as ImageSourcePropType,
  micOff24: require('./icons/huddle-micOff24.png') as ImageSourcePropType,
  volume24: require('./icons/huddle-volume24.png') as ImageSourcePropType,
  phoneOff24: require('./icons/huddle-phoneOff24.png') as ImageSourcePropType,
  smartphone22: require('./icons/huddle-smartphone22.png') as ImageSourcePropType,
  volume22: require('./icons/huddle-volume22.png') as ImageSourcePropType,
  bluetooth22: require('./icons/huddle-bluetooth22.png') as ImageSourcePropType,
} as const;

export type HuddleIconName = keyof typeof HUDDLE_ICONS;

/** 이름 끝 숫자가 그리는 크기(pt)다 — 시험이 같은 숫자인지 잰다. */
export function huddleIconSize(name: HuddleIconName): number {
  return Number(name.replace(/^\D+/, ''));
}
