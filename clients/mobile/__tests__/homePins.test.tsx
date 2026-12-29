import {act, cleanup, fireEvent, screen, waitFor} from '@testing-library/react-native';
import {AccessibilityInfo, AppState, Dimensions, FlatList} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {giveWay, slotAt} from '../src/features/home/latest/usePinOrder';
import {haptics} from '../src/lib/haptics';
import {choose, flatOf, HIDDEN, hold, openHome, rowIds, sent, toPane, world, type HomeWorld} from './fixtures/homeServer';
import {menuRowKeys} from './fixtures/moreMenu';
import {installAppClock, jsonResponse, settle, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// 고정한 줄을 꾹 누른 채 끌어 차례를 바꾼다 (#8126, 확정 시안 phone-home-3). Jest 에는 자리가 없으므로 칸과 줄이 기기처럼 제 자리를 답하게 한다: 칸은 100 에서
// 700 높이로 서고, 줄은 그 안 8 아래부터 72 씩이다. 손가락의 느낌과 놓는 순간의 한 프레임은 시뮬레이터에서 본다.

const PANE = {y: 100, height: 700};
const ROW = 72;
const TOP = PANE.y + 8;
const {default: NATIVE} = jest.requireActual('@react-native/jest-preset/jest/MockNativeMethods') as {default: {measureInWindow: jest.Mock}};

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
const window = Dimensions.get('window');
/** Jest 의 글자 배율은 2 다. 줄 높이가 72 가 되도록 보통 글자로 둔다. */
const letters = (fontScale: number) => act(() => Dimensions.set({window: {...window, fontScale}, screen: {...Dimensions.get('screen'), fontScale}}));
beforeEach(() => {
  installAppClock();
  letters(1);
  NATIVE.measureInWindow.mockImplementation(function measure(this: {props: {testID?: string}}, done: (...at: number[]) => void) {
    const id = String(this.props.testID ?? '');
    if (id.startsWith('home-pane-')) done(0, PANE.y, 750, PANE.height);
    if (id.startsWith('home-row-')) done(0, TOP + rowIds().indexOf(id.slice('home-row-'.length)) * ROW, 750, ROW);
  });
});
afterEach(() => {
  cleanup();
  letters(window.fontScale);
  NATIVE.measureInWindow.mockReset();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const three = (over: Partial<HomeWorld> = {}) => world({pins: ['dm-jian', 'dm-doyun', 'dm-seou'], ...over});
async function openPinned(state: HomeWorld) {
  await openHome(state);
  await waitFor(() => expect(rowIds().slice(0, state.pins.length)).toEqual(state.pins));
}
const finger = (id: string, kind: 'touchMove' | 'touchEnd' | 'touchCancel', y = 0, x = 100) =>
  fireEvent(screen.getByTestId(`home-row-${id}`, HIDDEN), kind, {nativeEvent: {pageX: x, pageY: y}});
/** 꾹 눌러 메뉴를 세우고, 떼지 않은 채 끌기가 서도록 14 를 넘긴다. 끈 만큼은 처음 닿은 자리(300)에서 잰다. */
async function pickUp(id: string) {
  hold(id);
  await screen.findByTestId('channel-action-sheet');
  finger(id, 'touchMove', 300);
  finger(id, 'touchMove', 320);
}
const drag = (id: string, by: number) => finger(id, 'touchMove', 300 + by);
const carried = () => screen.queryByTestId('home-row-carried', HIDDEN);
const locked = () => [screen.getByTestId('home-list'), screen.getByTestId('home-list-people')].map(node => node.props.scrollEnabled);
const moved = (id: string) => flatOf(screen.getByTestId(`home-pin-${id}`, HIDDEN)).transform as {translateY?: number}[];
/** 이 줄이 비켜 선 만큼. */
const shift = (id: string) => moved(id)[0]?.translateY;

describe('끈 만큼의 자리', () => {
  it('옆 줄 높이의 절반을 넘어야 그 자리로 가고, 위아래 끝을 넘지 않는다', () => {
    expect([0, 35, 37, 107, 109, 900].map(by => slotAt(0, 4, by, ROW))).toEqual([0, 0, 1, 1, 2, 3]);
    expect([-35, -37, -900].map(by => slotAt(2, 4, by, ROW))).toEqual([2, 1, 0]);
  });
  it('사이에 있던 줄만 한 칸씩 비킨다', () => {
    expect([0, 1, 2, 3].map(at => giveWay(at, 0, 2))).toEqual([0, -1, -1, 0]);
    expect([0, 1, 2, 3].map(at => giveWay(at, 3, 1))).toEqual([0, 1, 1, 0]);
    expect([0, 1, 2, 3].map(at => giveWay(at, 1, 1))).toEqual([0, 0, 0, 0]);
  });
});

describe('꾹 누른 채 끌기', () => {
  it('메뉴가 곧바로 걷히고 줄이 떠서 따라온다. 다른 줄이 비켜 주고, 놓으면 그 자리에 저장된다', async () => {
    const light = jest.spyOn(haptics, 'light');
    const selection = jest.spyOn(haptics, 'selection');
    const state = three();
    await openPinned(state);
    await pickUp('dm-jian');
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();
    expect(carried()).toBeTruthy();
    expect(flatOf(carried()!)).toMatchObject({top: 8, transform: [{translateY: 20}]});
    expect(light).toHaveBeenCalledTimes(1);
    // 손이 닿은 줄은 제자리에서 보이지 않을 뿐이다: 움직이거나 다시 서면 손가락을 놓친다.
    expect(flatOf(screen.getByTestId('home-pin-dm-jian', HIDDEN))).toMatchObject({opacity: 0, transform: [{translateY: 0}]});
    drag('dm-jian', 30);
    await settle(250);
    expect([shift('dm-doyun'), selection.mock.calls.length]).toEqual([0, 0]);
    drag('dm-jian', 80);
    await settle(250);
    expect(flatOf(carried()!).transform).toEqual([{translateY: 80}]);
    expect([shift('dm-doyun'), shift('dm-seou'), selection.mock.calls.length]).toEqual([-ROW, 0, 1]);
    const aside = moved('dm-doyun').length;
    // 놓을 때까지 목록의 차례는 그대로고 저장도 없다.
    expect(rowIds().slice(0, 3)).toEqual(['dm-jian', 'dm-doyun', 'dm-seou']);
    expect(sent(state, 'PUT', '/sidebar-prefs')).toHaveLength(0);
    finger('dm-jian', 'touchEnd', 400);
    await waitFor(() => expect(rowIds().slice(0, 3)).toEqual(['dm-doyun', 'dm-jian', 'dm-seou']));
    expect(carried()).toBeNull();
    expect(['dm-jian', 'dm-doyun', 'dm-seou'].map(shift)).toEqual([0, 0, 0]);
    // 앉은 줄의 모양은 비킬 때와 달라야 한다. 같으면 React 가 그대로로 읽고 건너뛰어, 기기에서는 비켜 선 채 남는다 — 여기서는 보이지 않으니 모양을 잰다.
    expect(moved('dm-doyun')).not.toHaveLength(aside);
    await waitFor(() => expect(state.pins).toEqual(['dm-doyun', 'dm-jian', 'dm-seou']));
    expect(sent(state, 'PUT', '/sidebar-prefs')).toHaveLength(1);
  });

  it('빨리 끌어도 손가락 밑이다: 끌기가 서기 전에 간 만큼도, 놓는 순간에만 온 만큼도 센다', async () => {
    const state = three();
    await openPinned(state);
    hold('dm-jian');
    await screen.findByTestId('channel-action-sheet');
    // 메뉴가 선 뒤 처음 온 움직임이 벌써 한 칸 아래다.
    finger('dm-jian', 'touchMove', 300 + ROW);
    expect(flatOf(carried()!).transform).toEqual([{translateY: ROW}]);
    await settle(250);
    expect(shift('dm-doyun')).toBe(-ROW);
    finger('dm-jian', 'touchEnd', 300 + 2 * ROW);
    await waitFor(() => expect(state.pins).toEqual(['dm-doyun', 'dm-seou', 'dm-jian']));
  });

  it('메뉴를 세운 때부터 줄이 앉을 때까지 목록도 칸도 구르지 않는다', async () => {
    const state = three();
    await openPinned(state);
    expect(locked()).toEqual([true, true]);
    hold('dm-jian');
    await screen.findByTestId('channel-action-sheet');
    expect(locked()).toEqual([false, false]);
    finger('dm-jian', 'touchMove', 300);
    finger('dm-jian', 'touchMove', 330);
    expect(carried()).toBeTruthy();
    expect(locked()).toEqual([false, false]);
    finger('dm-jian', 'touchMove', 420);
    finger('dm-jian', 'touchEnd', 420);
    expect(locked()).toEqual([false, false]);
    await settle(300);
    expect(locked()).toEqual([true, true]);
  });

  it('놓아도 대화가 열리지 않는다. 그냥 눌러야 열린다', async () => {
    const state = three();
    await openPinned(state);
    const row = () => screen.getByTestId('home-row-dm-jian', HIDDEN);
    const touch = (y: number) => ({nativeEvent: {pageX: 100, pageY: y, locationX: 100, locationY: 20, timestamp: Date.now(), touches: [{}], changedTouches: [{}]}, persist: () => undefined, currentTarget: null, dispatchConfig: {}});
    fireEvent(row(), 'touchStart', touch(300));
    fireEvent(row(), 'responderGrant', touch(300));
    await settle(260);
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
    for (const y of [300, 330, 400]) {
      fireEvent(row(), 'touchMove', touch(y));
      fireEvent(row(), 'responderMove', touch(y));
    }
    expect(carried()).toBeTruthy();
    fireEvent(row(), 'touchEnd', touch(400));
    fireEvent(row(), 'responderRelease', touch(400));
    await settle(600);
    expect(rowIds().slice(0, 2)).toEqual(['dm-doyun', 'dm-jian']);
    expect(screen.queryByTestId('conversation-pane')).toBeNull();
    expect(sent(state, 'GET', '/channels/dm-jian/messages')).toHaveLength(0);
    fireEvent.press(row());
    await waitFor(() => expect(sent(state, 'GET', '/channels/dm-jian/messages').length).toBeGreaterThan(0));
  });

  it.each([
    ['손가락을 빼앗기면', () => finger('dm-jian', 'touchCancel')],
    ['전화가 오거나 앱이 뒤로 가면', () => act(() => leave('inactive'))],
    ['홈을 떠나면', () => fireEvent.press(screen.getByTestId('tab-inbox'))],
  ])('%s 원래 자리로 돌아가고 저장하지 않는다', async (_when, stop) => {
    const listen = jest.spyOn(AppState, 'addEventListener');
    leave = state => listen.mock.calls.forEach(([, listener]) => listener(state as never));
    const state = three();
    await openPinned(state);
    await pickUp('dm-jian');
    drag('dm-jian', 150);
    await settle(250);
    expect(shift('dm-seou')).toBe(-ROW);
    stop();
    await settle(400);
    expect(carried()).toBeNull();
    // 돌아온 뒤 남은 움직임은 아무것도 다시 띄우지 않는다.
    drag('dm-jian', 200);
    finger('dm-jian', 'touchEnd', 520);
    await settle(400);
    expect(carried()).toBeNull();
    expect(state.pins).toEqual(['dm-jian', 'dm-doyun', 'dm-seou']);
    expect(sent(state, 'PUT', '/sidebar-prefs')).toHaveLength(0);
    expect(screen.getByTestId('home-list', HIDDEN).props.scrollEnabled).toBe(true);
  });
  let leave: (state: string) => void = () => undefined;

  it('끄는 사이 다른 기기에서 고정이 바뀌면 원래 자리로 돌아간다', async () => {
    const state = three();
    const {client} = await openHome(state);
    await waitFor(() => expect(rowIds()[0]).toBe('dm-jian'));
    await pickUp('dm-jian');
    drag('dm-jian', 80);
    state.pins = ['dm-jian', 'dm-seou'];
    await act(async () => { await client.refetchQueries({queryKey: ['sidebar-prefs']}); });
    await settle(300);
    expect(carried()).toBeNull();
    finger('dm-jian', 'touchEnd', 400);
    await settle(300);
    expect(sent(state, 'PUT', '/sidebar-prefs')).toHaveLength(0);
    expect(rowIds().slice(0, 2)).toEqual(['dm-jian', 'dm-seou']);
  });

  it('저장하지 못하면 되돌리고 한 줄로 말한다', async () => {
    const state = three({answer: ({method, path}) => (method === 'PUT' && path.endsWith('/sidebar-prefs') ? jsonResponse(500, {error: {code: 'boom', message: 'boom'}}) : undefined)});
    await openPinned(state);
    await pickUp('dm-jian');
    drag('dm-jian', 80);
    finger('dm-jian', 'touchEnd', 400);
    expect(await screen.findByText('바꾸지 못했어요. 다시 해 주세요.')).toBeTruthy();
    expect(rowIds().slice(0, 3)).toEqual(['dm-jian', 'dm-doyun', 'dm-seou']);
  });

  it('위아래 끝에 닿으면 목록이 따라 구르고, 구른 만큼도 끈 것이다. 맨 끝 자리에 서면 멈춘다', async () => {
    const state = world();
    // 화면보다 긴 고정: 열네 줄이 72 씩이라 1008 이고, 칸은 700 이다.
    const names = Array.from({length: 14}, (_, at) => `ch-${String(at).padStart(2, '0')}`);
    state.rooms = [...state.rooms, ...names.map(name => ({id: name, kind: 'public' as const, name}))];
    state.pins = names;
    await openHome(state);
    toPane('rooms');
    await waitFor(() => expect(rowIds()[0]).toBe('ch-00'));
    const list = screen.getByTestId('home-list-rooms');
    fireEvent(list, 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 750, height: PANE.height}}});
    fireEvent(list, 'contentSizeChange', 750, 8 + 17 * ROW + 140);
    const scrolled = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    const offset = () => scrolled.mock.calls.at(-1)?.[0].offset ?? 0;
    await pickUp('ch-01');
    // 탭바가 덮는 140 위(660)까지는 구르지 않는다.
    finger('ch-01', 'touchMove', 650);
    await settle(200);
    expect(scrolled).not.toHaveBeenCalled();
    finger('ch-01', 'touchMove', 690);
    await settle(200);
    const first = offset();
    expect(first).toBeGreaterThan(40);
    await settle(200);
    expect(offset()).toBeGreaterThan(first);
    await settle(3_000);
    const rest = offset();
    await settle(400);
    expect(offset()).toBe(rest);
    finger('ch-01', 'touchEnd', 690);
    await settle(400);
    expect(state.pins).toEqual(['ch-00', ...names.slice(2), 'ch-01']);
  });
});

