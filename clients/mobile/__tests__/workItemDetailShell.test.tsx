import {screen, waitFor} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {item, openShell, world} from './fixtures/workServer';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// 셸의 업무 층(#7267 · #8202). 목록 위에 선 상세 밑의 목록은 모달 경계가 아니다: 경계로 남으면 iOS가 위의 상세를 낭독에서 뺀다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('알림이나 링크로 연 업무는 목록 없이도 선다', async () => {
  openShell(world({items: [item(7, {title: '업무 일곱'})]}), {workItem: {number: 7}});
  await waitFor(() => expect(screen.getByText('업무 일곱')).toBeTruthy());
  expect(screen.queryByTestId('my-work-pane')).toBeNull();
});

it('목록 위에 상세가 서면 낭독의 경계는 상세 하나다', async () => {
  openShell(world({items: [item(7)]}), {myWork: true, workItem: {number: 7}});
  await waitFor(() => expect(screen.getByTestId('work-item-pane')).toBeTruthy());
  expect(screen.getByTestId('my-work-pane', {includeHiddenElements: true}).props.accessibilityViewIsModal).toBe(false);
  expect(screen.getByTestId('work-item-pane').props.accessibilityViewIsModal).toBe(true);
});
