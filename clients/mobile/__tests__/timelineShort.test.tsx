import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';
import {FlatList, StyleSheet} from 'react-native';

import {Timeline} from '../src/features/conversation/Timeline';
import {installAppClock} from './fixtures/fakeClock';

// =============================================================================
// 글이 창을 못 채우는 대화(짧은 대화)에서 새 글이 입력창 뒤로 숨고, 에이전트를 부르면 화면이 통째로 비던 것 (#8126, v0.1.51).
//
// 시뮬레이터(iOS 27.2)와 진짜 서버로 잰 사슬:
//   1. 짧은 대화는 아래로 몰려 앉는다. 새 줄이 서면 앞 줄들이 위로 옮겨 가고, iOS 의 자리 보정이 그만큼을 `contentOffset` 에서 뺀다
//      (−55 · −61). 내용의 길이는 창과 같아 `onContentSizeChange` 가 오지 않으니 아무도 되돌리지 않았다. 1:1 에 상대가 다섯 번 쓰면
//      55 · 96 · 137 · 178 · 219pt 로 쌓였고 120pt 를 넘는 순간 「최신으로」가 섰다.
//   2. 그 음수 자리를 당김이 「손으로 당겼다」로 읽어 로더 머리를 스크롤뷰의 자식으로 끼웠다 뺐다.
//   3. 머리가 빠지면 iOS 는 내용 컨테이너를 잃는다. 자리 보정이 옛 기록으로 같은 값을 커밋마다 더해 목록이 끝없이 달아났다
//      (1분 만에 −1,609만 pt, CPU 190%).
//
// 제스트에는 네이티브의 자리 보정이 없다. 그래서 여기서는 **네이티브에 건네는 것**(보정의 판 · 스크롤뷰의 직접 자식)과 **네이티브가
// 보고한 것을 읽는 법**(짧은 대화의 거리 · 손 없는 넘침)을 잰다. 움직임 자체는 `measure/steady.tsx` 의 `ENTER+SHORT…` 장면과
// `maestro/8126-short-ask.yaml` 이 기기에서 잰다.
// =============================================================================

// 스크롤뷰의 자식 모양은 RN 자신의 코드가 정해야 한다(`timelinePullStable.test.tsx` 와 같은 까닭).
jest.mock('react-native/Libraries/Components/ScrollView/ScrollView', () =>
  jest.requireActual('react-native/Libraries/Components/ScrollView/ScrollView'),
);

const SELF = '11111111-8126-4111-8111-111111111111';
const PEER = 'bbbbbbbb-8126-4111-8111-bbbbbbbbbbbb';
const CHANNEL = 'cccccccc-8126-4111-8111-cccccccccccc';
const BASE_MS = 1_700_000_000_000;
const WINDOW = {height: 690, width: 390};

function member(id: string, name: string): RosterMember {
  return {
    id, workspaceId: 'ws', kind: 'human', status: 'active', displayName: name, handle: name, channelCount: 1,
    channelIds: [CHANNEL], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
  } as RosterMember;
}
const DIRECTORY = makeDirectory([member(SELF, 'jihu'), member(PEER, 'minsu')]);

function message(seq: number): Message {
  return {
    id: `msg-${seq}`, channelId: CHANNEL, seq, hlcTs: seq, hlcCount: 0, authorMemberId: seq % 2 === 0 ? PEER : SELF,
    type: 'text', body: `${seq}번째 글`, state: 'sent', createdAtMs: BASE_MS + seq * 1000,
  };
}
const rows = (count: number) => Array.from({length: count}, (_, i) => message(i + 1));

interface Props {
  messages: Message[];
  realtimeConnected?: boolean;
  reachedStart?: boolean;
  onRefresh?: () => Promise<void>;
}

const refresh = async () => {};

function mount(initial: Props) {
  const element = (props: Props) => (
    <Timeline
      messages={props.messages}
      directory={DIRECTORY}
      status="ready"
      channelId={CHANNEL}
      myMemberId={SELF}
      nowMs={BASE_MS}
      jumpPills
      reachedStart={props.reachedStart ?? true}
      realtimeConnected={props.realtimeConnected ?? true}
      onRefresh={props.onRefresh ?? refresh}
    />
  );
  const view = render(element(initial));
  return {update: (next: Props) => act(() => view.rerender(element(next)))};
}

type Host = {type: unknown; props: Record<string, unknown>; children: unknown[]};
type Handler = (event: unknown) => void;
const list = () => screen.getByTestId('timeline-list') as unknown as Host & {findAll: (test: (node: Host) => boolean) => Host[]};
const handlerOf = (name: string) => list().props[name] as Handler;

