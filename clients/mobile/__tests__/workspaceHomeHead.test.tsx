import {fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {Animated} from 'react-native';

import '../src/boot/polyfills';

import {HomeHead} from '../src/features/home/latest/HomeHead';
import type {HomePanes} from '../src/features/home/latest/useHomePanes';

// 홈의 이름 자리 (#4289): 로고와 같은 문이고, 둘 이상일 때만 ⌄ 가 선다. 낭독에는 제목 하나로 남는다(단추는 옆의 로고 하나).

const panes = {pane: 'people', go: jest.fn(), x: new Animated.Value(0), width: 390} as unknown as HomePanes;
const head = (over: Partial<React.ComponentProps<typeof HomeHead>> = {}) =>
  render(<HomeHead name="아침상자" spokenName="아침상자, 워크스페이스" many panes={panes} unread={{people: 0, rooms: 0}} {...over} />);
const mark = () => screen.queryByTestId('home-title-many', {includeHiddenElements: true});

it('이름을 누르면 시트를 연다. 낭독에서는 단추가 아니라 화면의 제목이다', () => {
  const onOpenWorkspaces = jest.fn();
  head({onOpenWorkspaces});
  fireEvent.press(screen.getByTestId('home-title-open'));
  expect(onOpenWorkspaces).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('home-title-open').props.accessible).toBe(false);
  expect(screen.getByTestId('home-title').props).toMatchObject({accessibilityRole: 'header', accessibilityLabel: '아침상자, 워크스페이스'});
});

it('⌄ 는 워크스페이스가 둘 이상이고 이름을 알 때만 선다', () => {
  head();
  expect(mark()).toBeTruthy();
  screen.rerender(<HomeHead name="아침상자" spokenName="아침상자" many={false} panes={panes} unread={{people: 0, rooms: 0}} />);
  expect(mark()).toBeNull();
  screen.rerender(<HomeHead name="" spokenName="워크스페이스" many panes={panes} unread={{people: 0, rooms: 0}} />);
  expect(mark()).toBeNull();
});
