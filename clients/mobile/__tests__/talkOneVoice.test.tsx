import type {Member} from '@momo/core/lib/api';
import {centrifugoAgentChannelName, centrifugoChannelName} from '@momo/core/lib/realtimeEvents';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {nudgeRunProgress, resetRunProgress} from '../src/features/agents/agentRunProgressStore';
import {resetEndedRuns} from '../src/features/agents/endedRuns';
import {markAgentWorking, resetAgentWorking} from '../src/features/agents/workingSignal';
import {stopSendLine} from '../src/features/conversation/sendLine';
import AppShell from '../src/shell/AppShell';
import {__setNonSecretStore} from '../src/storage/kv';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';

// 시험 화면에는 자리가 없다: 기다리는 줄의 자리만 지어 준다.
let mockLineTop: number | null = null;
jest.mock('../src/features/conversation/searchSpread', () => ({
  ...jest.requireActual('../src/features/conversation/searchSpread'),
  frameWithin: () => (mockLineTop === null ? null : {top: mockLineTop, height: 44}),
}));

// 에이전트와 1:1에서 일하는 동안 같은 말은 이름 알약에 한 번만 선다 (#8126, 확정 시안 「일하는 코메토」의 대화 장면). 가짜는 서버의 답과 소켓이 실어 온 것뿐이고,
// 화면 · 신호 · 레일 · 목록은 제품의 것이다. 그래서 어느 자리가 다시 말하기 시작해도 여기서 센 수가 늘어난다.

const WS = '22222222-2222-4222-8222-222222222222';
const ME = '11111111-1111-4111-8111-111111111111';
const COMETTO = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const HERMES = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const TALK = '44444444-4444-4444-8444-444444444444';
const TALK2 = '88888888-4444-4444-8444-444444444444';
const YUN = '11111111-2222-4111-8111-111111111111';
const TAE = '11111111-3333-4111-8111-111111111111';
/** 두 사람과 에이전트 둘의 대화, 세 사람과 코메토의 대화. */
const TWO = '55555555-4444-4444-8444-444444444444';
const THREE = '66666666-4444-4444-8444-444444444444';
const GENERAL = '33333333-3333-4333-8333-333333333333';
const RUN = '0199aa11-2222-7000-8000-0000000000d1';
const NEXT_RUN = '0199aa11-2222-7000-8000-0000000000d2';
const SELF: Member = {id: ME, workspaceId: WS, kind: 'human', displayName: '정하윤', handle: 'hayun'};
const HIDDEN = {includeHiddenElements: true} as const;

type Row = Record<string, unknown>;
let world: {rows: Row[]; runs: Row[]; approvals: Row[]};

const member = (id: string, extra: object) => ({
  id, workspaceId: WS, kind: 'agent', status: 'active', role: 'member', displayName: id, handle: id.slice(0, 4), classification: 'team',
  channelCount: 1, channelIds: [TALK, TALK2, TWO, THREE, GENERAL], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
});
const ROSTER = [
  member(ME, {kind: 'human', role: 'owner', displayName: '정하윤', handle: 'hayun'}),
  member(YUN, {kind: 'human', displayName: '윤서', handle: 'yunseo'}),
  member(TAE, {kind: 'human', displayName: '문태경', handle: 'tae'}),
  member(COMETTO, {displayName: '코메토', handle: 'cometto', defaultIdentity: true, asleep: false, paused: false}),
  member(HERMES, {displayName: 'Hermes', handle: 'hermes'}),
];
const talkWith = (id: string, agent: string) => ({id, workspaceId: WS, kind: 'dm', muted: false, memberIds: [ME, agent]});
const SHARED = [[TWO, [ME, YUN, COMETTO, HERMES]], [THREE, [ME, YUN, TAE, COMETTO]]].map(([id, memberIds]) => ({id, workspaceId: WS, kind: 'dm', muted: false, memberIds}));
const idOf = (seq: number) => `99999999-0000-4000-8000-${String(seq).padStart(12, '0')}`;
const said = (channelId: string, seq: number, author: string, body: string, extra: object = {}): Row => ({
  id: idOf(seq), channelId, seq, hlcTs: seq, hlcCount: 0, authorMemberId: author, type: 'text', body, state: 'sent', createdAtMs: Date.now(), ...extra,
});
/** 서버가 진행을 적는 일(맡긴 일). 우리 워커의 짧은 답에는 이 기록이 없다. */
const work = (channelId: string, agent: string, extra: object = {}): Row => ({
  id: RUN, channelId, agentMemberId: agent, triggerMessageId: idOf(1), triggerSummary: '새해 상자에 넣을 사진 골라 주세요', status: 'running', phase: 'running',
  leaseState: 'live', stepCount: 1, latestStage: '사진 고르는 중', hasWorkItem: false, createdAtMs: Date.now(), startedAtMs: Date.now(), lastEventAtMs: Date.now(), updatedAtMs: Date.now(), ...extra,
});
/** 우리 워커의 줄에서 기다리는 실행. */
const waiting = (channelId: string, agent: string, extra: object = {}): Row => ({
  ...work(channelId, agent), id: NEXT_RUN, triggerMessageId: idOf(2), status: 'queued', phase: 'queued', leaseState: 'none', latestStage: undefined, startedAtMs: undefined, lastEventAtMs: undefined, turnsAhead: 1, ...extra,
});

const json = (status: number, body: unknown) => ({status, ok: status < 300, text: async () => JSON.stringify(body)}) as unknown as Response;
function serve(url: string): Response {
  if (url.includes('/agent-runs/progress')) return json(200, {runs: world.runs.filter(run => url.includes(String(run.channelId)))});
  if (/\/agent-runs\/[^/]+\/events/.test(url)) return json(200, {runId: RUN, events: [{ordinal: 1, kind: 'stage', stage: '사진 고르는 중', createdAtMs: Date.now()}]});
  if (url.includes('/liveness') || url.includes('/agent-dm-delivery') || url.includes('/projects')) return json(404, {error: {code: 'not_found', message: 'not found'}});
  if (url.includes('/messages')) return json(200, {messages: world.rows.filter(row => url.includes(String(row.channelId)))});
  if (url.includes('/roster')) return json(200, {members: ROSTER});
  if (url.includes('/read-state')) return json(200, {read_states: []});
  if (url.includes('/approvals')) return json(200, {approvals: world.approvals});
  if (/\/channels(\?|$)/.test(url)) return json(200, {channels: [{id: GENERAL, workspaceId: WS, kind: 'public', name: '새해 상자', muted: false}, talkWith(TALK, COMETTO), talkWith(TALK2, HERMES), ...SHARED]});
  return json(200, {});
}