/** 네이티브의 보고 셋. 내용의 길이는 내용 컨테이너의 `onLayout` 이 말한다. */
function reportViewport(height = WINDOW.height) {
  act(() => handlerOf('onLayout')({nativeEvent: {layout: {x: 0, y: 0, width: WINDOW.width, height}}}));
}
function reportContent(height: number) {
  const container = list().findAll(
    node => typeof node.type === 'string' && node !== (list() as Host) && typeof node.props.onLayout === 'function',
  )[0];
  act(() => (container.props.onLayout as Handler)({nativeEvent: {layout: {x: 0, y: 0, width: WINDOW.width, height}}}));
}
function reportScroll(y: number, height: number, window = WINDOW.height) {
  act(() =>
    handlerOf('onScroll')({
      nativeEvent: {
        contentOffset: {x: 0, y},
        contentSize: {height, width: WINDOW.width},
        layoutMeasurement: {height: window, width: WINDOW.width},
      },
    }),
  );
}
const touch = {nativeEvent: {touches: [], changedTouches: [], pageX: 0, pageY: 0, timestamp: 0}};
const fingerDown = () => act(() => handlerOf('onScrollBeginDrag')(touch));
const fingerUp = () => act(() => handlerOf('onScrollEndDrag')(touch));

/** 진입이 앉을 때까지. `height` 는 네이티브가 잰 내용의 길이다(짧은 대화에서는 창과 같다). */
async function enter(height: number) {
  reportViewport();
  reportContent(height);
  reportScroll(Math.max(0, height - WINDOW.height), height);
  await act(async () => {
    await jest.advanceTimersByTimeAsync(2_000);
  });
}

/** 네이티브에 건넨 자리 보정. */
const anchor = () =>
  list().props.maintainVisibleContentPosition as {minIndexForVisible: number; autoscrollToTopThreshold?: number} | undefined;
const latestPill = () => screen.queryByTestId('jump-latest');
const loader = () => screen.queryByTestId('pull-refresh-header', {includeHiddenElements: true});

/** 네이티브 스크롤뷰의 직접 자식(호스트 뷰). iOS 는 이 가운데 마지막으로 선 것을 「내용」으로 안다. */
function directChildren(): Host[] {
  const out: Host[] = [];
  const walk = (node: Host) => {
    for (const child of node.children as Host[]) {
      if (typeof child === 'string') continue;
      if (typeof child.type === 'string') out.push(child);
      else walk(child);
    }
  };
  walk(list());
  return out;
}

