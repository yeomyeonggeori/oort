import {COMETTO_LINES} from '@momo/core/features/cometto/motion';
import {activityRail} from '@momo/core/features/agents/activityRail';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {AgentRunProgress, Approval, Member, Message, RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Animated, AppState, Dimensions, StyleSheet, type AppStateStatus} from 'react-native';
import '../src/boot/polyfills';
import '../src/boot/coreHost';
import {TalkCovered} from '../src/features/agents/comettoFloor';
import {AgentDmHeader} from '../src/features/conversation/AgentDmHeader';
import {createDmSight, dmRowVisible} from '../src/features/conversation/agentDmSight';
import {SessionContext} from '../src/session/useSession';
import {useFormatMessage} from '../src/i18n/useFormatMessage';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';

const member = {id: 'me', kind: 'human', workspaceId: 'ws'} as Member;
const peer = {id: 'com', kind: 'agent', status: 'active', defaultIdentity: true, displayName: '코메토', handle: 'com'} as RosterMember;
const directory = makeDirectory([peer]);
const work: AgentWorkingSignal = {memberId: 'com', channelId: 'dm', source: 'run', runId: 'run', state: 'working', headlines: [], lastActivityAtMs: 1};
const received: AgentWorkingSignal = {...work, state: 'queued', server: {phase: 'queued', leaseState: 'live', queuedAtMs: 0}};
const job = {id: 'run', phase: 'running', agentMemberId: 'com', channelId: 'dm', ours: 'mine', latestStage: '사진 고르는 중'} as AgentRunProgress;
const ask = (id: string, createdAtMs = 0) => ({id, channelId: 'dm', requestedBy: 'com', requestMessageId: 'card-' + id,
  status: 'pending', canDecide: true, createdAtMs} as Approval);

