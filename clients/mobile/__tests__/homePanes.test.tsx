import {act, cleanup, fireEvent, renderHook, screen, waitFor, within} from '@testing-library/react-native';
import {AccessibilityInfo, Dimensions, FlatList, type ScrollView} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {useHomePanes} from '../src/features/home/latest/useHomePanes';
import {lightPalette, space} from '../src/design/tokens';
import {HIDDEN, flatOf, hold, lit, openHome, rowIds, scrollTo, swipeTo, toPane, world, type Pane} from './fixtures/homeServer';
import {installAppClock, settle, SHELL_WAIT_TEST_TIMEOUT_MS} from './testkit';

// 홈의 두 칸 사이를 오가는 것 (#8126, 확정 시안 phone-home-3): 제목 · 넘기기 · 칸마다 굴린 자리 · 안 보는 칸의 수 · 홈 다시 누르기 · 찾기 단추.
// Jest 에는 자리가 없어, 넘긴 만큼은 스크롤 사건으로 건넨다. 손가락으로 넘기는 느낌은 시뮬레이터에서 본다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const selected = () => (['people', 'rooms'] as const).filter(pane => screen.getByTestId(`home-pane-title-${pane}`).props.accessibilityState.selected === true);
/** 칸 제목 옆의 수. 없으면 null. */
const count = (pane: Pane) => {
  const badge = screen.queryByTestId(`home-pane-count-${pane}`);
  return badge === null ? null : String(within(badge).getByText(/./).props.children);
};
const ready = () => waitFor(() => expect(rowIds().length).toBeGreaterThan(0));

