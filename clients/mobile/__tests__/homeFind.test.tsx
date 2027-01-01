import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react-native';
import {Dimensions, FlatList, Keyboard} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {homeRowHeight} from '../src/features/home/latest/homeColumns';
import {
  choose, COMETTO, flatOf, HARIN, HIDDEN, hold, JIAN, landedOn, launch, lit, ME, openHome, run, said, sent, world, type HomeWorld, type Room,
} from './fixtures/homeServer';
import {installAppClock, jsonResponse, settle, SHELL_WAIT_TEST_TIMEOUT_MS, WS_ID} from './testkit';

// 찾기 (#8126, 확정 시안 phone-home-3). 홈의 찾기 단추가 열고, 칩이 홈의 대화를 거른다. 친 뒤의 결과와 최근 검색은 messageSearch · searchTabRedesign 이 지킨다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
const {default: NATIVE} = jest.requireActual('@react-native/jest-preset/jest/MockNativeMethods') as {default: {focus: jest.Mock}};
beforeEach(() => {
  installAppClock();
  NATIVE.focus.mockClear();
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const input = () => screen.getByTestId('search-input');
const type = (text: string) => fireEvent.changeText(input(), text);
const chip = (kind: string) => fireEvent.press(screen.getByTestId(`search-kind-${kind}`));
const chosen = () =>
  screen.getAllByTestId(/^search-kind-/).filter(node => node.props.accessibilityState.selected).map(node => String(node.props.testID).slice('search-kind-'.length));
/** 칩이 고른 줄, 위에서부터. */
const found = () => screen.queryAllByTestId(/^home-row-(dm|ch|ffffffff)-/).map(node => String(node.props.testID).slice('home-row-'.length));
/** 찾기의 입력칸에 자판을 띄운 횟수. */
const raised = () => NATIVE.focus.mock.contexts.filter(at => (at as {props: {testID?: string}}).props.testID === 'search-input').length;
async function openFind(state: HomeWorld) {
  const shown = await openHome(state);
  await settle(50);
  fireEvent.press(screen.getByTestId('home-search'));
  await screen.findByTestId('search-input');
  return shown;
}
async function goBack() {
  fireEvent.press(screen.getByTestId('header-back'));
  await settle(600);
}

it('칩은 입력칸에서 시안만큼 떨어져 선다', async () => {
  await openFind(world());
  expect(flatOf({props: {style: screen.getByTestId('search-kinds').props.contentContainerStyle}}).paddingTop).toBe(21);
});

describe('여닫기', () => {
  it('열면 자판이 바로 뜬다. 결과에서 연 대화에서 돌아오면 뜨지 않고, 홈에 갔다 다시 열면 뜬다', async () => {
    await openFind(world());
    expect(raised()).toBe(1);
    chip('people');
    fireEvent.press(screen.getByTestId('home-row-dm-doyun'));
    await screen.findByTestId('timeline-list');
    await goBack();
    expect([raised(), chosen()]).toEqual([1, ['people']]);
    fireEvent.press(screen.getByTestId('tab-home'));
    fireEvent.press(screen.getByTestId('home-search'));
    expect(raised()).toBe(2);
  });

  it('말을 들고 열리면 결과를 덮지 않게 자판을 띄우지 않는다', async () => {
    launch(world(), {tab: 'search', searchSeed: {initialQuery: '배송', seq: 1}});
    await screen.findByTestId('search-channel-ch-ship');
    expect([input().props.value, raised()]).toEqual(['배송', 0]);
  });

  it('X 는 모두 비우고 홈으로, 하단 줄의 홈은 친 말과 칩을 남긴 채 홈으로 간다', async () => {
    await openFind(world());
    type('배송');
    chip('channels');
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(screen.queryByTestId('search-input')).toBeNull();
    expect(screen.getByTestId('home-title')).toBeTruthy();
    fireEvent.press(screen.getByTestId('home-search'));
    expect([input().props.value, chosen()]).toEqual(['배송', ['channels']]);

    fireEvent.press(screen.getByTestId('search-exit'));
    expect(screen.queryByTestId('search-input')).toBeNull();
    expect(screen.getByTestId('home-title')).toBeTruthy();
    expect(screen.getByTestId('tab-home').props.accessibilityState).toEqual({selected: true});
    fireEvent.press(screen.getByTestId('home-search'));
    expect([input().props.value, chosen()]).toEqual(['', []]);
  });
});

describe('칩이 고른 대화', () => {
  it('홈과 같은 줄이 최근 차례로 선다. 「에이전트」에는 아직 1:1 이 없는 에이전트도 있다', async () => {
    await openFind(world());
    expect(found()).toEqual([]);
    for (const [kind, rows] of [
      ['unread', ['ch-box', 'dm-jian', 'dm-route']],
      ['channels', ['ch-box', 'ch-ship', 'ch-pay']],
      ['people', ['dm-jian', 'dm-doyun', 'dm-group', 'dm-seou']],
      ['agents', ['dm-route', COMETTO]],
    ] as const) {
      chip(kind);
      expect([kind, found()]).toEqual([kind, rows]);
    }
    expect(within(screen.getByTestId('home-row-dm-route')).getByTestId('home-row-words')).toHaveTextContent('송장은 48건이에요');
  });

  it('「안 읽음」을 보는 사이 읽은 줄은 그 자리에 남고, 칩을 바꾸거나 찾기를 다시 열면 걷힌다', async () => {
    const state = world();
    await openFind(state);
    chip('unread');
    await choose('dm-jian', 'mark-read');
    await waitFor(() => expect(sent(state, 'PUT', '/read-state')).toHaveLength(1));
    expect(found()).toEqual(['ch-box', 'dm-jian', 'dm-route']);
    expect(within(screen.getByTestId('home-row-dm-jian')).queryByTestId('home-badge-unread')).toBeNull();

    // 대화에 다녀와도 그대로고, 다녀온 줄이 비친다.
    fireEvent.press(screen.getByTestId('home-row-dm-jian'));
    await screen.findByTestId('timeline-list');
    await goBack();
    expect([found(), lit()]).toEqual([['ch-box', 'dm-jian', 'dm-route'], ['dm-jian']]);
    fireEvent.press(screen.getByTestId('tab-home'));
    fireEvent.press(screen.getByTestId('home-search'));
    expect([chosen(), found()]).toEqual([['unread'], ['ch-box', 'dm-route']]);

    await choose('dm-route', 'mark-read');
    expect(found()).toEqual(['ch-box', 'dm-route']);
    chip('people');
    chip('unread');
    expect(found()).toEqual(['ch-box']);
  });

  it('꾹 누르면 홈과 같은 메뉴가 서고, 한 일은 하단 줄 위의 같은 자리에서 되돌린다', async () => {
    const state = world();
    await openFind(state);
    chip('people');
    expect(screen.getByTestId('search-rows').props.scrollEnabled).toBe(true);
    // 자판은 메뉴가 서기 전에 내린다. 선 뒤에 내리면 메뉴를 걷을 때 돌아와 되돌리는 줄을 덮는다.
    const early: boolean[] = [];
    jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => void early.push(screen.queryByTestId('channel-action-sheet', HIDDEN) === null));
    hold('dm-doyun');
    await screen.findByTestId('channel-action-sheet');
    expect(early[0]).toBe(true);
    expect(screen.getByTestId('search-rows', HIDDEN).props.scrollEnabled).toBe(false);
    fireEvent.press(screen.getByTestId('channel-sheet-backdrop', HIDDEN));
    await settle(600);
    await choose('dm-doyun', 'mute-toggle', 'quiet-always');
    expect(screen.getByTestId('home-toast')).toHaveTextContent(/알림을 껐어요/);
    fireEvent.press(screen.getByTestId('home-toast-undo'));
    await waitFor(() => expect(sent(state, 'PUT', '/notification-pref').map(({body}) => body?.muted)).toEqual([true, false]));
  });

  it('보는 동안에도 새 글이 온 대화가 맨 위로 온다', async () => {
    const state = world();
    await openFind(state);
    chip('channels');
    expect(found()).toEqual(['ch-box', 'ch-ship', 'ch-pay']);
    state.rooms = state.rooms.map(room => (room.id === 'ch-pay' ? {...room, said: said(HARIN, '방금 넣었어요', 0)} : room));
    await settle(61_000);
    expect(found()).toEqual(['ch-pay', 'ch-box', 'ch-ship']);
  });

  it('오래 아무도 가져가지 않은 요청이 있는 줄은 홈처럼 그 글로 간다', async () => {
    const at = Date.now() - 5 * 3_600_000;
    const state = world({outside: true, runs: [run('ch-ship', {triggerMessageId: 'm-ch-ship', status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, createdAtMs: at, updatedAtMs: at})]});
    state.rooms = state.rooms.map(room => (room.id === 'ch-ship' ? {...room, said: said(ME, '지연된 곳을 정리해 줘', 300)} : room));
    await openFind(state);
    chip('channels');
    fireEvent.press(screen.getByTestId('home-row-ch-ship'));
    await screen.findByTestId('timeline-list');
    expect(landedOn()).toBe('m-ch-ship');
  });

  it('아직 1:1 이 없는 에이전트를 누르면 1:1 을 만들어 연다. 할 일이 없는 줄이라 꾹 눌러도 메뉴가 서지 않는다', async () => {
    const state = world();
    let made: () => void = () => undefined;
    state.answer = ({method, path}) => {
      if (method !== 'POST' || !path.endsWith('/dms')) return undefined;
      return new Promise(done => {
        made = () => {
          state.rooms.push({id: 'dm-cometto', kind: 'dm', others: [COMETTO]});
          done(jsonResponse(200, {channel: {id: 'dm-cometto', workspaceId: WS_ID, kind: 'dm', memberIds: [ME, COMETTO], muted: false}, created: true}));
        };
      });
    };
    await openFind(state);
    chip('agents');
    hold(COMETTO);
    await settle(600);
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();

    fireEvent.press(screen.getByTestId(`home-row-${COMETTO}`));
    await waitFor(() => expect(sent(state, 'POST', '/dms')).toHaveLength(1));
    fireEvent.press(screen.getByTestId(`home-row-${COMETTO}`));
    await settle(50);
    expect(sent(state, 'POST', '/dms')).toHaveLength(1);
    await act(async () => made());
    await screen.findByTestId('header-back');
    await goBack();
    expect(found()).toEqual(['dm-route', 'dm-cometto']);
  });

  it('고를 대화가 없으면 없다고 말한다', async () => {
    const quiet = world();
    quiet.rooms = quiet.rooms.filter(({kind}) => kind !== 'dm').map(room => ({...room, unread: 0}));
    await openFind(quiet);
    chip('unread');
    expect(screen.getByTestId('search-empty')).toHaveTextContent('다 읽었어요');
    chip('people');
    expect(screen.getByTestId('search-empty')).toHaveTextContent('아직 없어요');
  });

  it('목록을 못 받았으면 없다고 하지 않고, 받지 못했다고 말하며 다시 시도한다', async () => {
    const broken = world();
    let down = true;
    broken.answer = ({path}) => (down && path.endsWith('/channels') ? jsonResponse(503, {error: {code: 'busy', message: 'busy'}}) : undefined);
    launch(broken, {tab: 'search'});
    await screen.findByTestId('search-input');
    chip('channels');
    await waitFor(() => expect(screen.getByTestId('search-list-error')).toBeTruthy());
    expect(screen.queryByTestId('search-empty')).toBeNull();
    down = false;
    fireEvent.press(within(screen.getByTestId('search-list-error')).getByRole('button'));
    await waitFor(() => expect(found()).toEqual(['ch-box', 'ch-ship', 'ch-pay']));
  });
});

describe('친 뒤의 칩', () => {
  it('「사람」은 에이전트까지, 「에이전트」는 에이전트만, 「안 읽음」은 안 읽은 대화의 이름만 추린다. 메시지는 묻지 않는다', async () => {
    const state = world();
    await openFind(state);
    chip('people');
    type('ㅂ');
    type('배송');
    const people = () => screen.queryAllByTestId(/^search-person-/).map(node => node.props.accessibilityLabel);
    expect(people()).toEqual([expect.stringContaining('배송 길잡이')]);
    type('백지안');
    expect(people()).toEqual([expect.stringContaining('백지안')]);
    chip('agents');
    expect(people()).toEqual([]);
    expect(screen.getByTestId('search-empty')).toHaveTextContent(/백지안/);
    type('배송');
    expect(people()).toEqual([expect.stringContaining('배송 길잡이')]);

    // 「배송」 채널은 다 읽었다.
    chip('unread');
    expect(found()).toEqual(['dm-route']);
    type('정산');
    expect(found()).toEqual([]);
    expect(screen.getByTestId('search-empty')).toHaveTextContent(/정산/);
    await settle(600);
    expect(sent(state, 'GET', '/search/messages')).toHaveLength(0);
  });
});

describe('참여하지 않은 공개 채널', () => {
  const ROOMS = [
    {id: 'ch-roof', name: '옥상텃밭', memberCount: 8, isMember: false, isDefault: false},
    // 이미 든 채널은 여기 서지 않는다.
    {id: 'ch-ship', name: '배송', memberCount: 5, isMember: true, isDefault: false},
    {id: 'ch-night', name: '배송-야간', memberCount: 3, isMember: false, isDefault: false},
  ];
  const browsable = (over: Partial<HomeWorld> = {}) => world({
    answer: ({path}) => {
      if (path.endsWith('/channels/browse')) return jsonResponse(200, {channels: ROOMS});
      return path.endsWith('/search/messages') ? jsonResponse(200, {hits: [], hasMore: false}) : undefined;
    },
    ...over,
  });
  const others = () => screen.queryAllByTestId(/^search-not-joined-/).map(node => node.props.accessibilityLabel);
  const asked = (state: HomeWorld) => sent(state, 'GET', '/channels/browse').length;
  /** 메시지의 답까지 왔다. 그 전에는 「없다」를 말할 때가 아니다. */
  const allIn = async (state: HomeWorld, times: number) => {
    await waitFor(() => expect(sent(state, 'GET', '/search/messages')).toHaveLength(times));
    await waitFor(() => expect(screen.queryByTestId('search-loading')).toBeNull());
  };

  it('고르지 않았거나 「채널」이면 결과 아래에 서고, 없다고 하지 않는다. 한 번만 읽는다', async () => {
    const state = browsable();
    await openFind(state);
    await settle(600);
    expect(asked(state)).toBe(0);
    type('옥상');
    await waitFor(() => expect(others()).toEqual(['옥상텃밭, 멤버 8명']));
    await allIn(state, 1);
    expect(screen.getByText('참여하지 않은 공개 채널')).toBeTruthy();
    // 꺾쇠는 멤버 수와 같은 줄의 오른쪽 끝이다.
    let line = within(screen.getByTestId('search-not-joined-ch-roof')).getByTestId('feed-row-chevron', HIDDEN).parent;
    while (line !== null && typeof line.type !== 'string') line = line.parent;
    expect(within(line!).getByText('멤버 8명')).toBeTruthy();
    expect(screen.queryByTestId('search-empty')).toBeNull();
    chip('channels');
    expect([others(), screen.queryByTestId('search-empty')]).toEqual([['옥상텃밭, 멤버 8명'], null]);
    type('배송');
    expect(screen.getByTestId('search-channel-ch-ship')).toBeTruthy();
    expect(others()).toEqual(['배송-야간, 멤버 3명']);
    expect(asked(state)).toBe(1);
    chip('people');
    expect(others()).toEqual([]);
    chip('people');
    type('어디에도 없는 말');
    await waitFor(() => expect(screen.getByTestId('search-empty')).toHaveTextContent(/어디에도 없는 말/));
    expect(others()).toEqual([]);
  });

  it('누르면 그 이름으로 채널 둘러보기가 열리고, 뒤로 가면 찾던 그대로다', async () => {
    await openFind(browsable());
    type('옥상');
    fireEvent.press(await screen.findByTestId('search-not-joined-ch-roof'));
    expect((await screen.findByTestId('channel-browse-search')).props.value).toBe('옥상텃밭');
    fireEvent.press(screen.getByTestId('channel-browse-close'));
    await settle(600);
    expect(screen.queryByTestId('channel-browse-pane')).toBeNull();
    expect(input().props.value).toBe('옥상');
  });

  it('둘러볼 수 없는 게스트에게는 없고, 묻지도 않는다', async () => {
    const state = browsable({role: 'guest'});
    await openFind(state);
    type('옥상');
    await waitFor(() => expect(screen.getByTestId('search-empty')).toBeTruthy());
    expect([others(), asked(state)]).toEqual([[], 0]);
  });
});

describe('늦게 만들어진 1:1', () => {
  it.each([
    ['X 로 나와 다른 대화를 열었으면', 'search-exit', true],
    ['하단 줄의 홈으로 나왔으면', 'tab-home', false],
    ['인박스로 나왔으면', 'tab-inbox', false],
  ])('찾기에서 %s 답이 와도 보던 화면 그대로다. 대화는 목록에 남는다', async (_how, way, another) => {
    const state = world();
    let made: () => void = () => undefined;
    state.answer = ({method, path}) => (method === 'POST' && path.endsWith('/dms')
      ? new Promise(done => {
          made = () => {
            state.rooms.push({id: 'dm-cometto', kind: 'dm', others: [COMETTO]});
            done(jsonResponse(200, {channel: {id: 'dm-cometto', workspaceId: WS_ID, kind: 'dm', memberIds: [ME, COMETTO], muted: false}, created: true}));
          };
        })
      : undefined);
    await openFind(state);
    chip('agents');
    fireEvent.press(screen.getByTestId(`home-row-${COMETTO}`));
    await waitFor(() => expect(sent(state, 'POST', '/dms')).toHaveLength(1));
    fireEvent.press(screen.getByTestId(way));
    await settle(300);
    if (another) {
      fireEvent.press(screen.getByTestId('home-row-dm-jian'));
      await screen.findByTestId('timeline-list');
    }
    await act(async () => made());
    await settle(600);
    expect(sent(state, 'GET', '/channels/dm-cometto/messages')).toHaveLength(0);
    expect(screen.queryByTestId('conversation-pane') !== null).toBe(another);
    if (another) await goBack();
    if (way === 'tab-inbox') fireEvent.press(screen.getByTestId('tab-home'));
    await waitFor(() => expect(screen.getByTestId('home-row-dm-cometto')).toBeTruthy());
  });
});

describe('채널이 많을 때', () => {
  const window = Dimensions.get('window');
  const letters = (fontScale: number) => act(() => Dimensions.set({window: {...window, fontScale}, screen: {...Dimensions.get('screen'), fontScale}}));
  const NAMES = ['회의', '배송', '사진', '겨울-상자', '정산', '견본', '포장', '마감', '납품', '달력', '라벨', '자재', '차량', '카드', '타일', '가게'];
  const many = (count: number): HomeWorld => world({
    rooms: NAMES.slice(0, count).map((name, at): Room => ({id: `ch-${at}`, kind: 'public', name, said: said(at % 2 ? JIAN : HARIN, '네', at + 1)})),
  });
  const titles = () => (screen.UNSAFE_getByProps({testID: 'search-rows', horizontal: undefined}).props.data as {row: {title: string}}[]).map(({row}) => row.title);
  beforeEach(() => letters(1));
  afterEach(() => letters(window.fontScale));

  it('열다섯까지는 최근 차례다', async () => {
    await openFind(many(15));
    chip('channels');
    expect(titles()).toEqual(NAMES.slice(0, 15));
    expect(screen.queryByTestId('search-letters')).toBeNull();
  });

  it('넘으면 이름 차례로 서고, 훑는 글자 줄이 그 글자의 첫 줄로 데려간다', async () => {
    jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true);
    jest.spyOn(Keyboard, 'metrics').mockReturnValue({screenX: 0, screenY: 538, width: 402, height: 336});
    await openFind(many(16));
    chip('channels');
    expect(titles()).toEqual(['가게', '겨울-상자', '견본', '납품', '달력', '라벨', '마감', '배송', '사진', '자재', '정산', '차량', '카드', '타일', '포장', '회의']);
    fireEvent(screen.getByTestId('search-letters'), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 40, height: 500}}});
    const rail = () => screen.getByTestId('home-letters');
    expect(rail().props.accessibilityValue).toEqual({text: 'ㄱ'});
    const jump = jest.spyOn(FlatList.prototype, 'scrollToOffset');
    fireEvent(rail(), 'accessibilityAction', {nativeEvent: {actionName: 'increment'}});
    expect(rail().props.accessibilityValue).toEqual({text: 'ㄴ'});
    expect(jump).toHaveBeenLastCalledWith({offset: 3 * homeRowHeight(1), animated: false});
    // 열 때 뜬 자판에 가리지 않는다: 글자 줄은 자판 위의 남은 자리에 선다.
    expect(flatOf(screen.getByTestId('search-letters')).bottom).toBe(336);
    // 줄이 글자 줄에 덮이지 않는다.
    expect(flatOf({props: {style: screen.getByTestId('search-rows').props.contentContainerStyle}}).paddingRight).toBeGreaterThan(0);
    type('배송');
    expect(screen.queryByTestId('search-letters')).toBeNull();
  });
});
