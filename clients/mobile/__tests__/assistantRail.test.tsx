import {activityRail} from '@momo/core/features/agents/activityRail';
import {RecallRefusedError} from '@momo/core/features/agents/recall';
import {signalFromProgress} from '@momo/core/features/agents/runPhase';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import type {AgentRunProgress, RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Animated, Keyboard, StyleSheet} from 'react-native';
import '../src/boot/polyfills';
import '../src/boot/coreHost';
import {resetRunProgress, startRunProgress, useChannelRuns} from '../src/features/agents/agentRunProgressStore';
import {AssistantRail, railTextGround} from '../src/features/agents/AssistantRail';
import {createDockFollow, DockFollowContext} from '../src/features/conversation/dockFollow';
import {holdArrival} from '../src/features/conversation/sendArrival';
import {FixedScheme} from '../src/design/theme';
import {REQUEST_SLOT_FOLD_MS, SEND_ARRIVE_HOLD_SLACK_MS, SEND_ARRIVE_MS} from '../src/design/motion';
import {darkPalette, lightPalette} from '../src/design/tokens';
import {nextRailDeadlineMs} from '../src/features/agents/railClock';
import {useFormatMessage} from '../src/i18n/useFormatMessage';
import {installAppClock} from './fixtures/fakeClock';
import {goTo, HIDDEN, installAppState, pass} from './fixtures/waitWorld';