describe('두 칸', () => {
  it('앱을 새로 켜면 「멤버」이고, 제목을 누르면 그 칸이다. 안 보는 칸은 화면 읽기에서 빠진다', async () => {
    await openHome(world());
    await ready();
    expect(selected()).toEqual(['people']);
    expect(rowIds()).toEqual(['dm-jian', 'dm-route', 'dm-doyun', 'dm-group', 'dm-seou']);
    toPane('rooms');
    expect(selected()).toEqual(['rooms']);
    expect(rowIds()).toEqual(['ch-box', 'ch-ship', 'ch-pay']);
    // 두 칸은 함께 서 있다: 넘기는 동안 다음 칸이 비지 않는다.
    expect(screen.getByTestId('home-row-dm-jian', HIDDEN)).toBeTruthy();
  });

  it('옆으로 절반을 넘기면 칸이 바뀌고, 탭이 숨으며 접힌 그릇의 값은 넘긴 것이 아니다', async () => {
    await openHome(world());
    await ready();
    swipeTo(300);
    expect(selected()).toEqual(['people']);
    swipeTo(400);
    expect(selected()).toEqual(['rooms']);
    swipeTo(0, 0);
    expect(selected()).toEqual(['rooms']);
    swipeTo(120);
    expect(selected()).toEqual(['people']);
  });

  it('안 보는 칸 옆에만 그 칸의 안 읽은 대화 수가 선다. 알림을 끈 대화는 나를 부른 글이 있을 때만 센다', async () => {
    const state = world();
    const {client} = await openHome(state);
    await ready();
    // 채널: 겨울-상자 하나(정산은 알림을 껐다). 글의 수(3)가 아니라 대화의 수다.
    expect([count('people'), count('rooms')]).toEqual([null, '1']);
    expect(screen.getByTestId('home-pane-title-rooms').props.accessibilityLabel).toContain('1');
    toPane('rooms');
    // 사람 + 에이전트: 백지안 · 배송 길잡이(여섯이 모인 대화는 알림을 껐다).
    expect([count('people'), count('rooms')]).toEqual(['2', null]);
    state.rooms = state.rooms.map(room => (room.muted ? {...room, calls: 1} : room));
    await act(async () => { await client.refetchQueries({queryKey: ['read-state']}); });
    await waitFor(() => expect(count('people')).toBe('3'));
    toPane('people');
    expect(count('rooms')).toBe('2');
  });

  it('긴 언어나 좁은 화면에서는 두 제목이 같이 작아지고, 옆에 수가 서도 크기가 출렁이지 않는다', async () => {
    await openHome(world());
    await ready();
    const sizes = () => ['멤버', '채널'].flatMap(word => screen.getAllByText(word, HIDDEN).filter(node => flatOf(node).fontWeight === '700').map(node => flatOf(node).fontSize as number));
    expect(new Set(sizes())).toEqual(new Set([26]));
    const head = screen.getByTestId('home-title').parent!.parent!;
    fireEvent(head, 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 190, height: 48}}});
    for (const word of ['멤버', '채널']) {
      const ruler = screen.getAllByText(word, HIDDEN).find(node => node.props.onLayout !== undefined)!;
      fireEvent(ruler, 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 100, height: 32}}});
    }
    const small = sizes().filter(size => size !== 26);
    expect(new Set(small).size).toBe(1);
    expect(small[0]).toBeLessThan(26);
    toPane('rooms');
    expect(new Set(sizes().filter(size => size !== 26))).toEqual(new Set(small));
  });

  it.each([
    ['보통 글자 · 한 자리 수', 1, 100, 22],
    ['보통 글자 · 99+', 1, 100, 37],
    ['가장 큰 글자', 3, 160, 52],
  ])('제목 둘과 옆의 수가 머리 안에 다 들어간다: %s', async (_what, fontScale, word, beside) => {
    const sizes = {window: Dimensions.get('window'), screen: Dimensions.get('screen')};
    act(() => Dimensions.set({window: {...sizes.window, fontScale}, screen: {...sizes.screen, fontScale}}));
    await openHome(world());
    await ready();
    const room = 170;
    const lay = (node: ReturnType<typeof screen.getByTestId>, width: number) => fireEvent(node, 'layout', {nativeEvent: {layout: {x: 0, y: 0, width, height: 32}}});
    lay(screen.getByTestId('home-title').parent!.parent!, room);
    for (const label of ['멤버', '채널']) lay(screen.getAllByText(label, HIDDEN).find(node => node.props.onLayout !== undefined)!, word);
    // 넓은 수는 한 칸에만 있다. 어느 칸을 보고 있든 그 자리를 비워 둔다.
    lay(screen.getByTestId('home-pane-count-room-people', HIDDEN), beside);
    lay(screen.getByTestId('home-pane-count-room-rooms', HIDDEN), 22);
    const shown = () => {
      const [size] = screen.getAllByText('멤버', HIDDEN).map(node => flatOf(node).fontSize as number).filter(each => each !== 26);
      return size;
    };
    // 잰 폭은 26 의 폭이다. 줄인 크기에서는 같은 비율로 좁아진다.
    const taken = (word * 2 * shown()) / 26 + space.lg + 5 + beside;
    expect(taken).toBeLessThanOrEqual(room);
    const before = shown();
    toPane('rooms');
    expect(shown()).toBe(before);
    act(() => Dimensions.set(sizes));
  });

  // 되돌리면 빨개지는 줄: `AppShell.tsx`의 `shell-tab-body`에서 글자 배율 열쇠를 빼면, 켜 둔 채 글자 크기를 키웠을 때 처음 잰 폭이 남아 실패한다.
  it('켜 둔 채 글자 크기를 바꾸면 처음 잰 폭을 비우고 새 배율의 폭으로 두 제목을 다시 맞춘다 (#8126)', async () => {
    const sizes = {window: Dimensions.get('window'), screen: Dimensions.get('screen')};
    act(() => Dimensions.set({window: {...sizes.window, fontScale: 1}, screen: {...sizes.screen, fontScale: 1}}));
    try {
      await openHome(world());
      await ready();
      const room = 170;
      const lay = (node: ReturnType<typeof screen.getByTestId>, width: number) =>
        fireEvent(node, 'layout', {nativeEvent: {layout: {x: 0, y: 0, width, height: 32}}});
      const rulerOf = (label: string) =>
        screen.getAllByText(label, HIDDEN).find(node => node.props.onLayout !== undefined)!;
      lay(screen.getByTestId('home-title').parent!.parent!, room);
      for (const label of ['멤버', '채널']) lay(rulerOf(label), 60);
      lay(screen.getByTestId('home-pane-count-room-people', HIDDEN), 22);
      lay(screen.getByTestId('home-pane-count-room-rooms', HIDDEN), 22);
      const rulerBefore = rulerOf('멤버');
      const titleBefore = screen.getByTestId('home-title');

      // 켜 둔 채 글자 배율을 크게 바꾼다.
      act(() => Dimensions.set({window: {...sizes.window, fontScale: 3}, screen: {...sizes.screen, fontScale: 3}}));
      expect(screen.getByTestId('home-title')).not.toBe(titleBefore);
      expect(rulerOf('멤버')).not.toBe(rulerBefore);

      // 새 배율로 잰 폭이 들어오면 두 제목이 머리 안에 다 들도록 같이 줄어든다.
      lay(screen.getByTestId('home-title').parent!.parent!, room);
      for (const label of ['멤버', '채널']) lay(rulerOf(label), 160);
      lay(screen.getByTestId('home-pane-count-room-people', HIDDEN), 52);
      const [shrunk] = screen
        .getAllByText('멤버', HIDDEN)
        .map(node => flatOf(node).fontSize as number)
        .filter(each => each !== 26);
      expect(shrunk).toBeLessThan(26);
      expect((160 * 2 * shrunk) / 26 + space.lg + 5 + 52).toBeLessThanOrEqual(room);
    } finally {
      act(() => Dimensions.set(sizes));
    }
  });
});

