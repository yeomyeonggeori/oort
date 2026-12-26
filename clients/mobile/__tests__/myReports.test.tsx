import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {act, fireEvent, screen, waitFor, within} from '@testing-library/react-native';
import {Linking} from 'react-native';

import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import * as hiddenStore from '../src/features/moderation/hiddenStore';
import {JIAN, launch, ME, world, type HomeWorld} from './fixtures/homeServer';
import {drainRender, installAppClock, jsonResponse, settle, SHELL_WAIT_TEST_TIMEOUT_MS, WS_ID} from './testkit';

// 설정의 「내가 한 신고」 (ADR-0241 D5 · D11). 진짜 셸의 설정 화면이고, 가리기와 같은 신고 목록 하나를 읽는다. 서버만 가짜다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
const HOUR = 3_600_000;
const OPS = 'https://ops.example.test';
const row = (kind: string, id: string, ago: number, state: string, operatorContactUrl?: string) => ({target: {kind, id}, reportedAtMs: Date.now() - ago, state, operatorContactUrl});

let mine: {status: number; reports: object[]};
beforeEach(() => {
  installAppClock();
  mine = {status: 200, reports: []};
});
afterEach(async () => {
  await drainRender();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const answer: HomeWorld['answer'] = ({path}) =>
  path.endsWith('/moderation/reports/mine') ? (mine.status === 200 ? jsonResponse(200, {reports: mine.reports}) : jsonResponse(mine.status, {error: {code: 'x', message: 'x'}})) : undefined;
async function settings() {
  const shown = launch(world({answer}), {settings: true});
  await screen.findByTestId('settings-about-card');
  await settle(100);
  return shown;
}
async function open() {
  const shown = await settings();
  fireEvent.press(await screen.findByTestId('settings-my-reports-row'));
  await screen.findByTestId('settings-my-reports-page');
  await settle(200);
  return shown;
}
const labels = () => screen.queryAllByTestId('my-report').map(({props}) => props.accessibilityLabel);

it('무엇을 · 언제 · 상태 넷이 서고, 문의처는 서버가 준 줄에만 선다. 신고한 글의 말은 다시 보이지 않는다', async () => {
  const link = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
  mine.reports = [row('message', 'm-ch-box', 0, 'received'), row('member', JIAN, 5 * HOUR, 'no_viewer', OPS), row('expression', 'e', 6 * HOUR, 'handled'), row('member', 'gone', 7 * HOUR, 'expired', OPS)];
  await open();
  expect(labels()).toEqual(['글, 방금 신고, 받았어요', '백지안, 5시간 전 신고, 볼 사람이 없어요', '이모티콘, 6시간 전 신고, 처리했어요', '떠난 멤버, 7시간 전 신고, 기간이 지났어요']);
  expect(within(screen.getByTestId('settings-my-reports-page')).queryByText(/안내문만 정해지면/)).toBeNull();
  const contacts = screen.getAllByTestId('report-contact');
  expect([contacts.length, screen.queryAllByTestId('report-contact-address').length]).toEqual([2, 0]);
  await settle(CONFIRM_ARM_MS + 40);
  fireEvent.press(contacts[0]!);
  expect(link).toHaveBeenCalledWith(OPS);
});

it('관리자가 끝내면 새로 열지 않아도 상태가 바뀐다', async () => {
  mine.reports = [row('message', 'm-1', 0, 'received')];
  const {client} = await open();
  expect(labels()).toEqual(['글, 방금 신고, 받았어요']);
  mine.reports = [row('message', 'm-1', 0, 'handled')];
  // 신호가 오면 `HiddenProvider`가 이 목록을 다시 읽는다(`hiddenProvider.test`). 여기는 같은 목록을 보는지다.
  await act(async () => void client.refetchQueries({predicate: ({queryKey}) => JSON.stringify(queryKey).includes('moderation')}));
  await waitFor(() => expect(labels()).toEqual(['글, 방금 신고, 처리했어요']));
});

it('신고가 없는 옛 서버(404)에서는 줄이 없고, 있는 서버면 빈 목록이라고 말한다', async () => {
  mine.status = 404;
  await settings();
  expect(screen.queryByTestId('settings-my-reports-row')).toBeNull();
  await drainRender();
  mine.status = 200;
  await open();
  expect(within(screen.getByTestId('settings-my-reports-page')).getByText('신고한 것이 없어요')).toBeTruthy();
});

it('못 읽었으면 「신고한 것이 없어요」가 아니라 못 읽었다고 말하고, 다시 시도하면 읽는다', async () => {
  mine = {status: 500, reports: [row('message', 'm-1', 0, 'handled')]};
  // 전에 읽어 둔 목록이 있는 폰이다: 신고를 받는 서버인 것은 안다.
  jest.spyOn(hiddenStore, 'forgetHidden').mockImplementation(() => hiddenStore.storeHidden(`${WS_ID}:${ME}`.toLowerCase(), []));
  await open();
  expect([screen.queryByTestId('my-reports-empty'), screen.getByTestId('my-reports-failed')]).toEqual([null, expect.anything()]);
  expect(screen.getByText(/신고를 불러오지 못했어요/)).toBeTruthy();
  mine.status = 200;
  fireEvent.press(within(screen.getByTestId('my-reports-failed')).getByRole('button'));
  await waitFor(() => expect(labels()).toEqual(['글, 방금 신고, 처리했어요']));
});