const mockCancel = jest.fn();
const mockRing = jest.fn();
const mockRecall = jest.fn();
const mockLive = jest.fn();
jest.mock('../src/session/useSession', () => ({
  ...jest.requireActual('../src/session/useSession'),
  useSession: () => ({workspaceId: 'ws', member: {id: 'me'}}),
}));
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  cancelAgentRun: (...args: unknown[]) => mockCancel(...args),
  fetchAgentRunEvents: async () => ({events: [{kind: 'stage', stage: '시작: 요청 확인', createdAtMs: 1000}]}),
  fetchAgentLiveness: () => mockLive(),
}));
jest.mock('@momo/core/features/hostedAgents/api', () => ({
  ...jest.requireActual('@momo/core/features/hostedAgents/api'),
  listHostedConnections: async () => ({connections: [{id: 'door', agentMemberId: 'agent', status: 'active',
    authMode: 'token', audience: 'team', approvedChannelIds: [], approvedScopes: [], createdAtMs: 1, updatedAtMs: 1}]}),
  ringHostedDoorbell: (...args: unknown[]) => mockRing(...args),
}));
jest.mock('@momo/core/features/agents/recall', () => ({
  ...jest.requireActual('@momo/core/features/agents/recall'),
  recallAgentRun: (...args: unknown[]) => mockRecall(...args),
}));
let client: QueryClient;
beforeEach(() => {
  installAppClock();
  installAppState();
  client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  mockLive.mockResolvedValue(null);
  mockCancel.mockResolvedValue({linkedWorkSessionIds: [], workSessionsTerminated: false});
  mockRing.mockResolvedValue({nextAllowedAtMs: 60000, requestedAtMs: 0});
});
afterEach(() => {
  cleanup();
  client.clear();
  jest.clearAllMocks();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const turn = (queued: boolean, stage = ''): AgentWorkingSignal => ({
  memberId: 'agent', channelId: 'chat', state: queued ? 'queued' : 'working', source: 'run',
  runId: 'one', lastActivityAtMs: 0, headlines: [stage],
  server: {phase: queued ? 'queued' : 'running', leaseState: queued ? 'none' : 'live', queuedAtMs: 0},
});
function Example({signal, now = 1, product = 'muse', covered = false, direct = false, success = false}: {
  signal?: AgentWorkingSignal; now?: number; product?: string; covered?: boolean; direct?: boolean; success?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const directory = makeDirectory([
    {id: 'me', kind: 'human', displayName: '나', handle: 'me', role: 'owner', channelIds: []},
    {id: 'agent', kind: 'agent', displayName: '뮤즈', handle: 'muse', product, channelIds: ['chat']},
  ] as RosterMember[]);
  const rail = activityRail(signal ? [signal] : [], () => ({name: '뮤즈'}), now, {formatMessage});
  return <QueryClientProvider client={client}>
    <AssistantRail rail={rail} directory={directory} direct={direct} covered={covered}
      runs={success ? [{id: 'one', phase: 'succeeded'} as AgentRunProgress] : []}
      requesterIdByRunId={new Map([['one', 'me']])} onOutcome={() => {}} />
  </QueryClientProvider>;
}

/** 줄이 차지하는 키. 다 열리면 안의 키 그대로라 `undefined` 다. */
const room = () => {
  const clip = screen.queryByTestId('assistant-rail-clip', HIDDEN);
  return clip === null ? 0 : (StyleSheet.flatten(clip.props.style)?.height as number | undefined);
};
const draw = (mood: string) => fireEvent(screen.getByTestId('assistant-sheet-' + mood, HIDDEN), 'load');

describe('일을 받은 뒤에 등장한다 (#8092, owner 2027-01-02)', () => {
  it('부르는 동안에는 자리도 말도 없고 그림만 미리 푼다', async () => {
    const view = render(<Example signal={turn(true)} />);
    expect(room()).toBe(0);
    expect(screen.queryByTestId('assistant-rail')).toBeNull();
    expect(screen.queryByText(/부르는 중/)).toBeNull();
    draw('working');
    await pass(1000);
    expect(room()).toBe(0);
    // 앞의 일을 기다리는 동안도 같다.
    const waits = turn(true);
    view.rerender(<Example signal={{...waits, server: {...waits.server!, aheadTotal: 2, turnsAhead: 2}}} />);
    await pass(1000);
    expect(room()).toBe(0);
  });

  it('받은 순간 그림이 풀려 있으면 그림과 한 몸으로 열리고, 그 프레임마다 목록이 따라온다', async () => {
    const dock = createDockFollow();
    const follow = jest.fn();
    dock.register(follow);
    const ui = (queued: boolean) => <DockFollowContext.Provider value={dock}><Example signal={turn(queued)} /></DockFollowContext.Provider>;
    const view = render(ui(true));
    draw('working');
    view.rerender(ui(false));
    const seen: number[] = [];
    for (let at = 0; at < REQUEST_SLOT_FOLD_MS; at += 20) {
      await pass(20);
      const now = room();
      if (now === undefined) break;
      seen.push(now);
      // 자리가 조금이라도 생겼으면 그 안에 풀린 그림이 이미 서 있다.
      expect(StyleSheet.flatten(screen.getByTestId('assistant-sheet-working', HIDDEN).parent!.parent!.props.style)?.opacity ?? 1).toBe(1);
    }
    expect(seen.length).toBeGreaterThan(3);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(follow.mock.calls.length).toBeGreaterThan(3);
    await pass(100);
    expect(room()).toBeUndefined();
    expect(screen.getByTestId('assistant-text')).toHaveTextContent('뮤즈 · 일하는 중');
  });

  it('그림이 늦으면 기다렸다가, 너무 늦으면 정지한 얼굴로 연다', async () => {
    const view = render(<Example signal={turn(true)} />);
    view.rerender(<Example signal={turn(false)} />);
    await pass(600);
    expect(room()).toBe(0);
    await pass(300);
    await pass(60);
    expect(room()).toBeGreaterThan(0);
    expect(screen.getByTestId('avatar-agent', HIDDEN)).toBeTruthy();
  });

  it('보낸 말풍선이 다 오른 뒤에 연다', async () => {
    const view = render(<Example signal={turn(true)} />);
    draw('working');
    act(() => holdArrival({clientMsgId: 'sent', channelId: 'chat'} as never, false));
    view.rerender(<Example signal={turn(false)} />);
    await pass(SEND_ARRIVE_MS);
    expect(room()).toBe(0);
    await pass(SEND_ARRIVE_HOLD_SLACK_MS + 60);
    expect(room()).toBeGreaterThan(0);
  });

  it('답이 끝 소식보다 먼저 와도 접었다 다시 열지 않고, 마지막 모습 뒤에 같은 길로 접힌다', async () => {
    const view = render(<Example signal={turn(false)} />);
    draw('working');
    expect(room()).toBeUndefined();
    view.rerender(<Example />);
    await pass(300);
    expect(room()).toBeUndefined();
    expect(screen.queryByTestId('assistant-text')).toBeNull();
    view.rerender(<Example success />);
    const tall = StyleSheet.flatten(screen.getByTestId('assistant-rail', HIDDEN).props.style).minHeight as number;
    await pass(3700);
    await pass(REQUEST_SLOT_FOLD_MS / 2);
    expect(room()).toBeGreaterThan(0);
    expect(room()).toBeLessThan(tall);
    await pass(REQUEST_SLOT_FOLD_MS);
    expect(room()).toBe(0);
  });

  it('동작 줄이기면 움직임 없이 바로 선다', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    const view = render(<Example signal={turn(true)} />);
    await pass(20);
    draw('working');
    const timing = jest.spyOn(Animated, 'timing');
    view.rerender(<Example signal={turn(false)} />);
    expect(room()).toBeUndefined();
    expect(timing.mock.calls.filter(([, how]) => how.duration === REQUEST_SLOT_FOLD_MS)).toHaveLength(0);
  });

  it('채널에서는 부르는 중도 낭독으로 알린다', async () => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    const view = render(<Example />);
    view.rerender(<Example signal={turn(true)} />);
    expect(say).toHaveBeenCalledWith(expect.stringContaining('부르는 중'));
  });
});

it('가져가기 전 일하는 모습은 보이지 않고 끝 모습은 성공한 그 실행에 한 번만 선다', async () => {
  const view = render(<Example signal={turn(true)} />);
  expect(screen.queryByTestId('assistant-rail')).toBeNull();
  view.rerender(<Example signal={turn(false)} />);
  expect(screen.getByTestId('assistant-sheet-working', HIDDEN)).toBeTruthy();
  view.rerender(<Example signal={turn(false, '정리하는 중')} />);
  expect(screen.getByTestId('assistant-sheet-making', HIDDEN)).toBeTruthy();
  view.rerender(<Example />);
  view.rerender(<Example success />);
  expect(screen.getByTestId('assistant-sheet-done', HIDDEN)).toBeTruthy();
  await pass(4500);
  view.rerender(<Example success />);
  expect(screen.queryByTestId('assistant-rail')).toBeNull();
});

it('덮이거나 앱이 뒤에 가면 재생기를 내리고, 정지 얼굴은 점 셋으로 말한다', async () => {
  const view = render(<Example signal={turn(false)} />);
  await goTo('background');
  expect(screen.queryByTestId('assistant-motion', HIDDEN)).toBeNull();
  await goTo('active');
  expect(screen.getByTestId('assistant-motion', HIDDEN)).toBeTruthy();
  view.rerender(<Example signal={turn(false)} covered />);
  expect(screen.queryByTestId('assistant-motion', HIDDEN)).toBeNull();
  view.rerender(<Example signal={turn(false, '사진 고르는 중')} product="claude" direct />);
  expect(screen.queryByTestId('assistant-motion', HIDDEN)).toBeNull();
  expect(screen.getAllByTestId(/^responding-dot-/, HIDDEN)).toHaveLength(3);
  expect(screen.getByText(/사진 고르는 중/)).toBeTruthy();
  expect(screen.queryByText(/일하는 중/)).toBeNull();
});

it('서버 첫 단계가 남아도 머리와 같이 일하는 중이라고 한다', async () => {
  const signal = turn(false, '시작: 요청 확인');
  render(<Example signal={{...signal, server: {...signal.server!, latestStage: '시작: 요청 확인'}}} />);
  await pass(100);
  expect(screen.getByTestId('assistant-text')).toHaveTextContent('뮤즈 · 일하는 중');
});

it('사진 위에서 두 줄을 넘겨도 못 봤다는 말까지 줄을 바꿔 보여 준다', async () => {
  render(<FixedScheme scheme="light" background={{kind: 'photo', file: 'bg-1.jpg', width: 1200, height: 1600}}>
    <Example signal={turn(true)} now={180000} />
  </FixedScheme>);
  await pass(100);
  const text = screen.getByText('뮤즈가 아직 못 봤어요');
  expect(StyleSheet.flatten(text.props.style).backgroundColor).toBeDefined();
  expect(text.props.numberOfLines).toBeUndefined();
  expect(StyleSheet.flatten(screen.getByTestId('assistant-rail').props.style).flexWrap).toBe('wrap');
});

it('3분 경계와 신호 주소를 보는 비서', async () => {
  mockLive.mockResolvedValue({state: 'unresponsive', wake: {by: 'look'}});
  const signal = turn(true);
  expect(nextRailDeadlineMs([signal], 179999)).toBe(180000);
  const view = render(<Example signal={signal} now={179999} />);
  expect(screen.queryByTestId('assistant-rail')).toBeNull();
  view.rerender(<Example signal={signal} now={180000} />);
  await pass(100);
  expect(screen.getByText('뮤즈가 아직 못 봤어요')).toBeTruthy();
  expect(screen.queryByTestId('assistant-recall')).toBeNull();
});

it('다시 부르기는 가능한 연결로 한 번만 보내고 쉬는 동안 숨긴다', async () => {
  mockLive.mockResolvedValue({state: 'unresponsive', wake: {by: 'signal'}});
  const view = render(<Example signal={turn(true)} now={180000} />);
  await pass(100);
  await pass(100);
  fireEvent.press(screen.getByTestId('assistant-recall'));
  await pass(100);
  expect(mockRing).toHaveBeenCalledWith('ws', 'door');
  view.rerender(<Example signal={turn(true)} now={180000} covered />);
  view.rerender(<Example signal={turn(true)} now={180000} />);
  await pass(200);
  expect(screen.queryByTestId('assistant-recall')).toBeNull();
});

it('그만하기는 두 번 눌러야 그 실행만 멈춘다', async () => {
  render(<Example signal={turn(false)} />);
  fireEvent.press(screen.getByTestId('assistant-open'));
  await pass(100);
  expect(screen.getByText('요청을 읽는 중')).toBeTruthy();
  fireEvent.press(screen.getByTestId('turn-stop-agent-arm'));
  expect(mockCancel).not.toHaveBeenCalled();
  await pass(1000);
  fireEvent.press(screen.getByTestId('turn-stop-agent-commit'));
  await pass(50);
  expect(mockCancel).toHaveBeenCalledTimes(1);
  expect(mockCancel).toHaveBeenCalledWith('ws', 'one');
  expect(screen.queryByTestId('activity-window')).toBeNull();
});

it('바깥·닫기·뒤로 가기 모두 확인을 풀고 창을 닫는다', async () => {
  render(<Example signal={turn(false)} />);
  for (const path of ['activity-outside', 'activity-close', 'back']) {
    fireEvent.press(screen.getByTestId('assistant-open'));
    await pass(20);
    fireEvent.press(screen.getByTestId('turn-stop-agent-arm'));
    if (path === 'back') act(() => fireEvent(screen.getByTestId('activity-window'), 'requestClose'));
    else fireEvent.press(screen.getByTestId(path));
    expect(screen.queryByTestId('activity-window')).toBeNull();
  }
  expect(mockCancel).not.toHaveBeenCalled();
});

it('알림으로 다른 곳에 들어가면 작은 창이 걷힌다', async () => {
  render(<Example signal={turn(false)} />);
  fireEvent.press(screen.getByTestId('assistant-open'));
  await pass(20);
  expect(screen.getByTestId('activity-window')).toBeTruthy();
  act(() => dismissTemporarySurfaces());
  expect(screen.queryByTestId('activity-window')).toBeNull();
});

it('이미 올라온 자판 위에 창을 띄우고 덮인 재생기를 내린다', async () => {
  jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true);
  jest.spyOn(Keyboard, 'metrics').mockReturnValue({height: 240, width: 390, screenX: 0, screenY: 540});
  render(<Example signal={turn(false)} />);
  fireEvent.press(screen.getByTestId('assistant-open'));
  await pass(20);
  expect(StyleSheet.flatten(screen.getByTestId('activity-panel').props.style).bottom).toBeGreaterThanOrEqual(240);
  expect(screen.queryByTestId('assistant-sheet-working', HIDDEN)).toBeNull();
  fireEvent.press(screen.getByTestId('activity-close'));
  expect(screen.getByTestId('assistant-sheet-working', HIDDEN)).toBeTruthy();
});

