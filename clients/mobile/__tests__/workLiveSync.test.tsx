import {readStateRailChannelName, TEAM_MEMORY_ADMIN_NOTIFIED_EVENT} from '@momo/core/features/inbox/serverInbox';
import {focusManager} from '@tanstack/react-query';
import {act, fireEvent, screen, waitFor} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {createQueryClient} from '../src/query/queryClient';
import {RETURN_MS} from '../src/features/workItems/WorkLiveSync';
import {flow, item, ME, openShell, PROJECT, world, type WorkWorld} from './fixtures/workServer';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS, settle} from './testkit';

// 업무의 실시간 신호 (#8202, ADR-0236 D10). 신호에는 번호와 id뿐이라, 화면에 서는 것은 늘 서버에 다시 물은 답이다. 진짜 셸 위에서 재고, 가짜는 서버의
// 답과 소켓뿐이다.

interface FakeSubscription {
  __emit: (event: string, ctx: unknown) => void;
  __subscribed: (options?: {recovered?: boolean}) => void;
}
const socket = jest.requireMock('centrifuge') as {__clients: {getSubscription: (name: string) => FakeSubscription | null}[]; __reset: () => void};
const mine = () => socket.__clients.at(-1)?.getSubscription(readStateRailChannelName(ME)) ?? null;
/** 신호에 다른 글이 실려 와도 읽지 않는다. */
const frame = (number: number, over: Record<string, unknown> = {}) => ({
  type: 'work_item.changed', v: 1, payload: {project_id: PROJECT, work_item_id: `wi-${number}`, work_item_number: number, title: '신호에 실린 제목'}, ...over,
});
const signal = (...frames: unknown[]) => act(async () => {
  for (const data of frames) mine()!.__emit('publication', {data});
  await jest.advanceTimersByTimeAsync(300);
});

const confirmation = {number: 12, title: '환불 화면 만들기', projectId: PROJECT, projectName: '결제', stageName: '확인', stepId: 'step-4', requestedAt: new Date(0).toISOString()};
const reads = (state: WorkWorld, end: string) => state.reads.filter(url => url.split('?')[0]!.endsWith(end)).length;
const badge = () => screen.queryByTestId('tab-dot-inbox');

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => {
  installAppClock();
  socket.__reset();
});
afterEach(() => {
  act(() => focusManager.setFocused(undefined));
  jest.useRealTimers();
  jest.restoreAllMocks();
});

/** 셸이 서고, 처음 이어지며 다시 읽은 것까지 끝났다. */
async function open(state: WorkWorld, nav: Parameters<typeof openShell>[1] = {}) {
  // 제품의 읽기 규칙 그대로다: 앞으로 올 때 스스로 다시 읽지 않아서, 다시 묻는 것은 재려는 그것뿐이다.
  const shell = openShell(state, nav, createQueryClient());
  await waitFor(() => expect(mine()).toBeTruthy());
  await settle(RETURN_MS + 1_000);
  return shell;
}

it('인박스를 열어 둔 채 새 확인이 오면, 누르지 않아도 줄과 탭의 수가 선다', async () => {
  const state = world();
  await open(state);
  fireEvent.press(screen.getByTestId('tab-inbox'));
  await settle(1_000);
  expect(badge()).toBeNull();
  state.confirmations = [confirmation];
  await signal(frame(12));
  await waitFor(() => expect(screen.getByTestId('work-confirm-row-step-4')).toBeTruthy());
  expect(badge()).toHaveTextContent('1');
  // 줄의 글은 서버의 답이다.
  expect(screen.queryByText('신호에 실린 제목')).toBeNull();
  // 남이 정하면 그것도 신호 하나로 사라진다.
  state.confirmations = [];
  await signal(frame(12));
  await waitFor(() => expect(screen.queryByTestId('work-confirm-row-step-4')).toBeNull());
  expect(badge()).toBeNull();
});

it('팀 기억 알림이 오면 인박스의 줄과 탭의 수가 함께 선다 (#8126)', async () => {
  const state = {...world(), notices: [] as Record<string, unknown>[]};
  await open(state);
  fireEvent.press(screen.getByTestId('tab-inbox'));
  await settle(1_000);
  expect(badge()).toBeNull();
  state.notices.push({id: 'tm-1', kind: 'agent_default_ask', summaryLine: '정해 주세요', createdAt: new Date(0).toISOString(), readAt: null});
  await signal({type: TEAM_MEMORY_ADMIN_NOTIFIED_EVENT, v: 1, payload: {}});
  await waitFor(() => expect(screen.getByTestId('agent-default-ask')).toBeTruthy());
  expect(badge()).toHaveTextContent('1');
  expect(screen.getByTestId('inbox-section-todo-count')).toHaveTextContent('1');
  state.notices = [];
  await signal({type: TEAM_MEMORY_ADMIN_NOTIFIED_EVENT, v: 1, payload: {}});
  await waitFor(() => expect(screen.queryByTestId('agent-default-ask')).toBeNull());
  expect(badge()).toBeNull();
});