describe('끌지 않는 줄', () => {
  it.each([
    ['고정하지 않은 줄', ['dm-jian', 'dm-doyun'], 'dm-seou'],
    ['혼자 고정된 줄', ['dm-jian'], 'dm-jian'],
  ])('%s은 예전처럼 누른 채 미끄러져 메뉴를 고른다', async (_what, pins, id) => {
    const state = world({pins});
    await openPinned(state);
    const was = pins.includes(id);
    hold(id);
    await screen.findByTestId('channel-action-sheet');
    // 메뉴는 줄 아래 8 에서 시작하고 첫 줄 앞의 여백이 6, 한 줄이 46 이다.
    ['channel-sheet-pin', 'channel-sheet-mute-toggle'].forEach((item, at) =>
      fireEvent(screen.getByTestId(item), 'layout', {nativeEvent: {layout: {x: 0, y: 6 + at * 46, width: 226, height: 46}}}));
    const menuTop = TOP + (rowIds().indexOf(id) + 1) * ROW + 8;
    finger(id, 'touchMove', menuTop - 60);
    finger(id, 'touchMove', menuTop + 20, 60);
    expect(carried()).toBeNull();
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
    finger(id, 'touchEnd', menuTop + 20, 60);
    await waitFor(() => expect(state.pins.includes(id)).toBe(!was));
  });

  it('고정한 줄도 손을 떼면 메뉴가 남는다. 떨림은 끌기가 아니다', async () => {
    const state = three();
    await openPinned(state);
    hold('dm-doyun');
    await screen.findByTestId('channel-action-sheet');
    finger('dm-doyun', 'touchMove', 300);
    finger('dm-doyun', 'touchMove', 310);
    finger('dm-doyun', 'touchEnd', 310);
    await settle(500);
    expect(carried()).toBeNull();
    expect(screen.getByTestId('channel-action-sheet')).toBeTruthy();
  });
});

