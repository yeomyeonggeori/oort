import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react-native';
import {AccessibilityInfo, Dimensions, type ScrollView} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {contrast} from '@momo/core/design/color';

import {ARRIVAL_GUARD_MS} from '@momo/core/features/timeline/requestBundle';
import {darkPalette, lightPalette} from '../src/design/tokens';
import {approval as wireApproval, COMETTO, confirmation, flatOf, HIDDEN, JIAN, landedOn, launch, ME, openHome, sent, toPane, world, type HomeWorld} from './fixtures/homeServer';
import {connect} from './fixtures/workServer';
import {installAppClock, jsonResponse, settle, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// 홈의 답할 것 카드 한 장 (#8126, 확정 시안 phone-home-3). 셸 전체를 세우고 가짜는 서버의 답뿐이다. 승인은 되돌릴 수 없는 일이라, 여기서 재는 것은 거의 다
// 「누르지 않은 것이 나가지 않는다」이다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
// Jest 기본 배율은 2다. 고정 카드의 규칙만 기본 글자에서 재고 큰 글자 목록은 homeLatest에서 잰다.
const original = {window: Dimensions.get('window'), screen: Dimensions.get('screen')};
function regularText() {
  act(() => Dimensions.set({window: {...original.window, fontScale: 1}, screen: {...original.screen, fontScale: 1}}));
}
beforeEach(() => installAppClock());
afterEach(() => {
  connect(true);
  cleanup();
  act(() => Dimensions.set(original));
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const decided = (state: HomeWorld) => sent(state, 'POST', '/decision').map(({path, body}) => [path.split('/').at(-2), body?.approve]);
const card = () => within(screen.getByTestId('home-waiting'));
const badge = () => screen.getByTestId('tab-inbox', HIDDEN).props.accessibilityLabel as string;
const front = () => screen.queryAllByTestId(/^home-waiting-go-/).map(node => String(node.props.testID).slice('home-waiting-go-'.length));
/** 이 자리에서 정할 수 있는 승인 둘. */
const approval = (id: string, over = {}) => wireApproval(id, {decisionMode: 'inline', ...over});
const two = () => world({approvals: [approval('ap-1'), approval('ap-2', {expiresAtMs: Date.now() + 90 * 60_000})]});
/** 첫 승인에 이렇게 답하는 서버. 그 승인은 목록에서도 빠진다. */
const settled = (state: HomeWorld, code: number, status: string): HomeWorld['answer'] => ({method, path}) => {
  if (method !== 'POST' || !path.endsWith('/ap-1/decision')) return undefined;
  state.approvals = state.approvals.filter(({id}) => id !== 'ap-1');
  return jsonResponse(code, {approvalId: 'ap-1', status, decidedBy: 'x', decidedAtMs: 1});
};
/** 묻기를 세우고, 두 대답이 눌림을 받을 때까지 기다린다. */
async function ask(id: string): Promise<void> {
  fireEvent.press(await screen.findByTestId(`home-waiting-approve-${id}`));
  await settle(ARRIVAL_GUARD_MS + 40);
}

describe('한 장', () => {
  it('답할 것이 없으면 카드가 없다', async () => {
    await openHome(world());
    await screen.findByTestId('home-row-dm-jian');
    expect(screen.queryByTestId('home-waiting')).toBeNull();
  });

  it('맨 앞 하나만 서고, 나머지는 「N건 더」 한 줄이며 누르면 인박스 탭이다', async () => {
    const state = world({approvals: [approval('ap-1'), approval('ap-2', {requestedBy: COMETTO, expiresAtMs: Date.now() + 90 * 60_000})], confirmations: [confirmation('st-1')]});
    await openHome(state);
    await waitFor(() => expect(card().getByText('2건 더')).toBeTruthy());
    expect(front()).toEqual(['ap-1']);
    // 그 자리에서 펼치지 않는다.
    fireEvent.press(screen.getByTestId('home-waiting-more'));
    expect(screen.getByTestId('tab-inbox').props.accessibilityState).toEqual({selected: true});
    expect(screen.queryByTestId('home-waiting')).toBeNull();
    // 돌아오면 그대로다.
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(front()).toEqual(['ap-1']);
  });

  it('에이전트를 부르는 요청은 어느 대화에 들이는지 말하고, 남이 답할 요청은 서지 않는다', async () => {
    const call = (target: string) => ({channelId: 'dm-jian', requestedBy: COMETTO, actionType: 'workspace_action', payload: {action: {id: 'dm.agent.admit', args: {}, pins: {target}}}});
    await openHome(world({approvals: [approval('ap-1', call(ME)), approval('ap-2', call(JIAN))]}));
    await screen.findByTestId('home-waiting-approve-ap-1');
    expect(card().getByText('백지안 님과의 대화')).toBeTruthy();
    expect(card().getByText(/들여도 될까요\?$/)).toBeTruthy();
    expect(screen.queryByTestId('home-waiting-more')).toBeNull();
  });

  it('물음과 부탁한 사람을 말하고 하나뿐이면 「N건 더」가 없다', async () => {
    await openHome(world({approvals: [approval('ap-1', {onBehalfOf: ME})]}));
    await screen.findByTestId('home-waiting-approve-ap-1');
    expect(card().getByText(/내 요청/)).toBeTruthy();
    expect(screen.queryByTestId('home-waiting-more')).toBeNull();
  });

  it('두 칸의 위에 한 번만 서고, 칸을 넘겨도 그 자리다. 승인을 부르는 것은 카드의 단추 하나뿐이고 줄에는 없다', async () => {
    regularText();
    const state = world({approvals: [approval('ap-1', {channelId: 'ch-ship'}), approval('ap-2')]});
    await openHome(state);
    await screen.findByTestId('home-waiting-approve-ap-1');
    for (const pane of ['people', 'rooms'] as const) {
      toPane(pane);
      expect(screen.getAllByTestId('home-waiting')).toHaveLength(1);
      expect(screen.getAllByTestId(/approve|reject|confirm/)).toHaveLength(1);
      const list = within(screen.getByTestId(`home-list-${pane}`));
      expect(list.queryAllByText(/승인/)).toHaveLength(0);
      // 줄 하나는 단추 하나다: 그 안에 따로 누를 것이 없다.
      for (const row of list.getAllByTestId(/^home-row-(dm|ch)-/)) expect(within(row).getAllByRole('button')).toEqual([row]);
    }
  });
});

describe('갈래마다 단추와 가는 곳이 다르다', () => {
  it('이 자리에서 정할 수 있는 승인: 한 번 더 묻고, 정하면 결과가 잠깐 선 뒤 다음 것이 같은 자리에 온다. 인박스의 수도 같이 준다', async () => {
    const state = two();
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    await openHome(state);
    await ask('ap-1');
    // 첫 누름은 묻기다. 아무것도 나가지 않는다.
    expect(decided(state)).toEqual([]);
    expect(screen.queryByTestId('home-waiting-approve-ap-1')).toBeNull();
    expect(card().getByText('거부')).toBeTruthy();
    expect(card().getByText('승인하기')).toBeTruthy();
    const before = badge();
    expect(before).toContain('2');
    fireEvent.press(screen.getByTestId('home-approval-ap-1-confirm-commit'));
    await waitFor(() => expect(screen.getByTestId('home-waiting-receipt-ap-1')).toBeTruthy());
    expect(decided(state)).toEqual([['ap-1', true]]);
    expect(say).toHaveBeenLastCalledWith('승인을 기록했어요.');
    expect(card().getByText('승인을 기록했어요.')).toBeTruthy();
    // 결과가 서 있는 동안 누를 단추는 없다.
    expect(screen.queryAllByTestId(/^home-waiting-(approve|open)-|^home-approval-/)).toHaveLength(0);
    await settle(1_300);
    expect(front()).toEqual(['ap-2']);
    expect(screen.getByTestId('home-waiting-approve-ap-2')).toBeTruthy();
    await waitFor(() => expect(badge()).toContain('1'));
    expect(decided(state)).toEqual([['ap-1', true]]);
  });

  it('큰 글자에서 칸을 넘겨도 보내는 중인 승인을 다시 정할 수 없다', async () => {
    const state = two();
    let finish!: () => void;
    state.answer = ({path}) => path.endsWith('/ap-1/decision')
      ? new Promise(resolve => { finish = () => resolve(jsonResponse(200, {approvalId: 'ap-1', status: 'approved', decidedBy: ME, decidedAtMs: 1})); })
      : undefined;
    await openHome(state);
    await ask('ap-1');
    fireEvent.press(screen.getByTestId('home-approval-ap-1-confirm-commit'));
    await waitFor(() => expect(decided(state)).toHaveLength(1));
    toPane('rooms');
    await settle(ARRIVAL_GUARD_MS + 40);
    const other = within(screen.getByTestId('home-list-rooms'));
    expect(other.getByTestId('home-approval-ap-1-reject')).toBeDisabled();
    await act(async () => finish());
    await other.findByTestId('home-waiting-receipt-ap-1');
    expect(decided(state)).toEqual([['ap-1', true]]);
  });

  it('거부도 같은 자리에서 한다', async () => {
    const state = two();
    await openHome(state);
    await ask('ap-1');
    fireEvent.press(screen.getByTestId('home-approval-ap-1-reject'));
    await waitFor(() => expect(decided(state)).toEqual([['ap-1', false]]));
    await settle(1_300);
    expect(front()).toEqual(['ap-2']);
  });

  it.each([
    ['실행할 곳을 골라야 하는 승인', {actionType: 'work.spawn', payload: {action_type: 'work.spawn', execution: {kind: 'work_session_spawn', tool: 'codex', host_candidates: [{host_id: 'h-1', display_name: '작업실 맥', tier: 'local', online: true, selectable: true}]}}}],
    ['카드에서만 정하는 승인', {actionType: 'workspace_action', payload: {action: {id: 'expression.set.plan'}}}],
    ['시간이 지난 승인', {expiresAtMs: Date.now() - 60_000}],
    ['비가역', {isReversible: false}],
    ['서버가 열도록 지정한 승인', {decisionMode: 'open', isReversible: true}],
    ['모르는 승인', {decisionMode: undefined}],
  ])('%s: 열어서 정하고, 그 대화의 그 글로 간다', async (_what, over) => {
    const state = world({approvals: [approval('ap-1', {...over, requestMessageId: 'm-dm-route'})]});
    await openHome(state);
    const see = await screen.findByTestId('home-waiting-open-ap-1');
    expect(within(see).getByText('expiresAtMs' in over ? '보기' : '열어서 결정')).toBeTruthy();
    expect(screen.queryByTestId('home-waiting-approve-ap-1')).toBeNull();
    fireEvent.press(see);
    await waitFor(() => expect(screen.getByTestId('timeline-list')).toBeTruthy());
    await waitFor(() => expect(landedOn()).toBe('m-dm-route'));
    await settle(1_000);
    expect(screen.queryByTestId('jump-missed')).toBeNull();
    expect(sent(state, 'GET', '/channels/dm-route/messages').length).toBeGreaterThan(0);
    expect(decided(state)).toEqual([]);
  });

  it('업무 확인: 「보기」이고, 쪽지를 읽고 정하는 인박스 탭으로 간다', async () => {
    await openHome(world({confirmations: [confirmation('st-1')]}));
    const see = await screen.findByTestId('home-waiting-open-st-1');
    expect(card().getByText('안내문 마지막 확인')).toBeTruthy();
    fireEvent.press(see);
    expect(screen.getByTestId('tab-inbox').props.accessibilityState).toEqual({selected: true});
  });
});

describe('묻기가 선 바로 뒤', () => {
  const asks = () => screen.queryAllByTestId(/^home-approval-.*-(reject|confirm-commit)$/).length;

  // 큰 글자에서는 「승인」이 서 있던 자리에 「승인하기」가 온다. 두 번 누르거나 떨리는 손의 둘째 누름은 물음을 읽은 대답이 아니다.
  it.each([
    ['승인하기', 'home-approval-ap-1-confirm-commit', true],
    ['거부', 'home-approval-ap-1-reject', false],
  ])('「%s」는 1초 동안 눌림을 받지 않는다. 그 뒤에는 한 번에 간다', async (_word, answer, approve) => {
    const state = two();
    await openHome(state);
    fireEvent.press(await screen.findByTestId('home-waiting-approve-ap-1'));
    fireEvent.press(screen.getByTestId(answer));
    await settle(ARRIVAL_GUARD_MS - 40);
    fireEvent.press(screen.getByTestId(answer));
    await settle(20);
    expect(decided(state)).toEqual([]);
    // 물음은 그대로 서 있고 대답도 살아 있다.
    expect([front(), asks()]).toEqual([['ap-1'], 2]);
    await settle(60);
    fireEvent.press(screen.getByTestId(answer));
    await waitFor(() => expect(decided(state)).toEqual([['ap-1', approve]]));
  });

  it('글 쪽도 같은 동안은 데려가지 않는다', async () => {
    const state = two();
    await openHome(state);
    fireEvent.press(await screen.findByTestId('home-waiting-approve-ap-1'));
    await settle(ARRIVAL_GUARD_MS - 40);
    fireEvent.press(screen.getByTestId('home-waiting-go-ap-1'));
    await settle(20);
    expect([screen.queryByTestId('conversation-pane'), asks()]).toEqual([null, 2]);
  });
});

describe('정한 뒤의 한마디', () => {
  const checked = () => screen.queryByTestId('home-waiting-check') !== null;

  it.each([
    ['승인', 'confirm-commit', 200, 'approved', '승인을 기록했어요.'],
    ['거부', 'reject', 200, 'rejected', '거부를 기록했어요.'],
  ])('누른 대로 %s이 적혔으면 체크가 서고 1.2초 뒤 다음 것이 온다', async (_what, answer, code, status, words) => {
    const state = two();
    state.answer = settled(state, code, status);
    await openHome(state);
    await ask('ap-1');
    fireEvent.press(screen.getByTestId(`home-approval-ap-1-${answer}`));
    await waitFor(() => expect(card().getByText(words)).toBeTruthy());
    expect(checked()).toBe(true);
    await settle(1_300);
    expect(front()).toEqual(['ap-2']);
  });

  it.each([
    ['기한이 먼저 지났으면', 409, 'expired', '결정 전에 만료되어 만료로 기록되었어요.'],
    ['다른 곳에서 먼저 승인했으면', 409, 'approved', '이미 승인으로 기록되어 있었어요.'],
    ['다른 곳에서 먼저 거부했으면', 409, 'rejected', '이미 거부로 기록되어 있었어요.'],
    ['무엇으로 적혔는지 모르면', 200, 'expired', '결정을 보냈어요. 기록된 상태는 목록에서 확인해 주세요.'],
  ])('%s 체크가 없고, 읽을 틈을 두어 4초 남는다', async (_what, code, status, words) => {
    const state = two();
    state.answer = settled(state, code, status);
    await openHome(state);
    await ask('ap-1');
    fireEvent.press(screen.getByTestId('home-approval-ap-1-confirm-commit'));
    await waitFor(() => expect(screen.getByTestId('home-waiting-receipt-ap-1')).toBeTruthy());
    // 뜻밖의 답이라 자르지 않는다.
    expect(card().getByText(words).props.numberOfLines).toBeUndefined();
    expect(checked()).toBe(false);
    await settle(3_500);
    expect(screen.getByTestId('home-waiting-receipt-ap-1')).toBeTruthy();
    await settle(700);
    expect(front()).toEqual(['ap-2']);
  });
});

describe('카드의 크기', () => {
  beforeEach(regularText);
  it('하단 줄 위까지만 큰다. 긴 물음은 카드 안에서 굴러가고 두 대답은 그 밖에 늘 서 있다', async () => {
    await openHome(two());
    await ask('ap-1');
    fireEvent(screen.getByTestId('home-latest'), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 375, height: 600}}});
    // 바닥에서 30 + 줄 54 + 위아래 숨 8 씩.
    expect(flatOf(screen.getByTestId('home-waiting')).maxHeight).toBe(500);
    const words = screen.getByTestId('home-waiting-words');
    expect(flatOf(words)).toMatchObject({flexGrow: 0, flexShrink: 1});
    expect(flatOf(screen.getByTestId('home-waiting-ap-1'))).toMatchObject({flexShrink: 1});
    expect(within(words).getByTestId('home-waiting-go-ap-1')).toBeTruthy();
    expect(within(words).queryAllByTestId(/^home-approval-/)).toHaveLength(0);
    expect(card().getByTestId('home-approval-ap-1-confirm-commit')).toBeTruthy();
    // 상태 막대를 누르면 맨 위로 가는 것은 목록 하나여야 한다. 둘이 받겠다고 하면 iOS 는 아무것도 굴리지 않는다.
    expect(words.props.scrollsToTop).toBe(false);
  });

  it('묻기가 서며 글이 펴지면 굴림 막대가 잠깐 서서 아래에 더 있다고 말한다. 묻기 전에는 서지 않는다', async () => {
    await openHome(two());
    await screen.findByTestId('home-waiting-approve-ap-1');
    const words = () => screen.getByTestId('home-waiting-words');
    const box = screen.UNSAFE_root.findAll((node: {props: {testID?: string}; instance: unknown}) =>
      node.props.testID === 'home-waiting-words' && typeof (node.instance as ScrollView | null)?.flashScrollIndicators === 'function')[0]!.instance as ScrollView;
    const flash = jest.spyOn(box, 'flashScrollIndicators').mockImplementation(() => undefined);
    flash.mockClear();
    fireEvent(words(), 'contentSizeChange', 329, 90);
    expect(flash).not.toHaveBeenCalled();
    await ask('ap-1');
    fireEvent(words(), 'contentSizeChange', 329, 614);
    expect(flash).toHaveBeenCalledTimes(1);
  });

  it.each([['낮', false, lightPalette], ['밤', true, darkPalette]] as const)('「N건 더」 위의 선은 %s에도 카드와 갈라져 보인다', async (_when, dark, palette) => {
    launch(two(), {}, undefined, dark);
    const more = flatOf(await screen.findByTestId('home-waiting-more'));
    const ground = flatOf(screen.getByTestId('home-waiting')).backgroundColor as string;
    expect(more.borderTopWidth).toBe(1);
    expect(contrast(more.borderColor as string, ground)).toBeGreaterThan(1.15);
    expect(contrast(more.borderColor as string, palette.text)).toBeGreaterThan(5);
  });
});

