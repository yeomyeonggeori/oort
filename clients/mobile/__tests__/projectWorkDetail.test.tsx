import {projectQueryKeys} from '@momo/core/features/projects/api';
import {workItemQueryKeys} from '@momo/core/features/workItems/api';
import {act, fireEvent, screen, waitFor, within} from '@testing-library/react-native';
import {AccessibilityInfo, Linking, ScrollView} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {connect, flow, handler, item, LEAD, ME, MOA, NOTE, openShell, PROJECT, refuse, RUMI, stageId, step, world, type WorkWorld} from './fixtures/workServer';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS, settle, WS_ID} from './testkit';

// 프로젝트 업무의 상세 (#8202, 확정 시안 B, ADR-0236 D5 ~ D8 · D13). 진짜 셸 위에서 잰다. 가짜는 서버의 답뿐이고, 답하면 서버처럼 다음 단계로 넘어간다.
// 틀리면 남의 결정을 대신 보내거나 묻지 않고 보내게 되는 것부터 잰다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  connect(true);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const has = (id: string) => screen.queryByTestId(id) !== null;
const press = (id: string) => fireEvent.press(screen.getByTestId(id));
/** 화면이 다시 그려지기 전의 두 번 누름. 단추가 잠기는 것으로는 막히지 않는다. */
const pressTwice = (id: string) => act(() => {
  press(id);
  press(id);
});
const text = (id: string) => String(screen.getByTestId(id).props.children);
const label = (id: string) => String(screen.getByTestId(id).props.accessibilityLabel);
/** 묻는 단추가 누름을 받기 시작할 때까지. */
const arm = () => settle(CONFIRM_ARM_MS);
async function open(state: WorkWorld, ready = 'work-item-heading', number = 12) {
  const shell = openShell(state, {myWork: true, workItem: {number}});
  await waitFor(() => expect(has(ready)).toBe(true));
  return shell;
}
const lead = (state: WorkWorld) => {
  state.detail = {...state.detail, project: {...(state.detail.project as object), myRole: 'lead'}};
  return state;
};
const only = (over: Record<string, unknown>) => [item(12, over)];

