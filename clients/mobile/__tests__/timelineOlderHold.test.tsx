import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import React, {useLayoutEffect} from 'react';
import {FlatList, VirtualizedList} from 'react-native';

import {Timeline} from '../src/features/conversation/Timeline';
import type {TimelineGeometry} from '../src/features/conversation/Timeline';
import {installAppClock} from './fixtures/fakeClock';

// =============================================================================
// 위로 올려 지난 글을 받을 때 보던 글이 가만히 있는가 (#5641).
//
// 시뮬레이터(아이폰 17 · iOS 27.2)로 잰 것: 같은 날의 옛 쪽이 붙으면 맨 위에서는 글이 한 쪽(4,000 ~ 6,100pt) 아래로 밀리고 다음 쪽을 또 불렀고,
// 조금 내려온 자리에서는 목록이 맨 아래로 날아갔다. 까닭은 `neutralAnchor.tsx` 머리말(「옛 쪽이 앞에 붙을 때」)과 `Timeline.tsx` 의 `KEEP_FROM_ROW` ·
// `useOlderPageAlone` 에 있다. 하나라도 되살아나면 다시 밀린다.
//
// 제스트에는 레이아웃도 네이티브의 자리 보정도 없다. 그래서 여기서는 **목록이 무엇을 그려 두었는가**와 **네이티브에 어느 줄을 붙들라고 말하는가**를
// 본다. 몇 pt 움직였는지는 `measure/older-hold.mjs` 가 시뮬레이터에서 잰다.
// =============================================================================

const SELF = '11111111-5641-4111-8111-111111111111';
const PEER = 'bbbbbbbb-5641-4111-8111-bbbbbbbbbbbb';
const CHANNEL = 'cccccccc-5641-4111-8111-cccccccccccc';
const BASE_MS = new Date(2026, 0, 5, 9, 0, 0).getTime();
const WINDOW = 800;

function member(id: string, name: string): RosterMember {
  return {
    id, workspaceId: 'ws', kind: 'human', status: 'active', displayName: name, handle: name, channelCount: 1,
    channelIds: [CHANNEL], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
  } as RosterMember;
}
const DIRECTORY = makeDirectory([member(SELF, 'jihu'), member(PEER, 'minsu')]);

/** 모두 같은 날이다: 맨 앞은 늘 같은 날짜 줄이라 「앞에 붙었다」를 날짜 줄로는 알 수 없다. */
function message(seq: number): Message {
  return {
    id: `msg-${seq}`, channelId: CHANNEL, seq, hlcTs: seq, hlcCount: 0, authorMemberId: seq % 2 === 0 ? PEER : SELF,
    type: 'text', body: `글 #${seq}#`, state: 'sent', createdAtMs: BASE_MS + seq * 60_000,
  };
}
const range = (from: number, to: number) => Array.from({length: to - from + 1}, (_, i) => from + i);
const HELD = range(51, 100).map(message);
const WITH_OLDER = [...range(1, 50).map(message), ...HELD];

interface Props {
  messages?: Message[];
  loadingOlder?: boolean;
  reachedStart?: boolean;
  selfSendToken?: number;
  channelId?: string;
}

const listRef = {current: null} as React.MutableRefObject<FlatList<never> | null>;
const metricsRef = {current: null} as React.MutableRefObject<TimelineGeometry | null>;
const onStartReached = jest.fn();
/** 커밋마다 그려져 있던 글. 새 값을 준 커밋에서 한 번 적는다(목록이 스스로 잇는 커밋은 적지 않는다). */
const commits: number[][] = [];
function Commits({first}: {first: boolean}): null {
  useLayoutEffect(() => {
    if (!first) commits.push(drawn());
  });
  return null;
}

function mount(initial: Props = {}) {
  const element = (props: Props, first = false) => (
    <>
      <Timeline
        messages={props.messages ?? HELD}
        directory={DIRECTORY}
        status="ready"
        channelId={props.channelId ?? CHANNEL}
        myMemberId={SELF}
        nowMs={BASE_MS}
        loadingOlder={props.loadingOlder ?? false}
        reachedStart={props.reachedStart ?? false}
        selfSendToken={props.selfSendToken ?? 0}
        onStartReached={onStartReached}
        listRef={listRef as never}
        metricsRef={metricsRef}
      />
      <Commits first={first} />
    </>
  );
  const view = render(element(initial, true));
  return {
    update: (next: Props) => act(() => view.rerender(element(next))),
    /** 목록의 밀린 창 계산(50ms)과 새 prop 이 한 렌더에 온다. */
    updateWithQueuedWindow: (next: Props) =>
      act(() => {
        jest.advanceTimersByTime(60);
        view.rerender(element(next));
      }),
  };
}