interface FakeSub {
  __emit: (event: string, frame: unknown) => void;
  __subscribed: () => void;
}
const sockets = jest.requireMock('centrifuge') as {
  __clients: {getSubscription: (name: string) => FakeSub | null; connect: () => void; disconnect: () => void}[];
  __reset: () => void;
};
const socket = () => sockets.__clients[sockets.__clients.length - 1]!;
const pass = async (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
/** 에이전트의 국면이 실시간으로 온다. */
const frame = async (channelId: string, agent: string, status: string, runId = RUN) => {
  await act(async () => {
    socket().getSubscription(centrifugoAgentChannelName(WS, channelId, agent))?.__emit('publication', {
      data: {type: 'agent.status', v: 1, ts: Date.now(), payload: {run_id: runId, agent_member_id: agent, channel_id: channelId, run_status: status, phase: status === 'running' ? 'thinking' : status}},
    });
  });
};
/** 새 글이 서버에 서고 실시간으로 온다. */
const arrive = async (row: Row) => {
  world.rows.push(row);
  await act(async () => {
    socket().getSubscription(centrifugoChannelName(WS, String(row.channelId)))?.__emit('publication', {
      data: {
        type: 'message.new', v: 1, ts: Date.now(), seq: row.seq,
        payload: {id: row.id, channel_id: row.channelId, seq: row.seq, type: row.type, body: row.body, props: row.props, author_member_id: row.authorMemberId, root_id: row.rootId, hlc_ts: row.seq, hlc_count: 0, created_at_ms: row.createdAtMs},
      },
    });
  });
};
/** 서버의 기록이 바뀌고 앱이 다시 읽는다. */
const read = async (runs: Row[]) => {
  world.runs = runs;
  await act(async () => runs.forEach(run => nudgeRunProgress(String(run.channelId))));
  await pass(400);
};
const answer = (channelId: string, agent: string, seq: number) =>
  arrive(said(channelId, seq, agent, '열두 장 골랐어요', {props: {source: 'agent_worker.final_text.v0', run_id: RUN}}));

let client: QueryClient;
async function openTalk(channelId: string, kind: 'dm' | 'channel' = 'dm'): Promise<void> {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  render(<QueryClientProvider client={client}><AppShell member={SELF} /></QueryClientProvider>);
  fireEvent.press(await screen.findByTestId(`sidebar-row-${kind}:${channelId}`));
  await screen.findByTestId('conversation-pane');
  await screen.findByText('새해 상자에 넣을 사진 골라 주세요');
  await waitFor(() => expect(socket().getSubscription(centrifugoChannelName(WS, channelId))).toBeTruthy());
  await act(async () => socket().getSubscription(centrifugoChannelName(WS, channelId))!.__subscribed());
}

/** 대화 화면에 서 있는 「하고 있다」는 말들. */
const busyWords = () =>
  within(screen.getByTestId('conversation-pane')).queryAllByText(/작업 중|생각 중|실행 중|답하는 중|사진 고르는 중/).map(node => [node.props.children].flat(3).join(''));
/** 부른 글마다의 칸: 자리를 지키거나, 접히는 중이거나, 접혔거나. */
const slots = () =>
  screen.queryAllByTestId('request-thinking-slot', HIDDEN).map(slot => {
    const {minHeight, height} = (StyleSheet.flatten(slot.props.style) ?? {}) as {minHeight?: number; height?: unknown};
    return minHeight !== undefined ? 'open' : height !== undefined ? 'folding' : 'folded';
  });
const row = (agent: string) => screen.queryByTestId(`working-row-${agent}`);
/** 목록을 이만큼 민 자리로 옮긴다. 창은 760, 내용은 2,000이다. */
const scrollTo = async (y: number) => {
  const event = {nativeEvent: {contentOffset: {x: 0, y}, contentSize: {width: 402, height: 2_000}, layoutMeasurement: {width: 402, height: 760}, contentInset: {top: 0, left: 0, bottom: 0, right: 0}, zoomScale: 1}};
  await act(async () => void fireEvent.scroll(screen.getByTestId('timeline-list'), event));
};

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => {
  mockLineTop = null;
  installAppClock();
  sockets.__reset();
  resetAgentWorking();
  resetEndedRuns();
  resetRunProgress();
  const kept = new Map<string, string>();
  __setNonSecretStore({getString: key => kept.get(key), set: (key, value) => void kept.set(key, String(value)), remove: key => kept.delete(key)});
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({accessToken: 'test-access', refreshToken: 'test-refresh', member: SELF, realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket'});
  world = {rows: [said(TALK, 1, ME, '새해 상자에 넣을 사진 골라 주세요'), {...said(TALK2, 1, ME, '새해 상자에 넣을 사진 골라 주세요')}], runs: [], approvals: []};
  globalThis.fetch = jest.fn(async (url: string) => serve(String(url))) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  client.clear();
  resetAgentWorking();
  stopSendLine();
  __setNonSecretStore(null);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const AGENTS = [['코메토', COMETTO, TALK], ['Hermes', HERMES, TALK2]] as const;
const header = () => screen.getByTestId('conversation-info-button');
const dots = () => screen.queryByTestId('typing-bubble', HIDDEN);
const dock = () => screen.queryByTestId('assistant-open');
/** 입력창 위에 글자 줄이 서 있는 동안, 그 뒤로 지나가는 글을 지우는 띠. 줄이 없으면 띠도 없다. */
const wiped = () => screen.queryByTestId('rail-fade') !== null;
const indent = () => StyleSheet.flatten(screen.getByTestId('agent-dm-words', HIDDEN).props.style).paddingLeft;

describe('맨 아래에서 이름 알약은 손으로 올려 읽을 때만 작아진다', () => {
  const list = () => screen.getByTestId('timeline-list');
  const move = (height: number, y: number, event = 'scroll') => {
    fireEvent(list(), event, {nativeEvent: {contentOffset: {x: 0, y}, contentSize: {width: 402, height},
      layoutMeasurement: {width: 402, height: 760}, velocity: {x: 0, y: 0}}});
  };
  it.each([
    ['전송 뒤 자동 이동', [2180]],
    ['긴 답이 자라는 동안', [2040, 2100, 2190, 2260, 2310]],
    ['쓰는 중 줄의 등장과 퇴장', [2056, 2000]],
    ['승인 카드 삽입', [2420]],
  ] as const)('%s', async (_name, heights) => {
    await openTalk(TALK);
    const seated = indent();
    let y = 1240;
    move(2000, y);
    for (const height of heights) {
      act(() => list().props.onContentSizeChange(402, height));
      expect(indent()).toBe(seated);
      move(height, y, 'momentumScrollBegin');
      move(height, y);
      expect(indent()).toBe(seated);
      move(height, (y + height - 760) / 2);
      expect(indent()).toBe(seated);
      y = height - 760;
      move(height, y);
      move(height, y, 'momentumScrollEnd');
      expect(indent()).toBe(seated);
    }
  });
  it('손을 뗀 뒤 이어진 관성만 인정하고 자동으로 바닥에 닿으면 돌아온다', async () => {
    await openTalk(TALK);
    move(2000, 1240);
    const seated = indent();
    move(2000, 1240, 'scrollBeginDrag');
    move(2000, 1220);
    expect(indent()).toBe(seated);
    move(2000, 1220, 'scrollEndDrag');
    move(2000, 1220, 'momentumScrollBegin');
    move(2000, 1200);
    expect(indent()).toBeGreaterThan(seated);
    move(2000, 1200, 'momentumScrollEnd');
    move(2000, 1240);
    expect(indent()).toBe(seated);
    move(2200, 1240);
    expect(indent()).toBe(seated);
  });
});

describe('에이전트 1:1에서 진행은 이름 알약만 말한다', () => {
  it.each(AGENTS)('맡긴 일 — %s의 알약은 상태를, 아래 줄은 하는 일을 말한다', async (name, agent, talk) => {
    world.runs = [work(talk, agent)];
    await openTalk(talk);
    await frame(talk, agent, 'running');
    await pass(400);
    expect(row(agent)).toBeNull();
    expect(header().props.accessibilityLabel).toBe(`${name}, 일하는 중`);
    expect(busyWords()).toEqual([`${name} · 사진 고르는 중`]);
    expect(slots()).toEqual(['folded']);
    expect(dots()).toBeNull();
    fireEvent.press(dock()!);
    expect(screen.queryByTestId('run-ledger-sheet')).toBeNull();
    fireEvent.press(screen.getByTestId('activity-close'));
    fireEvent.press(header());
    fireEvent.press(screen.getByTestId('agent-dm-record'));
    expect(await screen.findByTestId('run-ledger-sheet')).toBeTruthy();
  });

  it.each(AGENTS)('짧은 답 — %s의 이름에서 그만하기를 열고 완료 직후 답이 같은 칸을 받는다', async (name, agent, talk) => {
    await openTalk(talk);
    await frame(talk, agent, 'running');
    await pass(400);
    expect(header().props.accessibilityLabel).toBe(`${name}, 일하는 중`);
    expect(busyWords()).toEqual([]);
    expect(slots()).toEqual(['folded']);
    const slot = screen.getByTestId('typing-slot');
    expect(dots()).toBeTruthy();
    fireEvent.press(header());
    expect(screen.queryByTestId('agent-dm-record')).toBeNull();
    expect(screen.getByTestId(`turn-stop-${agent}-arm`)).toBeTruthy();
    await frame(talk, agent, 'succeeded');
    await answer(talk, agent, 2);
    await pass(400);
    expect(slots()).toEqual(['folded']);
    expect(dots()).toBeNull();
    expect(screen.getByTestId('typing-slot', HIDDEN) === slot).toBe(true);
    expect(within(slot).getByText('열두 장 골랐어요', HIDDEN)).toBeTruthy();
  });

  it('실행 번호가 없는 신호도 답이 차지한 칸을 다음 글에서 다시 열지 않는다', async () => {
    await openTalk(TALK);
    act(() => markAgentWorking({channelId: TALK, memberId: COMETTO, state: 'working', source: 'typing',
      lastActivityAtMs: Date.now(), headlines: []}));
    const slot = screen.getByTestId('typing-slot');
    await arrive(said(TALK, 2, COMETTO, '열두 장 골랐어요'));
    expect(dots()).toBeNull();
    expect(within(slot).getByText('열두 장 골랐어요')).toBeTruthy();
    await arrive(said(TALK, 3, ME, '고마워요'));
    expect(dots()).toBeNull();
  });

  it('들어올 때 이미 일하고 있었어도 한 줄이다', async () => {
    client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
    render(<QueryClientProvider client={client}><AppShell member={SELF} /></QueryClientProvider>);
    await waitFor(() => expect(socket().getSubscription(centrifugoAgentChannelName(WS, TALK, COMETTO))).toBeTruthy());
    await frame(TALK, COMETTO, 'running');
    fireEvent.press(await screen.findByTestId(`sidebar-row-dm:${TALK}`));
    await screen.findByText('새해 상자에 넣을 사진 골라 주세요');
    await pass(400);
    expect(header().props.accessibilityLabel).toBe('코메토, 일하는 중');
    expect(dots()).toBeTruthy();
    expect(busyWords()).toEqual([]);
    expect(slots()).toEqual(['folded']);
  });

  it('보낸 글 아래에 빈칸을 잡지 않는다: 보내는 중에도, 부르는 동안에도, 일이 시작돼도 여느 대화와 같은 자리다 (#8092)', async () => {
    await openTalk(TALK);
    let confirm = () => {};
    const held = new Promise<void>(resolve => { confirm = resolve; });
    const answers = globalThis.fetch as jest.Mock;
    const real = answers.getMockImplementation()!;
    answers.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method !== 'POST' || !String(url).includes('/messages')) return real(url, init);
      await held;
      return json(200, said(TALK, 2, ME, '표지도 골라 주세요'));
    });
    fireEvent.changeText(screen.getByTestId('composer-input'), '표지도 골라 주세요');
    fireEvent.press(screen.getByTestId('composer-send'));
    await pass(50);
    expect(slots()).toEqual(['folded']);
    await act(async () => confirm());
    await pass(400);
    expect(slots()).toEqual(['folded', 'folded']);
    await frame(TALK, COMETTO, 'running');
    expect(slots()).toEqual(['folded', 'folded']);
  });

  it('오래된 실행 신호만으로는 연결 상태를 단정하지 않고 점이 멎는다', async () => {
    world.runs = [work(TALK2, HERMES)];
    await openTalk(TALK2);
    await frame(TALK2, HERMES, 'running');
    await read([work(TALK2, HERMES)]);
    expect(dock()).toBeTruthy();
    await read([work(TALK2, HERMES, {leaseState: 'stale', lastEventAtMs: Date.now() - 4.5 * 60_000})]);
    expect(header().props.accessibilityLabel).toBe('Hermes');
    expect(dock()).toBeNull();
  });

  it('줄이 서 있지 않으면 비켜서지 않는다: 연결이 끊기면 글 곁과 아래가 도로 말하고, 다시 붙으면 한 줄이다', async () => {
    world.runs = [work(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(400);
    const heard = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear();
    await act(async () => socket().disconnect());
    expect(dots()).toBeNull();
    // 글 옆의 칩은 아래 줄이 하는 말을 되풀이하지 않는다(#8092).
    expect(busyWords()).toEqual(['코메토 · 생각 중 · 사진 고르는 중']);
    await act(async () => socket().connect());
    await pass(400);
    expect(header().props.accessibilityLabel).toBe('코메토, 일하는 중');
    await pass(1_000);
    expect(dock()).toBeTruthy();
    // 국면은 그대로다: 끊겼다 붙었다고 같은 말을 또 읽지 않는다.
    expect(heard.mock.calls).toEqual([]);
  });
});

describe('비서의 줄 뒤로 지나가는 글 (#8092)', () => {
  it('줄이 서 있는 동안만 띠가 지운다', async () => {
    await openTalk(TALK);
    expect([dock() !== null, wiped()]).toEqual([false, false]);
    await frame(TALK, COMETTO, 'running');
    await read([work(TALK, COMETTO)]);
    await pass(1_000);
    expect([dock() !== null, wiped()]).toEqual([true, true]);
    world.runs = [];
    await frame(TALK, COMETTO, 'succeeded');
    await pass(4_000);
    expect([dock() !== null, wiped()]).toEqual([false, false]);
  });
});

describe('그대로 말하는 것', () => {
  it('앞에 남은 일은 부른 글 아래에 서고, 제 차례가 되면 접힌다', async () => {
    world.rows.push(said(TALK, 2, ME, '표지도 골라 주세요'));
    world.runs = [waiting(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await frame(TALK, COMETTO, 'queued', NEXT_RUN);
    await pass(400);
    expect(screen.getByTestId('request-waiting-line').props.accessibilityLabel).toBe('코메토 · 앞에 1건');
    // 앞의 일은 줄이 말하고 뒤의 일은 제 칸이 말한다.
    expect(slots()).toEqual(['folded', 'open']);
    world.runs = [];
    await frame(TALK, COMETTO, 'succeeded');
    await frame(TALK, COMETTO, 'running', NEXT_RUN);
    await pass(400);
    expect(screen.queryByTestId('request-waiting-line', HIDDEN)).toBeNull();
    expect(slots()).toEqual(['folded', 'folded']);
    expect(header().props.accessibilityLabel).toBe('코메토, 일하는 중');
    expect(dots()).toBeTruthy();
    expect(busyWords()).toEqual([]);
  });

  it('1:1의 알약이 순서를 말할 때는 글 아래와 입력창 위에서 되풀이하지 않는다', async () => {
    world.rows.push(said(TALK, 2, ME, '표지도 골라 주세요'));
    world.runs = [waiting(TALK, COMETTO, {ours: 'mine'})];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'queued', NEXT_RUN);
    await pass(400);
    expect(screen.queryByTestId('request-waiting-line')).toBeNull();
    const rail = () => [
      screen.queryByTestId('composer-working') !== null,
      screen.queryByTestId('composer-rail') !== null,
    ];
    expect(rail()).toEqual([false, false]);
    expect(wiped()).toBe(dock() !== null);
    expect(screen.getByTestId('conversation-info-button').props.accessibilityLabel).toBe('코메토, 앞의 일을 하는 중');
    mockLineTop = 1_000;
    await scrollTo(700);
    expect(rail()).toEqual([false, false]);
    expect(wiped()).toBe(dock() !== null);
    // 글이 머리나 도크 뒤에 들어가도 입력창 위는 비어 있다.
    await scrollTo(990);
    expect(rail()).toEqual([false, false]);
    expect(wiped()).toBe(dock() !== null);
    await scrollTo(700);
    await scrollTo(340);
    expect(rail()).toEqual([false, false]);
    expect(wiped()).toBe(dock() !== null);
  });

  it('승인을 기다리는 동안에는 줄이 없고 글 아래가 말한다', async () => {
    world.runs = [work(TALK, COMETTO)];
    world.approvals = [{
      id: '55555555-5555-4555-8555-555555555555', workspace_id: WS, run_id: RUN, channel_id: TALK, requested_by: COMETTO, action_type: 'tool_call', status: 'pending',
      expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now(), payload: {},
    }];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(100);
    // 기록은 아직 일하는 중이라 말하지만 카드가 사람을 기다린다: 칸은 열려 있고 틀린 낱말은 적지 않는다.
    expect(row(COMETTO)).toBeNull();
    expect(busyWords()).toEqual([]);
    expect(slots()).toEqual(['open']);
    world.runs = [work(TALK, COMETTO, {status: 'awaiting_approval', phase: 'awaiting_approval'})];
    await act(async () => void (await client.refetchQueries()));
    await pass(31_000);
    expect(screen.getByTestId('request-thinking-line')).toHaveTextContent('코메토 · 승인 필요');
  });
});

// 답이 대화에 바로 서는 곳은 웹과 같은 코어 함수(`dmAnswersInTalk`)가 정한다. 폰에는 부른 글 아래의 장이 없어 답과 갈릴 것은 칩 하나다.
describe('두 사람과 에이전트의 대화 (#8097)', () => {
  const ask = (channelId: string) => said(channelId, 1, ME, '새해 상자에 넣을 사진 골라 주세요');
  const chip = () => screen.queryByTestId('request-status-chip') !== null;
  const start = async (channelId: string, agent = COMETTO) => {
    world.rows.push(ask(channelId));
    world.runs = [work(channelId, agent)];
    await openTalk(channelId);
    await frame(channelId, agent, 'running');
    await pass(400);
  };

  it.each([['코메토', COMETTO], ['Hermes', HERMES]])('%s: 일하는 동안 칩은 비켜서고 맨 아래 줄이 말한다. 답이 서도 칩이 잠깐 되살아나지 않는다', async (_name, agent) => {
    await start(TWO, agent);
    expect([dock() !== null, chip()]).toEqual([true, false]);
    await answer(TWO, agent, 2);
    await frame(TWO, agent, 'succeeded');
    // 서버의 기록은 아직 「일하는 중」이다.
    expect([screen.getByText('열두 장 골랐어요') !== null, chip()]).toEqual([true, false]);
    expect(screen.queryByTestId('thread-rollup')).toBeNull();
    // 둘이 나누는 글마다 빈 칸을 잡아 두지 않는다.
    expect(slots()).toEqual([]);
  });

  it.each([['코메토', COMETTO], ['Hermes', HERMES]])('%s의 일을 입력창 위에서 한 번만 말하고 작은 창으로 연다', async (name, agent) => {
    await start(TWO, agent);
    expect(busyWords()).toEqual([`${name} · 사진 고르는 중`]);
    fireEvent.press(dock()!);
    expect(screen.getByTestId('activity-window')).toBeTruthy();
    fireEvent.press(screen.getByTestId('activity-close'));
    await answer(TWO, agent, 2);
    expect(dock()).toBeNull();
  });

  it('둘이 함께 일하면 한 줄에서 열고, 승인을 기다리면 그쪽을 먼저 말한다', async () => {
    await start(TWO);
    await frame(TWO, HERMES, 'running', NEXT_RUN);
    await pass(400);
    expect(dock()).toHaveTextContent(/\+1/);
    await frame(TWO, HERMES, 'awaiting_approval', NEXT_RUN);
    await pass(400);
    expect(dock()).toHaveTextContent(/Hermes.*승인/);
  });

  // 폭을 알면 한 줄에 드는지 잴 더 긴 문장이 선다. 덧붙일 말이 없으면 잴 것도 없다.
  it.each([['대화', TWO, 'dm', 0, '윤서에게 보낼 메시지'], ['채널', GENERAL, 'channel', 1, '새해 상자에 보낼 메시지']] as const)(
    '빈 입력칸 — %s: 에이전트가 앉은 대화는 누구에게 가는지만 말하고 「@로 부르기」를 덧붙이지 않는다', async (_name, talk, kind, longer, label) => {
      world.rows.push(ask(talk));
      await openTalk(talk, kind);
      await act(async () => void fireEvent(screen.getByTestId('composer-input'), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width: 300, height: 44}}}));
      expect(screen.queryAllByTestId('composer-placeholder-probe', HIDDEN)).toHaveLength(longer);
      expect(screen.getByTestId('composer-input').props.accessibilityLabel).toBe(label);
    });

  it('맨 아래 줄이 없으면 칩이 말한다: 연결이 끊기면 돌아온다', async () => {
    await start(TWO);
    await act(async () => socket().disconnect());
    expect([row(COMETTO), chip()]).toEqual([null, true]);
  });

  it('승인 카드가 먼저 오면 「작업 중」이라고 말하지 않는다', async () => {
    const approval = '55555555-5555-4555-8555-555555555555';
    await start(TWO);
    world.approvals = [{id: approval, workspace_id: WS, run_id: RUN, channel_id: TWO, requested_by: COMETTO, action_type: 'tool_call', status: 'pending', expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now(), payload: {}}];
    await arrive(said(TWO, 2, COMETTO, '올릴까요?', {type: 'approval_request', props: {approval_id: approval, run_id: RUN, action_type: 'tool_call', status: 'pending', intent: '올릴까요?', decision_mode: 'inline', tool_call: {name: 'post'}}}));
    await act(async () => void (await client.refetchQueries()));
    expect([row(COMETTO), chip()]).toEqual([null, false]);
    expect(screen.getAllByTestId('request-bundle-card')).toHaveLength(1);
  });

  it('승인한 뒤에는 카드의 글이 아직 옛것이어도 칩이 말한다: 연결이 끊겨도 아무도 말하지 않는 때가 없다', async () => {
    const approval = '55555555-5555-4555-8555-555555555555';
    const ledger = (status: string) => [{id: approval, workspace_id: WS, run_id: RUN, channel_id: TWO, requested_by: COMETTO, action_type: 'tool_call', status, expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now(), payload: {}}];
    await start(TWO);
    world.approvals = ledger('pending');
    await arrive(said(TWO, 2, COMETTO, '올릴까요?', {type: 'approval_request', props: {approval_id: approval, run_id: RUN, action_type: 'tool_call', status: 'pending', intent: '올릴까요?', decision_mode: 'inline', tool_call: {name: 'post'}}}));
    await act(async () => void (await client.refetchQueries()));
    // 결정됐고 일이 이어진다. 카드 글의 상태는 아직 「대기」다.
    world.approvals = ledger('approved');
    await act(async () => void (await client.refetchQueries()));
    await frame(TWO, COMETTO, 'running');
    await act(async () => socket().disconnect());
    expect([row(COMETTO), chip()]).toEqual([null, true]);
  });

  it('답을 스레드에 다는 옛 서버: 부른 글의 답글 줄이 그 답으로 간다', async () => {
    await start(TWO);
    await arrive(said(TWO, 2, COMETTO, '열두 장 골랐어요', {rootId: idOf(1), props: {source: 'agent_worker.final_text.v0', run_id: RUN}}));
    await frame(TWO, COMETTO, 'succeeded');
    expect(screen.getByTestId('thread-rollup')).toHaveTextContent(/답글 1개/);
  });

});

// 채널과 여럿의 대화도 맨 아래 줄이 말한다(#8126). 답은 스레드에 서지만, 하는 일은 대화에서 한 번만 말한다.
describe('채널', () => {
  it('3분을 지나도 가져가지 않으면 입력창에서만 알리고 글 아래 경고는 없다', async () => {
    world.rows.push(said(GENERAL, 1, ME, '새해 상자에 넣을 사진 골라 주세요'));
    world.runs = [waiting(GENERAL, HERMES, {id: RUN, triggerMessageId: idOf(1), queuePosition: 1, turnsAhead: undefined,
      createdAtMs: Date.now() - 179000})];
    await openTalk(GENERAL, 'channel');
    await frame(GENERAL, HERMES, 'queued');
    await pass(400);
    expect(dock()).toBeNull();
    await pass(2000);
    expect(dock()).toHaveTextContent(/아직 못 봤어요/);
    expect(screen.queryByTestId('assistant-recall')).toBeNull();
    await pass(125000);
    expect(dock()).toHaveTextContent(/아직 못 봤어요/);
    expect(screen.queryByTestId('message-run-status-headline')).toBeNull();
    expect(screen.queryByTestId('request-status-chip')).toBeNull();
  });

  it('채널에서도 끝난 코메토의 실제 한 일을 그 글의 작은 창으로 연다', async () => {
    const now = Date.now();
    world.rows.push(said(GENERAL, 1, ME, '새해 상자에 넣을 사진 골라 주세요'));
    world.runs = [work(GENERAL, COMETTO, {phase: 'succeeded', status: 'succeeded', leaseState: 'none',
      createdAtMs: now - 30000, startedAtMs: now - 20000, finishedAtMs: now})];
    globalThis.fetch = jest.fn(async (input: string) => String(input).includes('/agent-runs/' + RUN + '/events')
      ? json(200, {runId: RUN, activityTally: [{kind: 'search', completed: 2, failed: 0}],
        events: [{ordinal: 1, kind: 'stage', stage: '시작: 요청 확인', createdAtMs: now - 20000}]})
      : serve(String(input))) as unknown as typeof fetch;
    await openTalk(GENERAL, 'channel');
    await pass(1000);
    expect(screen.queryByTestId('request-thinking-chip-body')).toHaveTextContent('1분 미만 · 찾기 2');
    fireEvent.press(screen.getByTestId('request-thinking-line'));
    expect(within(screen.getByTestId('activity-window')).getByText('요청을 읽었어요')).toBeTruthy();
  });

  const chips = () => screen.queryAllByTestId('request-status-chip').map(chip => chip.props.accessibilityLabel as string);
  const start = async (channelId = GENERAL, runs = [work(channelId, HERMES)]) => {
    world.rows.push(said(channelId, 1, ME, '새해 상자에 넣을 사진 골라 주세요'));
    world.runs = runs;
    await openTalk(channelId, channelId === GENERAL ? 'channel' : 'dm');
    for (const run of runs) await frame(channelId, String(run.agentMemberId), 'running', String(run.id));
    await pass(400);
  };

  it.each([['코메토', COMETTO, GENERAL], ['Hermes', HERMES, GENERAL], ['세 사람과 코메토', COMETTO, THREE]])(
    '%s의 일은 한 번만 서고 작은 창에서 그만둘 수 있다', async (_name, agent, channelId) => {
      await start(channelId, [work(channelId, agent)]);
      expect(busyWords()).toEqual([expect.stringMatching(/사진 고르는 중$/)]);
      expect(chips()).toEqual([]);
      expect(row(agent)).toBeNull();
      fireEvent.press(dock()!);
      expect(screen.getByTestId('activity-window')).toBeTruthy();
      expect(screen.queryByTestId('composer-working-sheet')).toBeNull();
      expect(screen.getByTestId(`turn-stop-${agent}-arm`)).toBeTruthy();
      expect(screen.queryByTestId('run-ledger-sheet')).toBeNull();
    });

  it('답글이 이미 달린 부탁도 한 번이다: 승인 뒤에 이어서 하는 일을 답글 줄이 되풀이하지 않는다', async () => {
    world.rows.push(said(GENERAL, 2, HERMES, '먼저 여섯 장이에요', {rootId: idOf(1)}));
    await start();
    expect(screen.getByTestId('thread-rollup')).toHaveTextContent(/답글 1개/);
    expect([busyWords(), chips(), screen.queryByTestId('thread-work-chip')]).toEqual([['Hermes · 사진 고르는 중'], [], null]);
  });

  it('에이전트 둘이 함께 일하면 한 줄에서 둘의 일을 연다', async () => {
    await start(GENERAL, [work(GENERAL, COMETTO), work(GENERAL, HERMES, {id: NEXT_RUN, latestStage: '표지 고르는 중'})]);
    expect(chips()).toEqual([]);
    expect(dock()).toHaveTextContent(/\+1/);
    fireEvent.press(dock()!);
    const groups = within(screen.getByTestId('activity-window'));
    expect(groups.getByText('사진 고르는 중')).toBeTruthy();
    expect(groups.getByText('표지 고르는 중')).toBeTruthy();
  });

  it('한 에이전트가 두 글의 일을 함께 하면 줄은 하나라, 어느 글의 일인지 칩이 남아 말한다', async () => {
    world.rows.push(said(GENERAL, 2, YUN, '표지도 골라 주세요'));
    await start(GENERAL, [work(GENERAL, HERMES), work(GENERAL, HERMES, {id: NEXT_RUN, triggerMessageId: idOf(2)})]);
    expect([dock() !== null, chips()]).toEqual([true, ['Hermes 에이전트가 작업 중이에요.', 'Hermes 에이전트가 작업 중이에요.']]);
  });

  it('줄이 서 있지 않으면 칩과 입력창 위가 말한다: 연결이 끊기면 돌아온다', async () => {
    await start();
    await act(async () => socket().disconnect());
    expect([row(HERMES), chips().length, screen.queryByTestId('composer-working-stale') !== null]).toEqual([null, 1, true]);
  });

  it('답이 스레드에 서는 순간 줄이 걷힌다: 끝났다는 소식을 기다리지 않는다', async () => {
    await start();
    await arrive(said(GENERAL, 2, HERMES, '열두 장 골랐어요', {rootId: idOf(1), props: {source: 'agent_worker.final_text.v0', run_id: RUN}}));
    expect(dock()).toBeNull();
  });
});

// 처음 여는 대화의 꾹 누르기 안내는 맨 아래 글 위에 떠 있다(#8126).
it('꾹 누르기 안내는 새 글이 오는 그 장에 비켜선다', async () => {
  await openTalk(TALK);
  await pass(300);
  expect(screen.getByTestId('long-press-hint')).toBeTruthy();
  await arrive(said(TALK, 2, COMETTO, '열두 장 골랐어요'));
  expect(screen.queryByTestId('long-press-hint')).toBeNull();
});

// 승인 카드는 서버의 진행 기록보다 먼저 온다. 기록은 30초마다 다시 읽으므로 그것을 기다리면 부른 글 아래가 빈다(#8126).
describe('승인이 필요해진 순간', () => {
  const APPROVAL = '55555555-5555-4555-8555-555555555555';
  const card = (channelId: string, status = 'pending', extra: object = {}): Row => said(channelId, 2, COMETTO, '올릴까요?', {
    type: 'approval_request', props: {approval_id: APPROVAL, run_id: RUN, action_type: 'tool_call', status, intent: '올릴까요?', decision_mode: 'inline', tool_call: {name: 'post'}}, ...extra,
  });
  const ledger = (channelId: string) => [{
    id: APPROVAL, workspace_id: WS, run_id: RUN, channel_id: channelId, requested_by: COMETTO, action_type: 'tool_call', status: 'pending',
    expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now(), payload: {},
  }];
  const reads = (what: string) => (globalThis.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes(what)).length;
  const chip = () => screen.queryByTestId('request-status-chip');
  /** 결정은 받지만 목록은 다시 읽지 못한다. */
  const loseLedger = () => {
    const answers = globalThis.fetch as jest.Mock;
    const real = answers.getMockImplementation()!;
    answers.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/decision')) return json(200, {approvalId: APPROVAL, status: 'approved', decidedBy: ME, decidedAtMs: Date.now()});
      if (String(url).includes('/approvals')) return json(503, {error: {code: 'unavailable', message: 'unavailable'}});
      return real(url, init);
    });
  };

  it('1:1: 카드가 선 그 장에 맨 아래 줄과 글 아래 줄·칩이 걷히고 카드 하나만 「승인 필요」를 말한다', async () => {
    world.runs = [work(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(2_000);
    expect(slots()).toEqual(['folded']);
    // 승인 목록도 진행 기록도 아직 모른다. 시계는 가지 않았다.
    await arrive(card(TALK));
    expect([dots(), chip(), slots(), busyWords()]).toEqual([null, null, ['folded'], []]);
    expect(screen.getAllByTestId('request-bundle-card')).toHaveLength(1);
    expect(screen.getAllByText(/승인 필요/)).toHaveLength(1);
    // 목록과 기록이 따라와도 카드 하나만 말한다.
    world.approvals = ledger(TALK);
    await pass(1_000);
    expect([chip(), slots()]).toEqual([null, ['folded']]);
    expect(screen.getAllByText(/승인 필요/)).toHaveLength(1);
  });

  it('카드가 오면 진행 기록도 그 자리에서 다시 읽는다', async () => {
    world.runs = [work(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(2_000);
    const before = reads('/agent-runs/progress');
    await arrive(card(TALK));
    await pass(50);
    expect(reads('/agent-runs/progress')).toBe(before + 1);
  });

  it('채널: 부른 글 곁의 칩이 그 장에 「승인 필요」가 된다', async () => {
    world.rows.push(said(GENERAL, 1, ME, '새해 상자에 넣을 사진 골라 주세요'));
    world.runs = [work(GENERAL, COMETTO)];
    await openTalk(GENERAL, 'channel');
    await frame(GENERAL, COMETTO, 'running');
    await pass(2_000);
    expect(chip()).toBeNull();
    await arrive(card(GENERAL, 'pending', {rootId: idOf(1)}));
    expect(chip()).toHaveTextContent('승인 필요');
    expect(row(COMETTO)).toBeNull();
  });

  it('에이전트를 부르는 허락은 제 줄이 말한다: 하던 일이 「승인 필요」로 바뀌지 않는다', async () => {
    world.runs = [work(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(2_000);
    await arrive(said(TALK, 2, COMETTO, 'Hermes 들이기 허락을 기다려요', {type: 'approval_request', props: {
      approval_id: APPROVAL, run_id: RUN, action_type: 'workspace_action', status: 'pending', title: '에이전트를 이 대화에 들이기', origin: 'dm_agent_admission', decision_mode: 'open',
      dm_admission_id: APPROVAL, agent_member_id: HERMES, requested_by: ME, waiting_member_ids: [YUN], target_member_id: YUN, action: {id: 'dm.agent.admit', required_role: 'dm_participant', target_member_id: YUN, rows: []},
    }}));
    expect([dock() !== null, screen.queryAllByText(/승인 필요/)]).toEqual([true, []]);
  });

  it('승인 목록을 다시 읽은 뒤에는 목록만 믿는다: 이미 끝난 승인이면 하던 일을 말한다', async () => {
    world.runs = [work(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(2_000);
    await arrive(card(TALK));
    await pass(1_000);
    expect([dock() !== null, header().props.accessibilityLabel]).toEqual([true, '코메토, 일하는 중']);
  });

  it('여기서 승인하면 목록을 다시 읽지 못해도 「승인 필요」가 바로 걷힌다', async () => {
    world.runs = [work(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(2_000);
    world.approvals = ledger(TALK);
    await arrive(card(TALK));
    await pass(1_000);
    expect(screen.getAllByText(/승인 필요/)).toHaveLength(1);
    loseLedger();
    // 목록이 도착해 단추가 선 시점부터 보호 시간을 센다.
    await pass(1_000);
    fireEvent.press(screen.getByTestId(`card-approval-${APPROVAL}-approve`));
    await pass(1_000);
    // 실행 소식이 없으므로 승인한 사실만 카드 한 곳에서 말한다.
    expect(screen.queryAllByText(/승인 필요/)).toHaveLength(0);
    expect(chip()).toBeNull();
    expect(busyWords()).toEqual([]);
    expect(screen.getByTestId('request-bundle-sentence')).toHaveTextContent(/^승인함$/);
  });

  it('기한이 지나면 목록에 남아 있어도 기다림이 아니다', async () => {
    world.runs = [work(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(2_000);
    const until = Date.now() + 5_000;
    world.approvals = ledger(TALK).map(each => ({...each, expires_at_ms: until}));
    await arrive(card(TALK));
    await pass(1_000);
    expect([dots(), slots()]).toEqual([null, ['folded']]);
    await pass(5_000);
    await pass(2_000);
    expect([dock() !== null, slots(), chip()]).toEqual([true, ['folded'], null]);
  });

  it('부른 글의 스레드를 열어 두었으면 그 안의 줄도 그 장에 바뀐다', async () => {
    world.rows.push(said(GENERAL, 1, ME, '새해 상자에 넣을 사진 골라 주세요'), said(GENERAL, 3, COMETTO, '먼저 여섯 장이에요', {rootId: idOf(1)}));
    world.runs = [work(GENERAL, COMETTO)];
    await openTalk(GENERAL, 'channel');
    await frame(GENERAL, COMETTO, 'running');
    await pass(2_000);
    fireEvent.press(screen.getByTestId('thread-rollup'));
    await pass(2_000);
    expect([screen.queryByTestId('thread-header-overlay') !== null, screen.queryAllByText(/승인 필요/)]).toEqual([true, []]);
    await arrive({...card(GENERAL, 'pending', {rootId: idOf(1)}), id: idOf(4), seq: 4});
    expect(screen.getByTestId('request-thinking-line')).toHaveTextContent('코메토 · 승인 필요');
  });

  it.each([['읽었고 거기 없다', false], ['못 읽었다', true]])('대화를 열 때 이미 있던 카드는 글이 「대기」여도 기다림이 아니다: 목록을 %s', async (_name, lost) => {
    if (lost) loseLedger();
    world.rows.push(card(TALK));
    world.runs = [work(TALK, COMETTO)];
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await pass(400);
    expect([dock() !== null, header().props.accessibilityLabel]).toEqual([true, '코메토, 일하는 중']);
  });
});

describe('끝나는 순간', () => {
  it.each(AGENTS)('%s의 답이 오면 진행은 걷히고 한 일이 없으면 요약도 없다', async (_name, agent, talk) => {
    world.runs = [work(talk, agent)];
    await openTalk(talk);
    await frame(talk, agent, 'running');
    await pass(400);
    expect(dock()).toBeTruthy();
    await answer(talk, agent, 2);
    expect(dock()).toBeNull();
    expect(screen.queryByTestId('request-thinking-line')).toBeNull();
    expect(dots()).toBeNull();
    expect(screen.getByText('열두 장 골랐어요')).toBeTruthy();
    const now = Date.now();
    world.runs = [work(talk, agent, {status: 'succeeded', phase: 'succeeded', leaseState: 'none', startedAtMs: now - 20_000, finishedAtMs: now})];
    await frame(talk, agent, 'succeeded');
    await pass(300);
    expect(screen.queryByTestId('request-thinking-line')).toBeNull();
    expect(busyWords()).toEqual([]);
  });

  it('낭독은 국면마다 한 번이다: 시작은 이름 알약이, 끝은 답 곁의 한 줄이 말한다', async () => {
    const heard = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    await openTalk(TALK);
    heard.mockClear();
    await frame(TALK, COMETTO, 'queued');
    await frame(TALK, COMETTO, 'running');
    await read([work(TALK, COMETTO)]);
    await answer(TALK, COMETTO, 2);
    await frame(TALK, COMETTO, 'succeeded');
    await read([work(TALK, COMETTO, {status: 'succeeded', phase: 'succeeded', leaseState: 'none', finishedAtMs: Date.now()})]);
    await pass(5_000);
    expect(heard.mock.calls.map(([words]) => words)).toEqual(['코메토, 부르는 중', '코메토, 일하는 중', '코메토 · 끝']);
  });

  it('종료 신호를 놓쳐도 다시 읽은 성공 직후 온 답은 진행과 겹치지 않는다', async () => {
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await read([work(TALK, COMETTO)]);
    await pass(1_000);
    expect(dock()).toBeTruthy();
    await read([work(TALK, COMETTO, {status: 'succeeded', phase: 'succeeded', leaseState: 'none', finishedAtMs: Date.now()})]);
    await answer(TALK, COMETTO, 2);
    expect(dock()).toBeNull();
    expect(screen.getByText('열두 장 골랐어요')).toBeTruthy();
  });

  it('끝났다는 소식을 놓치고 다시 읽은 기록으로 알았어도 끝을 읽는다', async () => {
    await openTalk(TALK);
    await frame(TALK, COMETTO, 'running');
    await read([work(TALK, COMETTO)]);
    const heard = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear();
    await read([work(TALK, COMETTO, {status: 'succeeded', phase: 'succeeded', leaseState: 'none', finishedAtMs: Date.now()})]);
    expect(heard.mock.calls).toEqual([['코메토 · 끝']]);
  });
});
