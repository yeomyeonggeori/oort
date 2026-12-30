import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {Animated, Dimensions, FlatList, StyleSheet} from 'react-native';

import {Timeline} from '../src/features/conversation/Timeline';
import {TypingLiveBar} from '../src/features/conversation/TypingLiveBar';
import {clearTyping, markTyping, resetTyping} from '../src/features/conversation/typingSignals';
import {pinReduceMotion} from './fixtures/reduceMotion';

const NOW = new Date(2026, 11, 30, 14).getTime();
const CH = 'room';
const ME = 'me';
const A = 'aaa';
const B = 'bbb';
const C = 'ccc';
const directory = makeDirectory([ME, A, B, C, 'agent'].map((id, i) => ({
  id, kind: id === 'agent' ? 'agent' : 'human', status: 'active',
  displayName: ['나', '윤서', '지후', '민수', '비서'][i], handle: id,
} as RosterMember)));
function msg(seq: number, authorMemberId: string, createdAtMs = NOW + seq): Message {
  return {id: `m-${seq}`, seq, channelId: CH, authorMemberId, createdAtMs, type: 'text',
    state: 'sent', body: `새 글 ${seq}`, hlcTs: createdAtMs, hlcCount: 0} as Message;
}
const start = msg(1, ME, NOW - 10_000);
function room(messages: Message[], extra: Partial<React.ComponentProps<typeof Timeline>> = {}, searching = false) {
  return (
    <TypingLiveBar hidden={searching} channelId={CH} myMemberId={ME} directory={directory}>
      <Timeline channelId={CH} messages={messages} myMemberId={ME} directory={directory}
        channelKind="public" nowMs={NOW} status="ready" {...extra} />
    </TypingLiveBar>
  );
}
function typing(memberId = A, ts = NOW) {
  act(() => markTyping({type: 'ephemeral.typing', v: 1, ts,
    payload: {workspace_id: 'ws', channel_id: CH, member_id: memberId, expires_at: ts + 6000}}));
}
const hidden = {includeHiddenElements: true};
const list = () => screen.getByTestId('timeline-list');
const rows = () => list().props.data;
function keyAt(index: number) {
  const {data, keyExtractor} = screen.UNSAFE_getByType(FlatList).props;
  return keyExtractor(data.at(index), index);
}
const flat = (node: {props: {style?: unknown}}) => StyleSheet.flatten(node.props.style as never) as Record<string, number>;
const window = Dimensions.get('window');
let release: () => void;
beforeEach(async () => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  const normal = {...window, fontScale: 1};
  Dimensions.set({window: normal, screen: normal});
  resetTyping();
  release = await pinReduceMotion(true);
});
afterEach(() => {
  cleanup();
  release();
  resetTyping();
  Dimensions.set({window, screen: window});
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('같은 열쇠와 마운트된 칸을 유지한다. 신호가 글 직전에 끊겨도 다음 글과 섞이지 않는다', () => {
  const view = render(room([start]));
  typing();
  const key = keyAt(-1);
  const slot = screen.getByTestId('typing-slot');
  act(() => clearTyping(CH, A));
  act(() => jest.advanceTimersByTime(200));
  const first = msg(2, A);
  view.rerender(room([start, first]));
  expect(keyAt(-1)).toBe(key);
  expect(screen.getByTestId('typing-slot') === slot).toBe(true);
  expect(screen.queryByTestId('composer-typing')).toBeNull();
  view.rerender(room([start, first], {}, true));
  expect(keyAt(-1)).toBe(key);
  view.rerender(room([start, first]));
  typing(A, NOW + 10);
  expect(keyAt(-2)).toBe(key);
  expect(keyAt(-1)).not.toBe(key);
});

it.each([ME, A])('한 줄이 오면 목록 이동 0px (앞글 %s) — 실제 행 여백과 한 줄 상자를 합친다', author => {
  const before = msg(1, author, NOW - 30_000);
  const view = render(room([before]));
  typing();
  const waiting = flat(screen.getByTestId('composer-typing'));
  const bubble = flat(screen.getByTestId('typing-bubble', hidden));
  const name = screen.queryByText('윤서', hidden);
  const title = author === ME ? flat(name!).lineHeight + 2 : 0;
  const reserved = waiting.paddingTop + bubble.height + title + waiting.paddingBottom;
  expect(bubble.width).toBe(58);
  view.rerender(room([before, msg(2, A)]));
  const row = screen.getAllByTestId('message-row').at(-1)!;
  const press = flat(within(row).getByTestId('message-press'));
  const body = flat(within(row).getByTestId('message-bubble'));
  const line = flat(within(row).getByText('새 글 2')).lineHeight;
  const head = within(row).queryByText('윤서');
  const total = (flat(row).marginTop ?? 0) + (press.paddingTop ?? press.paddingVertical)
    + (head ? flat(head).lineHeight + press.gap : 0)
    + Math.round(line) + 2 * body.paddingVertical + (press.paddingBottom ?? press.paddingVertical);
  expect(total - reserved).toBe(0);
});

it('이어 쓰면 얼굴만 아래로 옮기고, 내 글이 사이에 오면 묶음을 새로 연다', () => {
  const first = msg(1, A, NOW - 60_000);
  const view = render(room([first]));
  typing();
  expect(rows().at(-2).shape).toMatchObject({avatarSize: 0, showName: true});
  expect(rows().at(-1).shape).toMatchObject({avatarSize: 28, showName: false, shapePosition: 'last'});
  expect(screen.getAllByText('윤서', hidden)).toHaveLength(1);
  const key = keyAt(-1);
  view.rerender(room([first], {pending: [{
    clientMsgId: 'mine', channelId: CH, authorMemberId: ME, body: '내 글', createdAtMs: NOW, sinceSeq: 1, status: 'sending',
  }]}));
  expect(rows().at(-2).kind).toBe('pending');
  expect(keyAt(-1)).toBe(key);
  view.rerender(room([first, msg(2, ME)]));
  expect(rows().at(-2).message.authorMemberId).toBe(ME);
  expect(rows().at(-1).shape.showName).toBe(true);
  expect(keyAt(-1)).toBe(key);
});

it('두 사람은 따로, 세 사람은 기존 요약 하나. 둘째가 먼저 보내면 남은 칸은 그 아래다', () => {
  const view = render(room([start]));
  typing(); typing(B);
  expect(screen.getAllByTestId('composer-typing')).toHaveLength(2);
  const keys = [keyAt(-2), keyAt(-1)];
  typing(C);
  expect(screen.getAllByTestId('composer-typing')).toHaveLength(1);
  expect(screen.getByLabelText('윤서 외 2명 작성 중')).toBeTruthy();
  expect(screen.getByText(' 외 2명 작성 중', hidden)).toBeTruthy();
  const summaryKey = keyAt(-1);
  view.rerender(room([start, msg(2, C)]));
  expect(keyAt(-3)).toBe(summaryKey);
  expect([keyAt(-2), keyAt(-1)]).toEqual(keys);
  view.rerender(room([start, msg(2, C), msg(3, B)]));
  expect([keyAt(-2), keyAt(-1)]).toEqual([keys[1], keys[0]]);
  expect(rows().at(-1).memberId).toBe(A);
});

it('만료 뒤 420ms 머문다. 다시 쓰면 같은 칸에서 접힘을 취소한다', () => {
  render(room([start]));
  typing();
  const key = keyAt(-1);
  act(() => jest.advanceTimersByTime(6000));
  act(() => jest.advanceTimersByTime(419));
  expect(keyAt(-1)).toBe(key);
  typing(A, Date.now());
  act(() => jest.advanceTimersByTime(1));
  expect(keyAt(-1)).toBe(key);
  act(() => clearTyping(CH, A));
  act(() => jest.advanceTimersByTime(420));
  expect(screen.queryByTestId('typing-slot')).toBeNull();
});

it('글보다 늦게 도착한 옛 신호와 다른 기기의 내 신호는 남지 않는다', () => {
  render(room([start, msg(2, A)]));
  typing('AAA'); typing(ME, NOW + 30);
  expect(screen.queryByTestId('typing-slot')).toBeNull();
  typing(A, NOW + 40);
  expect(screen.getAllByTestId('composer-typing')).toHaveLength(1);
});

it('올려 읽을 때는 끝을 따라가지 않고 점만 아래에 남는다. 새 글 수에는 글만 들어간다', () => {
  const ref = React.createRef<FlatList<import('@momo/core/features/timeline/model').TimelineStreamItem>>();
  const props = {jumpPills: true, listRef: ref};
  const view = render(room([start], props));
  fireEvent(list(), 'layout', {nativeEvent: {layout: {width: 390, height: 600}}});
  fireEvent(list(), 'contentSizeChange', 390, 2000);
  const nativeEvent = {contentOffset: {x: 0, y: 600}, contentSize: {width: 390, height: 2000}, layoutMeasurement: {width: 390, height: 600}};
  fireEvent(list(), 'scrollBeginDrag', {nativeEvent});
  fireEvent.scroll(list(), {nativeEvent});
  const end = jest.spyOn(ref.current!, 'scrollToEnd');
  const offset = jest.spyOn(ref.current!, 'scrollToOffset');
  typing();
  fireEvent(list(), 'contentSizeChange', 390, 2075);
  expect(screen.getByTestId('typing-mini')).toBeTruthy();
  expect(screen.getAllByLabelText('윤서 작성 중')).toHaveLength(1);
  expect(screen.getByTestId('jump-latest').props.accessibilityLabel).not.toContain('1');
  view.rerender(room([start, msg(2, A)], props));
  expect(screen.getByTestId('jump-latest').props.accessibilityLabel).toContain('1');
  expect(end).not.toHaveBeenCalled();
  expect(offset).not.toHaveBeenCalled();
});

it('스레드에서도 작업 중 다음에 선다', () => {
  render(room([start], {threadRootId: start.id, working: [{memberId: 'agent'}]}));
  typing();
  expect(rows().slice(-2).map((r: {kind: string}) => r.kind)).toEqual(['working', 'typing']);
});

it('동작 줄이기에서 점은 정지하고 낭독 문장은 한 번만 남는다', () => {
  const view = render(room([start]));
  const spring = jest.spyOn(Animated, 'spring');
  typing();
  expect(screen.getAllByTestId('responding-dot-still', hidden)).toHaveLength(3);
  expect(screen.getAllByLabelText('윤서 작성 중')).toHaveLength(1);
  expect(flat(screen.getByTestId('typing-bubble', hidden)).opacity).toBeUndefined();
  view.rerender(room([start, msg(2, A)]));
  expect(screen.queryByLabelText('윤서 작성 중')).toBeNull();
  expect(screen.getAllByLabelText(/새 글 2/)).toHaveLength(1);
  expect(screen.queryByTestId('typing-grow', hidden)).toBeNull();
  expect(spring).not.toHaveBeenCalled();
});

it('점은 520/36, 도착한 글은 620/40으로 자라고 150ms에 드러난다', async () => {
  release();
  release = await pinReduceMotion(false);
  const view = render(room([start]));
  const spring = jest.spyOn(Animated, 'spring');
  const timing = jest.spyOn(Animated, 'timing');
  typing();
  expect(spring).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({stiffness: 520, damping: 36}));
  view.rerender(room([start, msg(2, A)]));
  const grow = screen.getByTestId('typing-grow', hidden);
  fireEvent(grow.parent!, 'layout', {nativeEvent: {layout: {width: 150, height: 39}}});
  expect(spring).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({stiffness: 620, damping: 40}));
  expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({duration: 150}));
});

it('올려 읽다가 돌아와도 이미 자란 글을 다시 그리지 않는다', async () => {
  release();
  release = await pinReduceMotion(false);
  const props = {jumpPills: true};
  const view = render(room([start], props));
  typing();
  view.rerender(room([start, msg(2, A)], props));
  const grow = screen.getByTestId('typing-grow', hidden);
  fireEvent(list(), 'layout', {nativeEvent: {layout: {width: 390, height: 600}}});
  fireEvent(list(), 'contentSizeChange', 390, 2000);
  for (const y of [500, 1400]) {
    const nativeEvent = {contentOffset: {x: 0, y}, contentSize: {width: 390, height: 2000}, layoutMeasurement: {width: 390, height: 600}};
    fireEvent(list(), 'scrollBeginDrag', {nativeEvent});
    fireEvent.scroll(list(), {nativeEvent});
    expect(!!screen.queryByTestId('jump-latest')).toBe(y === 500);
    expect(screen.getByTestId('typing-grow', hidden) === grow).toBe(true);
  }
});
