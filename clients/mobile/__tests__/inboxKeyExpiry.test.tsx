import {focusManager} from '@tanstack/react-query';
import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';
import {HIDDEN, openHome, sent, world} from './fixtures/homeServer';
import {installAppClock, jsonResponse, settle, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const card = () => screen.queryByTestId('inbox-key-expiry');
const press = (id: string) => fireEvent.press(screen.getByTestId(id));
const resume = async () => {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await settle(500);
};

it('설치 운영자에게 홈 카드 없이 한 건을 센다. 폰에는 교체 단추가 없고 교체 뒤 돌아오면 사라진다', async () => {
  let expires: number | undefined = Date.now() - 1000;
  const state = world({role: 'member', answer: ({path}) => {
    const key = {baseUrl: 'https://openrouter.ai/api/v1', bearerLast4: 'abcd'};
    if (path === '/v1/provider/link') return jsonResponse(200, key);
    if (path === '/v1/provider/link/chain') return jsonResponse(200, {entries: [
      {...key, position: 1, enabled: true, keyExpiresAtMs: expires},
    ]});
    return undefined;
  }});
  await openHome(state);
  await waitFor(() => expect(screen.getByTestId('tab-dot-inbox', HIDDEN)).toHaveTextContent('1'));
  expect(screen.queryByTestId('home-waiting')).toBeNull();
  expect(card()).toBeNull();
  press('tab-inbox');
  await waitFor(() => expect(card()).toHaveTextContent('OpenRouter 키가 끝났어요'));
  expect(within(card()!).queryAllByRole('button')).toHaveLength(0);
  for (const id of ['inbox-tab-count-needs-action', 'inbox-section-todo-count']) {
    expect(screen.getByTestId(id)).toHaveTextContent('1');
  }
  press('inbox-tab-needs-action');
  await settle(500);
  expect(screen.getByTestId('inbox-section-active-todo-count')).toHaveTextContent('1');
  expect(screen.getAllByTestId('inbox-key-expiry')).toHaveLength(1);
  expect(sent(state, 'GET', '/provider/link')).toHaveLength(1);
  expires = undefined;
  await resume();
  expect(sent(state, 'GET', '/provider/link/chain')).toHaveLength(2);
  expect(card()).toBeNull();
  expect(screen.queryByTestId('tab-dot-inbox')).toBeNull();
  expect(screen.queryByTestId('inbox-tab-count-needs-action')).toBeNull();
});

it('공간 관리자라도 403을 받으면 한 번만 묻고 예비 키는 읽지 않는다', async () => {
  const state = world({role: 'admin', answer: ({path}) =>
    path === '/v1/provider/link' ? jsonResponse(403, {}) : undefined});
  await openHome(state);
  await settle(500);
  press('tab-inbox');
  await resume();
  expect(sent(state, 'GET', '/provider/link')).toHaveLength(1);
  expect(sent(state, 'GET', '/provider/link/chain')).toHaveLength(0);
  expect(card()).toBeNull();
  expect(screen.queryByTestId('tab-dot-inbox')).toBeNull();
});