describe('다른 것을 승인하지 않는다', () => {
  it('묻는 동안 물음이 사라지면 묻기도 걷히고, 뒤에 온 것은 첫 단추부터다', async () => {
    const state = two();
    const {client} = await openHome(state);
    await ask('ap-1');
    // 다른 기기에서 먼저 정했다.
    state.approvals = state.approvals.slice(1);
    await act(async () => { await client.refetchQueries({queryKey: ['approvals']}); });
    await waitFor(() => expect(front()).toEqual(['ap-2']));
    expect(screen.queryAllByTestId(/^home-approval-/)).toHaveLength(0);
    expect(screen.getByTestId('home-waiting-approve-ap-2')).toBeTruthy();
    expect(decided(state)).toEqual([]);
  });

  it('묻는 동안 더 급한 것이 와도 묻고 있던 것이 자리를 지킨다', async () => {
    const state = two();
    const {client} = await openHome(state);
    await ask('ap-1');
    state.approvals = [approval('ap-0', {expiresAtMs: Date.now() + 60_000}), ...state.approvals];
    await act(async () => { await client.refetchQueries({queryKey: ['approvals']}); });
    await waitFor(() => expect(card().getByText('2건 더')).toBeTruthy());
    expect(front()).toEqual(['ap-1']);
    fireEvent.press(screen.getByTestId('home-approval-ap-1-confirm-commit'));
    await waitFor(() => expect(decided(state)).toEqual([['ap-1', true]]));
  });

  it.each([['아직 묻지 않은', false], ['묻고 있던', true]] as const)('옛 물음의 답이 늦게 와도 %s 새 물음은 그대로다', async (_what, asking) => {
    const state = two();
    let answer: () => void = () => undefined;
    state.answer = ({path}) => (path.endsWith('/ap-1/decision')
      ? new Promise(resolve => { answer = () => resolve(jsonResponse(200, {approvalId: 'ap-1', status: 'approved', decidedBy: 'x', decidedAtMs: 1})); })
      : undefined);
    const {client} = await openHome(state);
    await ask('ap-1');
    fireEvent.press(screen.getByTestId('home-approval-ap-1-confirm-commit'));
    await waitFor(() => expect(decided(state)).toHaveLength(1));
    // 보내는 사이 목록이 새것으로 바뀌었다.
    state.approvals = state.approvals.slice(1);
    await act(async () => { await client.refetchQueries({queryKey: ['approvals']}); });
    await waitFor(() => expect(front()).toEqual(['ap-2']));
    if (asking) await ask('ap-2');
    await act(async () => answer());
    await settle(3_000);
    expect(decided(state)).toEqual([['ap-1', true]]);
    expect(front()).toEqual(['ap-2']);
    expect([screen.queryByTestId('home-waiting-approve-ap-2') !== null, screen.queryByTestId('home-approval-ap-2-confirm-commit') !== null]).toEqual([!asking, asking]);
  });

  it('글 쪽을 누르면 묻기를 거두고 그 글로 간다. 돌아오면 다시 첫 단추부터다', async () => {
    const state = two();
    await openHome(state);
    await ask('ap-1');
    fireEvent.press(screen.getByTestId('home-waiting-go-ap-1'));
    await waitFor(() => expect(landedOn()).toBe('m-ap-1'));
    fireEvent.press(screen.getByTestId('header-back'));
    await settle(600);
    expect(screen.queryAllByTestId(/^home-approval-/)).toHaveLength(0);
    expect(screen.getByTestId('home-waiting-approve-ap-1')).toBeTruthy();
    expect(decided(state)).toEqual([]);
  });

  it('보내는 사이 글로 가도 답이 오면 카드에서 빠진다', async () => {
    const state = two();
    let answer: () => void = () => undefined;
    state.answer = ({path}) => (path.endsWith('/ap-1/decision')
      ? new Promise(resolve => {
          answer = () => {
            state.approvals = state.approvals.slice(1);
            resolve(jsonResponse(200, {approvalId: 'ap-1', status: 'approved', decidedBy: 'x', decidedAtMs: 1}));
          };
        })
      : undefined);
    await openHome(state);
    await ask('ap-1');
    fireEvent.press(screen.getByTestId('home-approval-ap-1-confirm-commit'));
    fireEvent.press(screen.getByTestId('home-waiting-go-ap-1'));
    await act(async () => answer());
    await settle(1_500);
    fireEvent.press(screen.getByTestId('header-back'));
    await settle(600);
    expect(front()).toEqual(['ap-2']);
    expect(decided(state)).toEqual([['ap-1', true]]);
  });
});

it('화면 읽기는 무엇을 승인하는지 말한다', async () => {
  await openHome(two());
  const go = await screen.findByTestId('home-waiting-approve-ap-1');
  expect(go.props.accessibilityLabel).toMatch(/.+ 승인$/);
});

it('오프라인이면 승인을 누를 수 없고 까닭 한 줄이 선다. 이어지면 걷힌다', async () => {
  const state = two();
  await openHome(state);
  await screen.findByTestId('home-waiting-approve-ap-1');
  connect(false);
  expect(screen.getByTestId('home-waiting-approve-ap-1').props.accessibilityState).toMatchObject({disabled: true});
  expect(card().getByText(/오프라인|연결/)).toBeTruthy();
  fireEvent.press(screen.getByTestId('home-waiting-approve-ap-1'));
  expect(screen.queryAllByTestId(/^home-approval-/)).toHaveLength(0);
  connect(true);
  expect(card().queryByText(/오프라인|연결/)).toBeNull();
  await ask('ap-1');
  expect(screen.getByTestId('home-approval-ap-1-confirm-commit')).toBeTruthy();
});
