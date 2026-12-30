import type {ImageSourcePropType} from 'react-native';

// 워크스페이스 시트와 「추가」 장의 표지(#4289, 확정 시안 phone-home-3). Lucide `qr-code` · `log-in` · `user-plus` · `chevron-down` · `x`(ISC, 웹 `lucide-react`
// 0.454.0의 경로 그대로)를 이 앱의 레시피(선 1.8, viewBox 24, 색 `#000`, `rsvg-convert -w <pt|2pt|3pt>`)로 옮겨 담았다. 새로 그린 것이 아니다. 나머지 줄은 있는
// 그림을 쓴다: `CONV_ICONS.link` · `plus` · `leave`, `ASK_ICONS.chosen`.
export const WORKSPACE_ICONS = {
  scan: require('./qr-code20.png') as ImageSourcePropType,
  signIn: require('./log-in20.png') as ImageSourcePropType,
  invite: require('./user-plus20.png') as ImageSourcePropType,
  /** 홈 머리의 이름 옆. 워크스페이스가 둘 이상일 때만 선다. */
  open: require('./chevron-down14.png') as ImageSourcePropType,
  /** 넣은 초대를 비운다. */
  clear: require('./x16.png') as ImageSourcePropType,
} as const;

export const WORKSPACE_ICON_SIZE: Readonly<Record<keyof typeof WORKSPACE_ICONS, number>> = {scan: 20, signIn: 20, invite: 20, open: 14, clear: 16};
