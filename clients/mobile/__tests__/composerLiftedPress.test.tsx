import type {RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';

import {Composer} from '../src/features/conversation/Composer';
import {pressLifted} from './fixtures/liftedFinger';
import {drainRender} from './testkit';

// =============================================================================
// 키보드가 올라온 채 손가락이 조금 떨려도 입력창의 단추가 눌린다 (#8185).
//
// 도크는 네이티브 변환으로 떠 있어서 JS 가 재는 단추 자리가 실제보다 아래다. 고치기 전에는 4pt 만 움직여도 「벗어났다」가 되어 아무 일도
// 없었다. 미리 보기 ✕ · ☺ 는 저장소와 대화 틀이 필요해서 `expressionSuggestRow.test.tsx` 가 같은 손가락으로 잰다. 실제 들어 올림은 시뮬레이터 · 실기기의 몫이다.
// =============================================================================

const TREMBLE = 4;
const person = (id: string, displayName: string, handle: string) =>
  ({id, workspaceId: 'ws', kind: 'human', status: 'active', displayName, handle, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0}) as RosterMember;
const DIRECTORY = makeDirectory([person('m1', '이도현', 'dohyeon')]);

function mount(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const onSend = jest.fn();
  render(
    <Composer recipient="place" channelLabel="배포" directory={DIRECTORY} attachmentTarget={{workspaceId: 'ws', channelId: 'ch'}} onSend={onSend} {...props} />,
  );
  return onSend;
}
const input = () => screen.getByTestId('composer-input');
const type = (text: string) =>
  act(() => {
    fireEvent(input(), 'focus');
    fireEvent.changeText(input(), text);
    fireEvent(input(), 'selectionChange', {nativeEvent: {selection: {start: text.length, end: text.length}}});
  });

afterEach(drainRender);

describe('떨리는 손가락', () => {
  it('보내기', () => {
    const onSend = mount();
    type('금요일로 미룰게요');
    pressLifted('composer-send', TREMBLE);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('＋ · @', () => {
    mount();
    type('안녕');
    pressLifted('composer-attach', TREMBLE);
    expect(screen.getByTestId('attach-menu', {hidden: true})).toBeTruthy();
    pressLifted('composer-tool-mention', TREMBLE);
    expect(input().props.value).toContain('@');
  });

  it('멘션 줄', () => {
    mount();
    type('@도');
    pressLifted('mention-option', TREMBLE);
    expect(input().props.value).toMatch(/^@\S+ $/);
  });
});

it('누른 채 단추 밖으로 밀어내면 보내지 않는다', () => {
  const onSend = mount();
  type('금요일로 미룰게요');
  for (const away of [-60, 70]) pressLifted('composer-send', away);
  expect(onSend).not.toHaveBeenCalled();
  // 다음 손가락은 처음부터 다시 잰다.
  pressLifted('composer-send', 0);
  expect(onSend).toHaveBeenCalledTimes(1);
});
