import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {onlineManager} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {RefreshControl} from 'react-native';

import {
  PULL_HEADER_HEIGHT,
  PULL_LOADER_SIZE,
  PULL_TRIGGER_BOTTOM,
  PULL_TRIGGER_TOP,
} from '../src/design/pullRefresh';
import {Timeline} from '../src/features/conversation/Timeline';
import {setHapticMode} from '../src/lib/haptics';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {flat, HIDDEN, pass} from './fixtures/waitWorld';

// =============================================================================
// 맨 아래에서 끌어올려 새로고침 (#8097, owner 2026-12-24 「맨아래에서 위로 올릴 때 새로고침」).
//
// 위 당김과 다른 것은 **거리를 누가 재는가**뿐이다: 위는 표준 컨트롤이, 아래는 목록의 스크롤 보고가 잰다(`design/pullFoot`). 요청 · 햅틱 · 상한 · 실패 안내는 위의
// 것 한 벌이다. 틈이 실제로 열리는 모양은 네이티브가 그리므로 시뮬레이터 녹화로 본다.
//
// red proof (이 파일이 지키는 것)
//   - 아래 당김을 `pullEnabled` 로 묶으면 → 「연결됨 + 이전 글 남음」이 붉다
//   - 손가락을 보지 않고 거리만 보면 → 「관성과 새 글」이 붉다
//   - 한 끌기의 걸쇠(`armed`)를 지우면 → 「한 번의 끌기에 한 번」이 붉다
//   - 아래에서 부른 것도 표준 컨트롤에 새로고침 중이라고 말하면 → 「위가 열리지 않는다」가 붉다
//   - 아래가 제 요청을 따로 세우면 → 「요청은 늘 하나」가 붉다
//   - 두 끝의 코메토가 함께 돌면 → 「당긴 쪽의 코메토만」이 붉다
//   - 당기는 코메토가 줄을 서지 않으면(`comettoFloor`) → 「일하는 코메토는 서 있던 장에서」가 붉다
//   - 실패 안내를 목록 위에 끼우거나, 다시 당길 때 비키지 않으면 → 「떠 있는 머리 밑에」가 붉다
// =============================================================================

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const BASE_MS = 1_700_000_000_000;
const person = (id: string, displayName: string) =>
  ({id, displayName, workspaceId: 'ws', kind: 'human', status: 'active', handle: displayName, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0}) as unknown as RosterMember;
const DIRECTORY = makeDirectory([person(SELF, '이도현'), person(OTHER, '박서연')]);
const HISTORY = Array.from({length: 12}, (_, at): Message => ({
  id: `msg-${at + 1}`, channelId: 'ch', seq: at + 1, hlcTs: at + 1, hlcCount: 0, authorMemberId: OTHER, type: 'text', body: `${at + 1}번째 메시지`, state: 'sent', createdAtMs: BASE_MS + at * 1000,
}));

type Props = Partial<React.ComponentProps<typeof Timeline>>;
const conversation = (props: Props) => (
  <Timeline messages={HISTORY} directory={DIRECTORY} status="ready" myMemberId={SELF} nowMs={BASE_MS} channelId="ch" lastReadSeq={12} unreadCount={0} jumpPills {...props} />
);

const VIEW = 800;
const TALL = 4000;
/** 맨 아래를 지나 `over` 만큼 넘친 스크롤 보고. */
const scrolled = (over: number, id = 'timeline-list', tall = TALL) =>
  fireEvent.scroll(screen.getByTestId(id), {
    nativeEvent: {contentOffset: {x: 0, y: tall - VIEW + over}, contentSize: {width: 390, height: tall}, layoutMeasurement: {width: 390, height: VIEW}},
  });
const still = {nativeEvent: {velocity: {x: 0, y: 0}, contentOffset: {x: 0, y: 0}}};
const grab = (id = 'timeline-list') => fireEvent(screen.getByTestId(id), 'scrollBeginDrag', still);
const letGo = (id = 'timeline-list') => fireEvent(screen.getByTestId(id), 'scrollEndDrag', still);
const pullUp = (over = PULL_TRIGGER_BOTTOM + 5) => {
  grab();
  for (const each of [20, 60, over]) scrolled(each);
};
const foot = () => screen.queryByTestId('pull-refresh-foot', HIDDEN);
const topControl = () => screen.UNSAFE_queryAllByType(RefreshControl);
const haptic = jest.requireMock('expo-haptics') as {__calls: string[]};