type Host = {type: unknown; props: Record<string, unknown>; children: unknown[]; parent: Host | null};
const list = () => screen.getByTestId('timeline-list') as unknown as Host;
const call = (name: string, ...args: unknown[]) => act(() => (list().props[name] as (...given: unknown[]) => void)(...args));

function reportScroll(y: number, length: number) {
  call('onScroll', {
    nativeEvent: {contentOffset: {x: 0, y}, contentSize: {height: length, width: 390}, layoutMeasurement: {height: WINDOW, width: 390}, zoomScale: 1},
    timeStamp: Date.now(),
  });
}

/** 내용 컨테이너의 직접 자식(호스트 뷰)을 차례로. 네이티브가 줄을 세는 차례다. */
function cells(): Host[] {
  const anchor = screen.getByTestId('timeline-anchor', {includeHiddenElements: true}) as unknown as Host;
  let container = anchor.parent;
  while (container !== null && typeof container.type !== 'string') container = container.parent;
  const out: Host[] = [];
  const walk = (node: Host) => {
    for (const child of node.children as (Host | string)[]) {
      if (typeof child === 'string') continue;
      if (typeof child.type === 'string') out.push(child);
      else walk(child);
    }
  };
  walk(container!);
  return out;
}
/** 그 칸의 글 번호. 글이 아니면 이름(`anchor`) 또는 `null`. */
function nameOf(cell: Host): number | 'anchor' | null {
  if (cell.props.testID === 'timeline-anchor') return 'anchor';
  const text = (node: Host | string): string => (typeof node === 'string' ? node : (node.children as (Host | string)[]).map(text).join(''));
  const found = /#(\d+)#/.exec(text(cell));
  return found === null ? null : Number(found[1]);
}
const drawn = () => cells().map(nameOf).filter((name): name is number => typeof name === 'number');
/** 네이티브가 붙들 줄을 찾기 시작하는 자리의 다음 글. 보초는 늘 그 자리의 첫 칸이다. */
function heldFrom(): number | null {
  const keep = list().props.maintainVisibleContentPosition as {minIndexForVisible: number} | undefined;
  if (keep === undefined) return null;
  const names = cells().map(nameOf);
  expect(names[keep.minIndexForVisible]).toBe('anchor');
  return names.slice(keep.minIndexForVisible).find((name): name is number => typeof name === 'number') ?? null;
}