describe('홈을 다시 누르면', () => {
  it('맨 위로, 맨 위에서 또 누르면 「멤버」 칸으로 간다. 굴린 자리는 칸마다 따로다', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    await openHome(world());
    await ready();
    scrollTo('people', 500);
    toPane('rooms');
    // 채널 칸은 맨 위다. 멤버 칸이 내려가 있는 것과 상관없다.
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(scroll).not.toHaveBeenCalled();
    expect(selected()).toEqual(['people']);
    // 멤버 칸은 내려가 있던 그대로라, 이번에는 맨 위로 간다.
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenLastCalledWith({offset: 0, animated: true});
    toPane('rooms');
    scrollTo('rooms', 300);
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(scroll).toHaveBeenCalledTimes(2);
    expect(selected()).toEqual(['rooms']);
  });

  it('끌어내린 채 굳어 있어도 맨 위로 간다. 「멤버」 칸으로 옮기지 않는다', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    await openHome(world());
    await ready();
    toPane('rooms');
    scrollTo('rooms', -14);
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(scroll).toHaveBeenLastCalledWith({offset: 0, animated: true});
    expect(selected()).toEqual(['rooms']);
  });

  it('다른 탭에서 돌아온 것은 다시 누른 것이 아니다: 보던 칸 그대로다', async () => {
    await openHome(world());
    await ready();
    toPane('rooms');
    fireEvent.press(screen.getByTestId('tab-inbox'));
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(selected()).toEqual(['rooms']);
  });
});

describe('메뉴가 서며 굳은 자리', () => {
  // 메뉴가 서면 두 스크롤이 잠긴다. 마침 끌던 중이면 iOS 는 되튀지 않고 그 자리에 굳는다.
  it('끌어내리던 중이었으면, 메뉴가 걷힐 때 맨 위에 맞춘다. 서 있는 동안에는 줄이 움직이지 않는다', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    await openHome(world());
    await ready();
    scrollTo('people', -14);
    hold('dm-jian');
    await screen.findByTestId('channel-action-sheet');
    await settle(300);
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('channel-sheet-backdrop', HIDDEN));
    await settle(600);
    expect(scroll.mock.calls).toEqual([[{offset: 0, animated: false}]]);
  });

  it('옆으로 넘기기 시작한 중이었으면, 메뉴가 걷힐 때 보던 칸에 맞춘다', async () => {
    await openHome(world());
    await ready();
    swipeTo(200);
    const pager = screen.UNSAFE_root.findAll((node: {props: {testID?: string}; instance: unknown}) =>
      node.props.testID === 'home-list' && typeof (node.instance as ScrollView | null)?.scrollTo === 'function')[0]!.instance as ScrollView;
    const slide = jest.spyOn(pager, 'scrollTo').mockImplementation(() => undefined);
    slide.mockClear();
    hold('dm-jian');
    await screen.findByTestId('channel-action-sheet');
    await settle(300);
    expect(slide).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('channel-sheet-backdrop', HIDDEN));
    await settle(600);
    expect(slide.mock.calls).toEqual([[{x: 0, y: 0, animated: false}]]);
    expect(selected()).toEqual(['people']);
  });

  it('굴려 둔 자리에서는 그대로다', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    await openHome(world());
    await ready();
    scrollTo('people', 120);
    hold('dm-jian');
    await screen.findByTestId('channel-action-sheet');
    fireEvent.press(screen.getByTestId('channel-sheet-backdrop', HIDDEN));
    await settle(600);
    expect(scroll).not.toHaveBeenCalled();
  });
});

describe('맨 아래의 흐림', () => {
  it('두 칸 위에 72 로 깔리고 손길은 지나간다. 투명에서 바탕의 아래색 72% 까지다', async () => {
    await openHome(world());
    const fade = screen.getByTestId('home-fade', HIDDEN);
    expect(fade.props.pointerEvents).toBe('none');
    expect(flatOf(fade)).toMatchObject({
      position: 'absolute', left: 0, right: 0, bottom: 0, height: 72,
      experimental_backgroundImage: `linear-gradient(180deg, ${lightPalette.canvasBottom}00 0%, ${lightPalette.canvasBottom}B8 100%)`,
    });
    // 칸 위에 그린다: 같은 그릇에서 두 칸 뒤에 온다.
    const order = screen.getByTestId('home-latest').findAll((node: {type: unknown; props: {testID?: string}}) => typeof node.type === 'string' && (node.props.testID === 'home-list' || node.props.testID === 'home-fade'));
    expect(order.map((node: {props: {testID?: string}}) => node.props.testID)).toEqual(['home-list', 'home-fade']);
  });
});