describe('확인 카드', () => {
  it('확인할 사람인 나에게 근거와 함께 서고, 승인은 한 번 더 묻고 한 번만 보낸다', async () => {
    const state = world();
    const {client} = await open(state);
    expect(text('work-confirm-headline')).toBe('확인할 차례예요');
    for (const words of Object.values(NOTE)) expect(within(screen.getByTestId('work-confirm-note')).getByText(words)).toBeTruthy();
    const mine = client.getQueryState(projectQueryKeys.mine(WS_ID))!.dataUpdateCount;

    press('work-approve');
    expect(state.writes).toEqual([]);
    // 「승인」을 이어 누른 손가락이 막 선 「승인하기」에 닿아도 보내지 않는다.
    press('work-approve-send');
    await settle(CONFIRM_ARM_MS - 1);
    press('work-approve-send');
    expect(state.writes).toEqual([]);

    await arm();
    pressTwice('work-approve-send');
    await waitFor(() => expect(text('work-settled-headline')).toBe('승인했어요'));
    expect(state.writes).toEqual([{method: 'POST', path: `/v1/workspaces/${WS_ID}/work-items/12/confirm`, body: {stepId: 'step-4', decision: 'pass'}}]);
    // 답한 자리에는 답하는 단추가 없고, 본 근거는 그대로 남는다.
    expect(has('work-approve') || has('work-return') || has('work-approve-send')).toBe(false);
    expect(within(screen.getByTestId('work-settled')).getByText(NOTE.done)).toBeTruthy();
    // 단계 길은 서버의 사실대로 다음으로 넘어가고, 밑의 목록도 다시 읽는다.
    await waitFor(() => expect(label('work-path-4')).toBe('출시, 모아, 지금'));
    await waitFor(() => expect(client.getQueryState(projectQueryKeys.mine(WS_ID))!.dataUpdateCount).toBeGreaterThan(mine));
  });

  it('취소하면 보내지 않고 처음으로 돌아온다', async () => {
    const state = world();
    await open(state);
    press('work-approve');
    press('work-approve-cancel');
    expect(has('work-approve')).toBe(true);
    press('work-return');
    press('work-return-cancel');
    await settle(1_000);
    expect(has('work-approve')).toBe(true);
    expect(state.writes).toEqual([]);
  });

  it('수정 요청은 까닭을 써야 보내진다', async () => {
    const state = world();
    await open(state);
    press('work-return');
    await arm();
    fireEvent.changeText(screen.getByTestId('work-return-reason'), '   ');
    press('work-return-send');
    fireEvent(screen.getByTestId('work-return-reason'), 'submitEditing');
    expect(state.writes).toEqual([]);
    fireEvent.changeText(screen.getByTestId('work-return-reason'), ' 취소한 주문은 막아 주세요 ');
    pressTwice('work-return-send');
    await waitFor(() => expect(text('work-settled-headline')).toBe('수정을 요청했어요'));
    expect(state.writes.map(write => write.body)).toEqual([{stepId: 'step-4', decision: 'return', reason: '취소한 주문은 막아 주세요'}]);
  });

  it.each([
    ['담당이어도', (state: WorkWorld) => state],
    ['이끄는 사람이어도', lead],
  ])('%s 확인할 사람이 아니면 누구를 기다리는지만 보이고 답하는 단추가 없다', async (_name, as) => {
    await open(as(world({items: only({flow: flow({reviewerMemberId: LEAD})})})));
    expect(text('work-confirm-headline')).toContain('윤서아');
    expect(has('work-confirm-note')).toBe(true);
    expect(has('work-approve') || has('work-return')).toBe(false);
  });

  it('보관한 프로젝트에서는 내 확인이었어도 답할 수 없다', async () => {
    const state = world();
    state.detail = {...state.detail, project: {...(state.detail.project as object), state: 'archived'}};
    await open(state);
    expect(has('work-approve') || has('work-return')).toBe(false);
    expect(text('work-now-says')).toBe('보관한 프로젝트예요');
    expect(has('work-now-archived')).toBe(false);
  });

  it('보관한 프로젝트의 업무도 웹처럼 지금의 사실을 말하고, 바꿀 수 없는 빈 값은 비어 있다고 한다', async () => {
    const state = world({items: only({flow: flow({stageId: stageId(1), stepId: 'step-2', reviewerMemberId: undefined, held: true})})});
    state.detail = {...state.detail, project: {...(state.detail.project as object), state: 'archived'}};
    await open(state);
    expect(text('work-now-says')).toBe('하고 있어요');
    expect(text('work-now-archived')).toBe('보관한 프로젝트예요');
    expect(has('work-release')).toBe(false);
    expect(label('work-property-priority')).toBe('우선순위, 비어 있음, 보관한 프로젝트예요');
  });

  it('프로젝트를 읽지 못했으면 답하는 단추를 내지 않고 다시 읽게 한다', async () => {
    const state = world({broken: {[`/projects/${PROJECT}`]: 500}});
    await open(state);
    expect(has('work-item-partial')).toBe(true);
    expect(has('work-approve')).toBe(false);
    state.broken = {};
    fireEvent.press(within(screen.getByTestId('work-item-partial')).getByRole('button'));
    await waitFor(() => expect(has('work-approve')).toBe(true));
    expect(has('work-item-partial')).toBe(false);
  });

  it('근거를 읽지 못하면 없다고 하지 않고, 읽은 뒤에야 답할 수 있다', async () => {
    const state = world({broken: {'/steps': 500}});
    await open(state);
    expect(has('work-confirm-unread')).toBe(true);
    expect(has('work-approve')).toBe(false);
    state.broken = {};
    press('work-confirm-reread');
    await waitFor(() => expect(has('work-approve')).toBe(true));
    expect(within(screen.getByTestId('work-confirm-note')).getByText(NOTE.done)).toBeTruthy();
  });

  it('받아 둔 줄이 앞의 확인의 것이면 그 쪽지를 근거로 대지 않는다', async () => {
    const state = world();
    const fresh = state.steps;
    state.steps = [step(4, {id: 'older', actor: 'person', reviewerMemberId: ME, outcome: 'open'}), step(3, {note: {done: '앞 확인의 쪽지'}})];
    await open(state);
    expect(has('work-approve')).toBe(false);
    expect(screen.queryByText('앞 확인의 쪽지')).toBeNull();
    state.steps = fresh;
    press('work-confirm-reread');
    await waitFor(() => expect(has('work-approve')).toBe(true));
  });

  it('남이 먼저 정했으면 실패가 아니라 이미 정해졌다고 말한다', async () => {
    const state = world({answer: () => refuse(409, 'work_item_step_closed')});
    await open(state);
    press('work-approve');
    await arm();
    press('work-approve-send');
    await waitFor(() => expect(text('work-settled-headline')).toBe('이미 정해졌어요'));
    expect(has('work-now-failure')).toBe(false);
  });

  it('보내지 못했으면 묻던 자리에서 말하고, 다시 보낼 수 있다', async () => {
    const state = world({answer: () => refuse(500, 'internal')});
    await open(state);
    press('work-approve');
    await arm();
    press('work-approve-send');
    await waitFor(() => expect(has('work-now-failure')).toBe(true));
    state.answer = undefined;
    press('work-approve-send');
    await waitFor(() => expect(text('work-settled-headline')).toBe('승인했어요'));
    expect(state.writes).toHaveLength(2);
  });

  it('연결이 없으면 답하는 단추 대신 그 말이 선다', async () => {
    await open(world());
    connect(false);
    await waitFor(() => expect(has('work-confirm-offline')).toBe(true));
    expect(has('work-approve') || has('work-return')).toBe(false);
  });
});

