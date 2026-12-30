import {fireEvent, screen, waitFor, within} from '@testing-library/react-native';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {connect, flow, item, MOA, openShell, PROJECT, world, type WorkWorld} from './fixtures/workServer';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS, settle} from './testkit';

// 「내 업무」 목록 (#8202, 확정 시안 B): 응답 필요 · 하고 있음 · 기다림. 하단 줄의 탭이다(#8126). 가짜는 서버의 답뿐이다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  connect(true);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const now = (over: Record<string, unknown> = {}) => ({stageName: '확인', waitsFor: [], waitsForHidden: false, yourTurn: false, ...over});
/** 확인 차례 하나, 도구가 쥔 것 하나, 앞 업무를 기다리는 것 하나, 채널 업무 하나. */
const mixed = () => [
  item(1, {title: '디자인 확정', flow: flow({stepId: 's-1', reviewerMemberId: undefined, blocked: true}), now: now({stageName: '정하기', waitsFor: [{number: 2, title: '결제 문구 정리', state: 'open'}]})}),
  item(2, {title: '결제 문구 정리', flow: flow({stepId: 's-2', reviewerMemberId: undefined, held: true}), now: now({stageName: '만들기', holderMemberId: MOA})}),
  item(3, {title: '환불 화면 만들기', assigneeMemberId: 'someone', now: now({yourTurn: true})}),
  item(4, {title: '회의록 정리', projectId: undefined, homeChannelId: 'ch-1', openStatus: 'open', flow: undefined, now: now({stageName: undefined})}),
];
async function openList(state: WorkWorld, ready = 'work-items-list') {
  const shell = openShell(state, {tab: 'work'});
  await waitFor(() => expect(screen.getByTestId(ready)).toBeTruthy());
  return shell;
}
const groups = () => screen.queryAllByTestId(/^work-items-group-/).map(node => node.props.testID.replace('work-items-group-', ''));
const rowsIn = (group: string) => within(screen.getByTestId(`work-items-group-${group}`)).getAllByTestId(/^work-item-row-\d+$/).map(node => node.props.testID);
const label = (number: number) => String(screen.getByTestId(`work-item-row-${number}`).props.accessibilityLabel);