beforeEach(() => {
  installAppClock();
  Object.defineProperty(metricsRef, 'current', {configurable: true, writable: true, value: null});
  onStartReached.mockClear();
  commits.length = 0;
  jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
  jest.spyOn(FlatList.prototype, 'scrollToEnd').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const LENGTH = 5_000;
const LONGER = 10_000;

describe('옛 쪽이 앞에 붙어도 보던 글이 그대로다 (#5641)', () => {
  it('같은 날의 쪽이 붙어도 그려 두던 글은 그려진 채다', () => {
    const view = mount();
    const before = drawn();
    expect(before).toEqual(range(51, 59));

    view.update({loadingOlder: true});
    view.update({messages: WITH_OLDER});

    expect(drawn()).toEqual(expect.arrayContaining(before));
    // 깨뜨리면: `KEEP_FROM_ROW` 를 0(날짜 줄)으로 되돌리면 1 ~ 9번만 그려져 빨갛다.
  });

  it('부르는 동안과 붙은 뒤에는 첫 글의 다음 줄부터 붙들고, 쉬는 동안에는 지금까지처럼 맨 앞부터 붙든다', () => {
    const view = mount();
    expect(heldFrom()).toBe(51);
    // 붙으면 51번은 이름 줄을 잃어 위 끝이 내려온다. 그래서 그 아래 끝(= 52번의 위 끝)을 붙든다.
    view.update({loadingOlder: true});
    expect(heldFrom()).toBe(52);
    view.update({messages: WITH_OLDER});
    expect(heldFrom()).toBe(52);
  });

  it('부른 쪽이 오지 않으면 도로 맨 앞부터 붙든다', () => {
    const view = mount();
    view.update({loadingOlder: true});
    view.update({});
    expect(heldFrom()).toBe(51);
  });

  it('붙은 뒤 반 화면 넘게 옮기면 붙들던 줄을 놓고, 그 보고도 잃지 않는다', () => {
    const view = mount();
    reportScroll(0, LENGTH);
    view.update({loadingOlder: true});
    view.update({messages: WITH_OLDER});
    reportScroll(LENGTH, LONGER);
    // 네이티브가 밀어 준 자리(내용이 자란 만큼)는 사람이 옮긴 것이 아니다.
    expect(heldFrom()).toBe(52);
    reportScroll(LENGTH - WINDOW / 2, LONGER);
    expect(heldFrom()).toBe(52);
    // 놓은 것이 먼저 화면에 닿고, 목록은 그다음에 듣는다. 한 커밋에 들면 네이티브가 놓기 전의 줄을 붙든 채 그 줄이 내려가 −9,900pt 밀렸다.
    const heard: (number | null)[] = [];
    let geometry = metricsRef.current;
    Object.defineProperty(metricsRef, 'current', {configurable: true, get: () => geometry, set: (next: TimelineGeometry) => {
      heard.push(heldFrom());
      geometry = next;
    }});
    reportScroll(LENGTH - WINDOW / 2 - 10, LONGER);
    expect(heard).toEqual([1]);
    expect(heldFrom()).toBe(1);
    expect(metricsRef.current?.offsetY).toBe(LENGTH - WINDOW / 2 - 10);
  });

  it('붙기 전의 스크롤 보고가 뒤늦게 오면 버린다', () => {
    const view = mount();
    reportScroll(120, LENGTH);
    view.update({loadingOlder: true});
    view.update({messages: WITH_OLDER});
    // 붙이는 동안 밀려 있던 보고다: 길이가 옛 것이다. 이걸 들으면 목록이 맨 위의 창을 다시 그리고 다음 쪽을 또 부른다.
    reportScroll(20, LENGTH);
    expect(metricsRef.current?.offsetY).toBe(120);
    expect(drawn()).toEqual(expect.arrayContaining(range(51, 59)));
    reportScroll(LENGTH, LONGER);
    expect(metricsRef.current?.offsetY).toBe(LENGTH);
    // 길이가 도로 붙기 전과 같아져도(다시 짧아진 방) 귀를 닫은 채로 있지 않는다.
    act(() => jest.advanceTimersByTime(600));
    reportScroll(30, LENGTH);
    expect(metricsRef.current?.offsetY).toBe(30);
  });

  it('빈 마지막 쪽(「앞에 더 없음」만 켜짐)은 붙은 것이 아니다: 스크롤 보고를 버리지 않는다', () => {
    const view = mount();
    reportScroll(120, LENGTH);
    view.update({loadingOlder: true});
    view.update({reachedStart: true});
    reportScroll(20, LENGTH);
    expect(metricsRef.current?.offsetY).toBe(20);
    expect(heldFrom()).toBe(51);
  });

  it('밀린 창 계산이 있는 채로 옛 쪽이 와도 그려 두던 글은 그려진 채다', () => {
    const view = mount();
    reportScroll(100, LENGTH);
    view.update({loadingOlder: true});
    reportScroll(80, LENGTH);
    view.updateWithQueuedWindow({messages: WITH_OLDER});
    expect(drawn()).toEqual(expect.arrayContaining(range(51, 59)));
    // 깨뜨리면: `useOlderPageAlone` 을 지나지 않게 하면 목록 부품이 옮기는 일을 건너뛰어 빨갛다.
  });

  it('방을 옮긴 것은 기다리지 않는다: 새 방의 글이 첫 커밋부터 선다', () => {
    const view = mount();
    const other = 'dddddddd-5641-4111-8111-dddddddddddd';
    view.update({channelId: other, messages: range(11, 40).map(seq => ({...message(seq), channelId: other}))});
    expect(commits).toEqual([range(11, 19)]);
    // 깨뜨리면: `useOlderPageAlone` 이 방을 견주지 않으면 새 방의 첫 커밋에 앞 방의 글이 서서 빨갛다.
  });

  it('빈칸 위에 떠 있어 급한 계산이 꼬리를 물 때도 옛 쪽은 계산이 다 빈 뒤에 붙는다', () => {
    const view = mount();
    call('onLayout', {nativeEvent: {layout: {x: 0, y: 0, width: 390, height: WINDOW}}});
    call('onContentSizeChange', 390, LENGTH);
    act(() => {
      cells().forEach((cell, i) => (cell.props.onLayout as ((event: unknown) => void) | undefined)?.({nativeEvent: {layout: {x: 0, y: i * 80, width: 390, height: 80}}}));
    });
    view.update({loadingOlder: true});
    reportScroll(100, LENGTH);
    // 화면이 그려 둔 줄 밖(빈칸)에 있으면 부품은 커밋마다 창을 곧바로 한 번 더 셈한다.
    jest.spyOn(VirtualizedList.prototype as unknown as {_shouldRenderWithPriority: () => boolean}, '_shouldRenderWithPriority').mockReturnValue(true);
    const before = drawn();
    view.updateWithQueuedWindow({messages: WITH_OLDER});
    expect(before).toEqual(expect.arrayContaining(range(51, 59)));
    expect(drawn()).toEqual(expect.arrayContaining(before));
    // 깨뜨리면: `QUEUE_PASSES` 를 1 로 줄이면 빨갛다.
  });

  describe('첫 쪽에 보이는 글이 몇 없는 방', () => {
    /** 내용이 창과 같은 짧은 방에 앉는다. 칸마다 80pt 로 잰다. */
    function rest(length: number) {
      call('onLayout', {nativeEvent: {layout: {x: 0, y: 0, width: 390, height: WINDOW}}});
      call('onContentSizeChange', 390, length);
      act(() => {
        cells().forEach((cell, i) => (cell.props.onLayout as ((event: unknown) => void) | undefined)?.({nativeEvent: {layout: {x: 0, y: i * 80, width: 390, height: 80}}}));
      });
      act(() => jest.advanceTimersByTime(3_000));
    }

    it('붙는 쪽을 모두 그리고 그린 채로 두며, 네이티브의 보고가 오기 전에 다음 쪽을 부르지 않는다', () => {
      const only = [message(51)];
      const view = mount({messages: only});
      rest(WINDOW);
      view.update({messages: only, loadingOlder: true});
      onStartReached.mockClear();
      view.update({messages: [...range(1, 50).map(message), ...only]});
      expect(drawn()).toEqual(range(1, 51));
      // 짧은 대화의 「보정 뒤 0 으로」도 이 동안은 뺀다: 방금 붙은 쪽의 맨 위로 데려간다.
      expect(list().props.maintainVisibleContentPosition).toEqual({minIndexForVisible: cells().map(nameOf).indexOf('anchor')});
      // 길어진 내용의 보고가 오고, 네이티브의 스크롤 보고는 아직이다. 부품은 아직 옛 자리(0)에 있는 줄 안다.
      call('onContentSizeChange', 390, LENGTH);
      act(() => jest.advanceTimersByTime(200));
      expect(onStartReached).not.toHaveBeenCalled();
      expect(drawn()).toEqual(range(1, 51));

      // 다른 방은 다시 열 줄부터 그린다.
      const other = 'dddddddd-5641-4111-8111-dddddddddddd';
      view.update({channelId: other, messages: range(61, 100).map(seq => ({...message(seq), channelId: other}))});
      expect(drawn()).toEqual(range(61, 69));
      // 깨뜨리면: `drawWhole` 을 거두면 첫 단정이, 붙는 렌더에서만 켜면 넷째가, `keepFrom` 을 늘 3 으로 두면 셋째가, 방을 옮길 때 안 끄면 마지막이 빨갛다.
      // 붙는 렌더에서만 그렸을 때 시뮬레이터에서는, 첫 쪽보다 새 글이 먼저 온 방의 목록이 끝이 아니라 3,262pt 위에 섰다.
    });

    it('글이 둘뿐인 방에 새 글이 와도 목록이 오지 않을 보고를 기다리지 않는다', () => {
      const view = mount({messages: range(51, 52).map(message)});
      rest(WINDOW);
      onStartReached.mockClear();
      view.update({messages: range(51, 54).map(message)});
      call('onContentSizeChange', 390, WINDOW + 50);
      // 기다리는 동안에는 새 줄도 다음 쪽도 셈하지 않는다.
      expect(onStartReached).toHaveBeenCalledTimes(1);
      // 깨뜨리면: `keepFrom` 을 렌더마다 다시 정하면 줄이 넷을 넘는 순간 번호가 바뀌어 빨갛다.
    });

    it('붙어도 화면을 못 채우면 바로 놓고, 목록에 지금 자리를 알린다', () => {
      const few = range(7, 12).map(message);
      const full = [...range(1, 6).map(message), ...few];
      const view = mount({messages: few});
      rest(WINDOW);
      view.update({messages: few, loadingOlder: true});
      // 붙은 커밋 바로 뒤에 재면 내용의 높이가 그대로다. 네이티브는 옮길 것이 없어 아무 보고도 보내지 않는다.
      (list().props.innerViewRef as {current: unknown}).current = {measure: (tell: (...frame: number[]) => void) => tell(0, 0, 390, WINDOW)};
      view.update({messages: full});
      expect(heldFrom()).toBe(1);
      expect(list().props.maintainVisibleContentPosition).toEqual({minIndexForVisible: 1, autoscrollToTopThreshold: 100_000});
      // 기다리는 채로 두면 목록은 창도 다음 쪽도 셈하지 않는다.
      act(() => jest.advanceTimersByTime(200));
      onStartReached.mockClear();
      call('onContentSizeChange', 390, WINDOW + 50);
      expect(onStartReached).toHaveBeenCalledTimes(1);
      // 깨뜨리면: 놓지 않으면 앞의 둘이, 알리지 않으면 마지막이 빨갛다. 놓지 않은 채로 시뮬레이터에서는 새 글이 85pt 아래(입력창 뒤)에 섰다.
    });

    it('붙어서 길어졌던 방이 다시 화면을 못 채우게 되면 놓는다', () => {
      const few = range(51, 55).map(message);
      const view = mount({messages: few});
      rest(WINDOW);
      view.update({messages: few, loadingOlder: true});
      const grown = [...range(41, 50).map(message), ...few];
      view.update({messages: grown});
      // 길어졌다는 보고가 오기 전에 다시 그려진다. 여기서 놓으면 「보정 뒤 0 으로」가 방금 붙은 쪽의 맨 위로 데려간다.
      view.update({messages: grown, reachedStart: true});
      expect(heldFrom()).toBe(52);
      call('onContentSizeChange', 390, WINDOW + 200);
      expect(heldFrom()).toBe(52);
      call('onContentSizeChange', 390, WINDOW);
      expect(heldFrom()).toBe(41);
      expect(list().props.maintainVisibleContentPosition).toEqual({minIndexForVisible: 1, autoscrollToTopThreshold: 100_000});
      // 깨뜨리면: 짧아진 렌더에서 놓지 않으면 마지막 둘이 빨갛다. 붙든 동안에는 「보정 뒤 0 으로」가 없어, 그 뒤의 새 글이 입력창 뒤에 선다.
    });

    it.each([
      ['글 몇이 두 화면을 넘게 긴 방', LENGTH, 50],
      ['여러 쪽이 한꺼번에 붙을 때(글을 가리켜 열기)', WINDOW, 200],
    ])('%s: 나눠 그린다', (_name, length, older) => {
      const few = range(older + 1, older + 5).map(message);
      const view = mount({messages: few});
      rest(length);
      view.update({messages: few, loadingOlder: true});
      view.update({messages: [...range(1, older).map(message), ...few]});
      expect(drawn()).not.toContain(older / 2);
      expect(drawn()).toEqual(expect.arrayContaining(range(older + 1, older + 5)));
    });
  });

  it('먼 전송이 가는 동안 네이티브의 보정은 떼지만, 목록 부품에게는 떼지 않는다', () => {
    const view = mount();
    call('onLayout', {nativeEvent: {layout: {x: 0, y: 0, width: 390, height: WINDOW}}});
    call('onContentSizeChange', 390, LENGTH);
    act(() => jest.advanceTimersByTime(3_000));
    reportScroll(100, LENGTH);
    view.update({selfSendToken: 1});
    expect(list().props.maintainVisibleContentPosition).toBeUndefined();
    // 부품에게서도 떼면 그사이 줄 수가 바뀔 때 기준을 맨 앞 줄로 고쳐 적고, 다음 새 글에서 창을 셋만큼 잘못 옮긴다.
    expect((listRef.current?.props as {maintainVisibleContentPosition?: object}).maintainVisibleContentPosition).toEqual({minIndexForVisible: 3});
  });
});
