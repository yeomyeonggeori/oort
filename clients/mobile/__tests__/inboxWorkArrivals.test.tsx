import {readStateRailChannelName} from '@momo/core/features/inbox/serverInbox';
import {projectQueryKeys} from '@momo/core/features/projects/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClientProvider} from '@tanstack/react-query';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Dimensions, LayoutAnimation} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {TopBandInsetProvider, TopBandSurfaceScope} from '../src/design/topBandInset';
import {TAKEN_SAYS_MS} from '../src/features/inbox/useWorkArrivals';
import {WorkArrivalRow} from '../src/features/inbox/WorkArrivalRow';
import {RETURN_MS} from '../src/features/workItems/WorkLiveSync';
import {createQueryClient} from '../src/query/queryClient';
import {SessionProvider} from '../src/session/useSession';
import {connect, flow, item, LEAD, ME, openShell, PROJECT, refuse, SELF, serve, step, world, type WorkWorld} from './fixtures/workServer';
import {installAppClock, makeQueryClient, resetSession, SHELL_WAIT_TEST_TIMEOUT_MS, settle, signIn, withFontScale, WS_ID} from './testkit';

// 인박스의 「나에게 온 업무」 (#8202, ADR-0236 증보 `#work-arrivals` 가10의 13 · 15 ~ 17 · 19). 진짜 셸 위에서 잰다. 가짜는 서버의 답과 소켓뿐이다.
// 틀리면 읽지 않은 글을 받거나, 누르지 않은 업무를 받게 되는 것부터 잰다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
const socket = jest.requireMock('centrifuge') as {__clients: {getSubscription: (name: string) => {__emit: (event: string, ctx: unknown) => void} | null}[]; __reset: () => void};
// jest의 화면은 글자 배율이 2다. 보통 크기의 폰에서 잰다.
const window = Dimensions.get('window');
beforeEach(() => {
  Dimensions.set({window: {...window, width: 402, height: 874, fontScale: 1}});
  installAppClock();
  socket.__reset();
});
afterEach(() => {
  Dimensions.set({window});
  connect(true);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

type Wire = Record<string, unknown>;
const OTHER = 'eeeeeeee-1111-4111-8111-111111111111';
const from = {projectId: PROJECT, projectName: '겨울 꾸러미', byMemberId: LEAD};
/** 제목뿐이라 줄에서 바로 받을 수 있는 업무. */
const given = (number: number, over: Wire = {}): Wire => ({...from, kind: 'assigned', number, title: `업무 ${number}`, hasDescription: false, textVersion: 'v1', ...over});
const back = (number: number, over: Wire = {}): Wire => ({...from, kind: 'returned', number, title: `업무 ${number}`, reason: '둘째 줄이 길어요', ...over});
const entered = (over: Wire = {}): Wire => ({...from, kind: 'joined', projectId: OTHER, projectName: '새 홈페이지', ...over});
/** 아직 받지 않은 채 열린 업무들. */
const waiting = (...numbers: number[]) => numbers.map(number => item(number, {flow: flow({reviewerMemberId: undefined, stepId: `s-${number}`, assigneeAccepted: false})}));
const came = (arrivals: Wire[], over: Partial<WorkWorld> = {}) =>
  world({arrivals, items: waiting(...arrivals.flatMap(row => (typeof row.number === 'number' ? [row.number] : []))), ...over});

const hidden = {includeHiddenElements: true} as const;
const at = (name: string, key: string) => screen.queryByTestId(`work-arrival-${name}-${key}`, hidden);
const has = (id: string) => screen.queryByTestId(id) !== null;
const press = (id: string) => fireEvent.press(screen.getByTestId(id));
const says = (key: string) => at('says', key);
/** 화면에 선 온 업무의 줄, 위에서부터. */
const rows = () => screen.queryAllByTestId(/^work-arrival-row-/).map(node => String(node.props.testID).replace('work-arrival-row-', ''));
const arm = () => settle(CONFIRM_ARM_MS);
const accepts = (state: WorkWorld) => state.writes.filter(write => write.path.endsWith('/accept'));
/** 받아진 업무의 번호, 누른 차례대로. */
const taken = (state: WorkWorld) => accepts(state).map(write => /work-items\/(\d+)/.exec(write.path)?.[1]);
const LONG = '겨울 꾸러미에 넣을 안내문을 다시 쓰고, 배송 날짜와 교환 방법을 앞으로 옮기고, 받는 사람이 헷갈리지 않게 그림 넣을 자리를 비워 두고, 단골에게 보낼 짧은 글도 함께 만들어서 금요일 점심 전까지';
const seens = (state: WorkWorld) => state.writes.filter(write => write.path.endsWith('/read'));

async function open(state: WorkWorld, nav: Parameters<typeof openShell>[1] = {tab: 'inbox'}, client = undefined as Parameters<typeof openShell>[2]) {
  const shell = openShell(state, nav, client);
  await settle(RETURN_MS + 1_000);
  /** 서버의 지금을 다시 읽는다. */
  const reread = async () => {
    await act(() => shell.client.invalidateQueries({queryKey: projectQueryKeys.confirmations(WS_ID)}));
    await settle(50);
  };
  return {...shell, reread};
}

describe('서는 자리와 수', () => {
  it('셋이 저마다의 말로 서고, 칩 · 묶음 · 하단 줄의 수가 같다. 모르는 종류는 그리지도 세지도 않는다', async () => {
    await open(came([back(9), given(12, {hasDescription: true, textVersion: undefined}), entered(), {...from, kind: 'handed_over', number: 3, title: '나중에 생긴 종류'}]));
    expect(rows()).toEqual(['item:9', 'item:12', `project:${OTHER}`]);
    expect(says('item:9')).toHaveTextContent('수정 요청이 왔어요');
    expect(says('item:12')).toHaveTextContent('아직 받지 않은 업무예요');
    expect(says(`project:${OTHER}`)).toHaveTextContent('프로젝트에 들어왔어요');
    // 낭독은 줄 하나와 단추로 갈라진다: 줄의 이름표가 까닭까지 말하고, 안쪽 글은 따로 읽히지 않는다.
    expect(at('press', 'item:9')!.props.accessibilityLabel).toBe('업무 9, 겨울 꾸러미, 수정 요청이 왔어요, 둘째 줄이 길어요');
    expect(has('work-arrival-title-item:9')).toBe(false);
    expect(has('work-arrival-look-item:9') && has('work-arrival-read-item:12') && has(`work-arrival-look-project:${OTHER}`)).toBe(true);
    for (const id of ['inbox-tab-count-needs-action', 'inbox-section-todo-count', 'tab-dot-inbox']) expect(screen.getByTestId(id)).toHaveTextContent('3');
    // 언제 맡기거나 되돌렸는지는 적지 않는다.
    expect(within(screen.getByTestId('inbox-todo-well')).queryAllByTestId('feed-row-time', hidden)).toEqual([]);
    expect(within(screen.getByTestId('inbox-todo-well')).queryAllByTestId('feed-row-unread', hidden)).toEqual([]);
  });

  it('「전체」에서는 셋까지 서고 수는 다 세며, 「처리할 일」에서는 다 선다. 시각이 있는 확인할 차례가 먼저다', async () => {
    const turn = {number: 5, title: '사진 고르기', projectId: PROJECT, projectName: '겨울 꾸러미', stageName: '확인', stepId: 'step-4', requestedAt: new Date(0).toISOString()};
    await open(came([given(9), given(12), entered()], {confirmations: [turn]}));
    expect(has('work-confirm-row-step-4')).toBe(true);
    expect(rows()).toEqual(['item:9', 'item:12']);
    for (const id of ['inbox-tab-count-needs-action', 'inbox-section-todo-count', 'tab-dot-inbox']) expect(screen.getByTestId(id)).toHaveTextContent('4');
    press('inbox-todo-see-all');
    await settle(50);
    expect(rows()).toEqual(['item:9', 'item:12', `project:${OTHER}`]);
    expect(screen.getByTestId('inbox-section-active-todo-count')).toHaveTextContent('4');
  });

  it('칸이 없는 서버에서는 지금과 같다. 빈 「전체」와 「처리할 일」은 제목 한 줄만 말한다', async () => {
    await open(came([]));
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent('인박스가 비어 있어요. 조용한 게 정상이에요.');
    press('inbox-tab-needs-action');
    await settle(1_000);
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent('지금 처리할 일이 없어요. 조용한 게 정상이에요.');
    expect(has('inbox-tab-count-needs-action') || has('tab-dot-inbox')).toBe(false);
  });

  it.each(['all', 'unread', 'needs-action'])('글이 0이고 온 업무가 하나면 「%s」에 줄 하나가 서고, 비었다고 하지 않는다', async tab => {
    await open(came([entered()]));
    press(`inbox-tab-${tab}`);
    await settle(50);
    expect(rows()).toEqual([`project:${OTHER}`]);
    expect(has('inbox-empty')).toBe(false);
  });

  it('아직 읽는 중인 것을 비었다고 하지 않는다', async () => {
    let answer: (value?: unknown) => void = () => undefined;
    const slowInbox = new Promise(resolve => { answer = resolve; });
    await open(came([entered()], {slowInbox}));
    press('inbox-tab-needs-action');
    await settle(2_000);
    expect(has('inbox-empty')).toBe(false);
    expect(has('inbox-loading')).toBe(true);
    answer();
    await settle(200);
    expect(rows()).toEqual([`project:${OTHER}`]);
    expect(has('inbox-loading')).toBe(false);
  });

  it('못 읽은 것을 비었다고 하지 않는다', async () => {
    await open(came([entered()], {broken: {'/inbox': 500}}));
    press('inbox-tab-needs-action');
    await settle(20_000);
    expect(has('inbox-empty')).toBe(false);
    expect(has('inbox-error')).toBe(true);
  });

  it('신호 하나에 인박스 요청은 하나이고, 줄과 수가 함께 선다', async () => {
    const state = came([], {items: waiting(12)});
    await open(state, {tab: 'inbox'}, createQueryClient());
    const asked = () => state.reads.filter(url => url.includes('/inbox?limit=1')).length;
    const before = asked();
    state.arrivals = [given(12)];
    await act(async () => {
      socket.__clients.at(-1)!.getSubscription(readStateRailChannelName(ME))!.__emit('publication', {data: {type: 'work_item.changed', v: 1, payload: {project_id: PROJECT, work_item_id: 'wi-12', work_item_number: 12}}});
      await jest.advanceTimersByTimeAsync(400);
    });
    expect(asked()).toBe(before + 1);
    expect(rows()).toEqual(['item:12']);
    expect(screen.getByTestId('tab-dot-inbox')).toHaveTextContent('1');
  });

  it('누가 했는지 서버도 모르면 얼굴 대신 표지가 선다', async () => {
    await open(came([given(12, {byMemberId: undefined})]));
    expect(within(at('row', 'item:12')!).getByTestId('feed-lead-tile-work', hidden)).toBeTruthy();
  });

  it('보통 글자에서는 단추가 이름 줄 아래 오른쪽에, 큰 글자에서는 글 아래 제 줄에 선다', async () => {
    await open(came([given(12)]));
    expect(has('work-arrival-take-item:12')).toBe(true);
    expect(has('feed-row-actions')).toBe(false);
    screen.unmount();
    await withFontScale(async () => {
      await open(came([given(12)]));
      expect(within(screen.getByTestId('feed-row-actions')).getByTestId('work-arrival-take-item:12')).toBeTruthy();
      return [{x: 0, width: 375}];
    });
  });
});

describe('되돌아온 업무', () => {
  it('까닭이 세 줄까지 바로 보이고, 열어 봐도 줄이 남는다', async () => {
    const state = came([back(9)]);
    await open(state);
    expect(at('why', 'item:9')).toHaveTextContent('둘째 줄이 길어요');
    expect(at('why', 'item:9')!.props.numberOfLines).toBe(3);
    await arm();
    press('work-arrival-look-item:9');
    await waitFor(() => expect(has('work-item-pane')).toBe(true));
    await settle(1_000);
    press('work-item-back');
    await settle(1_000);
    expect(rows()).toEqual(['item:9']);
    expect(state.writes).toEqual([]);
  });

  it('열면 누가 왜 되돌렸는지가 「지금 할 것」 맨 위에 선다. 가린 까닭은 없고, 도구가 가져갔으면 서지 않는다', async () => {
    const now = {stageId: 'st-2', stageName: '만들기', outcome: 'open', holderMemberId: undefined};
    const sent = {actor: 'person', holderMemberId: undefined, reviewerMemberId: LEAD, endedByMemberId: LEAD, outcome: 'returned', agentReport: false, reason: '둘째 줄이 길어요'};
    const items = [item(9, {flow: flow({reviewerMemberId: undefined, stepId: 'step-5'})})];
    const cases: [Wire[], string | null, string | null][] = [
      [[step(5, now), step(4, sent), step(3)], '수정 요청이 왔어요', '둘째 줄이 길어요'],
      [[step(5, now), step(4, {...sent, reason: undefined, redactedByMemberId: LEAD}), step(3)], '수정 요청이 왔어요', null],
      [[step(5, {...now, holderMemberId: ME}), step(4, sent), step(3)], null, null],
    ];
    for (const [steps, headline, why] of cases) {
      await open(came([back(9)], {items, steps}), {tab: 'inbox', workItem: {number: 9}});
      expect(has('work-now')).toBe(true);
      const card = screen.queryByTestId('work-sent-back-headline');
      const words = screen.queryByTestId('work-sent-back-why');
      if (headline === null) expect(card).toBeNull();
      else expect(card).toHaveTextContent(headline);
      if (why === null) expect(words).toBeNull();
      else expect(words).toHaveTextContent(why);
      screen.unmount();
    }
  });

  it('까닭이 가려졌으면 줄만 선다', async () => {
    await open(came([back(9, {reason: undefined})]));
    expect(rows()).toEqual(['item:9']);
    expect(at('why', 'item:9')).toBeNull();
  });

  it('아직 받지 않았으면 그 줄에서 받고, 받은 뒤에도 같은 자리에 까닭과 함께 남는다', async () => {
    const state = came([back(9, {hasDescription: false, textVersion: 'v1'}), given(12)]);
    await open(state);
    await arm();
    expect(has('work-arrival-look-item:9')).toBe(true);
    press('work-arrival-take-item:9');
    await settle(100);
    expect(accepts(state)).toEqual([expect.objectContaining({path: expect.stringContaining('/work-items/9/'), body: {textVersion: 'v1'}})]);
    expect(says('item:9')).toHaveTextContent('받았어요');
    expect(rows()).toEqual(['item:9', 'item:12']);
    await settle(TAKEN_SAYS_MS);
    expect(says('item:9')).toHaveTextContent('수정 요청이 왔어요');
    expect(at('why', 'item:9')).toHaveTextContent('둘째 줄이 길어요');
    expect(has('work-arrival-take-item:9')).toBe(false);
    // 단추가 하나로 줄어도 까닭 아래의 그 줄에 남는다: 줄이 낮아지지 않는다.
    expect(within(within(at('row', 'item:9')!).getByTestId('feed-row-actions')).getByTestId('work-arrival-look-item:9')).toBeTruthy();
    expect(rows()).toEqual(['item:9', 'item:12']);
    expect(screen.getByTestId('inbox-section-todo-count')).toHaveTextContent('2');
  });
});

describe('그 자리에서 받기', () => {
  it('처음 선 때의 글로 한 번만 보내고, 잠깐 「받았어요」를 말한 뒤 걷힌다. 그동안에도 수는 서로 같다', async () => {
    const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const state = came([given(12), entered()]);
    await open(state);
    await arm();
    act(() => {
      press('work-arrival-take-item:12');
      press('work-arrival-take-item:12');
    });
    await settle(100);
    expect(accepts(state)).toHaveLength(1);
    expect(accepts(state)[0]!.body).toEqual({textVersion: 'v1'});
    expect(says('item:12')).toHaveTextContent('받았어요');
    expect(at('title', 'item:12')!.props.numberOfLines).toBe(0);
    expect(said).toHaveBeenCalledWith('받았어요');
    expect(has('work-arrival-take-item:12')).toBe(false);
    for (const id of ['inbox-tab-count-needs-action', 'inbox-section-todo-count', 'tab-dot-inbox']) expect(screen.getByTestId(id)).toHaveTextContent('1');
    await settle(TAKEN_SAYS_MS);
    expect(rows()).toEqual([`project:${OTHER}`]);
  });

  it('다시 읽는 답이 늦어도 받은 줄에 「받기」가 다시 서지 않는다. 수는 바로 맞고, 답이 오면 걷힌다', async () => {
    const state = came([given(12), given(13), entered()]);
    const {client} = await open(state);
    await arm();
    let answer: (value?: unknown) => void = () => undefined;
    state.slowInbox = new Promise(resolve => { answer = resolve; });
    // 앞의 읽기가 아직 오지 않은 때에 받는다: 그동안 고쳐 둔 목록은 화면에 오지 않는다.
    act(() => void client.invalidateQueries({queryKey: projectQueryKeys.confirmations(WS_ID)}));
    press('work-arrival-take-item:12');
    await settle(100);
    expect(client.getQueryData(projectQueryKeys.confirmations(WS_ID))).toMatchObject({arrivals: [{number: 13}, {kind: 'joined'}]});
    await settle(TAKEN_SAYS_MS + 500);
    expect(says('item:12')).toHaveTextContent('받았어요');
    expect(has('work-arrival-take-item:12')).toBe(false);
    answer();
    await settle(100);
    expect(rows()).toEqual(['item:13', `project:${OTHER}`]);
  });

  it('받았다는 답을 들으면 다시 읽는 답을 기다리지 않고 수가 준다', async () => {
    const state = came([given(12), entered()]);
    await open(state);
    await arm();
    state.slowInbox = new Promise(() => undefined);
    press('work-arrival-take-item:12');
    await settle(100);
    for (const id of ['inbox-tab-count-needs-action', 'inbox-section-todo-count', 'tab-dot-inbox']) expect(screen.getByTestId(id)).toHaveTextContent('1');
  });

  it.each([[false, true], [true, false]])('받은 줄이 걷힐 때 0.2초 안에 접히고, 동작 줄이기(%s)에서는 옅어지기만 한다. 접히는 동안의 누름은 아랫줄이 받지 않는다', async (reduced, folds) => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(reduced);
    const moved = jest.spyOn(LayoutAnimation, 'configureNext').mockImplementation(() => undefined);
    const state = came([given(12), given(13)]);
    await open(state);
    await arm();
    press('work-arrival-take-item:12');
    await settle(100);
    expect(moved).not.toHaveBeenCalled();
    await settle(TAKEN_SAYS_MS);
    expect(rows()).toEqual(['item:13']);
    expect(moved).toHaveBeenCalledTimes(1);
    const [how] = moved.mock.calls[0]!;
    expect(how.duration).toBeLessThanOrEqual(200);
    expect(how.delete).toMatchObject({property: 'opacity'});
    expect(how.update !== undefined).toBe(folds);
    press('work-arrival-take-item:13');
    await settle(100);
    expect(accepts(state)).toHaveLength(1);
  });

  it('되돌아온 줄은 받아도 남으므로 접히지 않는다', async () => {
    const moved = jest.spyOn(LayoutAnimation, 'configureNext').mockImplementation(() => undefined);
    await open(came([back(9, {hasDescription: false, textVersion: 'v1'}), given(12)]));
    await arm();
    press('work-arrival-take-item:9');
    await settle(TAKEN_SAYS_MS + 200);
    expect(rows()).toEqual(['item:9', 'item:12']);
    expect(moved).not.toHaveBeenCalled();
  });

  it('받은 바로 뒤에도 아랫줄은 움직이지 않아 이어서 받는다', async () => {
    const state = came([given(12, {title: LONG}), given(13)]);
    await open(state);
    await arm();
    press('work-arrival-take-item:12');
    await settle(100);
    press('work-arrival-take-item:13');
    await settle(100);
    expect(taken(state)).toEqual(['12', '13']);
  });

  it('마지막 줄을 받으면 말하는 동안 수를 적지 않고, 걷힌 뒤에야 비었다고 한다', async () => {
    await open(came([given(12)]));
    await arm();
    press('work-arrival-take-item:12');
    await settle(100);
    expect(has('inbox-section-todo-count') || has('inbox-empty')).toBe(false);
    expect(rows()).toEqual(['item:12']);
    await settle(TAKEN_SAYS_MS);
    expect(has('inbox-empty')).toBe(true);
  });

  it('「받기」가 서는 줄은 제목을 줄이지 않고, 읽고 받을 줄은 두 줄까지다', async () => {
    await open(came([given(12), given(13, {hasDescription: true, textVersion: undefined})]));
    expect(at('title', 'item:12')!.props.numberOfLines).toBe(0);
    expect(at('title', 'item:13')!.props.numberOfLines).toBe(2);
  });

  it.each([
    ['맡음', given(12), given(12, {title: '바뀐 제목', textVersion: 'v2'})],
    ['되돌아옴', back(12, {hasDescription: false, textVersion: 'v1'}), back(12, {title: '바뀐 제목', hasDescription: false, textVersion: 'v2'})],
    ['처음에 판이 없던 줄', given(12, {hasDescription: true, textVersion: undefined}), given(12, {title: '바뀐 제목', textVersion: 'v2'})],
  ])('%s: 줄이 선 뒤 바뀐 글은 그 줄에서 받아지지 않고, 업무를 연다', async (_name, first, then) => {
    const state = came([first]);
    const {reread} = await open(state);
    state.arrivals = [then];
    await reread();
    expect(at('title', 'item:12')).toHaveTextContent('바뀐 제목');
    expect(has('work-arrival-take-item:12')).toBe(false);
    await arm();
    press('work-arrival-read-item:12');
    await waitFor(() => expect(has('work-item-pane')).toBe(true));
    expect(state.writes).toEqual([]);
    // 읽고 돌아오면 지금의 글로 새로 선 줄이다.
    await settle(1_000);
    press('work-item-back');
    await settle(1_000);
    expect(has('work-arrival-take-item:12')).toBe(true);
  });

  it('누르는 사이 글이 바뀌었으면 받지 않은 것이고, 그 사실과 「읽고 받기」가 선다', async () => {
    const state = came([given(12)]);
    await open(state);
    await arm();
    state.items = [item(12, {flow: flow({reviewerMemberId: undefined, stepId: 's-12', assigneeAccepted: false, textVersion: 'v2'})})];
    state.arrivals = [given(12, {title: '바뀐 제목', textVersion: 'v2'})];
    press('work-arrival-take-item:12');
    await settle(200);
    expect(at('failure', 'item:12')).toHaveTextContent('그 사이 글이 바뀌었어요. 다시 읽고 받아 주세요.');
    expect(says('item:12')).toHaveTextContent('아직 받지 않은 업무예요');
    expect(has('work-arrival-read-item:12')).toBe(true);
  });

  it('받자마자 남이 글을 또 고쳤으면 「받았어요」는 옛말이다', async () => {
    const state = came([given(12)]);
    const {reread} = await open(state);
    await arm();
    press('work-arrival-take-item:12');
    await settle(100);
    state.arrivals = [given(12, {title: '또 바뀐 제목', textVersion: 'v2'})];
    await reread();
    expect(says('item:12')).toHaveTextContent('아직 받지 않은 업무예요');
    expect(has('work-arrival-read-item:12')).toBe(true);
  });

  it('답을 기다리는 동안에는 글이 바뀌어 와도 단추가 바뀌지 않고, 거절된 뒤에 바뀐다', async () => {
    const state = came([given(12)]);
    const {reread} = await open(state);
    await arm();
    let answer: (response: Response) => void = () => undefined;
    state.answer = write => (write.path.endsWith('/accept') ? new Promise<Response>(resolve => { answer = resolve; }) : undefined);
    act(() => {
      press('work-arrival-take-item:12');
      press('work-arrival-take-item:12');
    });
    state.arrivals = [given(12, {title: '바뀐 제목', textVersion: 'v2'})];
    await reread();
    expect(screen.getByTestId('work-arrival-take-item:12').props.accessibilityState).toMatchObject({busy: true, disabled: true});
    answer(refuse(409, 'work_item_text_changed'));
    await settle(200);
    expect(accepts(state)).toHaveLength(1);
    expect(has('work-arrival-read-item:12')).toBe(true);
  });

  it('거절된 뒤 셈에 없는 줄은 걷힌다', async () => {
    const state = came([given(12)]);
    await open(state);
    await arm();
    state.answer = write => {
      if (!write.path.endsWith('/accept')) return undefined;
      state.arrivals = [];
      return refuse(403, 'forbidden');
    };
    press('work-arrival-take-item:12');
    await settle(200);
    expect(rows()).toEqual([]);
    expect(has('inbox-empty')).toBe(true);
  });

  it('끊긴 동안에는 받지 못하고, 열어 보는 길은 남는다', async () => {
    const state = came([back(9, {hasDescription: false, textVersion: 'v1'})]);
    await open(state);
    connect(false);
    await arm();
    expect(screen.getByTestId('work-arrival-take-item:9').props.accessibilityState.disabled).toBe(true);
    expect(at('offline', 'item:9')).toHaveTextContent('연결되면 할 수 있어요');
    expect(screen.getByTestId('work-arrival-look-item:9').props.accessibilityState.disabled).toBe(false);
  });
});

describe('선 줄의 자리', () => {
  it('새로 온 것은 아래에 서고, 다른 탭이나 업무를 보고 오면 서버의 차례대로 선다', async () => {
    const state = came([given(9)], {items: waiting(9, 12, 13)});
    const {reread} = await open(state);
    state.arrivals = [given(12), given(9)];
    await reread();
    expect(rows()).toEqual(['item:9', 'item:12']);
    press('tab-home');
    await settle(1_000);
    press('tab-inbox');
    await settle(1_000);
    expect(rows()).toEqual(['item:12', 'item:9']);
    // 위에 업무가 선 동안에도 인박스는 내려가지 않는다. 그래도 보고 오면 새로 선 줄이다.
    state.arrivals = [given(13), given(12), given(9)];
    await reread();
    expect(rows()).toEqual(['item:12', 'item:9', 'item:13']);
    press('work-arrival-press-item:12');
    await waitFor(() => expect(has('work-item-pane')).toBe(true));
    await settle(1_000);
    press('work-item-back');
    await settle(1_000);
    expect(rows()).toEqual(['item:13', 'item:12', 'item:9']);
  });

  it('윗줄이 빠지거나 끼어 자리가 바뀐 단추는 이미 내려오던 누름을 받지 않는다', async () => {
    const state = came([given(9), given(12)]);
    const {reread} = await open(state);
    await arm();
    state.arrivals = [given(12)];
    await reread();
    press('work-arrival-take-item:12');
    await settle(100);
    expect(accepts(state)).toEqual([]);
    await arm();
    // 확인할 차례가 위에 서도 같다.
    state.confirmations = [{number: 5, title: '사진 고르기', projectId: PROJECT, projectName: '겨울 꾸러미', stageName: '확인', stepId: 'step-4', requestedAt: new Date(0).toISOString()}];
    await reread();
    press('work-arrival-take-item:12');
    await settle(100);
    expect(accepts(state)).toEqual([]);
    await arm();
    press('work-arrival-take-item:12');
    await settle(100);
    expect(accepts(state)).toHaveLength(1);
  });
});

describe('윗줄이 낮아진 바로 뒤의 누름', () => {
  const turn = {number: 5, title: '사진 고르기', projectId: PROJECT, projectName: '겨울 꾸러미', stageName: '확인', stepId: 'step-4', requestedAt: new Date(0).toISOString()};

  it('남이 윗줄의 제목을 짧게 고쳤으면 받지 않는다', async () => {
    const state = came([given(3, {title: LONG}), given(4), given(5)]);
    const {reread} = await open(state);
    await arm();
    state.arrivals = [given(3, {title: '짧은 제목', textVersion: 'v2'}), given(4), given(5)];
    await reread();
    press('work-arrival-take-item:4');
    await settle(100);
    expect(taken(state)).toEqual([]);
    await arm();
    press('work-arrival-take-item:4');
    await settle(100);
    expect(taken(state)).toEqual(['4']);
  });

  it('위의 확인을 승인해 한 줄로 낮아졌으면 받지 않는다', async () => {
    const state = came([given(9), given(12)], {confirmations: [turn], items: [...waiting(9, 12), item(5)]});
    await open(state);
    press('inbox-tab-needs-action');
    await settle(1_000);
    press('work-confirm-approve-step-4');
    await settle(1_000);
    press('work-confirm-send-step-4');
    await settle(20);
    expect(has('work-confirm-receipt-step-4')).toBe(true);
    press('work-arrival-take-item:9');
    await settle(100);
    expect(taken(state)).toEqual([]);
  });

  it('윗줄이 스스로 펴고 접어 줄이 놓인 자리만 달라져도 받지 않는다. 낭독 초점이 있던 단추는 그대로다', async () => {
    const state = came([given(9)], {confirmations: [turn], items: [...waiting(9), item(5)]});
    await open(state);
    await arm();
    const button = screen.getByTestId('work-arrival-take-item:9');
    fireEvent(screen.getByTestId('work-arrival-place-item:9'), 'layout', {nativeEvent: {layout: {x: 0, y: 118, width: 362, height: 76}}});
    press('work-arrival-take-item:9');
    await settle(100);
    expect(taken(state)).toEqual([]);
    expect(screen.getByTestId('work-arrival-take-item:9')).toBe(button);
    await arm();
    press('work-arrival-take-item:9');
    await settle(100);
    expect(taken(state)).toEqual(['9']);
  });
});

it('화면 위 통화 띠가 서거나 걷혀 목록이 통째로 밀린 바로 뒤에는 받지 않는다', async () => {
  resetSession();
  signIn(SELF);
  serve(world());
  const onTake = jest.fn(async () => undefined);
  const client = makeQueryClient();
  const row = (clearance: number) => (
    <QueryClientProvider client={client}>
      <SessionProvider member={SELF}>
      <TopBandInsetProvider activeSurface="tab:inbox" clearance={clearance} onHeaderHeight={() => undefined}>
        <TopBandSurfaceScope surfaceId="tab:inbox">
          <WorkArrivalRow
            stand={{key: 'item:12', firstText: 'v1', sending: false, taken: false, gone: false, row: {kind: 'assigned', number: 12, title: '겨울 꾸러미', projectId: PROJECT, projectName: '겨울 꾸러미', byMemberId: LEAD, hasDescription: false, textVersion: 'v1'}}}
            above="" directory={makeDirectory([])} onOpen={() => undefined} onTake={onTake}
          />
        </TopBandSurfaceScope>
      </TopBandInsetProvider>
      </SessionProvider>
    </QueryClientProvider>
  );
  const {rerender} = render(row(0));
  await arm();
  rerender(row(44));
  press('work-arrival-take-item:12');
  expect(onTake).not.toHaveBeenCalled();
  await arm();
  press('work-arrival-take-item:12');
  expect(onTake).toHaveBeenCalledTimes(1);
});

describe('들어간 프로젝트', () => {
  it('줄을 누르면 「내 업무」가 열리고, 그 프로젝트의 줄만 걷힌다', async () => {
    const state = came([entered(), entered({projectId: 'ffffffff-1111-4111-8111-111111111111', projectName: '단골 모임'})]);
    await open(state);
    await arm();
    press(`work-arrival-look-project:${OTHER}`);
    expect(screen.getByTestId('tab-work')).toHaveProp('accessibilityState', {selected: true});
    await settle(1_000);
    expect(seens(state).map(write => [write.method, write.path.split('/').at(-2)])).toEqual([['PUT', OTHER]]);
    press('tab-inbox');
    await settle(1_000);
    expect(rows()).toEqual(['project:ffffffff-1111-4111-8111-111111111111']);
  });

  it('앱을 열어 둔 사이에 기능이 켜진 서버에서도 「내 업무」로 간다: 처음 보는 프로젝트면 목록을 한 번만 다시 읽는다', async () => {
    const state = came([], {projects: null});
    const {reread} = await open(state);
    expect(has('tab-work')).toBe(false);
    state.projects = [{id: PROJECT, name: '겨울 꾸러미', state: 'active', paused: false, myRole: 'member'}];
    state.arrivals = [entered()];
    state.reads.length = 0;
    await reread();
    await settle(1_000);
    // 다시 읽어도 그 프로젝트가 없으면 되풀이하지 않는다.
    expect(state.reads.filter(path => path.includes('/projects?state=active'))).toHaveLength(1);
    await arm();
    press(`work-arrival-look-project:${OTHER}`);
    await settle(50);
    expect(screen.getByTestId('tab-work')).toHaveProp('accessibilityState', {selected: true});
  });

  it('다시 읽어도 기능이 없다고 하면 되풀이해 묻지 않는다', async () => {
    const state = came([], {projects: null});
    const {reread} = await open(state);
    state.arrivals = [entered()];
    state.reads.length = 0;
    await reread();
    await settle(3_000);
    expect(state.reads.filter(path => path.includes('/projects?state=active'))).toHaveLength(1);
  });

  it('업무를 열어도 그 프로젝트의 줄이 걷히고, 다른 프로젝트의 줄은 그대로다', async () => {
    const state = came([entered({projectId: PROJECT}), entered()], {items: waiting(12)});
    await open(state, {tab: 'inbox', workItem: {number: 12}});
    expect(seens(state).map(write => write.path.split('/').at(-2))).toEqual([PROJECT]);
    press('work-item-back');
    await settle(1_000);
    expect(rows()).toEqual([`project:${OTHER}`]);
  });

  it('들어간 줄이 없는 프로젝트의 업무를 열면 알리지 않는다', async () => {
    const state = came([entered()], {items: waiting(12)});
    await open(state, {tab: 'inbox', workItem: {number: 12}});
    expect(seens(state)).toEqual([]);
  });

  it('이제 볼 수 없는 프로젝트(404)여도 다시 읽어 줄을 걷는다', async () => {
    const state = came([entered()]);
    await open(state);
    await arm();
    state.answer = write => {
      if (!write.path.endsWith('/read')) return undefined;
      state.arrivals = [];
      return refuse(404, 'not_found');
    };
    press(`work-arrival-look-project:${OTHER}`);
    await settle(1_000);
    expect(screen.queryByTestId('tab-dot-inbox', hidden)).toBeNull();
    expect(screen.queryAllByTestId(/^work-arrival-row-/, hidden)).toEqual([]);
  });

  it('「내 업무」만 열면 그대로다', async () => {
    const state = came([entered({projectId: PROJECT})], {items: waiting(12)});
    await open(state, {tab: 'work'});
    expect(seens(state)).toEqual([]);
  });

  it('알리지 못했으면 다시 읽기만 하고 되풀이해 보내지 않는다', async () => {
    const state = came([entered({projectId: PROJECT})], {items: waiting(12)});
    state.answer = write => (write.path.endsWith('/read') ? refuse(404, 'not_found') : undefined);
    const {reread} = await open(state, {tab: 'inbox', workItem: {number: 12}});
    state.arrivals = [...state.arrivals, given(13)];
    await reread();
    expect(seens(state)).toHaveLength(1);
  });
});