it('여럿이 한꺼번에 오면 한 번만 묻고, 끊이지 않고 와도 미루지 않는다', async () => {
  const state = world();
  await open(state);
  const before = reads(state, '/inbox');
  await signal(frame(1), frame(2), frame(3));
  expect(reads(state, '/inbox')).toBe(before + 1);
  for (let i = 0; i < 20; i += 1) {
    await act(async () => {
      mine()!.__emit('publication', {data: frame(i + 1)});
      await jest.advanceTimersByTimeAsync(100);
    });
  }
  expect(reads(state, '/inbox')).toBeGreaterThan(before + 3);
});

it('업무의 것이 아닌 신호에는 묻지 않는다', async () => {
  const state = world();
  await open(state);
  const before = state.reads.length;
  await signal(frame(1, {type: 'read_state.updated'}), frame(1, {payload: {work_item_number: 1}}), null);
  expect(state.reads).toHaveLength(before);
});

it('열어 둔 업무는 그 업무의 신호에 단계까지 다시 읽고, 남의 업무의 신호에는 단계를 묻지 않는다', async () => {
  const state = world({items: [item(12, {flow: flow({reviewerMemberId: undefined, stepId: 'step-4', held: true})})]});
  await open(state, {tab: 'work', workItem: {number: 12}});
  await waitFor(() => expect(screen.getByTestId('work-now-says')).toBeTruthy());
  const before = reads(state, '/steps');
  await signal(frame(7));
  expect(reads(state, '/steps')).toBe(before);
  state.items = [item(12)];
  await signal(frame(12));
  await waitFor(() => expect(screen.getByTestId('work-confirm-headline')).toHaveTextContent('확인할 차례예요'));
  expect(reads(state, '/steps')).toBeGreaterThan(before);
});

describe('놓친 신호', () => {
  it('뒤에 있는 동안에는 묻지 않고, 돌아오면 한 번 묻는다', async () => {
    const state = world();
    await open(state);
    act(() => focusManager.setFocused(false));
    const before = reads(state, '/inbox');
    state.confirmations = [confirmation];
    await signal(frame(12), frame(13));
    await settle(60_000);
    expect(reads(state, '/inbox')).toBe(before);
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(RETURN_MS + 1_000);
    });
    expect(reads(state, '/inbox')).toBe(before + 1);
    expect(badge()).toHaveTextContent('1');
  });

  it.each([
    ['인박스', {tab: 'work'}, 'tab-inbox', ['/inbox?limit=1', '/work-items?view=mine_or_confirm', '/projects?state=active']],
    ['업무 상세', {tab: 'work', workItem: {number: 12}}, null, ['/inbox?limit=1', '/work-items?view=mine_or_confirm', '/projects?state=active', '/work-items/12', '/work-items/12/steps', '/work-items/12/links']],
  ] as const)('%s가 열려 있으면 소켓이 다시 이어지며 돌아와도, 열린 것마다 한 번씩만 묻는다', async (_name, nav, tab, asked) => {
    const state = world();
    await open(state, nav);
    if (tab !== null) fireEvent.press(screen.getByTestId(tab));
    await settle(20_000);
    act(() => focusManager.setFocused(false));
    await settle(60_000);
    const from = state.reads.length;
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(80);
      mine()!.__subscribed({recovered: false});
      await jest.advanceTimersByTimeAsync(RETURN_MS + 1_000);
    });
    const now = state.reads.slice(from);
    const counts = asked.map(path => [path, now.filter(url => (path.includes('?') ? url.includes(path) : url.split('?')[0]!.endsWith(path))).length]);
    expect(counts).toEqual(asked.map(path => [path, 1]));
  });

  it('끊겼다 다시 이어지면, 신호가 없어도 홈에 선 채로 수가 바뀐다', async () => {
    const state = world();
    await open(state);
    state.confirmations = [confirmation];
    await settle(5_000);
    expect(badge()).toBeNull();
    await act(async () => {
      mine()!.__subscribed({recovered: false});
      await jest.advanceTimersByTimeAsync(300);
    });
    await waitFor(() => expect(badge()).toHaveTextContent('1'));
  });
});
