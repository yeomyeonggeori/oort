import type {ImageSourcePropType} from 'react-native';

// =============================================================================
// 프로필 · 대화 정보의 줄 앞 아이콘 다섯 (#8126) — Lucide(ISC, 웹이 `lucide-react` 0.454.0 으로 쓰는 같은 집합)의 `pin` · `user-plus` · `user` · `mail` · `pencil` 경로를
// 기존 절차로 **옮겨 담은** PNG 다. 새로 그린 것이 없다.
//
// 다시 만드는 법(rsvg-convert): viewBox `0 0 24 24`, `stroke-width="1.8"`, `stroke-linecap/linejoin="round"`, 22pt 의 1·2·3배(`-w <px> -h <px>`).
// 줄 앞 칸(`RowIcon`)이 22pt 고정이라 22 로 굽는다. 색은 `tintColor` 로 칠한다. 에이전트 줄은 이미 있는 `MENU_ICONS.agent`(22)를 쓴다.
// =============================================================================

export const PROFILE_ICONS = {
  pin: require('./icons/profile-pin22.png') as ImageSourcePropType,
  userPlus: require('./icons/profile-userPlus22.png') as ImageSourcePropType,
  user: require('./icons/profile-user22.png') as ImageSourcePropType,
  mail: require('./icons/profile-mail22.png') as ImageSourcePropType,
  pencil: require('./icons/profile-pencil22.png') as ImageSourcePropType,
} as const;
