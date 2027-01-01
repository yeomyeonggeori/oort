import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {fireEvent, screen, waitFor, within} from '@testing-library/react-native';

import {JIAN, launch, world, type HomeWorld} from './fixtures/homeServer';
import {drainRender, installAppClock, jsonResponse, settle, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// 설정의 「차단한 사람」 (ADR-0241 D6 · D11). 진짜 셸의 설정 화면이고, 가리기와 같은 차단 목록 하나를 읽는다. 서버만 가짜이고 차단한 사람을 기억한다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
const GONE = '99999999-1111-4111-8111-111111111111';
let blocked: string[];
let status: number;
let remove: number;
let changes: string[];
beforeEach(() => {
  installAppClock();
  blocked = [];
  status = 200;
  remove = 204;
  changes = [];
});
afterEach(async () => {
  await drainRender();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const answer: HomeWorld['answer'] = ({method, path}) => {
  const at = path.indexOf('/members/me/blocks');
  if (at < 0) return undefined;
  if (status !== 200) return jsonResponse(status, {error: {code: 'x', message: 'x'}});
  const target = path.slice(at + '/members/me/blocks/'.length);
  if (target === '') return jsonResponse(200, {blocks: blocked.map(memberId => ({memberId, blockedAtMs: 1}))});
  changes.push(`${method} ${target}`);
  if (remove === 204) blocked = blocked.filter(id => id !== target);
  return jsonResponse(remove, {});
};
async function settings() {
  launch(world({answer}), {settings: true});
  await screen.findByTestId('settings-about-card');
  await settle(100);
}
async function open() {
  await settings();
  fireEvent.press(await screen.findByTestId('settings-blocked-row'));
  await screen.findByTestId('settings-blocked-page');
  await settle(200);
}
const rows = () => screen.queryAllByTestId('blocked-person');

it('이름과 「차단 풀기」가 서고, 떠난 사람은 「떠난 멤버」다. 풀면 그 줄만 사라진다', async () => {
  blocked = [JIAN, GONE];
  await open();
  expect(rows().map(row => within(row).getByTestId('blocked-undo').props.accessibilityLabel)).toEqual(['백지안, 차단 풀기', '떠난 멤버, 차단 풀기']);
  expect(rows()[1]).toHaveTextContent(/떠난 멤버/);
  fireEvent.press(within(rows()[1]!).getByTestId('blocked-undo'));
  await waitFor(() => expect(rows()).toHaveLength(1));
  expect(rows()[0]).toHaveTextContent(/백지안/);
  expect(changes).toEqual([`DELETE ${GONE}`]);
});

it('아무도 없으면 그렇다고 말한다', async () => {
  await open();
  expect(screen.getByTestId('blocked-empty')).toHaveTextContent('차단한 사람이 없어요');
});

it('못 풀었으면 그 줄이 남고 까닭을 말한다', async () => {
  blocked = [JIAN];
  remove = 500;
  await open();
  fireEvent.press(screen.getByTestId('blocked-undo'));
  await settle(200);
  expect(screen.getByTestId('blocked-error')).toHaveTextContent('차단을 풀지 못했어요');
  expect(rows()).toHaveLength(1);
});

it('차단이 없는 옛 서버(404)에서는 줄이 없다', async () => {
  status = 404;
  await settings();
  expect(screen.queryByTestId('settings-blocked-row')).toBeNull();
});