type Change = Partial<React.ComponentProps<typeof AgentDmHeader>>;
const info = jest.fn();
const jump = jest.fn();
const record = jest.fn();
let release: () => void;
let client: QueryClient;
let sight: ReturnType<typeof createDmSight>;
let distance: number;
let visible: Set<string>;
const pass = async (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
function look(at: number, ...ids: string[]) {
  distance = at;
  visible = new Set(ids);
  act(() => sight.look());
}
function Scene(change: Change) {
  const formatMessage = useFormatMessage();
  const lead = activityRail(change.turn ? [change.turn] : [], () => ({name: peer.displayName}), 100, {formatMessage})?.lead;
  return <SessionContext.Provider value={{member, workspaceId: 'ws', signOut: jest.fn(), leave: jest.fn()}}>
    <QueryClientProvider client={client}>
      <AgentDmHeader peer={peer} channelId="dm" messages={[]} runs={[]} nowMs={100} title={peer.displayName} lead={lead} directory={directory}
        live keyboardHeight={0} covered={false} asking={new Set(change.approvals?.map(a => a.id))} sight={sight}
        onInfo={info} onJump={jump} onRecord={record} onOutcome={jest.fn()} {...change} />
    </QueryClientProvider>
  </SessionContext.Provider>;
}
const pill = () => screen.getByTestId('conversation-info-button');
const status = () => screen.queryByTestId('agent-dm-status', hidden)?.props.children;
const hidden = {includeHiddenElements: true};
const frames = () => screen.queryAllByTestId(/^cometto-tap-\d+$/, hidden).map(el => el.props.testID);
beforeEach(async () => {
  installAppClock();
  jest.clearAllMocks();
  (AppState as {currentState: string}).currentState = 'active';
  release = await pinReduceMotion(false);
  client = new QueryClient({defaultOptions: {queries: {gcTime: 0}}});
  sight = createDmSight();
  look(0);
  sight.attach(() => ({distance, visible: id => visible.has(id)}));
});
afterEach(() => {
  cleanup();
  client.clear();
  release();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('쉼은 이름만 읽고 정보를 열며 다른 얼굴은 움직이지 않는다', () => {
  const result = render(<Scene />);
  expect(pill().props.accessibilityLabel).toBe('코메토');
  expect(screen.getByTestId('cometto-sprite', hidden)).toBeTruthy();
  expect(StyleSheet.flatten(pill().props.style).height).toBeGreaterThanOrEqual(78);
  fireEvent.press(pill());
  expect(info).toHaveBeenCalledTimes(1);
  result.rerender(<Scene peer={{...peer, defaultIdentity: undefined}} directory={makeDirectory([{...peer, defaultIdentity: undefined}])} />);
  expect(screen.queryByTestId('cometto-sprite', hidden)).toBeNull();
});
it('실행이 없어도 끊김을 표시하고, 못 본 요청에는 빈 고리가 선다', () => {
  const result = render(<Scene peerStatus={{kind: 'disconnected', label: '연결 안 됨', tone: 'danger'}} />);
  expect(status()).toBe('연결 안 됨');
  const danger = StyleSheet.flatten(screen.getByTestId('agent-dm-status', hidden).props.style).color;
  result.rerender(<Scene turn={{...received, server: {...received.server!, queuedAtMs: -180_000}}} />);
  expect(status()).toBe('아직 못 봤어요');
  expect(StyleSheet.flatten(screen.getByTestId('agent-dm-status', hidden).props.style).color).not.toBe(danger);
  expect(StyleSheet.flatten(screen.getByTestId('agent-dm-ring', hidden).props.style).borderWidth).toBe(1);
});
it('부르는 중이라고 말하고, 누르면 그 부름을 거둘 수 있다. 확인 없이 보내지 않는다 (#8092)', () => {
  render(<Scene turn={received} />);
  expect(status()).toBe('부르는 중');
  fireEvent.press(pill());
  expect(info).not.toHaveBeenCalled();
  const arm = screen.getByTestId('turn-stop-com-arm');
  expect(arm).toHaveTextContent('취소');
  expect(arm.props.accessibilityLabel).toBe('이 요청을 취소할까요?');
  fireEvent.press(arm);
  expect(screen.getByTestId('turn-stop-com-confirm')).toBeTruthy();
});
it('거둘 부름이 어느 실행인지 모르면 지금처럼 정보를 연다', () => {
  render(<Scene turn={{...received, runId: undefined}} />);
  fireEvent.press(pill());
  expect(info).toHaveBeenCalled();
});
it('앞의 수가 있으면 취소를 확인하고 한 번의 누름으로 보내지 않는다', () => {
  render(<Scene turn={{...received, server: {...received.server!, turnsAhead: 2}}} />);
  expect(status()).toBe('앞의 일을 하는 중');
  fireEvent.press(pill());
  fireEvent.press(screen.getByTestId('turn-stop-com-arm'));
  expect(screen.getByTestId('turn-stop-com-confirm')).toBeTruthy();
});
it('일하는 중 단계가 없으면 만들지 않고 그만하기만 연다', () => {
  render(<Scene turn={work} />);
  expect(pill().props.accessibilityLabel).toBe('코메토, 일하는 중');
  fireEvent.press(pill());
  expect(screen.queryByText('에이전트 보고')).toBeNull();
  expect(screen.queryByTestId('agent-dm-record')).toBeNull();
  expect(screen.getByTestId('turn-stop-com-arm')).toBeTruthy();
});
it('보여 줄 것이 없으면 펼치지 않고 대화 정보를 연다', () => {
  render(<Scene turn={{...work, runId: undefined}} />);
  expect(pill().props.accessibilityState?.expanded).toBeUndefined();
  fireEvent.press(pill());
  expect(screen.queryByTestId('agent-dm-work')).toBeNull();
  expect(info).toHaveBeenCalled();
});
it('맡긴 일은 알린 단계와 기록, 그만하기를 연다', () => {
  render(<Scene turn={{...work, headlines: ['사진 고르는 중']}} runs={[job]} />);
  expect(pill().props.accessibilityLabel).toBe('코메토, 일하는 중');
  fireEvent.press(pill());
  expect(screen.getByText('에이전트 보고')).toBeTruthy();
  expect(screen.getByText('사진 고르는 중')).toBeTruthy();
  expect(screen.getByTestId('turn-stop-com-arm')).toBeTruthy();
  fireEvent.press(screen.getByTestId('agent-dm-record'));
  expect(record).toHaveBeenCalledWith(job);
});
it('허락은 카드가 다 보일 때와 내가 결정할 수 없을 때 말하지 않는다', () => {
  look(0, 'card-a');
  const result = render(<Scene approvals={[ask('a')]} />);
  expect(status()).toBeUndefined();
  look(117);
  expect(status()).toBe('승인 필요');
  fireEvent.press(screen.getByTestId('agent-dm-view'));
  expect(jump).toHaveBeenCalledWith('card-a', false);
  result.rerender(<Scene approvals={[{...ask('a'), canDecide: false}]} />);
  expect(status()).toBeUndefined();
  expect(dmRowVisible(141, 140, 142, 600)).toBe(false);
  expect(dmRowVisible(142, 140, 142, 282)).toBe(true);
  expect(dmRowVisible(142, 140, 142, 281)).toBe(false);
});
it('카드가 다 보이면 그 뒤에 부탁한 일을 말하고, 카드가 화면 밖으로 나가면 허락을 먼저 말한다', () => {
  look(0, 'card-a');
  render(<Scene approvals={[{...ask('a'), runId: 'older'}]} turn={work} />);
  expect(pill().props.accessibilityLabel).toBe('코메토, 일하는 중');
  look(117);
  expect(status()).toBe('승인 필요');
  fireEvent.press(screen.getByTestId('agent-dm-view'));
  expect(jump).toHaveBeenCalledWith('card-a', false);
});
it('허락 둘이면 보이는 것을 건너뛰고 화면 밖의 가장 오래된 카드로 간다', () => {
  render(<Scene approvals={[ask('b', 2), ask('a', 1)]} />);
  fireEvent.press(screen.getByTestId('agent-dm-view'));
  expect(jump).toHaveBeenLastCalledWith('card-a', false);
  look(40, 'card-a');
  fireEvent.press(screen.getByTestId('agent-dm-view'));
  expect(jump).toHaveBeenLastCalledWith('card-b', false);
  look(0, 'card-a', 'card-b');
  expect(status()).toBeUndefined();
});
it('첫 허락만 보이면 보기와 작업 기록이 둘째 허락을 가리킨다', () => {
  look(0, 'card-a');
  const second = {...job, id: 'second', latestStage: '다른 일'};
  render(<Scene approvals={[{...ask('a'), runId: job.id}, {...ask('b', 1), runId: second.id}]} runs={[job, second]} />);
  fireEvent.press(screen.getByTestId('agent-dm-view'));
  expect(jump).toHaveBeenCalledWith('card-b', false);
  fireEvent.press(pill());
  expect(screen.getByText('다른 일')).toBeTruthy();
  fireEvent.press(screen.getByTestId('agent-dm-record'));
  expect(record).toHaveBeenCalledWith(second);
});
it('허락 화면 아래에서는 펼친 단계를 접고 상태 전환을 읽지 않는다', () => {
  const heard = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
  const result = render(<TalkCovered.Provider value={false}><Scene turn={work} /></TalkCovered.Provider>);
  fireEvent.press(pill());
  expect(screen.getByTestId('agent-dm-work')).toBeTruthy();
  heard.mockClear();
  result.rerender(<TalkCovered.Provider value><Scene turn={received} /></TalkCovered.Provider>);
  expect(screen.queryByTestId('agent-dm-work')).toBeNull();
  expect(heard).not.toHaveBeenCalled();
});
it('올려 읽으면 접고 24와 8 사이에서는 오가며 흔들리지 않는다', () => {
  render(<Scene turn={work} />);
  const indent = () => StyleSheet.flatten(screen.getByTestId('agent-dm-words', hidden).props.style).paddingLeft;
  const initial = indent();
  fireEvent.press(pill());
  act(() => sight.drag());
  expect(screen.queryByTestId('agent-dm-work')).toBeNull();
  distance = 25;
  act(() => sight.scrollUp());
  expect(indent()).toBeGreaterThan(initial);
  look(8);
  expect(indent()).toBeGreaterThan(initial);
  look(7);
  expect(indent()).toBe(initial);
});
it('키보드와 좁은 폭, 큰 글자에서도 알약 안으로 들어간다', () => {
  const base = Dimensions.get('window');
  const narrow = {...base, width: 320, fontScale: 3};
  Dimensions.set({window: narrow, screen: narrow});
  try {
    const result = render(<Scene turn={work} />);
    const indent = StyleSheet.flatten(screen.getByTestId('agent-dm-words', hidden).props.style).paddingLeft;
    result.rerender(<Scene turn={work} keyboardHeight={280} />);
    expect(StyleSheet.flatten(screen.getByTestId('agent-dm-words', hidden).props.style).paddingLeft).toBeGreaterThan(indent);
    result.rerender(<Scene approvals={[ask('a')]} keyboardHeight={280} />);
    const box = StyleSheet.flatten(screen.getByTestId('agent-dm-header').props.style);
    const words = StyleSheet.flatten(screen.getByTestId('agent-dm-words', hidden).props.style);
    expect(box.width).toBeLessThanOrEqual(178);
    expect(box.width - words.paddingLeft - words.paddingRight - StyleSheet.flatten(pill().props.style).right).toBeGreaterThanOrEqual(13 * 4.3 * 1.35);
    expect(status()).toBe('승인 필요');
  } finally {
    act(() => Dimensions.set({window: base, screen: base}));
  }
});
const done = {...job, phase: 'succeeded', result: {messageId: 'answer'}} as AgentRunProgress;
it('답이 오면 바로 상태를 걷는다', async () => {
  const result = render(<Scene runs={[done]} />);
  expect(status()).toBeUndefined();
  result.rerender(<Scene turn={work} />);
  look(0, 'answer');
  result.rerender(<Scene runs={[done]} />);
  expect(status()).toBeUndefined();
  await pass(3401);
  expect(status()).toBeUndefined();
});
it('진행 기록 없이 온 짧은 답은 같은 에이전트와 같은 실행일 때만 잇는다', () => {
  const result = render(<Scene turn={{...work, source: 'status'}} />);
  const answer: Message = {id: 'answer', authorMemberId: peer.id, state: 'sent', type: 'text', createdAtMs: 100,
    channelId: 'dm', seq: 1, hlcTs: 1, hlcCount: 0, props: {source: 'team_ai', run_id: 'run'}};
  result.rerender(<Scene messages={[{...answer, authorMemberId: 'other'}, {...answer, props: {...answer.props, run_id: 'other'}}]} />);
  expect(status()).toBeUndefined();
  result.rerender(<Scene messages={[answer]} />);
  expect(status()).toBeUndefined();
  fireEvent.press(screen.getByTestId('agent-dm-view'));
  expect(jump).toHaveBeenCalledWith('answer', true);
});
it('올려 읽다 끝나면 답 보기로 가서 돌아온 뒤에 걷는다', async () => {
  const result = render(<Scene turn={work} />);
  look(200);
  result.rerender(<Scene runs={[done]} />);
  await pass(4000);
  look(55);
  await pass(1500);
  expect(status()).toBeUndefined();
  fireEvent.press(screen.getByTestId('agent-dm-view'));
  expect(jump).toHaveBeenCalledWith('answer', true);
  look(0, 'answer');
  await pass(1301);
  expect(status()).toBeUndefined();
});
it('일하는 동안 위쪽 한 장만 움직이고 가려지면 멈춘다', async () => {
  const result = render(<Scene turn={work} />);
  const before = frames();
  expect(before).toHaveLength(1);
  await pass(120);
  expect(frames()[0]).not.toBe(before[0]);
  result.rerender(<Scene turn={work} covered />);
  const held = frames();
  await pass(1000);
  expect(frames()).toEqual(held);
});
it('동작 줄이기는 한 장으로 고정한다', async () => {
  release();
  release = await pinReduceMotion(true);
  render(<Scene turn={work} />);
  expect(frames()).toEqual(['cometto-tap-6']);
  await pass(2000);
  expect(frames()).toEqual(['cometto-tap-6']);
});

it('일하다 열한 번째 장에서 눈길을 돌리고 배경에서는 멈춘다', async () => {
  const listeners = new Set<(state: AppStateStatus) => void>();
  const appState = AppState as unknown as {addEventListener: jest.Mock};
  appState.addEventListener.mockImplementation((_type: string, listener: (value: AppStateStatus) => void) => {
    listeners.add(listener);
    return {remove: () => listeners.delete(listener)};
  });
  render(<Scene turn={work} />);
  fireEvent(screen.getByTestId('cometto-tap-0', hidden), 'load');
  for (const frame of COMETTO_LINES.tap.slice(0, 10)) await pass(frame.ms);
  expect(screen.getByTestId('dm-eyes', hidden)).toBeTruthy();
  const held = frames();
  await pass(610);
  expect(frames()).toEqual(held);
  act(() => listeners.forEach(listener => listener('background')));
  expect(screen.queryByTestId('dm-eyes', hidden)).toBeNull();
  await pass(1600);
  expect(frames()).toEqual(held);
});

const ink = () => StyleSheet.flatten(screen.getByTestId('agent-dm-words', hidden).props.style).opacity;
function animateOnClock() {
  // Run the same interpolation on the fake clock. Jest has no native animation driver.
  const animate = Animated.timing;
  return jest.spyOn(Animated, 'timing').mockImplementation((value, config) =>
    animate(value, {...config, useNativeDriver: false}));
}

it.each([0, 280])('상태 줄은 아래로만 자라고 이름은 새 자리에서 나타난다 (자판 %i)', async keyboardHeight => {
  const timing = animateOnClock();
  const result = render(<Scene keyboardHeight={keyboardHeight} />);
  const top = () => StyleSheet.flatten(screen.getByTestId('agent-dm-pill').props.style).marginTop;
  const before = top();
  expect(before).toBeGreaterThanOrEqual(0);
  for (const turn of [work, undefined]) {
    result.rerender(<Scene turn={turn} keyboardHeight={keyboardHeight} />);
    expect(top()).toBe(before);
    expect(ink()).toBe(0);
    await pass(160);
    expect(ink()).toBe(1);
  }
  expect(timing).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({duration: 260}));
});

it('앉은 자리와 작은 자리 사이 260ms 동안 이름을 숨기고 도착한 뒤 120ms에 드러낸다', async () => {
  const timing = animateOnClock();
  const result = render(<Scene turn={work} />);
  result.rerender(<Scene turn={work} keyboardHeight={280} />);
  expect(ink()).toBe(0);
  expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({duration: 260, toValue: 1}));
  await pass(140);
  result.rerender(<Scene keyboardHeight={280} />);
  expect(ink()).toBe(0);
  result.rerender(<Scene />);
  expect(ink()).toBe(0);
  await pass(230);
  expect(ink()).toBe(0);
  await pass(200);
  expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({duration: 120, toValue: 1}));
  expect(ink()).toBe(1);
});
