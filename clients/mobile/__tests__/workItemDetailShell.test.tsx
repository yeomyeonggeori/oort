import {screen, waitFor} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {item, openShell, world} from './fixtures/workServer';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// 셸의 업무 층(#7267 · #8202). 목록은 하단 줄의 탭이고(#8126) 업무 하나는 그 위의 층이다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('알림이나 링크로 연 업무는 목록 없이도 선다', async () => {
  openShell(world({items: [item(7, {title: '업무 일곱'})]}), {workItem: {number: 7}});
  await waitFor(() => expect(screen.getByText('업무 일곱')).toBeTruthy());
  expect(screen.queryByTestId('work-items-title', {includeHiddenElements: true})).toBeNull();
});

it('목록 위에 상세가 서면 낭독은 상세만 읽는다', async () => {
  openShell(world({items: [item(7)]}), {tab: 'work', workItem: {number: 7}});
  await waitFor(() => expect(screen.getByTestId('work-item-pane')).toBeTruthy());
  expect(screen.getByTestId('work-item-pane').props.accessibilityViewIsModal).toBe(true);
  // 밑의 목록은 마운트된 채 낭독에서 빠진다.
  await waitFor(() => expect(screen.getByTestId('work-items-list', {includeHiddenElements: true})).toBeTruthy());
  expect(screen.queryByTestId('work-items-list')).toBeNull();
});