describe('다음으로', () => {
  const asks = (over = {}) => only({flow: flow({halt: 'ask', stageId: stageId(0), stepId: undefined, reviewerMemberId: undefined}), ...over});

  it('담당인 내가 누를 차례면 그 단추가 서고, 누르면 다음 단계로 간다', async () => {
    const state = world({items: asks()});
    await open(state);
    await arm();
    pressTwice('work-next-go');
    await waitFor(() => expect(has('work-settled')).toBe(true));
    expect(state.writes.map(write => write.path.split('/').at(-1))).toEqual(['next']);
  });

  it('내가 담당이 아니면 단추가 없다', async () => {
    await open(lead(world({items: asks({assigneeMemberId: LEAD})})));
    expect(has('work-next-go')).toBe(false);
    expect(text('work-now-says')).toContain('윤서아');
  });
});

describe('그만하기', () => {
  const held = (over = {}) => only({flow: flow({stageId: stageId(1), stepId: 'step-2', reviewerMemberId: undefined, held: true}), ...over});
  const steps = [step(2, {outcome: 'open', holderMemberId: ME}), step(1)];

  it('담당은 한 번 더 묻고 놓으며, 놓으면 맡길 수 있는 업무가 된다', async () => {
    const state = world({items: held(), steps});
    await open(state);
    expect(text('work-now-says')).toBe('하고 있어요');
    press('work-release');
    expect(has('work-release-ask')).toBe(true);
    press('work-release-send');
    expect(state.writes).toEqual([]);
    await arm();
    pressTwice('work-release-send');
    await waitFor(() => expect(text('work-now-says')).toBe('맡길 수 있음'));
    expect(state.writes.map(write => write.path.split('/').slice(-3))).toEqual([['steps', 'step-2', 'release']]);
    expect(has('work-release')).toBe(false);
  });

  it('취소하면 놓지 않는다', async () => {
    const state = world({items: held(), steps});
    await open(state);
    press('work-release');
    press('work-release-cancel');
    expect(has('work-release')).toBe(true);
    expect(state.writes).toEqual([]);
  });

  it('담당도 이끄는 사람도 아니면 단추가 없고, 이끄는 사람에게는 있다', async () => {
    const others = {items: held({assigneeMemberId: LEAD}), steps};
    await open(world(others));
    expect(has('work-release')).toBe(false);
    screen.unmount();
    await open(lead(world(others)));
    expect(has('work-release')).toBe(true);
  });

  it('그 사이 스스로 놓였으면 실패가 아니다', async () => {
    const state = world({items: held(), steps});
    await open(state);
    press('work-release');
    await arm();
    state.answer = () => {
      state.items = only({flow: flow({stageId: stageId(1), stepId: 'step-2', reviewerMemberId: undefined})});
      return refuse(409, 'work_item_step_closed');
    };
    press('work-release-send');
    await waitFor(() => expect(text('work-now-says')).toBe('맡길 수 있음'));
    expect(has('work-now-failure')).toBe(false);
  });
});