// 새 길을 아는 서버의 「다시 부르기」 (#8092). 진행 스토어는 진짜이고 가짜는 서버의 답뿐이다. 예전 길의 조건(관리자 · 켜진 연결 · 신호)은 늘 채워 둔다.
describe('진행 답이 말하는 「다시 부르기」', () => {
  let answer: Partial<AgentRunProgress> = {};
  let stop = () => {};
  const reads = jest.fn(async () => [{
    id: 'one', channelId: 'chat', agentMemberId: 'agent', triggerMessageId: 'm', status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, ahead: [],
    createdAtMs: Date.now() - 240_000, updatedAtMs: Date.now(), ...answer,
  } as AgentRunProgress]);
  function Live({role, covered = false}: {role: string; covered?: boolean}) {
    const formatMessage = useFormatMessage();
    const runs = useChannelRuns('chat');
    const directory = makeDirectory([
      {id: 'me', kind: 'human', displayName: '나', handle: 'me', role, channelIds: []},
      {id: 'agent', kind: 'agent', displayName: '뮤즈', handle: 'muse', product: 'muse', channelIds: ['chat']},
    ] as unknown as RosterMember[]);
    const rail = activityRail(runs.flatMap(run => signalFromProgress(run) ?? []), () => ({name: '뮤즈'}), Date.now(), {formatMessage});
    return <QueryClientProvider client={client}>
      <AssistantRail rail={rail} directory={directory} direct={false} covered={covered} runs={runs} requesterIdByRunId={new Map()} onOutcome={() => {}} />
    </QueryClientProvider>;
  }
  async function open(first: Partial<AgentRunProgress>, role = 'owner') {
    answer = first;
    mockLive.mockResolvedValue({state: 'unresponsive', wake: {by: 'signal'}});
    stop = startRunProgress({workspaceId: 'ws', channelIds: ['chat'], rail: null, fetchProgress: reads as never});
    const view = render(<Live role={role} />);
    await pass(100);
    await pass(100);
    return view;
  }
  const button = () => screen.queryByTestId('assistant-recall');
  const note = () => screen.queryByTestId('assistant-recall-note')?.props.children ?? null;
  const press = async () => {
    fireEvent.press(button()!);
    await pass(100);
  };
  beforeEach(() => {
    resetRunProgress();
    mockRecall.mockReset().mockResolvedValue({waitMs: 60_000});
  });
  afterEach(() => {
    cleanup();
    stop();
    resetRunProgress();
  });

  it('부른 본인(멤버)에게도 서고, 새 길로 한 번만 간다. 「다시 불렀어요」가 서고 다음 때에 단추가 돌아온다', async () => {
    let done = (_: {waitMs: number}) => {};
    mockRecall.mockReturnValue(new Promise(resolve => { done = resolve; }));
    const view = await open({canRecall: true}, 'member');
    const press2 = button()!;
    fireEvent.press(press2);
    fireEvent.press(press2);
    await pass(100);
    await act(async () => done({waitMs: 60_000}));
    await pass(100);
    expect(mockRecall.mock.calls).toEqual([['ws', 'one']]);
    expect(mockRing).not.toHaveBeenCalled();
    // 진행 답은 아직 「지금 됨」이다. 방금 보낸 것이 먼저이고, 덮였다 돌아와도 잊지 않는다.
    expect([button(), note()]).toEqual([null, '다시 불렀어요']);
    view.rerender(<Live role="member" covered />);
    view.rerender(<Live role="member" />);
    expect([button(), note()]).toEqual([null, '다시 불렀어요']);
    await pass(60_000);
    expect([button() !== null, note()]).toEqual([true, null]);
  });

  it('두 길의 단추가 함께 서지 않는다: 예전 길의 조건을 갖춘 관리자에게도 하나이고, 두 칸이 빠지면 아무것도 없다', async () => {
    await open({canRecall: true});
    expect(screen.getAllByTestId('assistant-recall')).toHaveLength(1);
    await press();
    expect([mockRecall.mock.calls.length, mockRing.mock.calls.length]).toEqual([1, 0]);
    answer = {};
    await pass(120_000);
    expect(button()).toBeNull();
  });

  it('두 칸이 한 번도 안 오는 옛 서버에서는 예전 길 그대로다', async () => {
    await open({});
    await press();
    expect(mockRing).toHaveBeenCalledWith('ws', 'door');
    expect(mockRecall).not.toHaveBeenCalled();
  });

  it('「그때부터」와 너무 이르다는 답은 그 시각까지 숨긴다', async () => {
    mockRecall.mockRejectedValue(new RecallRefusedError(429, 'x', 'recall_too_soon', 20_000));
    await open({recallAtMs: Date.now() + 5_000});
    expect(button()).toBeNull();
    await pass(5_000);
    await press();
    expect([button(), note()]).toEqual([null, '잠시 후 다시 시도해 주세요']);
    await pass(19_000);
    expect(button()).toBeNull();
    await pass(1_000);
    expect(button()).not.toBeNull();
  });

  it('그사이 가져갔으면 실패라 하지 않고 다시 읽는다. 닿을 길이 없으면 걷고, 바쁘면 다시 누를 수 있다', async () => {
    const refuse = (status: number, code: string | undefined, next: Partial<AgentRunProgress>) => mockRecall.mockImplementation(async () => {
      answer = next;
      throw new RecallRefusedError(status, 'x', code);
    });
    refuse(503, undefined, {canRecall: true});
    await open({canRecall: true});
    await press();
    expect([button() !== null, note()]).toEqual([true, '부르지 못했어요. 다시 시도해 주세요.']);
    refuse(409, 'agent_not_reachable', {});
    await press();
    expect([button(), note()]).toEqual([null, '지금은 부를 수 없어요.']);
    answer = {canRecall: true};
    await pass(60_000);
    refuse(409, 'run_not_waiting', {phase: 'claimed', leaseState: 'live', claimedAtMs: Date.now()});
    const before = reads.mock.calls.length;
    await press();
    expect(reads.mock.calls.length).toBe(before + 1);
    expect([button(), note()]).toEqual([null, null]);
    expect(screen.getByTestId('assistant-text')).not.toHaveTextContent(/못 봤어요/);
  });
});

it('배경 사진 위에서만 줄의 글자가 상대 말풍선과 같은 바탕을 딛는다', () => {
  for (const palette of [lightPalette, darkPalette]) {
    expect(railTextGround(palette)).toBeUndefined();
    expect(railTextGround({...palette, backdrop: 'image'})).toMatchObject({backgroundColor: palette.surface});
  }
});