describe('대화에서 돌아오면', () => {
  it('다녀온 줄만 잠깐 비친다. 다른 탭에서 돌아온 것은 비치지 않는다', async () => {
    await openHome(world());
    await ready();
    fireEvent.press(screen.getByTestId('tab-inbox'));
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(lit()).toEqual([]);
    fireEvent.press(screen.getByTestId('home-row-dm-doyun'));
    await screen.findByTestId('timeline-list');
    expect(lit()).toEqual([]);
    fireEvent.press(screen.getByTestId('header-back'));
    await settle(600);
    expect(lit()).toEqual(['dm-doyun']);
  });
});

describe('찾기', () => {
  it('머리의 찾기 단추가 검색을 열고, 그동안 하단 줄은 「홈」이며, 홈을 누르면 보던 칸으로 돌아온다', async () => {
    await openHome(world());
    await ready();
    toPane('rooms');
    expect(screen.queryByTestId('tab-search', HIDDEN)).toBeNull();
    fireEvent.press(screen.getByTestId('home-search'));
    await waitFor(() => expect(screen.getByTestId('search-input')).toBeTruthy());
    expect(screen.getByTestId('tab-home').props.accessibilityState).toEqual({selected: true});
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(screen.queryByTestId('search-input')).toBeNull();
    // 돌아오기만 한다: 맨 위로 가거나 「멤버」 칸으로 옮기지 않는다.
    expect(selected()).toEqual(['rooms']);
  });

  it('결과에서 연 대화의 뒤로는 검색이다', async () => {
    await openHome(world());
    await ready();
    fireEvent.press(screen.getByTestId('home-search'));
    fireEvent.changeText(await screen.findByTestId('search-input'), '배송');
    fireEvent.press(await screen.findByTestId('search-channel-ch-ship'));
    await waitFor(() => expect(screen.getByTestId('timeline-list')).toBeTruthy());
    fireEvent.press(screen.getByTestId('header-back'));
    await settle(600);
    expect(screen.getByTestId('search-input').props.value).toBe('배송');
    expect(screen.queryByTestId('home-title')).toBeNull();
  });
});

describe('넘기는 그릇', () => {
  const event = (x: number, width = 750) => ({nativeEvent: {contentOffset: {x, y: 0}, layoutMeasurement: {width, height: 900}}}) as never;
  const at = (panes: {x: unknown}) => JSON.parse(JSON.stringify(panes.x)) as number;
  async function stand(reduced = false) {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(reduced);
    const slide = jest.fn();
    const shown = renderHook(({active}: {active: boolean}) => {
      const panes = useHomePanes(active);
      panes.pagerRef.current = {scrollTo: slide} as unknown as ScrollView;
      return panes;
    }, {initialProps: {active: true}});
    await settle();
    slide.mockClear();
    /** 스크롤 사건을 네이티브처럼 듣는 이에게 준다. */
    const pass = (x: number, width?: number) => act(() => {
      (shown.result.current.pager.onScroll as unknown as {_callListeners: (e: never) => void})._callListeners(event(x, width));
    });
    return {...shown, slide, pass, pane: () => shown.result.current.pane};
  }

  it('제목을 눌러 가는 동안 지나가는 자리가 칸을 되돌리지 않고, 닿은 뒤에는 손가락을 따른다', async () => {
    const {result, slide, pass, pane} = await stand();
    act(() => result.current.go('rooms'));
    expect(slide).toHaveBeenLastCalledWith({x: 750, y: 0, animated: true});
    pass(40);
    pass(300);
    expect(pane()).toBe('rooms');
    pass(750);
    pass(300);
    expect(pane()).toBe('people');
  });

  it('가는 중에 손가락이 잡으면 그때부터 손가락의 것이다', async () => {
    const {result, pass, pane} = await stand();
    act(() => result.current.go('rooms'));
    act(() => result.current.pager.onScrollBeginDrag());
    pass(100);
    expect(pane()).toBe('people');
  });

  it('동작 줄이기면 미끄러지지 않고 바로 바뀐다. 제목의 색도 그 자리에서 바뀐다', async () => {
    const {result, slide, pane} = await stand(true);
    act(() => result.current.go('rooms'));
    expect(slide).toHaveBeenLastCalledWith({x: 750, y: 0, animated: false});
    expect([pane(), at(result.current)]).toEqual(['rooms', 750]);
  });

  it('숨었다가 돌아오면 보던 칸의 자리에 움직임 없이 다시 맞춘다', async () => {
    const {result, rerender, slide, pass, pane} = await stand();
    act(() => result.current.go('rooms'));
    pass(750);
    rerender({active: false});
    pass(0);
    expect(pane()).toBe('rooms');
    slide.mockClear();
    rerender({active: true});
    expect(slide).toHaveBeenLastCalledWith({x: 750, y: 0, animated: false});
  });
});