describe('받기', () => {
  const given = (over: Record<string, unknown> = {}, at: Record<string, unknown> = {}) =>
    only({flow: flow({stageId: stageId(1), stepId: 'step-2', reviewerMemberId: undefined, assigneeAccepted: false, ...at}), description: '주문 상세에서 바로 환불할 수 있게 해요.', ...over});

  it('남이 맡긴 업무는 글을 다 보인 아래에 받기 하나가 서고, 본 글의 판으로 한 번만 받는다', async () => {
    const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const state = world({items: given()});
    await open(state);
    expect(text('work-item-description')).toBe('주문 상세에서 바로 환불할 수 있게 해요.');
    expect(screen.getByTestId('work-item-description').props.numberOfLines).toBeUndefined();
    expect(text('work-take-headline')).toBe('아직 받지 않은 업무예요');
    // 「맡길 수 있음」이나 같은 말을 한 번 더 세우지 않는다.
    expect(has('work-now')).toBe(false);
    // 화면과 함께 막 선 단추에 이어 떨어진 누름은 받지 않는다.
    press('work-take-go');
    expect(state.writes).toEqual([]);
    await arm();
    pressTwice('work-take-go');
    await waitFor(() => expect(text('work-now-says')).toBe('맡길 수 있음'));
    expect(has('work-take')).toBe(false);
    expect(state.writes).toEqual([{method: 'POST', path: `/v1/workspaces/${WS_ID}/work-items/12/assignee/accept`, body: {textVersion: 'v1'}}]);
    expect(said).toHaveBeenCalledWith('받았어요');
  });

  it.each([
    ['내가 담당이 아니면', given({assigneeMemberId: LEAD})],
    ['이미 받았으면', given({}, {assigneeAccepted: true})],
    ['끝난 업무면', given({state: 'done', closedAtMs: 1})],
    ['취소한 업무면', given({state: 'cancelled', closedAtMs: 1})],
    ['글의 판을 모르면', given({}, {textVersion: undefined})],
  ])('%s 받기가 없다', async (_name, items) => {
    await open(world({items}));
    expect(has('work-now')).toBe(true);
    expect(has('work-take')).toBe(false);
  });

  it('보관한 프로젝트에서는 받지 않는다', async () => {
    const state = world({items: given()});
    state.detail = {...state.detail, project: {...(state.detail.project as object), state: 'archived'}};
    await open(state);
    expect(has('work-take')).toBe(false);
  });

  const CHANGED = '그 사이 글이 바뀌었어요. 다시 읽고 받아 주세요.';
  const reworded = (description: string, textVersion: string) => given({description}, {textVersion});
  /** 「읽고 받기」: 바뀐 글의 처음으로 가고, 받지는 않는다. 바뀐 화면 위로 이미 내려오던 누름은 어느 단추도 받지 않는다. */
  const reread = async (state: WorkWorld, writes: number) => {
    const scroll = jest.spyOn(ScrollView.prototype as unknown as {scrollTo: (to: unknown) => void}, 'scrollTo').mockClear().mockImplementation(() => undefined);
    expect(text('work-take-changed')).toBe(CHANGED);
    expect(label('work-take-reread')).toBe('읽고 받기');
    expect(has('work-take-go') || has('work-now-failure')).toBe(false);
    press('work-take-reread');
    expect(has('work-take-reread')).toBe(true);
    await arm();
    press('work-take-reread');
    expect(scroll.mock.calls).toEqual([[{y: 0, animated: true}]]);
    expect(has('work-take-changed')).toBe(false);
    press('work-take-go');
    expect(state.writes).toHaveLength(writes);
    await arm();
  };

  it('읽는 사이 글이 바뀌어 실시간으로 먼저 왔으면, 첫 누름은 받지 않고 바뀐 글로 데려간다', async () => {
    const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const state = world({items: given()});
    const {client} = await open(state);
    await arm();
    for (const [words, version] of [['예전 메일은 모두 지워요.', 'v2'], ['예전 메일은 남겨 둬요.', 'v3']]) {
      state.items = reworded(words, version);
      said.mockClear();
      await act(() => client.invalidateQueries({queryKey: workItemQueryKeys.one(WS_ID, 12)}));
      await waitFor(() => expect(text('work-item-description')).toBe(words));
      expect(said.mock.calls).toEqual([[CHANGED]]);
      await reread(state, 0);
    }
    press('work-take-go');
    await waitFor(() => expect(has('work-take')).toBe(false));
    expect(state.writes.map(write => write.body)).toEqual([{textVersion: 'v3'}]);
  });

  it('받은 업무를 읽는 동안 남이 글을 고쳐 받기가 풀리면, 새로 선 카드도 바뀐 글부터 읽게 한다', async () => {
    const state = world({items: given({}, {assigneeAccepted: true})});
    const {client} = await open(state);
    expect(has('work-take')).toBe(false);
    state.items = reworded('예전 메일은 모두 지워요.', 'v2');
    await act(() => client.invalidateQueries({queryKey: workItemQueryKeys.one(WS_ID, 12)}));
    await waitFor(() => expect(has('work-take')).toBe(true));
    await reread(state, 0);
    expect(has('work-take-go')).toBe(true);
  });

  it('누른 뒤에 바뀐 것을 알았으면 받지 않은 것이고, 같은 순서로 바뀐 글을 읽고 그 판으로 다시 받는다', async () => {
    const state = world({items: given()});
    await open(state);
    await arm();
    state.items = reworded('환불은 하루 안에만 되게 해요.', 'v2');
    press('work-take-go');
    await waitFor(() => expect(text('work-item-description')).toBe('환불은 하루 안에만 되게 해요.'));
    await reread(state, 1);
    press('work-take-go');
    await waitFor(() => expect(has('work-take')).toBe(false));
    expect(state.writes.map(write => write.body)).toEqual([{textVersion: 'v1'}, {textVersion: 'v2'}]);
  });

  it('받기 전에는 「다음으로」가 서지 않고, 받으면 선다', async () => {
    const state = world({items: given({}, {halt: 'ask', stepId: undefined})});
    await open(state);
    expect(has('work-next')).toBe(true);
    expect(has('work-next-go')).toBe(false);
    await arm();
    press('work-take-go');
    await waitFor(() => expect(has('work-next-go')).toBe(true));
    expect(has('work-take')).toBe(false);
  });

  it('받기 전이어도 내 확인과 그만하기는 가리지 않고, 받지 않았다는 말을 되풀이하지 않는다', async () => {
    await open(world({items: given({}, {stageId: stageId(3), stepId: 'step-4', reviewerMemberId: ME})}));
    expect(has('work-take-go') && has('work-approve')).toBe(true);
    screen.unmount();
    await open(world({items: given({}, {held: true}), steps: [step(2, {outcome: 'open', holderMemberId: ME}), step(1)]}));
    expect(has('work-take-go') && has('work-release')).toBe(true);
    expect(text('work-now-says')).toBe('하고 있어요');
  });

  it('연결이 없으면 받기 대신 그 말이 선다', async () => {
    await open(world({items: given()}));
    connect(false);
    await waitFor(() => expect(has('work-take-offline')).toBe(true));
    expect(has('work-take-go')).toBe(false);
  });
});