let toOffset: jest.SpyInstance;
beforeEach(() => {
  installAppClock();
  toOffset = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
  jest.spyOn(FlatList.prototype, 'scrollToEnd').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('짧은 대화는 0에 쉰다 (#8126)', () => {
  it('내용이 창을 못 채우면 보정 뒤 0으로 돌아오게 하고, 길어지면 그 말을 거둔다. 보정 자체는 한 번도 떼지 않는다', async () => {
    const view = mount({messages: rows(2)});
    await enter(WINDOW.height);
    expect(anchor()).toBeDefined();
    // 문턱은 짧은 대화에서 나올 수 있는 어떤 자리보다 커야 한다(줄이 걷히면 자리가 +로도 밀린다).
    expect(anchor()?.autoscrollToTopThreshold).toBeGreaterThan(WINDOW.height * 10);

    // 긴 답이 와서 창을 넘긴다. 여기서 0으로 보내면 읽던 사람이 맨 위로 튄다.
    view.update({messages: rows(3)});
    reportContent(WINDOW.height + 160);
    expect(anchor()).toBeDefined();
    expect(anchor()?.autoscrollToTopThreshold).toBeUndefined();

    // 지운 글로 다시 짧아져도 같은 규칙이다.
    reportContent(WINDOW.height);
    expect(anchor()?.autoscrollToTopThreshold).toBeGreaterThan(0);
    // 깨뜨리면: `KEEP_VISIBLE_POSITION_SHORT` 를 `KEEP_VISIBLE_POSITION` 으로 바꾸면 첫 단정이, `fits` 를 거두지 않으면 둘째가 빨갛다.
  });

  it('새 줄이 밀려 올라오는 동안의 음수 자리는 사람이 떠난 것이 아니다: 「최신으로」가 서지 않고, 이어 온 긴 답도 따라간다', async () => {
    const view = mount({messages: rows(2)});
    await enter(WINDOW.height);
    reportScroll(-219, WINDOW.height); // 다섯 줄어치. 전에는 120pt 를 넘는 순간 따라가기가 꺼졌다.
    expect(latestPill()).toBeNull();

    toOffset.mockClear();
    view.update({messages: rows(3)});
    reportContent(WINDOW.height + 400);
    expect(toOffset).toHaveBeenCalledWith({offset: 400, animated: true});
    // 깨뜨리면: `followsEnd` 에서 `contentFits` 를 빼면 둘 다 빨갛다.
  });

  it('긴 대화에서 위로 올라간 사람은 그대로 떠난 것이다', async () => {
    mount({messages: rows(12)});
    await enter(4_000);
    fingerDown();
    reportScroll(4_000 - WINDOW.height - 219, 4_000);
    fingerUp();
    expect(latestPill()).not.toBeNull();
    expect(anchor()).toBeDefined();
    expect(anchor()?.autoscrollToTopThreshold).toBeUndefined();
  });

  it('입력창이 자라 창이 먼저 줄어도 판이 뒤집히지 않는다', async () => {
    mount({messages: rows(2)});
    await enter(WINDOW.height);
    const before = anchor()?.autoscrollToTopThreshold;
    expect(before).toBeGreaterThan(0);
    reportViewport(WINDOW.height - 44); // 창이 먼저, 내용이 뒤에 온다.
    expect(anchor()?.autoscrollToTopThreshold).toBe(before);
    reportContent(WINDOW.height - 44);
    expect(anchor()?.autoscrollToTopThreshold).toBe(before);
    // 깨뜨리면: `onLayout` 의 보고에서도 `fits` 를 고치면 첫 단정이 빨갛다(입력창이 자라는 프레임마다 목록을 두 번 다시 그린다).
  });
});

describe('당김 로더는 스크롤뷰의 내용을 빼앗지 않는다 (#8126)', () => {
  it('손으로 당겼다 놓아도 스크롤뷰의 직접 자식은 처음 그대로다. 로더는 늘 서 있는 자리 안에서만 서고 걷힌다', async () => {
    mount({messages: rows(2)});
    await enter(WINDOW.height);
    const before = directChildren();
    // 내용 컨테이너가 마지막이다 — iOS 가 처음에 「내용」으로 아는 것.
    expect((before[before.length - 1] as Host).props.onLayout).toEqual(expect.any(Function));

    fingerDown();
    reportScroll(-40, WINDOW.height);
    expect(loader()).not.toBeNull();
    const during = directChildren();
    expect(during).toHaveLength(before.length);
    during.forEach((child, index) => expect(child === before[index]).toBe(true));

    fingerUp();
    reportScroll(0, WINDOW.height);
    expect(loader()).toBeNull();
    const after = directChildren();
    expect(after).toHaveLength(before.length);
    after.forEach((child, index) => expect(child === before[index]).toBe(true));
    // 깨뜨리면: `PullHeaderSlot` 을 걷고 머리를 조각의 자식으로 되돌리면 당기는 동안 직접 자식이 하나 는다.
  });

  it('연결이 흔들려 당김이 꺼졌다 켜져도 자리는 그대로다', async () => {
    const view = mount({messages: rows(12), reachedStart: false, realtimeConnected: true});
    await enter(4_000);
    const slot = () => screen.getByTestId('pull-refresh-slot', {includeHiddenElements: true});
    const first = slot();
    const content = directChildren()[directChildren().length - 1];
    for (const realtimeConnected of [false, true, false]) {
      view.update({messages: rows(12), reachedStart: false, realtimeConnected});
      expect(slot() === first).toBe(true);
      const now = directChildren();
      expect(now[now.length - 1] === content).toBe(true);
    }
    // 깨뜨리면: 꺼진 동안 `refreshControl` 에 다른 요소를 끼우면 자리가 다시 서고 첫 단정이 빨갛다.
  });

  it('손 없이 위로 넘친 것은 당김이 아니다: 새 줄이 밀려 올라오는 동안 로더가 비치지 않는다', async () => {
    mount({messages: rows(2)});
    await enter(WINDOW.height);
    reportScroll(-61, WINDOW.height);
    expect(loader()).toBeNull();
    // 반대쪽: 손으로 당기면 선다. 위의 null 이 「아예 못 서서」가 아니다.
    fingerDown();
    reportScroll(-61, WINDOW.height);
    expect(loader()).not.toBeNull();
    const opacity = () => StyleSheet.flatten(loader()?.props.style as object as {opacity?: number}).opacity;
    expect(opacity()).toBeGreaterThan(0.9);
    // 손을 뗀 뒤 되돌아오는 동안에도 그 당김은 이어진다.
    fingerUp();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
    reportScroll(-4, WINDOW.height);
    expect(loader()).not.toBeNull();
    expect(opacity()).toBeLessThan(0.5); // 되돌아온 만큼 옅어진다. 손이 없다고 끊으면 짙은 채로 끌려 올라간다.
    reportScroll(0, WINDOW.height);
    expect(loader()).toBeNull();
    // 깨뜨리면: `pullScroll` 의 손 검사를 빼면 첫 단정이, 이어진 당김을 끊으면(`pullStartedRef`) 옅어짐 단정이 빨갛다.
  });
});
