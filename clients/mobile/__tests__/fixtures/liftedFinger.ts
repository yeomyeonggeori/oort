import {act, screen} from '@testing-library/react-native';

/** 키보드가 도크를 들어 올린 높이. JS 가 재는 자리는 실제보다 이만큼 아래다. */
export const LIFT = 300;
const TOP = 400;
const SIZE = 44;

/**
 * 키보드가 들어 올린 단추를 누르는 손가락 (#8185): 가운데를 짚고 `by` 만큼 세로로 움직인 뒤 뗀다. RN 응답 시스템이 뷰에게 하는 호출을
 * 차례대로 해서 진짜 `Pressability` 가 돈다. `fireEvent.press` 는 자리 판정을 건너뛰어 이 결함을 못 본다.
 */
export function pressLifted(testID: string, by: number): void {
  const button = screen.getByTestId(testID);
  const props = () => button.props as Record<string, ((event: unknown) => void) | undefined>;
  const currentTarget = {measure: (done: (...box: number[]) => void) => done(0, 0, SIZE, SIZE, 100, TOP + LIFT)};
  const at = (moved: number, down: boolean) => {
    const point = {identifier: 0, pageX: 100 + SIZE / 2, pageY: TOP + SIZE / 2 + moved, locationX: SIZE / 2, locationY: SIZE / 2 + moved};
    return {persist: () => {}, currentTarget, nativeEvent: {...point, touches: down ? [point] : [], changedTouches: [point]}};
  };
  act(() => {
    props().onLayout?.({nativeEvent: {layout: {x: 0, y: 0, width: SIZE, height: SIZE}}});
    props().onTouchStart?.(at(0, true));
    props().onResponderGrant?.(at(0, true));
  });
  act(() => props().onResponderMove?.(at(by, true)));
  act(() => props().onResponderRelease?.(at(by, false)));
}