describe('결과물의 주소', () => {
  const PR = 'https://github.com/acme/shop/pull/12';
  const opening = () => jest.spyOn(Linking, 'openURL').mockClear().mockResolvedValue(true);
  const noted = (results: string) => {
    const state = world();
    state.steps = state.steps.map(row => (row.id === 'step-3' ? {...row, note: {done: '올렸어요', results}} : row));
    return state;
  };

  it('업무 링크의 주소만 열고, 여는 것은 검사를 지난 주소다', async () => {
    const opened = opening();
    await open(noted(`여기예요: ${PR}/files?w=1#diff, 봐 주세요`));
    const note = within(screen.getByTestId('work-confirm-note'));
    const link = note.getByRole('link');
    expect(link).toHaveTextContent(`${PR}/files?w=1#diff`);
    expect(note.getByText(/여기예요/)).toHaveTextContent(`여기예요: ${PR}/files?w=1#diff, 봐 주세요`);
    fireEvent.press(link);
    expect(opened.mock.calls).toEqual([[PR]]);
    // 주소가 든 줄을 한 덩어리로 묶으면 그 안의 링크에 낭독 초점이 닿지 않는다.
    for (let at = link.parent; at !== null && at.props.testID !== 'work-confirm-note'; at = at.parent) expect(at.type === 'View' && at.props.accessible).toBeFalsy();
  });

  it.each([
    ['허락 밖의 주소', 'https://example.com/acme/shop/pull/12'],
    ['비슷하게 생긴 주소', 'https://github.com.evil.example/acme/shop/pull/12'],
    ['사용자 이름이 든 주소', 'https://github.com@evil.example/acme/shop/pull/12'],
    ['자물쇠 없는 주소', 'http://github.com/acme/shop/pull/12'],
  ])('%s는 글자 그대로다', async (_name, address) => {
    const opened = opening();
    await open(noted(address));
    const note = within(screen.getByTestId('work-confirm-note'));
    expect(note.queryAllByRole('link')).toEqual([]);
    fireEvent.press(note.getByText(address));
    expect(opened).not.toHaveBeenCalled();
  });

  it('결과물이 아닌 칸의 주소는 열지 않는다', async () => {
    const state = world();
    state.steps = state.steps.map(row => (row.id === 'step-3' ? {...row, note: {done: PR}} : row));
    await open(state);
    expect(within(screen.getByTestId('work-confirm-note')).queryAllByRole('link')).toEqual([]);
  });
});

