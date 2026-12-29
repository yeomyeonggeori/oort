import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {clearAllDrafts} from '../src/features/conversation/drafts';
import {
  COMETTO, DOYUN, HIDDEN, JIAN, launch, ME, openHome, ROUTE, rowIds, said, sent, SEOU, TAEGYEONG, world, type Call, type HomeWorld, type Room,
} from './fixtures/homeServer';
import {modalLowered} from './fixtures/moreMenu';
import {installAppClock, jsonResponse, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// 에이전트가 함께 있는 대화 (#8126, ADR-0217 증보 4). 셸 전체를 세우고 가짜는 서버의 답뿐이다. 처음부터 에이전트가 둘인 대화로 잰다: 사람의 이름 · 얼굴이 서고
// 에이전트는 대표 얼굴과 수로 서는 것, 보는 중에 들어오고 나가면 그 자리에서 바뀌는 것, 대표 단추로 여는 판. 대표 얼굴과 수의 폭과 자리는 `headerSize.test.tsx` 가 잰다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => {
  installAppClock();
  clearAllDrafts();
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

const DUO: Room = {id: 'dm-duo', kind: 'dm', admitted: true, others: [JIAN, ROUTE, COMETTO], said: said(COMETTO, '모두 48장이에요', 3)};
const ALONE: Room = {id: 'dm-jian', kind: 'dm', others: [JIAN], said: said(JIAN, '첫 줄만 봐 주세요', 5)};
const TRIO: Room = {id: 'dm-trio', kind: 'dm', admitted: true, others: [JIAN, SEOU, COMETTO], said: said(JIAN, '좋아요', 7)};
const MINE: Room = {id: 'dm-mine', kind: 'dm', admitted: true, others: [ROUTE, COMETTO], said: said(ROUTE, '두 개예요', 9)};

/** 서버의 두 길. `absent` 면 둘 다 없는 옛 서버다. */
function agentsServer(rooms: Room[] = [DUO, ALONE, TRIO, MINE], {modes = {[ROUTE]: 'follow_up', [COMETTO]: 'called_only'}, changeable = true, absent = false}: {modes?: Record<string, string>; changeable?: boolean; absent?: boolean} = {}): HomeWorld {
  const state = world({rooms: rooms.map(room => ({...room})), seats: {[JIAN]: {handle: 'jian'}, [ROUTE]: {handle: 'route'}, [COMETTO]: {handle: 'cometto', defaultIdentity: true}}});
  state.answer = ({method, path, body}: Call) => {
    const [, roomId, agentId] = /\/channels\/([^/]+)\/dm-agents(?:\/([^/]+))?/.exec(path) ?? [];
    if (roomId === undefined) return undefined;
    if (method === 'DELETE') {
      const room = state.rooms.find(one => one.id === roomId)!;
      room.others = room.others!.filter(id => id !== agentId);
      return jsonResponse(200, {removed: true});
    }
    if (absent) return jsonResponse(404, {error: {code: 'not_found', message: 'x'}});
    if (method === 'POST') {
      const id = String(body!.agentMemberId);
      return jsonResponse(201, {status: 'waiting', created: true, agentMemberId: id, request: {admissionId: `call-${id}`, agentMemberId: id}});
    }
    if (method === 'PUT') modes[agentId!] = String(body!.answerMode);
    return jsonResponse(200, {agents: Object.entries(modes).map(([agentMemberId, answerMode]) => ({agentMemberId, answerMode, changeable}))});
  };
  return state;
}
const inRow = (id: string) => within(screen.getByTestId(`home-row-${id}`));
const tagOf = (at: {queryAllByTestId: typeof screen.queryAllByTestId}) =>
  at.queryAllByTestId('dm-agent-count', HIDDEN)[0]?.props.children ?? null;
const head = () => within(screen.getByTestId('conversation-header', HIDDEN));
const named = () => String(head().getByTestId('conversation-info-button', HIDDEN).props.accessibilityLabel);
const written = () => screen.getByTestId('composer-input').props.value;
const asks = () => screen.getByTestId('composer-placeholder', HIDDEN);

async function enter(id: string, state = agentsServer()) {
  const shown = await openHome(state);
  await waitFor(() => expect(rowIds()).toContain(id));
  fireEvent.press(screen.getByTestId(`home-row-${id}`));
  await screen.findByTestId('composer-input');
  return {state, ...shown};
}
async function openPanel(id = 'dm-duo', state = agentsServer()) {
  const shown = await enter(id, state);
  await act(async () => fireEvent.press(await screen.findByTestId('dm-agents-button')));
  await screen.findByTestId('dm-agents-panel');
  return shown;
}

describe('이름과 얼굴', () => {
  it('홈의 줄: 사람의 이름 뒤에 대표 얼굴과 수가 서고, 같은 사람과의 두 대화는 대표 얼굴과 수와 낭독으로 갈린다. 「3명」은 없다', async () => {
    await openHome(agentsServer());
    await waitFor(() => expect(rowIds()).toHaveLength(4));
    const seen = (id: string) => [inRow(id).getByTestId('home-row-name').props.children, tagOf(inRow(id))];
    expect(inRow('dm-duo').queryByText('코메토', HIDDEN)).toBeNull();
    expect(seen('dm-duo')).toEqual(['백지안', 2]);
    expect(seen('dm-jian')).toEqual(['백지안', null]);
    // 셋 이상이면 사람의 이름과 사람의 수다.
    expect(seen('dm-trio')).toEqual(['백지안, 윤서우', 1]);
    expect(inRow('dm-trio').getByTestId('home-row-count')).toHaveTextContent('3');
    // 사람이 나뿐이어도 함께 있는 에이전트는 수로 표시한다.
    expect(seen('dm-mine')).toEqual(['나', 2]);
    const spoken = (id: string) => String(screen.getByTestId(`home-row-${id}`).props.accessibilityLabel);
    expect(spoken('dm-duo')).toContain('다이렉트 메시지 백지안, 배송 길잡이, 코메토 함께');
    expect(spoken('dm-jian')).not.toContain('함께');
  });

  it('연 대화: 머리와 입력칸이 사람을 부르고, 이름은 그 사람의 대화 정보를 연다', async () => {
    await enter('dm-duo');
    await waitFor(() => expect(head().queryByTestId('dm-agents-button')).not.toBeNull());
    expect(named()).toContain('백지안, 배송 길잡이, 코메토 함께');
    expect(within(head().getByTestId('conversation-info-button')).getByText('백지안', HIDDEN)).toBeTruthy();
    expect(tagOf(head())).toEqual(2);
    expect(asks()).toHaveTextContent(/^백지안에게 메시지 보내기/);
    expect(head().getByTestId('dm-agents-button').props.accessibilityLabel).toBe('에이전트 2');
    expect(head().queryByText('코메토', HIDDEN)).toBeNull();
    fireEvent.press(head().getByTestId('conversation-info-button'));
    expect(await screen.findByTestId('conversation-info-name')).toHaveTextContent('백지안');
    expect(screen.queryByTestId('dm-agents-panel')).toBeNull();
  });

  it('보는 중에 들어오고 나가면 머리가 바로 따라간다. 연 순간의 이름에 머물지 않는다', async () => {
    const state = agentsServer();
    const {client} = launch(state, {conversation: {channelId: 'dm-duo', title: '연 순간의 이름'}});
    await waitFor(() => expect(named()).toContain('백지안, 배송 길잡이, 코메토 함께'));
    expect(screen.queryByText('연 순간의 이름', HIDDEN)).toBeNull();
    const now = async (others: string[]) => {
      state.rooms[0].others = others;
      await act(async () => void (await client.refetchQueries()));
    };
    await now([JIAN, COMETTO]);
    await waitFor(() => expect(named()).toContain('백지안, 코메토 함께'));
    expect(tagOf(head())).toEqual(1);
    await now([JIAN, ROUTE, COMETTO]);
    await waitFor(() => expect(tagOf(head())).toEqual(2));
    // 마지막 에이전트가 나가면 대표 얼굴과 수도 판도 없는 그 사람과의 대화다.
    await now([JIAN]);
    await waitFor(() => expect(head().queryByTestId('dm-agents-button')).toBeNull());
    expect(tagOf(head())).toEqual(null);
    expect(asks()).toHaveTextContent(/^백지안에게/);
  });
});

describe('대표 단추로 여는 판', () => {
  it('함께 있는 에이전트가 모두 한 줄씩이고, 「1:1 열기」는 그 에이전트와의 대화로 간다', async () => {
    const {state} = await openPanel();
    const panel = within(screen.getByTestId('dm-agents-panel'));
    expect(panel.getAllByTestId(/^dm-agents-row-/).map(row => within(row).getAllByText(/길잡이|코메토/)[0].props.children)).toEqual(['배송 길잡이', '코메토']);
    expect(panel.queryByText(/백지안/)).toBeNull();
    // 코메토에는 주인이 없고, 데려온 에이전트는 누구의 것인지 말한다(#8092).
    expect(panel.getByTestId('dm-agents-open-cometto').props.accessibilityLabel).toBe('코메토와 1:1 열기');
    expect(panel.getByTestId('dm-agents-open-route').props.accessibilityLabel).toBe('배송 길잡이 (한여름)와 1:1 열기');
    expect(within(panel.getByTestId('dm-agents-row-route')).getByText('한여름')).toBeTruthy();
    await act(async () => fireEvent.press(panel.getByTestId('dm-agents-open-cometto')));
    await waitFor(() => expect(sent(state, 'POST', '/dms').map(call => call.body)).toEqual([{memberId: COMETTO}]));
    await waitFor(() => expect(asks()).toHaveTextContent(/^코메토에게/));
    expect(screen.queryByTestId('dm-agents-panel')).toBeNull();
  });

  it('내보내기는 그 자리에서 한 번 묻는다. 취소는 아무것도 보내지 않고, 내보내면 대표 얼굴과 수에서도 빠진다', async () => {
    const {state} = await openPanel();
    const gone = () => state.calls.filter(call => call.method === 'DELETE' && call.path.includes('/dm-agents/'));
    const ask = () => fireEvent.press(screen.getByTestId('dm-agents-evict-cometto'));
    ask();
    expect(screen.getByTestId('dm-agent-evict-headline')).toHaveTextContent('코메토를 내보낼까요?');
    fireEvent.press(screen.getByTestId('dm-agent-evict-cancel'));
    expect(screen.getAllByTestId(/^dm-agents-row-/)).toHaveLength(2);
    expect(gone()).toEqual([]);
    ask();
    await act(async () => { await jest.advanceTimersByTimeAsync(CONFIRM_ARM_MS + 40); });
    await act(async () => fireEvent.press(screen.getByTestId('dm-agent-evict-confirm')));
    await waitFor(() => expect(screen.getAllByTestId(/^dm-agents-row-/)).toHaveLength(1));
    expect(gone().map(call => call.path.split('/').at(-1))).toEqual([COMETTO]);
    expect(tagOf(head())).toEqual(1);
  });

  it('에이전트 추가: 고르면 글 없이 부르고 그 줄이 「승인 기다리는 중」이 된다. 입력칸은 건드리지 않는다', async () => {
    const {state} = await openPanel('dm-duo', agentsServer([{...DUO, others: [JIAN, COMETTO]}]));
    fireEvent.press(screen.getByTestId('dm-agents-add'));
    await act(async () => fireEvent.press(screen.getByTestId('agent-pick-route')));
    expect(sent(state, 'POST', '/dm-agents').map(call => call.body)).toEqual([{agentMemberId: ROUTE}]);
    expect((await screen.findByTestId('agent-pick-route-waiting')).props.accessibilityLabel).toBe('배송 길잡이 한여름, 승인 기다리는 중');
    expect(screen.getByTestId('agent-pick-cometto-here').props.accessibilityLabel).toBe('코메토, 여기 있어요');
    expect(screen.getByTestId('dm-agents-panel')).toBeTruthy();
    expect(written()).toBe('');
  });

  it('글 없이 부르는 길이 없는 옛 서버: 스위치가 없고, 고르면 판이 닫히며 입력칸에 「@이름 」을 남긴다. 쓰던 글은 덮지 않고 까닭을 말한다', async () => {
    const {state} = await openPanel('dm-duo', agentsServer([{...DUO, others: [JIAN, COMETTO]}], {absent: true}));
    expect(screen.queryByTestId('dm-agents-answer-all')).toBeNull();
    const add = async () => {
      fireEvent.press(await screen.findByTestId('dm-agents-add'));
      await act(async () => fireEvent.press(screen.getByTestId('agent-pick-route')));
    };
    await add();
    await waitFor(() => expect(screen.queryByTestId('dm-agents-panel')).toBeNull());
    modalLowered();
    expect(written()).toBe('@route ');
    fireEvent.changeText(screen.getByTestId('composer-input'), '쓰던 글');
    await act(async () => fireEvent.press(screen.getByTestId('dm-agents-button')));
    await add();
    expect(await screen.findByTestId('dm-agents-error')).toHaveTextContent(/쓰던 글이 있어요/);
    expect(written()).toBe('쓰던 글');
    expect(state.calls.filter(call => call.method === 'POST' && call.path.endsWith('/messages'))).toEqual([]);
  });

  it('「태그 없이도 답하기」는 에이전트가 둘이어도 하나다: 값이 갈리면 켜짐이고, 누르면 모두 꺼지고 다시 누르면 모두 켜진다', async () => {
    const modes: Record<string, string> = {[ROUTE]: 'follow_up', [COMETTO]: 'called_only'};
    await openPanel('dm-duo', agentsServer(undefined, {modes}));
    const answers = () => screen.getByTestId('dm-agents-answer-all');
    await waitFor(() => expect(answers().props.accessibilityState).toMatchObject({checked: true, busy: false}));
    await act(async () => fireEvent.press(answers()));
    await waitFor(() => expect(answers().props.accessibilityState).toMatchObject({checked: false, busy: false}));
    expect(modes).toEqual({[ROUTE]: 'called_only', [COMETTO]: 'called_only'});
    await act(async () => fireEvent.press(answers()));
    await waitFor(() => expect(answers().props.accessibilityState).toMatchObject({checked: true, busy: false}));
    expect(modes).toEqual({[ROUTE]: 'follow_up', [COMETTO]: 'follow_up'});
  });

  it('사람이 셋 이상이면 스위치가 없다', async () => {
    await openPanel('dm-trio', agentsServer(undefined, {modes: {[COMETTO]: 'called_only'}, changeable: false}));
    // 이름 안의 수는 사람의 수 하나다. 에이전트까지 센 다른 수를 덧붙여 읽지 않는다.
    expect(named()).toContain('백지안, 윤서우 · 3명, 코메토 함께');
    expect(named()).toContain('대화 정보 열기');
    expect(screen.queryByTestId('dm-agents-answer-all')).toBeNull();
    expect(screen.getByTestId('dm-agents-add')).toBeTruthy();
  });

  it('허락할 사람이 없는 대화(나와 에이전트들)에는 「에이전트 추가」가 없다. 줄과 스위치는 선다', async () => {
    await openPanel('dm-mine');
    expect(screen.getAllByTestId(/^dm-agents-row-/)).toHaveLength(2);
    expect(screen.queryByTestId('dm-agents-add')).toBeNull();
    expect(await screen.findByTestId('dm-agents-answer-all')).toBeTruthy();
  });

  it('사람과의 1:1 · 에이전트와의 1:1은 그대로다: 이름을 누르면 판이 아니라 대화 정보가 열린다', async () => {
    await enter('dm-jian');
    fireEvent.press(await screen.findByTestId('conversation-info-button'));
    expect(await screen.findByTestId('conversation-info-page')).toBeTruthy();
    expect(screen.queryByTestId('dm-agents-panel')).toBeNull();
  });
});

describe('이름으로 찾기', () => {
  const GROUP: Room = {id: 'dm-hidden', kind: 'dm', others: [DOYUN, TAEGYEONG], closed: true, said: said(DOYUN, '정했어요', 90)};
  const GONE: Room = {id: 'dm-gone', kind: 'dm', others: ['99999999-1111-4111-8111-111111111111'], said: said(ME, '고마웠어요', 99)};
  const find = async (words: string) => {
    fireEvent.changeText(screen.getByTestId('search-input'), words);
    await act(async () => { await jest.advanceTimersByTimeAsync(400); });
    return screen.queryAllByTestId(/^search-room-/).map(row => String(row.props.testID).slice('search-room-'.length));
  };

  it('숨긴 그룹 대화 · 에이전트가 함께 있는 대화 · 상대가 나간 1:1이 사람 이름으로 나온다. 그 사람과의 1:1은 사람의 줄 하나다', async () => {
    const {state} = await openSearch();
    expect(await find('도윤')).toEqual(['dm-hidden']);
    expect(screen.getByTestId('search-room-dm-hidden').props.accessibilityLabel).toBe('다이렉트 메시지 강도윤, 문태경 · 3명');
    expect(await find('지안')).toEqual(['dm-duo', 'dm-trio']);
    expect(screen.getByTestId('search-room-dm-duo').props.accessibilityLabel).toBe('다이렉트 메시지 백지안, 배송 길잡이, 코메토 함께');
    expect(screen.getAllByTestId('search-person-jian')).toHaveLength(1);
    expect(await find('나간')).toEqual(['dm-gone']);
    expect(await find('아무도 아닌 이름')).toEqual([]);
    // 에이전트 이름으로도 찾는다. 앞의 셋만 서고 나머지는 「더 보기」 뒤다: 여기서는 에이전트 자신의 줄이 첫째다.
    expect(await find('코메토')).toEqual(['dm-duo', 'dm-trio']);

    await find('도윤');
    await act(async () => fireEvent.press(screen.getByTestId('search-room-dm-hidden')));
    await waitFor(() => expect(asks()).toHaveTextContent('강도윤 외 1명에게 메시지 보내기'));
    // 열면 숨김이 풀린다.
    await waitFor(() => expect(sent(state, 'DELETE', '/closure').map(call => call.path)).toEqual([expect.stringContaining('/channels/dm-hidden/closure')]));
  });

  async function openSearch() {
    const state = agentsServer([DUO, ALONE, TRIO, MINE, GROUP, GONE]);
    const shown = await openHome(state);
    await waitFor(() => expect(rowIds()).toContain('dm-duo'));
    fireEvent.press(screen.getByTestId('home-search'));
    await screen.findByTestId('search-input');
    return {state, ...shown};
  }
});
