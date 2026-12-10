// 생성물 — clients/web/scripts/objets.mjs 가 docs/brand/objets/ 에서 만든다. 손으로 고치지 않는다(#6727).
// 래스터 한 장은 알파만 있는 층 셋(paper · accent · ink)을 옆으로 이은 띠다. 한 칸 = 자리 한 변 × 3 픽셀.
import type {ImageSourcePropType} from 'react-native';
import type {ObjetName, ObjetSize} from '@momo/core/design/objets';

/** 층의 차례(아래 → 위)이자 띠의 칸 차례(왼쪽 → 오른쪽). */
export const OBJET_LAYERS = ['paper', 'accent', 'ink'] as const;

/** 이름 · 크기 단 → 층 띠 래스터. */
export const OBJET_RASTER: Readonly<
  Record<ObjetName, Readonly<Record<ObjetSize, ImageSourcePropType>>>
> = {
  orbit: {
    large: require('./art/orbit.large.png') as ImageSourcePropType,
    medium: require('./art/orbit.medium.png') as ImageSourcePropType,
    small: require('./art/orbit.small.png') as ImageSourcePropType,
  },
  comet: {
    large: require('./art/comet.large.png') as ImageSourcePropType,
    medium: require('./art/comet.medium.png') as ImageSourcePropType,
    small: require('./art/comet.small.png') as ImageSourcePropType,
  },
  flag: {
    large: require('./art/flag.large.png') as ImageSourcePropType,
    medium: require('./art/flag.medium.png') as ImageSourcePropType,
    small: require('./art/flag.small.png') as ImageSourcePropType,
  },
  'speech-bubble': {
    large: require('./art/speech-bubble.large.png') as ImageSourcePropType,
    medium: require('./art/speech-bubble.medium.png') as ImageSourcePropType,
    small: require('./art/speech-bubble.small.png') as ImageSourcePropType,
  },
  envelope: {
    large: require('./art/envelope.large.png') as ImageSourcePropType,
    medium: require('./art/envelope.medium.png') as ImageSourcePropType,
    small: require('./art/envelope.small.png') as ImageSourcePropType,
  },
  key: {
    large: require('./art/key.large.png') as ImageSourcePropType,
    medium: require('./art/key.medium.png') as ImageSourcePropType,
    small: require('./art/key.small.png') as ImageSourcePropType,
  },
  puzzle: {
    large: require('./art/puzzle.large.png') as ImageSourcePropType,
    medium: require('./art/puzzle.medium.png') as ImageSourcePropType,
    small: require('./art/puzzle.small.png') as ImageSourcePropType,
  },
  hand: {
    large: require('./art/hand.large.png') as ImageSourcePropType,
    medium: require('./art/hand.medium.png') as ImageSourcePropType,
    small: require('./art/hand.small.png') as ImageSourcePropType,
  },
  bell: {
    large: require('./art/bell.large.png') as ImageSourcePropType,
    medium: require('./art/bell.medium.png') as ImageSourcePropType,
    small: require('./art/bell.small.png') as ImageSourcePropType,
  },
  mic: {
    large: require('./art/mic.large.png') as ImageSourcePropType,
    medium: require('./art/mic.medium.png') as ImageSourcePropType,
    small: require('./art/mic.small.png') as ImageSourcePropType,
  },
  screen: {
    large: require('./art/screen.large.png') as ImageSourcePropType,
    medium: require('./art/screen.medium.png') as ImageSourcePropType,
    small: require('./art/screen.small.png') as ImageSourcePropType,
  },
  phone: {
    large: require('./art/phone.large.png') as ImageSourcePropType,
    medium: require('./art/phone.medium.png') as ImageSourcePropType,
    small: require('./art/phone.small.png') as ImageSourcePropType,
  },
  laptop: {
    large: require('./art/laptop.large.png') as ImageSourcePropType,
    medium: require('./art/laptop.medium.png') as ImageSourcePropType,
    small: require('./art/laptop.small.png') as ImageSourcePropType,
  },
  'terminal-window': {
    large: require('./art/terminal-window.large.png') as ImageSourcePropType,
    medium: require('./art/terminal-window.medium.png') as ImageSourcePropType,
    small: require('./art/terminal-window.small.png') as ImageSourcePropType,
  },
  palette: {
    large: require('./art/palette.large.png') as ImageSourcePropType,
    medium: require('./art/palette.medium.png') as ImageSourcePropType,
    small: require('./art/palette.small.png') as ImageSourcePropType,
  },
  plug: {
    large: require('./art/plug.large.png') as ImageSourcePropType,
    medium: require('./art/plug.medium.png') as ImageSourcePropType,
    small: require('./art/plug.small.png') as ImageSourcePropType,
  },
  box: {
    large: require('./art/box.large.png') as ImageSourcePropType,
    medium: require('./art/box.medium.png') as ImageSourcePropType,
    small: require('./art/box.small.png') as ImageSourcePropType,
  },
  telescope: {
    large: require('./art/telescope.large.png') as ImageSourcePropType,
    medium: require('./art/telescope.medium.png') as ImageSourcePropType,
    small: require('./art/telescope.small.png') as ImageSourcePropType,
  },
  satellite: {
    large: require('./art/satellite.large.png') as ImageSourcePropType,
    medium: require('./art/satellite.medium.png') as ImageSourcePropType,
    small: require('./art/satellite.small.png') as ImageSourcePropType,
  },
  lock: {
    large: require('./art/lock.large.png') as ImageSourcePropType,
    medium: require('./art/lock.medium.png') as ImageSourcePropType,
    small: require('./art/lock.small.png') as ImageSourcePropType,
  },
};