describe('단계 길과 기록', () => {
  it('지난 · 지금 · 앞으로의 단계를 이름과 맡은 쪽으로 읽는다', async () => {
    await open(world());
    expect([0, 1, 2, 3, 4].map(i => label(`work-path-${i}`))).toEqual([
      '정하기, 한지후, 넘김', '만들기, 모아, 넘김', '검토, 모아, 넘김', '확인, 한지후, 지금', '출시, 모아',
    ]);
  });

  it('맡을 쪽이 누군가의 도구면 쥐기 전에도 그 주인의 도구라고 읽는다', async () => {
    const byTool = (at: number, ownerMemberId: string) => ({stageId: stageId(at), current: true, handler: {kind: 'connection', ownerMemberId, tool: 'claude_code'}});
    await open(world({items: only({flow: flow({stageId: stageId(1), reviewerMemberId: undefined})}), steps: [step(2, {outcome: 'open', holderMemberId: undefined}), step(1)], choices: [byTool(1, ME), byTool(4, LEAD)]}));
    await waitFor(() => expect(label('work-path-1')).toBe('만들기, 내 도구, 지금'));
    expect(label('work-path-4')).toBe('출시, 윤서아 님의 도구');
    // 값 줄도 쥔 때와 같은 말이다.
    expect(label('work-property-agent')).toBe('에이전트, 한지후 님의 도구');
  });

  it('기록은 끝난 단계만 새것부터 서고, 남긴 글이 있는 줄만 열린다', async () => {
    await open(world());
    expect(screen.getAllByTestId(/^work-history-step-\d$/).map(row => row.props.testID)).toEqual(['work-history-step-3', 'work-history-step-2', 'work-history-step-1']);
    expect(label('work-history-step-1')).toMatch(/^한지후, 정하기, 넘김, 12월 20일$/);
    expect(screen.getByTestId('work-history-step-2').props.accessibilityRole).not.toBe('button');
    press('work-history-step-3');
    await waitFor(() => expect(within(screen.getByTestId('work-history-sheet')).getByText(NOTE.results)).toBeTruthy());
  });

  it('도구가 한 단계를 그 주인이 했다고 적지 않는다', async () => {
    const state = world();
    state.steps = state.steps.map(row => (row.id === 'step-2' ? {...row, holderMemberId: LEAD} : row));
    await open(state);
    expect(label('work-history-step-2')).toContain('윤서아 님의 도구');
  });
});