describe('화면 읽기로 옮기기', () => {
  const moves = (id: string) =>
    (screen.getByTestId(`home-row-${id}`).props.accessibilityActions as {name: string; label: string}[]).filter(({name}) => name.startsWith('home:move')).map(({label}) => label);

  it('고정한 줄에 「위로 옮기기」 · 「아래로 옮기기」가 있고, 옮긴 뒤 몇 번째인지 말한다. 끝에서는 갈 수 있는 쪽만 있다', async () => {
    const spoken = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => undefined);
    const state = three();
    await openPinned(state);
    expect(['dm-jian', 'dm-doyun', 'dm-seou', 'dm-route'].map(moves)).toEqual([['아래로 옮기기'], ['위로 옮기기', '아래로 옮기기'], ['위로 옮기기'], []]);
    const step = (id: string, actionName: string) => fireEvent(screen.getByTestId(`home-row-${id}`), 'accessibilityAction', {nativeEvent: {actionName}});
    step('dm-jian', 'home:move-down');
    expect(rowIds().slice(0, 3)).toEqual(['dm-doyun', 'dm-jian', 'dm-seou']);
    expect(spoken).toHaveBeenLastCalledWith('2번째');
    step('dm-jian', 'home:move-down');
    expect(spoken).toHaveBeenLastCalledWith('3번째');
    expect(moves('dm-jian')).toEqual(['위로 옮기기']);
    await waitFor(() => expect(state.pins).toEqual(['dm-doyun', 'dm-seou', 'dm-jian']));
  });

  it('아직 1:1 이 없는 에이전트는 홈에 서지 않고, 고정을 읽지 못하면 고정도 옮기기도 내밀지 않는다', async () => {
    const state = three({answer: ({path}) => (path.endsWith('/sidebar-prefs') ? jsonResponse(500, {error: {code: 'boom', message: 'boom'}}) : undefined)});
    await openHome(state);
    await waitFor(() => expect(rowIds().length).toBe(5));
    expect((screen.getByTestId('home-row-dm-jian').props.accessibilityActions as {name: string}[]).map(({name}) => name).filter(name => name.startsWith('home:'))).toEqual([]);
    hold('dm-jian');
    await screen.findByTestId('channel-action-sheet');
    // 고정이 빠져도 새 홈의 자리 그대로다.
    expect(menuRowKeys('channel-sheet', KEYS)).toEqual(['mark-read', 'mute-toggle', 'leave-dm', 'copy-link', 'copy-name', 'copy-id']);
  });
});