/** 끝낼 때를 시험이 정하는 새로고침. */
function heldRefresh() {
  let finish: (() => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  const refresh = jest.fn(() => new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  }));
  return {refresh, finish: () => act(async () => finish?.()), fail: () => act(async () => fail?.(new Error('down')))};
}

let release = () => {};
beforeEach(async () => {
  installAppClock();
  release = await pinReduceMotion(false);
  haptic.__calls.length = 0;
  setHapticMode('rich');
});
afterEach(() => {
  cleanup();
  release();
  onlineManager.setOnline(true);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('맨 아래에서 끌어올려 새로고침', () => {
  it('연결됨 + 이전 글 남음: 위 당김은 꺼져 있어도 아래는 된다. 아래 문턱(100)에서 서고 햅틱도 한 번이다', async () => {
    const {refresh} = heldRefresh();
    render(conversation({onRefresh: refresh, realtimeConnected: true, reachedStart: false}));
    expect(topControl()).toHaveLength(0);
    grab();
    scrolled(PULL_TRIGGER_BOTTOM - 1);
    expect(refresh).not.toHaveBeenCalled();
    expect(foot()).not.toBeNull();
    expect(flat(foot()!.props.style).height).toBe(PULL_HEADER_HEIGHT);
    scrolled(PULL_TRIGGER_BOTTOM);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(haptic.__calls).toEqual(['impact:light']);
  });

  it('손이 넘긴 것만 센다: 관성과 새 글이 밀어 올린 것으로는 서지 않는다', () => {
    const {refresh} = heldRefresh();
    render(conversation({onRefresh: refresh, realtimeConnected: true}));
    scrolled(PULL_TRIGGER_BOTTOM + 60);
    expect(foot()).toBeNull();
    grab();
    scrolled(60);
    letGo();
    scrolled(PULL_TRIGGER_BOTTOM + 60);
    expect(refresh).not.toHaveBeenCalled();
    expect(haptic.__calls).toEqual([]);
  });

  it('한 번의 끌기에 한 번이고, 놓았다 다시 끌면 다시 받는다', async () => {
    const {refresh, finish} = heldRefresh();
    render(conversation({onRefresh: refresh, realtimeConnected: true}));
    pullUp();
    await finish();
    await pass(1_000);
    scrolled(40);
    scrolled(PULL_TRIGGER_BOTTOM + 40);
    expect(refresh).toHaveBeenCalledTimes(1);
    letGo();
    pullUp();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('요청은 늘 하나다: 한 끝에서 받는 동안 다른 끝에서 불러도 세우지 않는다', async () => {
    const {refresh, finish} = heldRefresh();
    render(conversation({onRefresh: refresh, realtimeConnected: true, reachedStart: true}));
    pullUp();
    act(() => topControl()[0]!.props.onRefresh());
    expect(refresh).toHaveBeenCalledTimes(1);
    letGo();
    await finish();
    await pass(1_000);
    act(() => topControl()[0]!.props.onRefresh());
    pullUp();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('아래에서 부른 동안 목록의 위가 열리지 않고, 끝나면 로더가 걷힌다', async () => {
    const {refresh, finish} = heldRefresh();
    render(conversation({onRefresh: refresh, realtimeConnected: true, reachedStart: true}));
    pullUp();
    letGo();
    scrolled(0);
    expect(topControl()[0]!.props.refreshing).toBe(false);
    expect(foot()!.props.accessibilityLabel).toBe('새로고침 중');
    await finish();
    await pass(450);
    expect(topControl()[0]!.props.refreshing).toBe(false);
    expect(foot()!.props.accessible).toBe(false);
    await pass(600);
    expect(foot()).toBeNull();
  });

  it('지난 글을 받는 중에 끌어올리면 손이 닿은 때부터 당긴 쪽의 코메토만 선다: 한 화면에 큰 움직임은 하나다', async () => {
    const {refresh, finish} = heldRefresh();
    render(conversation({onRefresh: refresh, realtimeConnected: true, loadingOlder: true}));
    const older = () => screen.queryByTestId('timeline-older-cometto', HIDDEN);
    await pass(400);
    expect(older()).not.toBeNull();
    // 당긴 쪽 로더가 보이기 시작하면 물러난다. 새로고침은 아직이다.
    grab();
    scrolled(10);
    await pass(310);
    expect(foot()).toBeNull();
    expect(older()).not.toBeNull();
    scrolled(60);
    await pass(310);
    expect(refresh).not.toHaveBeenCalled();
    expect(foot()).not.toBeNull();
    expect(older()).toBeNull();
    pullUp();
    letGo();
    scrolled(0);
    await pass(400);
    expect(older()).toBeNull();
    await finish();
    await pass(500);
    await pass(600);
    expect(foot()).toBeNull();
    // 새로고침이 끝났는데 지난 글은 아직이면 다시 기다린다.
    await pass(400);
    expect(older()).not.toBeNull();
  });

  it('끌어올리는 동안 지난 글을 받기 시작하면 그 코메토는 서지 않는다', async () => {
    const {rerender} = render(conversation({onRefresh: jest.fn(), realtimeConnected: true}));
    const older = () => screen.queryByTestId('timeline-older-cometto', HIDDEN);
    grab();
    scrolled(60);
    rerender(conversation({onRefresh: jest.fn(), realtimeConnected: true, loadingOlder: true}));
    await pass(600);
    expect(older()).toBeNull();
    letGo();
    scrolled(0);
    await pass(400);
    expect(older()).not.toBeNull();
  });

  it('끊긴 동안 위에서 당겨도 지난 글의 코메토는 비킨다', async () => {
    render(conversation({onRefresh: jest.fn(), realtimeConnected: false, loadingOlder: true}));
    const older = () => screen.queryByTestId('timeline-older-cometto', HIDDEN);
    await pass(400);
    expect(older()).not.toBeNull();
    grab();
    scrolled(-(TALL - VIEW) - 60);
    await pass(310);
    expect(older()).toBeNull();
  });

  it('위 · 아래 모두 크기 34의 작은 혜성 로더(고리 하나 + 도는 점 셋)를 쓴다', async () => {
    const {refresh, finish} = heldRefresh();
    render(conversation({onRefresh: refresh, realtimeConnected: true, reachedStart: true}));
    pullUp();
    const bottomLoader = screen.getByTestId('pull-refresh-foot-loader', HIDDEN);
    expect(flat(bottomLoader.props.style)).toMatchObject({width: PULL_LOADER_SIZE, height: PULL_LOADER_SIZE});
    expect(screen.getByTestId('pull-refresh-foot-loader-ring', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('pull-refresh-foot-loader-satellite', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('pull-refresh-foot-loader-trail-0', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('pull-refresh-foot-loader-trail-1', HIDDEN)).toBeTruthy();
    letGo();
    scrolled(0);
    await finish();
    await pass(500);
    await pass(600);
    expect(foot()).toBeNull();
    // 위 당김도 같은 크기 34 작은 혜성 로더다(문턱 70).
    grab();
    scrolled(-(TALL - VIEW) - PULL_TRIGGER_TOP);
    const topLoader = screen.getByTestId('pull-refresh-loader', HIDDEN);
    expect(flat(topLoader.props.style)).toMatchObject({width: PULL_LOADER_SIZE, height: PULL_LOADER_SIZE});
    expect(screen.getByTestId('pull-refresh-loader-ring', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('pull-refresh-loader-satellite', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('pull-refresh-loader-trail-0', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('pull-refresh-loader-trail-1', HIDDEN)).toBeTruthy();
  });

  it('실패하면 위 당김과 같은 안내 한 줄이 같은 자리에 선다', async () => {
    const {refresh, fail} = heldRefresh();
    render(conversation({onRefresh: refresh, realtimeConnected: true}));
    pullUp();
    letGo();
    scrolled(0);
    await fail();
    await pass(1_500);
    expect(screen.getByTestId('pull-refresh-notice')).toHaveTextContent('새로고침하지 못했어요. 다시 당겨 보세요.');
  });

  it('기기가 끊겼으면 요청을 세우지 않고 연결을 말한다', async () => {
    const {refresh} = heldRefresh();
    onlineManager.setOnline(false);
    render(conversation({onRefresh: refresh, realtimeConnected: false}));
    pullUp();
    letGo();
    scrolled(0);
    await pass(1_500);
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByTestId('pull-refresh-notice')).toHaveTextContent('연결이 없어요. 연결되면 다시 당겨 보세요.');
  });

  it('실패 안내는 떠 있는 머리 밑에 떠서 서고 목록을 밀지 않는다. 위의 필은 그 밑으로 비킨다', async () => {
    onlineManager.setOnline(false);
    const {rerender} = render(conversation({onRefresh: jest.fn(), realtimeConnected: false, contentTopInset: 121, topPillInset: 159}));
    pullUp();
    letGo();
    scrolled(0);
    await pass(1_500);
    const afloat = screen.getByTestId('timeline-notice');
    expect(within(afloat).getByTestId('pull-refresh-notice')).toBeTruthy();
    expect(flat(afloat.props.style)).toMatchObject({position: 'absolute', top: 159});
    // 안내를 눌러 끌어도 목록이 끌린다.
    expect(afloat.props.pointerEvents).toBe('none');
    fireEvent(afloat, 'layout', {nativeEvent: {layout: {x: 0, y: 159, width: 390, height: 57}}});
    expect(flat(screen.getByTestId('timeline-top-pills').props.style).top).toBe(159 + 57);
    // 다시 당기면 코메토가 설 자리를 비킨다. 놓으면 돌아온다.
    const ink = () => flat(screen.getByTestId('timeline-notice').props.style).opacity;
    expect(ink()).toBe(1);
    grab();
    scrolled(-(TALL - VIEW) - PULL_TRIGGER_TOP * 0.25);
    expect(ink()).toBe(0);
    letGo();
    scrolled(-(TALL - VIEW));
    expect(ink()).toBe(1);
    // 머리가 떠 있지 않은 화면은 지금처럼 목록 바로 위다.
    rerender(conversation({onRefresh: jest.fn(), realtimeConnected: false}));
    expect(screen.queryByTestId('timeline-notice')).toBeNull();
    expect(screen.getByTestId('pull-refresh-notice')).toBeTruthy();
    expect(flat(screen.getByTestId('timeline-top-pills').props.style).top).toBe(0);
  });

  it('빈 대화도 두 끝에서 새로 받는다', () => {
    const {refresh} = heldRefresh();
    render(conversation({messages: [], onRefresh: refresh, realtimeConnected: true, reachedStart: true}));
    expect(topControl()).toHaveLength(1);
    grab('timeline-empty');
    scrolled(PULL_TRIGGER_BOTTOM, 'timeline-empty', VIEW);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('스레드처럼 틀이 없는 목록과 새로고침이 없는 목록에는 서지 않는다', () => {
    const {refresh} = heldRefresh();
    const {rerender} = render(conversation({jumpPills: false, onRefresh: refresh, realtimeConnected: true}));
    pullUp();
    expect(refresh).not.toHaveBeenCalled();
    expect(foot()).toBeNull();
    rerender(conversation({onRefresh: undefined}));
    pullUp();
    expect(foot()).toBeNull();
  });
});

it('떠 있는 머리가 가리는 만큼 내려와 선다: 위 당김의 로더는 머리 밑에서 열린 틈의 가운데다', () => {
  render(conversation({onRefresh: jest.fn(), realtimeConnected: true, reachedStart: true, contentTopInset: 121}));
  grab();
  fireEvent.scroll(screen.getByTestId('timeline-list'), {
    nativeEvent: {contentOffset: {x: 0, y: -PULL_TRIGGER_TOP}, contentSize: {width: 390, height: TALL}, layoutMeasurement: {width: 390, height: VIEW}},
  });
  const {top, height, transform} = flat(screen.getByTestId('pull-refresh-header', HIDDEN).props.style) as {top: number; height: number; transform: Array<{translateY: number}>};
  expect(top).toBe(0);
  // 화면에서의 가운데 = 넘친 만큼(70) + 옮긴 만큼 + 절반. 머리(121) 밑의 틈 70의 한가운데다.
  expect(PULL_TRIGGER_TOP + transform[0]!.translateY + height / 2).toBeCloseTo(121 + PULL_TRIGGER_TOP / 2, 6);
});