describe('값', () => {
  const row = (field: string) => screen.getByTestId(`work-property-${field}`);
  const locks = () => ['assignee', 'agent', 'reviewer', 'stage', 'priority', 'milestone', 'date', 'needs'].filter(field => has(`work-property-${field}`) && screen.queryByTestId(`work-property-${field}-lock`, {includeHiddenElements: true}) !== null);
  const pick = async (field: string, id: string) => {
    press(`work-property-${field}`);
    await waitFor(() => expect(has(id)).toBe(true));
    press(id);
  };

  it('바꿀 수 없는 줄은 자물쇠이고 눌리지 않으며, 까닭을 읽는다', async () => {
    await open(world());
    // 내가 확인할 차례라 담당 · 확인할 사람은 이끄는 사람이, 단계는 확인이 정한다.
    expect(locks()).toEqual(['assignee', 'reviewer', 'stage']);
    expect(label('work-property-stage')).toMatch(/^단계, 확인, .+/);
    for (const field of locks()) fireEvent.press(row(field));
    expect(screen.queryAllByTestId(/^work-pick-/)).toEqual([]);
    screen.unmount();
    await open(lead(world()));
    expect(locks()).toEqual(['stage']);
    screen.unmount();
    await open(world({items: only({state: 'done', closedAtMs: 1, flow: flow({stepId: undefined, reviewerMemberId: undefined})})}));
    expect(locks()).toEqual(['assignee', 'priority', 'milestone', 'date', 'needs']);
  });

  it('비어 있으면 고르기라고 하고, 고르면 그 값만 보내고 닫힌다', async () => {
    const state = world();
    await open(state);
    expect(label('work-property-priority')).toBe('우선순위, 고르기');
    await pick('priority', 'work-pick-priority-high');
    await waitFor(() => expect(has('work-pick-priority')).toBe(false));
    await waitFor(() => expect(label('work-property-priority')).toBe('우선순위, 높음'));
    await pick('milestone', 'work-pick-milestone-ms-1');
    await waitFor(() => expect(label('work-property-milestone')).toBe('중간 목표, 베타'));
    await pick('milestone', 'work-pick-milestone-none');
    await waitFor(() => expect(state.writes).toHaveLength(3));
    expect(state.writes.map(write => write.body)).toEqual([{priority: 'high'}, {milestoneId: 'ms-1'}, {milestoneId: null}]);
  });

  it('이미 고른 값을 누르면 보내지 않고 닫힌다', async () => {
    const state = world({items: only({priority: 'high'})});
    await open(state);
    await pick('priority', 'work-pick-priority-high');
    await waitFor(() => expect(has('work-pick-priority')).toBe(false));
    expect(state.writes).toEqual([]);
  });

  it('날짜는 달력에서 고르고 뺀다', async () => {
    const state = world({items: only({dueDate: '2026-12-26'})});
    await open(state);
    expect(label('work-property-date')).toBe('날짜, 12월 26일');
    await pick('date', 'work-date-2026-12-28');
    await waitFor(() => expect(label('work-property-date')).toBe('날짜, 12월 28일'));
    await pick('date', 'work-date-clear');
    await waitFor(() => expect(label('work-property-date')).toBe('날짜, 고르기'));
    expect(state.writes.map(write => write.body)).toEqual([{dueDate: '2026-12-28'}, {dueDate: null}]);
  });

  it('확인을 건너뛰는 단계로는 옮길 수 없다', async () => {
    const state = world({items: only({flow: flow({stageId: stageId(1), stepId: 'step-2', reviewerMemberId: undefined})}), steps: [step(2, {outcome: 'open', holderMemberId: undefined}), step(1)]});
    await open(state);
    press('work-property-stage');
    await waitFor(() => expect(has('work-pick-stage')).toBe(true));
    for (const id of [stageId(4), 'end']) {
      expect(screen.getByTestId(`work-pick-stage-${id}`).props.accessibilityState).toMatchObject({disabled: true});
      press(`work-pick-stage-${id}`);
    }
    expect(state.writes).toEqual([]);
    press(`work-pick-stage-${stageId(2)}`);
    await waitFor(() => expect(state.writes.map(write => write.body)).toEqual([{stageId: stageId(2)}]));
  });

  it('아직 스스로 시작하지 못하는 에이전트는 고르지 못하고 까닭을 읽는다. 비는 쪽으로는 이 업무의 이 단계에만 돌린다', async () => {
    const state = world({items: only({flow: flow({stageId: stageId(1), stepId: 'step-2', reviewerMemberId: undefined})}), steps: [step(2, {outcome: 'open', holderMemberId: undefined}), step(1)]});
    await open(state);
    expect(label('work-property-agent')).toBe('에이전트, 모아');
    press('work-property-agent');
    await waitFor(() => expect(has('work-pick-agent')).toBe(true));
    for (const id of [MOA, RUMI]) {
      expect(label(`work-pick-agent-${id}`)).toContain('아직 스스로 시작하지 못해요');
      press(`work-pick-agent-${id}`);
    }
    expect(state.writes).toEqual([]);
    press('work-pick-agent-any');
    await waitFor(() => expect(state.writes).toHaveLength(1));
    expect(state.writes[0]).toMatchObject({method: 'PUT', path: `/v1/workspaces/${WS_ID}/work-items/12/stages/${stageId(1)}`, body: {handler: {kind: 'any'}}});
  });

  it('먼저 할 업무는 여럿을 켜고 끄며, 시트는 열린 채다', async () => {
    const state = world({needs: [{number: 3, title: '문구 정리', state: 'open'}]});
    state.items = [...state.items, item(4, {title: '알림 문구'})];
    await open(state);
    expect(label('work-property-needs')).toBe('먼저 할 업무, 문구 정리');
    press('work-property-needs');
    await waitFor(() => expect(has('work-pick-needs-4')).toBe(true));
    expect(screen.getByTestId('work-pick-needs-3').props.accessibilityState).toMatchObject({checked: true});
    expect(has('work-pick-needs-12')).toBe(false);
    press('work-pick-needs-4');
    await waitFor(() => expect(state.writes).toHaveLength(1));
    await settle(500);
    press('work-pick-needs-3');
    await waitFor(() => expect(state.writes).toHaveLength(2));
    expect(state.writes.map(write => [write.method, write.path.split('/').at(-1)])).toEqual([['PUT', '4'], ['DELETE', '3']]);
    expect(has('work-pick-needs')).toBe(true);
  });

  it('고치지 못하면 시트가 열린 채 까닭을 말한다', async () => {
    await open(world({answer: () => refuse(403, 'forbidden')}));
    await pick('priority', 'work-pick-priority-low');
    await waitFor(() => expect(has('work-pick-priority-failure')).toBe(true));
    expect(has('work-pick-priority')).toBe(true);
  });
});

