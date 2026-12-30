import {agentLivenessFromWire, agentRunProgressFromWire} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {cleanup, render, renderHook, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {AgentLivenessLabel} from '../src/features/agents/AgentLivenessLabel';
import {useAgentLivenessLookup} from '../src/features/agents/useAgentLiveness';
import {buildWorkingCard} from '../src/features/home/workingCard';
import {askSay} from '../src/features/quickAsk/askSay';
import type {AskTurns} from '../src/features/quickAsk/useAskTurns';
import {signalFromProgress} from '@momo/core/features/agents/runPhase';
import {formatIsolatedKoreanMessage as ko} from '../src/i18n/useFormatMessage';
import {RunLedgerSheet} from '../src/features/agents/RunLedgerSheet';
import HostedConnectionDetailScreen from '../src/screens/HostedConnectionDetailScreen';

// 부를 때만 오는 비서의 말 — 폰 (ADR-0162 증보 22 WK9, #8092). 낱말과 규칙은 코어 시험(`wake.test`)이 재고, 여기서는 폰의 자리가 그 말을
// 그대로 하는지, 마지막으로 본 때가 연결을 관리하는 화면에만 있는지를 잰다.

const ME = '00000000-0000-7000-8000-000000000101';
const AGENT = '00000000-0000-7000-8000-000000000301';
const CH = '00000000-0000-7000-8000-000000000201';
const HOUR = 3_600_000;

const mockFetchLiveness = jest.fn();
const mockGetConnection = jest.fn();
jest.mock('../src/session/useSession', () => ({
  ...jest.requireActual('../src/session/useSession'),
  useSession: () => ({workspaceId: '00000000-0000-7000-8000-000000000001', member: {id: '00000000-0000-7000-8000-000000000101'}}),
}));
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchAgentLiveness: (...args: unknown[]) => mockFetchLiveness(...args),
  fetchAgentRunEvents: () => new Promise(() => {}),
}));
jest.mock('@momo/core/features/hostedAgents/api', () => ({
  ...jest.requireActual('@momo/core/features/hostedAgents/api'),
  getHostedConnection: (...args: unknown[]) => mockGetConnection(...args),
}));
jest.mock('../src/features/inbox/useOnline', () => ({useOnline: () => true}));
jest.mock('../src/features/workspace/queries', () => {
  const {makeDirectory: make} = jest.requireActual('@momo/core/features/workspace/directory');
  const directory = make([]);
  return {...jest.requireActual('../src/features/workspace/queries'), useDirectory: () => ({directory})};
});

/** 두 시간 부름이 없던 비서의 답. 멤버의 답에 없어야 할 것(본 때)도 일부러 싣는다. */
const wire = (wake?: Record<string, unknown>) =>
  agentLivenessFromWire({
    agentMemberId: AGENT,
    state: 'unresponsive',
    lastSignalAtMs: Date.now() - 2 * HOUR,
    ...(wake ? {wake: {by: 'look', lastLookAtMs: Date.now() - 5 * 60_000, confirmed: true, ...wake}} : {}),
  });