describe('묶음', () => {
  it('내가 답할 것이 먼저 서고, 담당이 아니어도 내 확인을 기다리면 선다', async () => {
    await openList(world({items: mixed()}));
    expect(groups()).toEqual(['needsReply', 'doing', 'waiting']);
    expect(rowsIn('needsReply')).toEqual(['work-item-row-3']);
    expect(rowsIn('doing')).toEqual(['work-item-row-2']);
    expect(rowsIn('waiting')).toEqual(['work-item-row-1', 'work-item-row-4']);
    expect(within(screen.getByTestId('work-items-head-waiting')).getByLabelText('기다림 2')).toBeTruthy();
  });

  it('코메토가 쥔 맨 앞 업무 하나만 큰 카드로 서고, 단계 막대는 서버가 준 단계에서 센다 (#8097)', async () => {
    const held = (number: number, over: object = {}) => item(number, {flow: flow({stepId: `s-${number}`, reviewerMemberId: undefined, held: true}), now: now({holderMemberId: MOA}), ...over});
    const items = [item(1, {title: '손으로 하는 일', flow: flow({reviewerMemberId: undefined, byHand: true}), now: now()}), held(2, {title: '사진 고르기'}), held(5)];
    await openList({...world({items}), cometto: true});
    await waitFor(() => expect(screen.getByTestId('cometto-work-stages')).toBeTruthy());
    expect(screen.getAllByTestId('cometto-spot-card', {includeHiddenElements: true})).toHaveLength(1);
    // 큰 카드가 맨 앞에 서고 나머지는 지금 줄 그대로다. 읽는 말은 다른 줄과 같다.
    expect(rowsIn('doing')).toEqual(['work-item-row-2', 'work-item-row-1', 'work-item-row-5']);
    expect(label(2)).toBe('사진 고르기, 결제 화면 새로 만들기, 하고 있어요');
    expect(within(screen.getByTestId('work-items-head-doing')).getByLabelText('하고 있음 3')).toBeTruthy();
    expect(within(screen.getByTestId('work-item-row-2')).getByTestId('cometto-work-stages').children.length).toBeGreaterThan(2);
  });

  it('다른 에이전트가 쥔 업무에는 코메토가 서지 않는다', async () => {
    await openList(world({items: mixed()}));
    expect(screen.queryByTestId('cometto-spot-card', {includeHiddenElements: true})).toBeNull();
  });

  it('줄이 없는 묶음은 서지 않는다', async () => {
    await openList(world({items: mixed().slice(1, 2)}));
    expect(groups()).toEqual(['doing']);
  });

  it('내 차례인지는 서버가 정한다: 확인할 사람이 나로 적혀 있어도 서버가 아니라면 응답 필요가 아니다', async () => {
    await openList(world({items: [item(5, {now: now({yourTurn: false})})]}));
    expect(groups()).toEqual(['waiting']);
  });

  it('보관한 프로젝트의 업무는 세 묶음에 들지 않고, 접힌 묶음을 열어야 서며, 답할 차례라고 말하지 않는다', async () => {
    const OLD = 'eeeeeeee-1111-4111-8111-111111111111';
    const state = world({items: [
      ...mixed().slice(1, 2),
      item(5, {projectId: OLD, now: now()}),
      item(6, {projectId: OLD.toUpperCase(), flow: flow({reviewerMemberId: undefined, held: true}), now: now()}),
    ]});
    state.projects = [...state.projects!, {...state.projects![0], id: OLD, name: '지난 행사', state: 'archived'}];
    await openList(state);
    await waitFor(() => expect(screen.getByTestId('work-items-archived')).toBeTruthy());
    expect(groups()).toEqual(['doing']);
    expect(rowsIn('doing')).toEqual(['work-item-row-2']);
    const fold = () => screen.getByTestId('work-items-archived-fold');
    // 웹 첫 화면과 같은 말이고, 업무가 아니라 프로젝트의 수다.
    expect(fold().props.accessibilityLabel).toBe('보관한 프로젝트 1개');
    expect(fold().props.accessibilityState).toMatchObject({expanded: false});
    expect(screen.queryByTestId('work-item-row-5')).toBeNull();
    fireEvent.press(fold());
    expect(label(5)).toBe('업무 5, 지난 행사, 보관한 프로젝트예요');
    expect(label(6)).toBe('업무 6, 지난 행사, 하고 있어요');
    fireEvent.press(fold());
    expect(screen.queryByTestId('work-item-row-5')).toBeNull();
  });

  it('보관한 것뿐이어도 맡은 업무가 없다고 하지 않는다', async () => {
    const state = world({items: [item(5, {now: now()})]});
    state.projects = [{...state.projects![0], state: 'archived'}];
    await openList(state);
    await waitFor(() => expect(screen.getByTestId('work-items-archived')).toBeTruthy());
    expect(groups()).toEqual([]);
    expect(screen.queryByTestId('work-items-empty')).toBeNull();
  });

  it('내가 손으로 하는 업무는 웹처럼 하고 있는 것이고, 도구가 놓은 업무는 기다리는 것이다', async () => {
    const at = (number: number, byHand: boolean) => item(number, {flow: flow({reviewerMemberId: undefined, byHand}), now: now()});
    await openList(world({items: [at(8, true), at(9, false)]}));
    expect(groups()).toEqual(['doing', 'waiting']);
    expect(rowsIn('doing')).toEqual(['work-item-row-8']);
    expect(rowsIn('waiting')).toEqual(['work-item-row-9']);
    expect(label(8)).toContain('하고 있어요');
  });

  it('받기 전의 업무는 서버가 준 묶음 그대로 서고, 받지 않았다고 말한다', async () => {
    await openList(world({items: [item(7, {flow: flow({reviewerMemberId: undefined, assigneeAccepted: false}), now: now()})]}));
    expect(groups()).toEqual(['waiting']);
    expect(label(7)).toContain('아직 받지 않은 업무예요');
  });
});