const KEYS = /^channel-sheet-(?!more$|back$|backdrop$|error$)/;
describe('꾹 눌렀을 때의 메뉴', () => {
  it('첫 장은 읽음 · 고정 · 알림 · 나가기이고, 나머지는 「더 보기」 뒤다. 낱말은 하는 일이다', async () => {
    const state = world({pins: ['ch-ship']});
    await openHome(state);
    await waitFor(() => expect(rowIds().length).toBe(5));
    toPane('rooms');
    hold('ch-box');
    await screen.findByTestId('channel-action-sheet');
    const near = () => screen.queryAllByTestId(KEYS).map(node => node.props.accessibilityLabel);
    expect(near()).toEqual(['읽음', '고정', '알림 끄기', '채널 나가기']);
    fireEvent.press(screen.getByTestId('channel-sheet-more'));
    expect(menuRowKeys('channel-sheet', KEYS).slice(4)).toEqual(['copy-link', 'copy-name', 'copy-id']);
    fireEvent.press(screen.getByTestId('channel-sheet-backdrop', HIDDEN));
    await settle(600);
    hold('ch-ship');
    await screen.findByTestId('channel-action-sheet');
    expect(near()).toEqual(['안 읽음으로', '고정 풀기', '알림 끄기', '채널 나가기']);
    fireEvent.press(screen.getByTestId('channel-sheet-backdrop', HIDDEN));
    await settle(600);
    hold('ch-pay');
    await screen.findByTestId('channel-action-sheet');
    expect(near()[2]).toBe('알림 켜기');
  });

  it('고정한 줄에서도 메뉴의 일은 그대로 된다', async () => {
    const state = three();
    await openPinned(state);
    await choose('dm-doyun', 'pin');
    await waitFor(() => expect(state.pins).toEqual(['dm-jian', 'dm-seou']));
    expect(screen.getByTestId('home-toast')).toHaveTextContent(/고정을 풀었어요/);
  });

  it('고정 풀기를 되돌리면 있던 자리로 돌아간다. 다른 칸의 것도 제자리다', async () => {
    const pins = ['dm-jian', 'ch-ship', 'dm-doyun', 'ch-pay', 'dm-seou'];
    const state = world({pins});
    await openHome(state);
    await waitFor(() => expect(rowIds().slice(0, 3)).toEqual(['dm-jian', 'dm-doyun', 'dm-seou']));
    await choose('dm-doyun', 'pin');
    await waitFor(() => expect(state.pins).toEqual(['dm-jian', 'ch-ship', 'ch-pay', 'dm-seou']));
    fireEvent.press(screen.getByTestId('home-toast-undo'));
    // 저장을 기다리는 동안에도 맨 뒤에 섰다 옮겨 오지 않는다.
    expect(rowIds().slice(0, 3)).toEqual(['dm-jian', 'dm-doyun', 'dm-seou']);
    await waitFor(() => expect(state.pins).toEqual(pins));
    await settle(100);
    expect(rowIds().slice(0, 3)).toEqual(['dm-jian', 'dm-doyun', 'dm-seou']);
    expect(sent(state, 'PUT', '/sidebar-prefs')).toHaveLength(2);
  });
});

