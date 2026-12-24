import {fireEvent, screen, waitFor, within} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {LATEST_HOME} from '../src/features/home/latest/layout';
import {flow, item, openShell, world, type WorkWorld} from './fixtures/workServer';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS, settle} from './testkit';

// 「내 업무」로 들어가는 홈의 한 줄 (#8202). 셸 전체를 세우고 가짜는 서버의 답뿐이다. 서버가 기능을 켜지 않았으면 줄이 없어야 한다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  LATEST_HOME.on = false;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const two = () => [item(1), item(2, {flow: flow({reviewerMemberId: undefined, held: true})}), item(3, {state: 'done'})];
const entry = () => screen.queryByTestId('home-my-work');
const settled = async (state: WorkWorld) => {
  openShell(state);
  await waitFor(() => expect(state.reads.some(url => url.includes('/projects'))).toBe(true));
  await settle(2_000);
};

describe.each([['지금 홈', false], ['새 홈', true]])('%s', (_name, latest) => {
  beforeEach(() => {
    LATEST_HOME.on = latest;
  });

  it('열린 업무의 수와 함께 서고, 누르면 목록이, 뒤로 가면 홈이 선다', async () => {
    openShell(world({items: two()}));
    await waitFor(() => expect(within(entry()!).getByText('내 업무 2')).toBeTruthy());
    fireEvent.press(entry()!);
    await waitFor(() => expect(screen.getByTestId('work-items-list')).toBeTruthy());
    fireEvent.press(screen.getByTestId('work-items-back'));
    await waitFor(() => expect(screen.queryByTestId('my-work-pane')).toBeNull());
    expect(entry()).toBeTruthy();
  });

  it('기능을 켜지 않은 서버에는 서지 않고, 업무도 묻지 않는다', async () => {
    const state = world({projects: null});
    await settled(state);
    expect(entry()).toBeNull();
    expect(state.reads.some(url => url.includes('/work-items'))).toBe(false);
  });

  it('게스트에게는 서지 않는다', async () => {
    await settled(world({projects: [], guest: true}));
    expect(entry()).toBeNull();
  });
});

it('보관한 프로젝트의 업무는 수에 넣지 않는다', async () => {
  const OLD = 'eeeeeeee-1111-4111-8111-111111111111';
  const state = world({items: [...two(), item(4, {projectId: OLD}), item(5, {projectId: OLD})]});
  state.projects = [...state.projects!, {...state.projects![0], id: OLD, state: 'archived'}];
  openShell(state);
  await waitFor(() => expect(within(entry()!).getByText('내 업무 2')).toBeTruthy());
});

it('수를 모르면 0이라고 하지 않는다', async () => {
  const state = world({broken: {'/work-items': 500}});
  await settled(state);
  expect(within(entry()!).getByText('내 업무')).toBeTruthy();
});

it('＋ 메뉴의 「작업」은 전과 같은 작업 목록을 연다', async () => {
  openShell(world());
  await waitFor(() => expect(screen.getByTestId('shell-plus')).toBeTruthy());
  fireEvent.press(screen.getByTestId('shell-plus'));
  fireEvent.press(screen.getByTestId('plus-menu-work'));
  await waitFor(() => expect(screen.getByTestId('work-title')).toBeTruthy());
  expect(screen.queryByTestId('work-items-title')).toBeNull();
});