describe('줄', () => {
  it('제목 · 프로젝트 · 지금 어떤지를 한 줄로 읽는다', async () => {
    const asked = new Date(Date.now() - 12 * 60_000).toISOString();
    await openList(world({
      items: mixed(),
      confirmations: [{number: 3, title: '환불 화면 만들기', projectId: PROJECT, projectName: '결제', stageName: '확인', stepId: 'step-4', requestedAt: asked}],
    }));
    await waitFor(() => expect(label(3)).toBe('환불 화면 만들기, 결제 화면 새로 만들기, 확인할 차례예요, 12분 전'));
    // 언제인지 서버가 준 것은 내 확인을 부탁받은 때뿐이다. 나머지 줄에는 시각이 없다.
    expect(label(2)).toBe('결제 문구 정리, 결제 화면 새로 만들기, 하고 있어요');
    // 무엇을 기다리는지 제목으로 말한다.
    expect(label(1)).toBe('디자인 확정, 결제 화면 새로 만들기, 결제 문구 정리 다음');
    // 채널에서 만든 업무도 섞여 서고, 어느 채널인지가 프로젝트 자리에 선다.
    expect(label(4)).toContain('#일반');
  });

  it('누르면 그 업무가 열리고, 뒤로 오면 목록이 그대로다', async () => {
    await openList(world({items: mixed()}));
    fireEvent.press(screen.getByTestId('work-item-row-3'));
    await waitFor(() => expect(screen.getByTestId('work-confirm')).toBeTruthy());
    fireEvent.press(screen.getByTestId('work-item-back'));
    await waitFor(() => expect(screen.queryByTestId('work-item-pane')).toBeNull());
    expect(screen.getByTestId('work-items-list')).toBeTruthy();
  });
});

describe('상태', () => {
  it('새 보기를 모르는 서버(400)에서는 담당한 업무로 물러나고, 오류를 보이지 않는다', async () => {
    const state = world({items: mixed().slice(0, 2), views: ['mine']});
    await openList(state);
    expect(state.reads.filter(url => url.includes('view=mine'))).toHaveLength(2);
    expect(rowsIn('doing')).toEqual(['work-item-row-2']);
    expect(screen.queryByTestId('work-items-error')).toBeNull();
  });

  it('맡은 업무가 없으면 없다고 말한다', async () => {
    await openList(world({items: []}), 'work-items-empty');
    expect(groups()).toEqual([]);
    // 큰 제목과 같은 줄에서 시작한다(#8126).
    let bar = screen.getByTestId('work-items-title').parent!;
    while (StyleSheet.flatten(bar.props.style)?.paddingHorizontal === undefined) bar = bar.parent!;
    const head = StyleSheet.flatten(bar.props.style).paddingHorizontal;
    expect(StyleSheet.flatten(screen.getByTestId('work-items-empty').props.contentContainerStyle).paddingHorizontal).toBe(head);
  });

  it('읽지 못하면 까닭과 다시 하기가 서고, 다시 하면 이어진다', async () => {
    const state = world({items: mixed(), broken: {'/work-items': 500}});
    await openList(state, 'work-items-error');
    expect(screen.queryByTestId('work-items-empty')).toBeNull();
    state.broken = {};
    fireEvent.press(within(screen.getByTestId('work-items-error')).getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('work-items-list')).toBeTruthy());
  });

  it('연결이 끊기면 받은 목록을 두고 말하고, 받은 것이 없으면 갇히지 않는다', async () => {
    await openList(world({items: mixed()}));
    connect(false);
    await waitFor(() => expect(screen.getByTestId('work-items-offline')).toBeTruthy());
    expect(rowsIn('needsReply')).toEqual(['work-item-row-3']);
    screen.unmount();
    openShell(world(), {tab: 'work'});
    connect(false);
    await waitFor(() => expect(screen.getByTestId('work-items-offline-empty')).toBeTruthy());
  });

  it('보이는 동안에만 다시 읽는다', async () => {
    const state = world({items: mixed()});
    await openList(state);
    const lists = () => state.reads.filter(url => url.includes('view=mine_or_confirm')).length;
    const before = lists();
    await settle(61_000);
    expect(lists()).toBeGreaterThan(before);
    fireEvent.press(screen.getByTestId('tab-home'));
    await settle(1_000);
    const left = lists();
    await settle(61_000);
    expect(lists()).toBe(left);
  });
});
