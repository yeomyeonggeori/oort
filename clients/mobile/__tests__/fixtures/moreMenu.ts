import {act, fireEvent, screen} from '@testing-library/react-native';
import {Modal} from 'react-native';

// 「더 보기」 메뉴(#8126)는 두 장이다. 시험이 줄의 장을 외우지 않고, 손이 가는 길 그대로 장을 넘겨 줄을 찾는다.

type Options = Parameters<typeof screen.queryByTestId>[1];

/** 메뉴의 줄 하나. 지금 장에 없으면 「더 보기」나 「뒤로」를 누른 뒤 찾는다. */
export function menuRow(id: string, prefix: 'conversation-menu' | 'channel-sheet' | 'conversation-info-more', options?: Options) {
  if (screen.queryByTestId(id, options) === null) {
    const turn = screen.queryByTestId(`${prefix}-more`, options) ?? screen.queryByTestId(`${prefix}-back`, options);
    if (turn !== null) fireEvent.press(turn);
  }
  return screen.getByTestId(id, options);
}

/** 두 장에 서는 줄 이름을 차례대로. 첫 장으로 돌아와 끝난다. */
export function menuRowKeys(prefix: 'conversation-menu' | 'channel-sheet' | 'conversation-info-more', rows: RegExp, options?: Options): string[] {
  const read = () =>
    screen.queryAllByTestId(rows, options).map(node => String(node.props.testID).replace(/^(conversation-menu|channel-sheet|conversation-info)-/, ''));
  // 확인을 취소하면 뒤 장에 돌아와 있다.
  const back = screen.queryByTestId(`${prefix}-back`, options);
  if (back !== null) fireEvent.press(back);
  const near = read();
  const more = screen.queryByTestId(`${prefix}-more`, options);
  if (more === null) return near;
  fireEvent.press(more);
  const far = read();
  fireEvent.press(screen.getByTestId(`${prefix}-back`, options));
  return [...near, ...far];
}

/** 메뉴 밖을 눌러 닫는다. */
export function pressMenuBackdrop(prefix: 'conversation-menu' | 'channel-sheet' | 'conversation-info-more', options: Options = {includeHiddenElements: true}): void {
  fireEvent.press(screen.getByTestId(`${prefix}-backdrop`, options));
}

/** iOS 가 「이 Modal 을 다 내렸다」고 알린다 — 다른 Modal 을 세우는 행동은 이 뒤에 불린다(#5417). */
export function modalLowered(): void {
  act(() => {
    for (const node of screen.UNSAFE_getAllByType(Modal)) if (node.props.visible === false) node.props.onDismiss?.();
  });
}