describe('화면의 다른 때', () => {
  it('볼 수 없는 번호는 없다고 한 줄로 말한다', async () => {
    await open(world({items: []}), 'work-item-not-found');
    expect(has('work-now') || has('work-properties')).toBe(false);
  });

  it('받지 않은 제안에는 단계도 값도 세우지 않는다', async () => {
    await open(world({items: only({proposal: true, flow: undefined})}));
    expect(has('work-item-proposal')).toBe(true);
    expect(has('work-path') || has('work-properties') || has('work-history')).toBe(false);
  });

  it('단계가 없는 채널 업무는 전과 같은 상세다', async () => {
    await open(world({items: only({projectId: undefined, homeChannelId: 'ch-1', flow: undefined})}), 'work-item-title');
    await waitFor(() => expect(has('work-item-fields')).toBe(true));
    expect(has('work-path') || has('work-properties')).toBe(false);
  });
});

describe('담당의 사실은 서버가 말한다', () => {
  const at = (over: Record<string, unknown>, more: Record<string, unknown> = {}) => only({flow: flow({stageId: stageId(1), stepId: 'step-2', reviewerMemberId: undefined, ...over}), ...more});

  it('담당이 손으로 하는 업무는 웹처럼 하고 있는 업무이고, 도구가 놓은 업무는 맡길 수 있다', async () => {
    const state = world({items: at({byHand: true})});
    const {client} = await open(state);
    expect(text('work-now-says')).toBe('하고 있어요');
    expect(has('work-release')).toBe(false);
    state.items = at({byHand: false});
    await act(() => client.invalidateQueries({queryKey: workItemQueryKeys.one(WS_ID, 12)}));
    await waitFor(() => expect(text('work-now-says')).toBe('맡길 수 있음'));
  });

  it('프로젝트에서 빠진 담당이면 그 사람을 까닭으로 말하고 맡길 수 있다고 하지 않는다', async () => {
    await open(lead(world({items: at({assigneeAvailable: false}, {assigneeMemberId: LEAD})})));
    expect(text('work-now-says')).toBe('윤서아 님은 지금 이 프로젝트를 볼 수 없어요');
  });
});

it('단계를 맡는 쪽을 사람으로 정한 단계는 담당이 아니라 그 사람이다', async () => {
  const state = world();
  state.detail = {...state.detail, stages: (state.detail.stages as {id: string}[]).map(one => (one.id === stageId(4) ? {...one, handler: handler.person(LEAD)} : one))};
  await open(state);
  expect(label('work-path-4')).toBe('출시, 윤서아');
  expect(MOA).not.toBe(LEAD);
});