describe('다른 기기에서 바꾼 고정', () => {
  const top = () => rowIds().slice(0, 2);
  const reads = (state: HomeWorld) => sent(state, 'GET', '/sidebar-prefs').length;

  it('앱으로 돌아오거나 홈으로 돌아오면 다시 읽어 맞춘다', async () => {
    const listen = jest.spyOn(AppState, 'addEventListener');
    const state = three();
    await openPinned(state);
    expect(reads(state)).toBe(1);
    state.pins = ['dm-seou', 'dm-jian'];
    act(() => listen.mock.calls.forEach(([, listener]) => listener('active' as never)));
    await waitFor(() => expect(top()).toEqual(['dm-seou', 'dm-jian']));

    fireEvent.press(screen.getByTestId('tab-inbox'));
    await settle(500);
    const before = reads(state);
    state.pins = ['dm-jian', 'dm-seou'];
    fireEvent.press(screen.getByTestId('tab-home'));
    await waitFor(() => expect(top()).toEqual(['dm-jian', 'dm-seou']));
    expect(reads(state)).toBe(before + 1);
  });

  it('저장하지 못해도 저장 앞에서 읽은 새 차례는 남는다', async () => {
    const state = three({answer: ({method, path}) => (method === 'PUT' && path.endsWith('/sidebar-prefs') ? jsonResponse(500, {error: {code: 'boom', message: 'boom'}}) : undefined)});
    await openPinned(state);
    state.pins = ['dm-seou', 'dm-jian'];
    fireEvent(screen.getByTestId('home-row-dm-jian'), 'accessibilityAction', {nativeEvent: {actionName: 'home:move-down'}});
    expect(await screen.findByText('바꾸지 못했어요. 다시 해 주세요.')).toBeTruthy();
    // 다른 기기에서 푼 것도 풀려 있다: 도윤은 최근 글의 자리로 내려갔다.
    expect(rowIds()).toEqual(['dm-seou', 'dm-jian', 'dm-route', 'dm-doyun', 'dm-group']);
  });
});
