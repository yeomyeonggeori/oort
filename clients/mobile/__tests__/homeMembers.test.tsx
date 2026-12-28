import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react-native';
import {Dimensions} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {homeRowHeight} from '../src/features/home/latest/homeColumns';
import {LATEST_HOME} from '../src/features/home/latest/layout';
import {COMETTO, DOYUN, flatOf, hold, openHome, ROUTE, said, sent, toPane, world, type HomeWorld} from './fixtures/homeServer';
import {installAppClock, jsonResponse, settle, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// 홈의 멤버 칸 (#8126, owner 2026-12-28 · ADR-0239 증보 · ADR-0177 증보). 아직 1:1 이 없는 에이전트도 한 줄로 서고, 숨긴 1:1 은 찾아서 열면 돌아온다.
// 셸 전체를 세우고 가짜는 서버의 답뿐이다: 1:1 열기는 숨김을 풀지 않고, 푸는 길은 `DELETE …/closure` 하나다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  cleanup();
  LATEST_HOME.on = true;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const crew = (id: string, displayName: string, over: Record<string, unknown> = {}) => ({id, displayName, over});
const GARAM = 'agent-garam', NARU = 'agent-naru', MINE = 'agent-mine', THEIRS = 'agent-theirs';
const FIRST = '첫 말을 걸어 보세요';
/** 멤버 칸의 모든 줄, 위에서부터. 아직 1:1 이 없는 에이전트의 줄은 멤버 id 로 선다. */
const rows = () => within(screen.getByTestId('home-list-people')).queryAllByTestId(/^home-row-(dm|agent|ffffffff)-/).map(node => String(node.props.testID).slice('home-row-'.length));
const row = (id: string) => within(screen.getByTestId(`home-row-${id}`));
const answered = () => waitFor(() => expect(rows()).toContain('dm-jian'));
async function goBack() {
  fireEvent.press(screen.getByTestId('header-back'));
  await settle(600);
}

describe('아직 1:1 이 없는 에이전트', () => {
  it('대화가 있는 줄 다음에 이름 차례로 선다. 쉬거나 멈춘 에이전트와 내 개인 에이전트도 서고, 동료의 개인 에이전트는 없다', async () => {
    await openHome(world({crew: [
      crew(NARU, '나루', {paused: true}),
      crew(MINE, '내 비서', {classification: 'personal', callableBy: 'owner_only'}),
      crew(THEIRS, '도윤의 비서', {classification: 'personal', callableBy: 'owner_only', ownerHumanId: DOYUN}),
      // 옛 서버의 명부는 누가 부를 수 있는지를 말하지 않는다. 주인이 다른 개인 에이전트인 것은 그래도 안다.
      crew('agent-theirs-old', '도윤의 옛 비서', {classification: 'personal', ownerHumanId: DOYUN}),
      crew(GARAM, '가람', {ownerHumanId: DOYUN, callableBy: 'everyone', brainUnavailableReason: 'no_key'}),
    ]}));
    await answered();
    expect(rows()).toEqual(['dm-jian', 'dm-route', 'dm-doyun', 'dm-group', 'dm-seou', GARAM, NARU, MINE, COMETTO]);
    // 채널 칸에는 서지 않는다.
    toPane('rooms');
    expect(within(screen.getByTestId('home-list-rooms')).queryByTestId(`home-row-${GARAM}`)).toBeNull();
  });

  it('찾기의 「에이전트」에서도 동료의 개인 에이전트에게는 첫 말을 권하지 않는다', async () => {
    await openHome(world({crew: [crew(THEIRS, '도윤의 비서', {classification: 'personal', callableBy: 'owner_only', ownerHumanId: DOYUN})]}));
    await answered();
    fireEvent.press(screen.getByTestId('home-search'));
    await screen.findByTestId('search-input');
    fireEvent.press(screen.getByTestId('search-kind-agents'));
    const found = () => screen.queryAllByTestId(/^home-row-(dm|agent|ffffffff)-/);
    expect(found().map(node => [String(node.props.testID).slice('home-row-'.length), within(node).queryByText(FIRST) !== null]))
      .toEqual([['dm-route', false], [COMETTO, true], [THEIRS, false]]);
  });

  it('말을 나눈 줄과 같은 높이이고, 글 자리는 면 없이 테두리만 있는 칸이다. 꾹 눌러도 메뉴가 없다', async () => {
    const state = world();
    await openHome(state);
    await answered();
    const tall = homeRowHeight(Dimensions.get('window').fontScale);
    expect([COMETTO, 'dm-jian'].map(id => flatOf(screen.getByTestId(`home-row-${id}`)).height)).toEqual([tall, tall]);
    expect(row(COMETTO).getByTestId('home-row-words')).toHaveTextContent(FIRST);
    const bubble = flatOf(row(COMETTO).getByTestId('home-row-bubble'));
    expect(bubble.backgroundColor).toBe('transparent');
    expect(bubble.boxShadow).toMatch(/^inset 0 0 0 1px /);
    expect(flatOf(row('dm-route').getByTestId('home-row-bubble')).backgroundColor).not.toBe('transparent');
    expect(screen.getByTestId(`home-row-${COMETTO}`).props.accessibilityLabel).toContain(FIRST);
    expect(screen.getByTestId(`home-row-${COMETTO}`).props.accessibilityActions).toBeUndefined();
    hold(COMETTO);
    await settle(600);
    expect(screen.queryByTestId('channel-row-sheet')).toBeNull();
    expect(screen.queryAllByTestId(/^channel-sheet-/)).toEqual([]);
  });

  it('누르면 1:1 이 열린다. 말하지 않고 나오면 그 대화가 같은 모습으로 서고, 두 번 서지 않는다', async () => {
    const state = world();
    await openHome(state);
    await answered();
    fireEvent.press(screen.getByTestId(`home-row-${COMETTO}`));
    await screen.findByTestId('conversation-layout');
    expect(sent(state, 'POST', '/dms').map(({body}) => body)).toEqual([{memberId: COMETTO}]);
    await goBack();
    await waitFor(() => expect(rows()).toEqual(['dm-jian', 'dm-route', 'dm-doyun', 'dm-group', 'dm-seou', `dm-of-${COMETTO}`]));
    expect(row(`dm-of-${COMETTO}`).getByTestId('home-row-words')).toHaveTextContent(FIRST);
    // 글이 있는지 모르는 대화에는 권하지 않는다: 투영은 글이 있다는데 마지막 글을 아직 못 받았다.
    expect(row('dm-seou').queryByTestId('home-row-words')).toBeNull();
  });

  it('사람과의 대화가 없어도 에이전트가 있으면 목록이 선다. 「새 대화 시작」은 둘 다 없을 때만이다', async () => {
    const state = world();
    state.rooms = state.rooms.filter(({kind}) => kind !== 'dm');
    const {client} = await openHome(state);
    await waitFor(() => expect(rows()).toEqual([ROUTE, COMETTO]));
    expect(screen.queryByTestId('home-start-people')).toBeNull();
    state.seats = {[ROUTE]: {status: 'inactive'}, [COMETTO]: {status: 'inactive'}};
    await act(async () => { await client.refetchQueries({queryKey: ['roster']}); });
    await waitFor(() => expect(screen.getByTestId('home-start-people')).toBeTruthy());
    expect(rows()).toEqual([]);
  });
});

describe('숨긴 1:1', () => {
  const hidden = (over: Partial<HomeWorld> = {}) => {
    const state = world(over);
    state.rooms = state.rooms.map(room => (room.id === 'dm-doyun' ? {...room, closed: true} : room));
    return state;
  };
  const find = async () => {
    fireEvent.press(screen.getByTestId('home-search'));
    fireEvent.changeText(await screen.findByTestId('search-input'), '강도윤');
    fireEvent.press(await screen.findByTestId(/^search-person-/));
    await screen.findByTestId('conversation-layout');
    await settle(600);
  };
  const home = async () => {
    await goBack();
    if (screen.queryByTestId('search-exit') !== null) fireEvent.press(screen.getByTestId('search-exit'));
    await settle(600);
  };

  it('멤버 칸에 「숨긴 대화」도 「에이전트 목록」도 없다', async () => {
    await openHome(hidden());
    await answered();
    expect(rows()).not.toContain('dm-doyun');
    expect(within(screen.getByTestId('home-list-people')).queryAllByTestId(/^home-end-/)).toEqual([]);
  });

  it('찾기에서 열면 숨김이 풀려, 아무 말 없이 나와도 목록에 남는다', async () => {
    const state = hidden();
    await openHome(state);
    await answered();
    await find();
    expect(sent(state, 'DELETE', '/channels/dm-doyun/closure')).toHaveLength(1);
    await home();
    expect(rows()).toContain('dm-doyun');
  });

  it('새 대화에서 열어도 같다', async () => {
    const state = hidden();
    await openHome(state);
    await answered();
    fireEvent.press(screen.getByTestId('shell-plus'));
    fireEvent.press(screen.getByTestId('plus-menu-dm'));
    fireEvent.press(await screen.findByTestId(`new-dm-person-${DOYUN.slice(0, 8)}`));
    await screen.findByTestId('conversation-layout');
    await settle(600);
    expect(sent(state, 'DELETE', '/closure')).toHaveLength(1);
    await home();
    expect(rows()).toContain('dm-doyun');
  });

  it('풀지 못해도 대화는 열린다. 말하지 않고, 다음에 열 때 다시 푼다', async () => {
    const state = hidden();
    let down = true;
    state.answer = ({method, path}) => (down && method === 'DELETE' && path.endsWith('/closure') ? jsonResponse(500, {error: {code: 'x', message: 'x'}}) : undefined);
    await openHome(state);
    await answered();
    await find();
    expect(screen.getByTestId('conversation-layout')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    await home();
    expect(rows()).not.toContain('dm-doyun');
    down = false;
    await find();
    await home();
    expect(rows()).toContain('dm-doyun');
  });

  it('상대가 나간 대화는 목록에 없고, 그 대화의 글을 찾기에서 찾아 연다. 풀 것이 없어 쓰지 않는다', async () => {
    const GONE = 'gone-member';
    const state = world();
    state.rooms.push({id: 'dm-gone', kind: 'dm', others: [GONE], said: said(GONE, '리본은 선반 위예요', 60)});
    state.answer = ({path}) => (path.endsWith('/search/messages')
      ? jsonResponse(200, {hits: [{channelId: 'dm-gone', messageId: 'm-dm-gone', seq: 100, authorMemberId: GONE, createdAtMs: Date.now() - 3_600_000, snippet: '리본은 선반 위예요', matchOffset: 0}]})
      : undefined);
    await openHome(state);
    await answered();
    expect(rows()).not.toContain('dm-gone');
    fireEvent.press(screen.getByTestId('home-search'));
    fireEvent.changeText(await screen.findByTestId('search-input'), '리본');
    fireEvent.press(await screen.findByText(/선반 위예요/));
    await screen.findByTestId('conversation-layout');
    await settle(600);
    expect(sent(state, 'DELETE', '/closure')).toEqual([]);
  });

  it('숨긴 에이전트 1:1 은 첫 말을 권하는 줄로 되살아나지 않는다', async () => {
    const state = world();
    state.rooms = state.rooms.map(room => (room.id === 'dm-route' ? {...room, closed: true, unread: 0} : room));
    await openHome(state);
    await answered();
    expect(rows()).toEqual(['dm-jian', 'dm-doyun', 'dm-group', 'dm-seou', COMETTO]);
  });

  it('숨긴 적이 없는 대화를 열 때는 아무것도 쓰지 않고, 보고 있는 사이 다른 기기가 숨긴 것은 되돌리지 않는다', async () => {
    const state = world();
    const {client} = await openHome(state);
    await answered();
    fireEvent.press(screen.getByTestId('home-row-dm-doyun'));
    await screen.findByTestId('conversation-layout');
    await settle(600);
    state.rooms = state.rooms.map(room => (room.id === 'dm-doyun' ? {...room, closed: true} : room));
    await act(async () => { await client.refetchQueries({queryKey: ['read-state']}); });
    await settle(600);
    expect(sent(state, 'DELETE', '/closure')).toEqual([]);
    await home();
    expect(rows()).not.toContain('dm-doyun');
  });
});
