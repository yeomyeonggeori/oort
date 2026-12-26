import {useReduceTransparency} from '../../design/glass';
import {usePalette} from '../../design/theme';
import {homeLook} from '../../design/tokens';

/** 말하는 알약과 쉬는 까닭의 면(시안 52%). 나머지만큼 흐린 뒤가 비친다. */
const VEILED = '85';

/** 흐린 바탕 위의 옅은 면. 누를 수 없는 것이 입는다. 「투명도 줄이기」면 비치지 않는다. */
export function useVeiled(): string {
  const palette = usePalette();
  const {lift} = homeLook(palette);
  return useReduceTransparency() ? lift : lift + VEILED;
}