let client: QueryClient;
const wrapper = ({children}: {children: React.ReactNode}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
beforeEach(() => {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
});
afterEach(() => {
  cleanup();
  client.clear();
  mockFetchLiveness.mockReset();
});

describe('생존 라벨이 서는 자리', () => {
  it.each([
    ['ready', '깨어 있으면 바로', '조금 전까지 신호를 보고 있었어요. 부르면 알아채요'],
    ['quiet', '조용함', '지금은 신호를 보지 않아요. 부름은 하루 동안 남아요'],
    ['ended', '연결 끊김', '다시 데려와야 부를 수 있어요'],
  ])('%s: 서버의 말이 서고, 낭독은 펼친 글까지 말한다. 본 때와 「응답 없음」은 없다', async (state, text, meaning) => {
    mockFetchLiveness.mockResolvedValue(wire({state}));
    render(<AgentLivenessLabel agentId={AGENT} />, {wrapper});
    expect(await screen.findByTestId('agent-liveness-text')).toHaveTextContent(text);
    const label = screen.getByTestId('agent-liveness').props.accessibilityLabel;
    expect(label).toBe(`${text}. ${meaning}`);
    expect(JSON.stringify(screen.toJSON())).not.toMatch(/응답 없음|분 전|시간/);
  });

  it('옛 서버의 답이면 지금 라벨 그대로다', async () => {
    mockFetchLiveness.mockResolvedValue(wire());
    render(<AgentLivenessLabel agentId={AGENT} />, {wrapper});
    expect(await screen.findByTestId('agent-liveness-text')).toHaveTextContent('응답 없음 2시간');
  });

  it('비서의 상태만 바뀌어도 여럿을 읽는 훅이 새 답을 돌려준다', async () => {
    mockFetchLiveness.mockResolvedValue({...wire(), state: 'quiet', wake: {state: 'quiet', by: 'look'}});
    const {result} = renderHook(() => useAgentLivenessLookup([AGENT]), {wrapper});
    await waitFor(() => expect(result.current(AGENT)?.wake?.state).toBe('quiet'));
    const at = result.current(AGENT)?.lastSignalAtMs;
    mockFetchLiveness.mockResolvedValue({agentMemberId: AGENT, state: 'quiet', lastSignalAtMs: at, wake: {state: 'quiet', by: 'signal', stopped: true}});
    await client.invalidateQueries();
    await waitFor(() => expect(result.current(AGENT)?.wake?.by).toBe('signal'));
  });
});

describe('연결을 관리하는 화면', () => {
  const show = (liveness: unknown) => {
    mockGetConnection.mockResolvedValue({
      connection: {
        id: 'c1', agentMemberId: AGENT, status: 'active', authMode: 'static_bearer', audience: '/v1/mcp/agent-port', approvedChannelIds: [],
        approvedScopes: [], createdAtMs: 1, updatedAtMs: 1, liveness,
      },
    });
    render(<HostedConnectionDetailScreen connection={{connectionId: 'c1', agentMemberId: AGENT, title: '뮤즈'}} onBack={() => {}} />, {wrapper});
    return screen.findByTestId('hosted-detail-status');
  };

  it('상태 문장이 신호와 마지막으로 본 때를 말한다', async () => {
    expect(await show({state: 'quiet', wake: {state: 'quiet', by: 'look', lastLookAtMs: Date.now() - 3 * HOUR - 1000}})).toHaveTextContent(/부름은 하루 동안 남아요 · 마지막으로 본 때 3시간 전$/);
  });

  it('신호의 사실이 없으면 지금 문장 그대로다', async () => {
    expect(await show({state: 'quiet'})).toHaveTextContent(/지금 응답하는지는 따로 표시돼요\.$/);
  });
});

describe('부름 하나의 까닭', () => {
  const run = (extra: Record<string, unknown>) =>
    agentRunProgressFromWire({
      id: '0199aa11-2222-7000-8000-0000000000b1', channelId: CH, agentMemberId: AGENT, triggerMessageId: '0199aa11-2222-7000-8000-0000000000c1',
      status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, queuePosition: 1,
      createdAtMs: Date.now() - 6 * 60_000, updatedAtMs: Date.now(), ...extra,
    });
  const card = (extra: Record<string, unknown>, liveness = wire({state: 'quiet'})) => {
    const signal = signalFromProgress(run(extra))!;
    return buildWorkingCard(ko, {
      signals: new Map([['s', signal]]), nowMs: Date.now(), directory: makeDirectory([]), channels: [], selfMemberId: ME, live: true, liveness,
    });
  };

  it('홈 카드와 바로 시키기가 서버가 준 까닭을 말하고, 오지 않으면 아무 까닭도 없다', () => {
    expect(card({waitingReason: 'earlier_work'})).toMatchObject({liveText: '아직 받지 않았어요', reason: '앞의 일을 하고 있을 수 있어요'});
    expect(card({})?.reason).toBeNull();
    expect(card({}, wire())?.reason).toBe('연결이 꺼져 있을 수 있어요');
    const late = (over: Partial<AskTurns>) => askSay(ko, {phase: 'late', stopped: null, liveness: wire({state: 'quiet'}), ...over} as AskTurns);
    expect(late({waitingReason: 'asking'})).toMatchObject({text: '아직 받지 않았어요', sub: '묻고 있을 수 있어요'});
    expect(late({})?.sub).toBeNull();
    expect(late({liveness: wire()})?.sub).toBe('연결이 꺼져 있을 수 있어요');
  });

  it('가져간 뒤 답 없이 맡은 시간이 끝난 일은 소식이 없다고 말한다', async () => {
    const at = Date.now() - 34 * 60_000;
    const held = {status: 'running', phase: 'running', leaseState: 'stale', queuePosition: undefined, createdAtMs: at, claimedAtMs: at, startedAtMs: at, lastEventAtMs: at};
    expect(card(held)?.detail).toBe('가져간 뒤 34분째 소식이 없어요');
    expect(card(held, wire())?.detail).toBe('34분째 · 마지막 보고 34분 전');
    mockFetchLiveness.mockResolvedValue(wire({state: 'quiet'}));
    render(<RunLedgerSheet progress={run(held)} directory={makeDirectory([])} onClose={() => {}} />, {wrapper});
    await waitFor(() => expect(screen.getByTestId('run-ledger-detail')).toHaveTextContent('가져간 뒤 34분째 소식이 없어요'));
  });
});
