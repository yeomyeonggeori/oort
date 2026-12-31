import {aiConsentOff} from '@momo/core/testkit';
import {WAITING_REREAD_MS} from '@momo/core/features/agents/ourRuns';
import {LINK_ONCE_LEAD} from '@momo/core/features/approvals/secretOnce';
import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import type {Member} from '@momo/core/lib/api';
import {centrifugoAgentChannelName} from '@momo/core/lib/realtimeEvents';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Animated, AppState, Dimensions, Keyboard, Linking, ScrollView, StyleSheet, TextInput, type AppStateStatus} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import * as runProgress from '../src/features/agents/agentRunProgressStore';
import {seedEndedRuns} from '../src/features/agents/endedRuns';
import {clearAgentWorking, markAgentWorking, resetAgentWorking} from '../src/features/agents/workingSignal';
import {ASK_LAYER, ASK_PEEK} from '../src/design/tokens';
import {ASK_FACE_SPRING, ASK_MENU, ASK_TAG_SEEN, ASK_TAG_SPRING, PEEK_BUSY_MS, PEEK_DOT_MS, PEEK_GREET_MS, PEEK_SINK_MS} from '../src/design/motion';
import type {DictationEnd, DictationEvents, DictationPermission, MomoDictationNative} from '../src/lib/dictation';
import {KEYBOARD_EASING} from '../src/lib/useKeyboard';
import * as channelRail from '../src/realtime/channelRail';
import {viewedConversation} from '../src/push/viewedConversation';
import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {stopSendLine} from '../src/features/conversation/sendLine';
import {AHEAD_REREAD_MS, CUT_WAIT_MS, ENDED_WAIT_MS, SLOW_ANSWER_MS} from '../src/features/quickAsk/useAskTurns';
import AppShell from '../src/shell/AppShell';
import {SHELL, tabWidthFor} from '../src/shell/ShellChrome';
import {rememberServer} from '../src/storage/knownServer';
import {__setNonSecretStore} from '../src/storage/kv';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';

// 폰의 「코메토에게 시키기」 (#8125 · #8126, 확정 시안 phone-1228 1 A): 하단 줄의 부르기 칸 → 층 → 1:1 로 보내기 → 답과 승인이 그 층 안에.
// 셸 · 보내기 줄 · 타임라인 · 승인 카드는 제품의 것이고 서버만 가짜다.

/** 받아쓰기의 네이티브 자리. 시험마다 새로 앉힌다. `null` 이면 그 부품이 없는 앱이다. */
let mockVoice: MomoDictationNative | null = null;
jest.mock('../src/lib/dictation', () => ({
  ...jest.requireActual('../src/lib/dictation'),
  get dictationNative() {
    return mockVoice;
  },
}));

const WS = '22222222-2222-4222-8222-222222222222';
const ME = '11111111-1111-4111-8111-111111111111';
const COMETTO = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const HELPER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const GENERAL = '33333333-3333-4333-8333-333333333333';
const DM = '44444444-4444-4444-8444-444444444444';
/** Hermes 와의 1:1. 글의 차례는 대화마다 따로라 일부러 작은 수에서 시작한다. */
const DM2 = '88888888-4444-4444-8444-444444444444';
/** 코메토도 Hermes 도 아닌 셋째 에이전트와 그 1:1. */
const SCOUT = 'cccccccc-1111-4111-8111-cccccccccccc';
const DM3 = '77777777-4444-4444-8444-444444444444';
const APPROVAL = '55555555-5555-4555-8555-555555555555';
const SELF: Member = {id: ME, workspaceId: WS, kind: 'human', displayName: '한지후', handle: 'jihu'};

interface World {
  members: object[];
  rows: Record<string, unknown>[];
  /** Hermes 와의 1:1 에 있는 글. */
  rows2: Record<string, unknown>[];
  /** 셋째 에이전트와의 1:1 에 있는 글. */
  rows3: Record<string, unknown>[];
  /** 처음부터 있던 1:1 (채널 목록에 있다). */
  dms: string[];
  /** 이 1:1 로 말이 가는가(`agent-dm-delivery`). 없으면 길이 없는 서버다. */
  delivery: {state: string; ownerMemberId?: string} | null;
  /** 이 채널의 일의 원장. */
  runs: Record<string, unknown>[];
  liveness: string | null;
  /** 옮긴 읽음: 대화와 차례. */
  reads: [string, number][];
  /** 서버가 아는 읽은 자리. */
  readTo: Record<string, number>;
  sent: string[];
  /** 원장에서 기다리는 승인. */
  waits: string[];
  /** 결정이 간 승인과 방향. */
  decided: [string, boolean][];
  opened: number;
  /** 1:1 을 연 상대, 차례대로. */
  dmWith: string[];
  dmFails: boolean;
  /** 1:1 을 여는 답을 이때까지 붙든다. */
  dmHeld: Promise<void> | null;
  /** 승인할 때 함께 오는, 한 번만 보이는 값. */
  secret: string | null;
  answer: ((seq: number) => Record<string, unknown> | Record<string, unknown>[]) | null;
  /** 서버에 적힌 내 에이전트. `absent` 는 길이 없는 옛 서버다. */
  mainAgent: string | null | 'absent';
  mainAgentPuts: (string | null)[];
  mainAgentPutStatus: number;
  /** 명부의 답을 이때까지 붙든다. */
  rosterHeld: Promise<void> | null;
  /** 명부 읽기가 실패한다(오프라인 · 서버 5xx). */
  rosterFails?: boolean;
  /** 업무가 켜진 서버다: 하단 줄에 「내 업무」 칸이 있다. */
  workOn: boolean;
  /** 이때까지 그 답을 붙든다. */
  decisionHeld?: Promise<void>;
  approvalsHeld?: Promise<void>;
  mainAgentHeld?: Promise<void>;
  /** 1:1 이 방금 생겼다. */
  dmCreated?: boolean;
  /** 가장 새 글 하나(`limit=1`)를 읽지 못한다. */
  newestFails?: boolean;
}
let world: World;

const member = (id: string, extra: object) => ({
  id, workspaceId: WS, kind: 'agent', status: 'active', role: 'member', displayName: id, handle: id.slice(0, 4),
  channelCount: 1, channelIds: [GENERAL], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
});
const cometto = (extra: object = {}) =>
  member(COMETTO, {displayName: '코메토', handle: 'cometto', defaultIdentity: true, asleep: false, paused: false, classification: 'team', ...extra});
const helper = member(HELPER, {displayName: 'Hermes', handle: 'hermes', classification: 'team'});
const scout = member(SCOUT, {displayName: '그록봇', handle: 'grokbot', classification: 'team'});
const row = (seq: number, author: string, body: string, extra: object = {}): Record<string, unknown> => ({
  id: `99999999-0000-4000-8000-${String(seq).padStart(12, '0')}`, channelId: DM, seq, hlcTs: seq, hlcCount: 0,
  authorMemberId: author, type: 'text', body, state: 'sent', createdAtMs: Date.now(), ...extra,
});

function json(status: number, body: unknown): Response {
  return {status, ok: status < 300, text: async () => JSON.stringify(body)} as unknown as Response;
}

const row2 = (seq: number, author: string, body: string, extra: object = {}) =>
  row(seq, author, body, {id: `99999999-0000-4000-8000-2${String(seq).padStart(11, '0')}`, channelId: DM2, ...extra});
/** 서버가 「전하지 못했다」고 남기는 줄(`hosted_notice.rs`). */
const skipped = (seq: number, reason: string, body: string) =>
  row2(seq, HELPER, body, {type: 'system', props: {kind: 'agent_hosted_skip', source: 'server.hosted_agent.notice.v1', reason}});
const row3 = (seq: number, author: string, body: string) =>
  row(seq, author, body, {id: `99999999-0000-4000-8000-3${String(seq).padStart(11, '0')}`, channelId: DM3});
const storeOf = (channelId: string) => (channelId === DM2 ? world.rows2 : channelId === DM3 ? world.rows3 : world.rows);
const DM_OF: Readonly<Record<string, string>> = {[COMETTO]: DM, [HELPER]: DM2, [SCOUT]: DM3};

/** 구독한 자리에 새 글을 건네는 가짜 실시간. */
let ears: {channelId: string; onMessage: (event: object) => void}[] = [];
/** 새 글이 서버에 서고 실시간으로 온다. */
async function arrive(made: Record<string, unknown>): Promise<void> {
  const channelId = String(made.channelId);
  storeOf(channelId).push(made);
  await act(async () => {
    for (const ear of ears.filter(each => each.channelId === channelId)) {
      ear.onMessage({
        type: 'message.new', v: 1, ts: Date.now(), seq: made.seq,
        payload: {
          id: made.id, channel_id: channelId, seq: made.seq, type: made.type, body: made.body, props: made.props,
          author_member_id: made.authorMemberId, hlc_ts: made.seq, hlc_count: 0, created_at_ms: made.createdAtMs,
        },
      });
    }
  });
}
/** 에이전트가 이 대화에서 무엇을 하고 있다고 레일이 알린다. */
const turnOf = (memberId: string, channelId: string, extra: Partial<Parameters<typeof markAgentWorking>[0]> = {}) =>
  act(() => markAgentWorking({
    memberId, channelId, state: 'working', source: 'run', runId: `run-${memberId.slice(0, 4)}`, headlines: [], lastActivityAtMs: Date.now(), ...extra,
  }));
type ServerFacts = NonNullable<Parameters<typeof markAgentWorking>[0]['server']>;
const facts = (extra: Partial<ServerFacts>): ServerFacts => ({phase: 'queued', leaseState: 'none', queuedAtMs: Date.now(), ...extra});

function installFetch(): void {
  globalThis.fetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/members/me/main-agent')) {
      if (world.mainAgent === 'absent') return json(404, {error: {code: 'not_found', message: 'not found'}});
      if (method === 'PUT') {
        const {agentMemberId} = JSON.parse(String(init?.body)) as {agentMemberId: string | null};
        world.mainAgentPuts.push(agentMemberId);
        if (world.mainAgentPutStatus !== 200) return json(world.mainAgentPutStatus, {error: {message: 'nope'}});
        world.mainAgent = agentMemberId;
      } else await world.mainAgentHeld;
      return json(200, {agentMemberId: world.mainAgent});
    }
    if (url.endsWith('/dms') && method === 'POST') {
      world.opened += 1;
      world.dmWith.push((JSON.parse(String(init?.body)) as {memberId: string}).memberId);
      await world.dmHeld;
      if (world.dmFails) throw new TypeError('Network request failed');
      return json(200, {created: world.dmCreated === true, channel: dmWith(DM_OF[world.dmWith[world.dmWith.length - 1] ?? ''] ?? DM)});
    }
    if (url.includes('/agent-dm-delivery')) {
      if (world.delivery === null || !url.includes(DM2)) return json(404, {error: {code: 'not_found', message: 'not found'}});
      return json(200, {agentMemberId: HELPER, ownerMemberId: null, ...world.delivery});
    }
    if (url.includes('/liveness')) return world.liveness === null ? json(404, {error: {code: 'not_found', message: 'not found'}}) : json(200, {agentMemberId: HELPER, state: world.liveness});
    if (url.includes('/agent-runs/progress')) return json(200, {runs: url.includes(DM2) ? world.runs : []});
    if (url.includes('/read-state') && method === 'PUT') {
      const channelId = /channels\/([^/]+)\/read-state/.exec(url)?.[1] ?? '?';
      const body = JSON.parse(String(init?.body)) as Record<string, number>;
      world.reads.push([channelId, Number(body.last_read_seq ?? body.lastReadSeq)]);
      return json(200, {});
    }
    if (url.includes('/decision')) {
      const body = JSON.parse(String(init?.body)) as {approve: boolean};
      const id = /approvals\/([^/]+)\/decision/.exec(url)?.[1] ?? '?';
      world.decided.push([id, body.approve]);
      await world.decisionHeld;
      return json(200, {
        approval_id: id, status: body.approve ? 'approved' : 'rejected', decided_by: ME, decided_at_ms: Date.now(),
        ...(world.secret === null ? {} : {result: {actionId: 'agent.invite', secretOnce: {kind: 'pairing_code', value: world.secret}}}),
      });
    }
    if (url.includes('/messages') && method === 'POST') {
      const body = (JSON.parse(String(init?.body)) as {body: string}).body;
      world.sent.push(body);
      const there = [DM2, DM3].find(each => url.includes(each)) ?? DM;
      const store = storeOf(there);
      const sent = ({[DM2]: row2, [DM3]: row3}[there] ?? row)(store.length + 1, ME, body);
      store.push(sent);
      if (world.answer) store.push(...[world.answer(store.length + 1)].flat());
      return json(200, sent);
    }
    const dm = [DM, DM2, DM3].find(each => url.includes(`/channels/${each}/messages`));
    if (dm !== undefined) {
      const store = storeOf(dm);
      const after = /after=(\d+)/.exec(url)?.[1];
      if (world.newestFails && /limit=1(&|$)/.test(url)) return json(503, {error: {message: 'nope'}});
      const page = after !== undefined ? store.filter(each => Number(each.seq) > Number(after)) : /limit=1(&|$)/.test(url) ? store.slice(-1) : store;
      return json(200, {messages: page});
    }
    if (url.includes('/messages')) return json(200, {messages: []});
    if (url.includes('/roster')) {
      await world.rosterHeld;
      if (world.rosterFails) return json(503, {error: {message: 'nope'}});
      return json(200, {members: [member(ME, {kind: 'human', role: 'owner', displayName: '한지후', handle: 'jihu'}), ...world.members]});
    }
    if (url.includes('/channels')) {
      return json(200, {channels: [{id: GENERAL, workspaceId: WS, kind: 'public', name: 'general', muted: false}, ...world.dms.map(dmWith)]});
    }
    if (url.includes('/read-state')) {
      return json(200, {read_states: Object.entries(world.readTo).map(([channel_id, seq]) => ({channel_id, last_read_seq: seq, latest_seq: seq, unread_count: 0, mention_count: 0}))});
    }
    if (url.includes('/approvals')) {
      await world.approvalsHeld;
      return json(200, {approvals: world.waits.filter(id => !world.decided.some(([done]) => done === id)).map(id => ({
        id, workspace_id: WS, run_id: 'r1', channel_id: DM, requested_by: COMETTO, action_type: 'workspace_action', status: 'pending',
        expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now() - 1000, payload: {},
      }))});
    }
    const consent = aiConsentOff(url, init?.method);
    if (consent) return json(200, consent);
    if (url.includes('/inbox')) return json(404, {error: {code: 'not_found', message: 'not found'}});
    if (url.includes('/projects')) return world.workOn ? json(200, {projects: []}) : json(404, {error: {code: 'not_found', message: 'not found'}});
    return json(200, {});
  }) as unknown as typeof fetch;
}

const dmWith = (id: string) => ({
  id, workspaceId: WS, kind: 'dm', muted: false, memberIds: [ME, Object.keys(DM_OF).find(each => DM_OF[each] === id) ?? COMETTO],
});

let client: QueryClient | null = null;
function mountShell(): void {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  render(
    <QueryClientProvider client={client}>
      <AppShell member={SELF} />
    </QueryClientProvider>,
  );
}
async function renderShell(): Promise<void> {
  mountShell();
  await waitFor(() => expect(client?.getQueryData(['roster', WS])).toBeTruthy());
}

const HIDDEN = {includeHiddenElements: true} as const;
async function openAsk(): Promise<void> {
  await renderShell();
  fireEvent.press(await screen.findByTestId('shell-ask'));
  await screen.findByTestId('quick-ask-input');
}
const pass = async (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const typed = () => screen.getByTestId('quick-ask-input').props.value;
/** 빈 곳을 누른다. 층은 코메토가 돌아가는 동안(240ms) 남아 있다. */
async function tapAway(): Promise<void> {
  // 층을 연 손짓의 두 번째 톡으로는 닫히지 않는다.
  await pass(CONFIRM_ARM_MS);
  fireEvent.press(screen.getByTestId('quick-ask-close'));
  await pass(400);
}
const layer = () => screen.queryByTestId('quick-ask-layer');
/** 승인 카드 한 장. */
const card = (seq: number, id: string, name = '디자인') =>
  row(seq, COMETTO, '채널 만들기', {
    type: 'approval_request',
    props: {
      approval_id: id, run_id: 'r1', status: 'pending', title: '채널 만들기', action_type: 'workspace_action', channel_id: DM,
      action: {id: 'channel.create', rows: [{label: '채널', value: name}], required_role: 'admin'},
    },
  });
const SECOND = '66666666-5555-4555-8555-555555555555';
/** 막 올라온 카드의 「승인」. 줄이 밀린 바로 뒤에는 눌리지 않으므로 그만큼 기다린다. */
async function approveOf(id: string) {
  await screen.findByTestId(`card-approval-${id}-approve`);
  await pass(CONFIRM_ARM_MS + 100);
  return screen.getByTestId(`card-approval-${id}-approve`);
}
async function ask(text: string): Promise<void> {
  fireEvent.changeText(screen.getByTestId('quick-ask-input'), text);
  fireEvent(screen.getByTestId('quick-ask-input'), 'submitEditing', {nativeEvent: {text}});
  await act(async () => {});
}

/** 위쪽의 이름을 눌러 목록을 편다. 이미 펴져 있으면 그대로다. */
const unfold = () => {
  const who = screen.getByTestId('quick-ask-who', HIDDEN);
  if (who.props.accessibilityState.expanded !== true) fireEvent.press(who);
};
/** 목록을 펴고 그 에이전트의 줄을 누른다. */
const pick = (handle: string) => {
  unfold();
  fireEvent.press(screen.getByTestId(`quick-ask-agent-${handle}`));
};
/** 지금 누구에게 시키나: 위쪽의 이름. */
const whom = () => screen.getByTestId('quick-ask-name', HIDDEN);
/** 답이 올 자리의 말풍선이 하는 말. 점 셋뿐일 때도 읽어 주는 말은 있다. */
const doing = () => screen.getByTestId('quick-ask-waiting').props.accessibilityLabel;
const ended = () => screen.getByTestId('quick-ask-state').props.accessibilityLabel;

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);

beforeEach(() => {
  installAppClock();
  __resetSessionStore();
  const map = new Map<string, string>();
  __setNonSecretStore({
    getString: (key: string) => map.get(key),
    set: (key: string, value: string) => void map.set(key, String(value)),
    remove: (key: string) => map.delete(key),
  });
  world = {rows2: [], rows3: [], dms: [], delivery: null, runs: [], liveness: null, reads: [], readTo: {}, members: [cometto()], rows: [], sent: [], waits: [APPROVAL, SECOND], decided: [], opened: 0, dmWith: [], dmFails: false, dmHeld: null, secret: null, answer: null, mainAgent: null, mainAgentPuts: [], mainAgentPutStatus: 200, rosterHeld: null, workOn: true};
  installFetch();
  ears = [];
  const make = channelRail.createChannelRail;
  jest.spyOn(channelRail, 'createChannelRail').mockImplementation((...args) => {
    const rail = make(...args);
    return {
      ...rail,
      subscribeChannel: (workspaceId, channelId, handlers) => {
        const ear = {channelId, onMessage: (event: object) => handlers.onMessage?.(event as never)};
        ears.push(ear);
        const stop = rail.subscribeChannel(workspaceId, channelId, handlers);
        return () => {
          ears = ears.filter(each => each !== ear);
          stop();
        };
      },
    };
  });
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({
    accessToken: 'test-access', refreshToken: 'test-refresh', member: SELF,
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  });
});
/** 「동작 줄이기」를 정해 둔다. 이 시험이 끝나면(빨갛게 끝나도) 다음 시험으로 새지 않는다. */
let unpin: (() => void)[] = [];
const pin = async (value: boolean) => void unpin.push(await pinReduceMotion(value));

afterEach(() => {
  cleanup();
  for (const each of unpin.splice(0)) each();
  (AccessibilityInfo.isReduceMotionEnabled as jest.Mock).mockImplementation(() => Promise.resolve(false));
  jest.restoreAllMocks();
  client?.clear();
  resetAgentWorking();
  stopSendLine();
  __resetSessionStore();
  __setNonSecretStore(null);
  __resetServerBaseCache();
  jest.useRealTimers();
});

describe('부르기 칸의 자리', () => {
  it('인박스 바로 다음의 단추다 — 탭이 아니고, 눌러도 탭이 바뀌지 않는다', async () => {
    await renderShell();
    await screen.findByTestId('tab-work');
    const slot = await screen.findByTestId('shell-ask');
    expect(slot.props.accessibilityRole).toBe('button');
    const style = StyleSheet.flatten(slot.props.style);
    const step = tabWidthFor(750, 4) + SHELL.barGap;
    expect(style.left).toBe(SHELL.barPadding + 2 * step);
    expect(StyleSheet.flatten(screen.getByTestId('tab-work').props.style).marginLeft).toBe(step);
    fireEvent.press(slot);
    await screen.findByTestId('quick-ask-layer');
    expect(screen.getByTestId('tab-home', HIDDEN).props.accessibilityState).toEqual({selected: true});
  });

  it('명부를 받는 동안에도 자리를 비워 둔다 — 받은 뒤 다른 단추가 움직이지 않는다', async () => {
    rememberServer(WS, {work: true});
    let arrive = (): void => {};
    world.rosterHeld = new Promise<void>(resolve => { arrive = resolve; });
    mountShell();
    const places = () => ['tab-home', 'tab-inbox', 'tab-work'].map(id => {
      const {width, marginLeft} = StyleSheet.flatten(screen.getByTestId(id).props.style) as {width: number; marginLeft: number};
      return {id, width, marginLeft};
    });
    // 지난번에 업무가 켜진 것을 알았다: 명부가 오기 전에도 그 칸은 서 있다.
    await screen.findByTestId('tab-work');
    expect(screen.queryByTestId('shell-ask', HIDDEN)).toBeNull();
    const before = places();
    await act(async () => arrive());
    await screen.findByTestId('shell-ask');
    expect(places()).toEqual(before);
  });

  it('명부 읽기가 실패해도 자리를 비워 둔다 — 다시 읽혀 돌아올 때 다른 단추가 움직이지 않는다', async () => {
    world.rosterFails = true;
    mountShell();
    rememberServer(WS, {work: true});
    const gap = () => StyleSheet.flatten(screen.getByTestId('tab-work').props.style).marginLeft as number;
    await screen.findByTestId('tab-work');
    const before = gap();
    await waitFor(() => expect(client?.getQueryState(['roster', WS])?.status).toBe('error'));
    expect(screen.queryByTestId('shell-ask', HIDDEN)).toBeNull();
    expect(gap()).toBe(before);
    expect(before).toBeGreaterThan(0);
    world.rosterFails = false;
    await act(async () => { await client?.refetchQueries({queryKey: ['roster', WS]}); });
    await screen.findByTestId('shell-ask');
    expect(gap()).toBe(before);
  });

  it('부를 에이전트가 없는 공간에는 칸이 없고 내 업무가 인박스 바로 옆에 선다', async () => {
    world.members = [];
    await renderShell();
    await screen.findByTestId('tab-work');
    expect(screen.queryByTestId('shell-ask', HIDDEN)).toBeNull();
    expect(StyleSheet.flatten(screen.getByTestId('tab-work').props.style).marginLeft).toBe(0);
  });

  // AI 를 붙이는 일도 일시정지를 푸는 일도 폰에는 없다. 누르는 줄로 두면 갈 곳 없는 화면이 열린다.
  it.each([
    ['쓸 AI 가 없을 때', {asleep: true}, '맥이나 웹에서 AI를 붙이면 코메토에게 시킬 수 있어요'],
    ['일시정지했을 때', {paused: true}, '맥이나 웹에서 일시정지를 풀면 코메토에게 시킬 수 있어요'],
  ])('쉬는 코메토는 칸에 남고, 관리자에게 어디서 바꾸는지를 말한다 — %s', async (_when, rest, words) => {
    world.members = [cometto(rest)];
    await renderShell();
    fireEvent.press(await screen.findByTestId('shell-ask'));
    const line = await screen.findByTestId('quick-ask-resting');
    expect(line).toHaveTextContent(words);
    expect(within(screen.getByTestId('quick-ask-scroll')).queryAllByRole('button')).toHaveLength(0);
  });
});

describe('대화에 들어가면 하단 줄이 빠진다 (owner 2026-12-24)', () => {
  const dropped = () => {
    const [move] = StyleSheet.flatten(screen.getByTestId('shell-bottom-chrome', HIDDEN).props.style).transform as {translateY: number}[];
    return move?.translateY ?? 0;
  };

  it('대화 안에는 줄이 없고, 돌아오면 그 자리에 다시 선다', async () => {
    await pin(true);
    await renderShell();
    await screen.findByTestId('shell-ask');
    expect(dropped()).toBe(0);
    fireEvent.press(await screen.findByTestId(`sidebar-row-channel:${GENERAL}`));
    await screen.findByTestId('conversation-pane');
    expect(screen.queryByTestId('conversation-footer', HIDDEN)).toBeNull();
    const chrome = screen.getByTestId('shell-bottom-chrome', HIDDEN);
    expect(chrome.props.pointerEvents).toBe('none');
    expect(dropped()).toBeGreaterThan(84);
    fireEvent.press(screen.getByTestId('header-back'));
    await waitFor(() => expect(screen.queryByTestId('conversation-pane', HIDDEN)).toBeNull());
    expect(dropped()).toBe(0);
    expect(screen.getByTestId('shell-bottom-chrome').props.pointerEvents).toBe('box-none');
  });
});

describe('층', () => {
  it('누르면 층이 서고 첫 그림부터 입력칸이 자판을 부른다', async () => {
    await openAsk();
    expect(layer()).toBeTruthy();
    // 누구에게 시키는지를 층이 새로 읽으면 첫 그림에는 상대가 없어 이 값이 거짓으로 굳고, 누른 뒤 한 번 더 눌러야 쓸 수 있다.
    expect(screen.getByTestId('quick-ask-input').props.autoFocus).toBe(true);
    // 뒤의 화면은 화면을 읽어 주는 기능에서 빠지고, 두 손가락으로 문지르면 닫힌다.
    expect(screen.getByTestId('quick-ask-layer').props.accessibilityViewIsModal).toBe(true);
    act(() => screen.getByTestId('quick-ask-layer').props.onAccessibilityEscape());
    await pass(400);
    expect(layer()).toBeNull();
    // 「닫기」의 두 번 톡도 닫는다. 가운데를 누른 것으로 흘려보내면 그 자리의 입력칸이 눌린다.
    fireEvent.press(screen.getByTestId('shell-ask'));
    await pass(CONFIRM_ARM_MS);
    fireEvent(screen.getByRole('button', {name: '닫기'}), 'accessibilityTap');
    await pass(400);
    expect(layer()).toBeNull();
  });

  // 네이티브의 안내 글은 칸보다 길면 저 혼자 작아진다(#8126). 우리 글이 칸의 높이를 정하고 배율에는 한도가 없다.
  it.each([['보통', 1, 1], ['가장 큰 접근성 글자', 3.571, 4]])('안내 글은 우리 글이다 (%s): 큰 글자에서는 작아지지 않고 줄을 바꾸며 칸이 따라 커지고, 쓰기 시작하면 걷혀 쓰는 글이 높이를 정한다', async (_name, fontScale, lines) => {
    const window = {...Dimensions.get('window'), fontScale};
    jest.spyOn(Dimensions, 'get').mockImplementation(() => window);
    await openAsk();
    const input = () => screen.getByTestId('quick-ask-input');
    const hint = () => screen.queryByTestId('quick-ask-placeholder', HIDDEN);
    expect(input().props.placeholder).toBeUndefined();
    expect(hint()).toHaveTextContent('시킬 일');
    expect([hint()!.props.numberOfLines, hint()!.props.adjustsFontSizeToFit, hint()!.props.maxFontSizeMultiplier]).toEqual([lines, lines === 1, undefined]);
    // 빈 칸: 안내 글이 흐름에 서서 높이를 정하고 입력칸은 그 위를 덮는다. 고정한 높이는 어디에도 없다.
    const flow = (node: {props: {style?: unknown}}) => (({position, height, maxHeight}) => [position, height, maxHeight])(StyleSheet.flatten(node.props.style as never) as Record<string, unknown>);
    expect([flow(hint()!), flow(input())]).toEqual([[undefined, undefined, undefined], ['absolute', undefined, undefined]]);
    expect(input().props.accessibilityHint).toBe('시킬 일');
    fireEvent.changeText(input(), '디자인 채널');
    expect([hint(), flow(input()), input().props.accessibilityHint]).toEqual([null, [undefined, undefined, undefined], undefined]);
  });

  it('빈 곳을 누르면 닫히고, 쓰던 말은 다시 열 때 그대로 있다', async () => {
    await openAsk();
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '디자인 채널');
    await tapAway();
    expect(layer()).toBeNull();
    fireEvent.press(screen.getByTestId('shell-ask'));
    expect(typed()).toBe('디자인 채널');
    // 말풍선 사이의 빈 곳도 빈 곳이다.
    await pass(CONFIRM_ARM_MS);
    fireEvent.press(screen.getByTestId('quick-ask-blank'));
    await pass(400);
    expect(layer()).toBeNull();
    expect(world.sent).toEqual([]);
  });

  it('아래로 쓸면 닫히고, 조금 쓸다 놓으면 그대로다', async () => {
    await openAsk();
    const pull = (dy: number) => {
      const root = screen.getByTestId('quick-ask-layer');
      const at = (y: number, time: number) => ({
        nativeEvent: {pageX: 200, pageY: y, touches: [], changedTouches: [], identifier: 1, timestamp: time},
        touchHistory: {
          touchBank: [{touchActive: true, startPageX: 200, startPageY: 300, startTimeStamp: 0, currentPageX: 200, currentPageY: y, currentTimeStamp: time, previousPageX: 200, previousPageY: 300, previousTimeStamp: 0}],
          numberActiveTouches: 1, indexOfSingleActiveTouch: 0, mostRecentTimeStamp: time,
        },
      });
      act(() => {
        root.props.onStartShouldSetResponderCapture(at(300, 0));
        root.props.onMoveShouldSetResponderCapture(at(310, 16));
        expect(root.props.onMoveShouldSetResponder(at(310, 16))).toBe(true);
        root.props.onResponderGrant(at(310, 16));
        root.props.onResponderMove(at(310 + dy, 32));
        root.props.onResponderRelease(at(310 + dy, 48));
      });
    };
    pull(40);
    await pass(400);
    expect(layer()).toBeTruthy();
    pull(120);
    await pass(400);
    expect(layer()).toBeNull();
  });

  it('다른 사람이 들어오면 앞 사람이 쓰던 말도 시킨 일도 없다', async () => {
    await openAsk();
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '앞 사람이 쓰던 말');
    await tapAway();
    const other: Member = {...SELF, id: '77777777-1111-4111-8111-111111111111', displayName: '이서연', handle: 'seoyeon'};
    screen.rerender(
      <QueryClientProvider client={client!}>
        <AppShell member={other} />
      </QueryClientProvider>,
    );
    fireEvent.press(await screen.findByTestId('shell-ask'));
    await screen.findByTestId('quick-ask-input');
    expect(typed()).toBe('');
    expect(screen.queryByTestId('quick-ask-turns')).toBeNull();
  });
});

describe('시키기', () => {
  it('보내기를 두 번 눌러도 한 번 나간다 — 처음 시킬 때도, 이어서 시킬 때도', async () => {
    world.answer = seq => row(seq, COMETTO, '했어요');
    await openAsk();
    const twice = async (text: string) => {
      fireEvent.changeText(screen.getByTestId('quick-ask-input'), text);
      const send = screen.getByTestId('quick-ask-send');
      act(() => {
        fireEvent.press(send);
        fireEvent.press(send);
      });
      await pass(100);
    };
    await twice('채널 만들어 줘');
    await waitFor(() => expect(world.sent).toEqual(['채널 만들어 줘']));
    expect(world.opened).toBe(1);
    await twice('이름은 디자인으로');
    await waitFor(() => expect(world.sent).toEqual(['채널 만들어 줘', '이름은 디자인으로']));
    await pass(1_000);
    expect(world.sent).toHaveLength(2);
    expect(world.opened).toBe(1);
  });

  it('보내는 순간 닫아도 일은 이어지고, 하는 중에 다시 열면 그 일이 선다 — 다 본 일은 다시 열면 비어 있다', async () => {
    let open = (): void => {};
    world.dmHeld = new Promise<void>(resolve => { open = resolve; });
    world.answer = seq => row(seq, COMETTO, '만들었어요');
    await openAsk();
    await ask('디자인 채널 만들어 줘');
    await tapAway();
    expect(layer()).toBeNull();

    fireEvent.press(screen.getByTestId('shell-ask'));
    expect(screen.getByTestId('quick-ask-said')).toHaveTextContent('디자인 채널 만들어 줘');
    expect(doing()).toBe('답하는 중');
    // 이어 보는 자리다. 자판이 글을 가리지 않는다.
    expect(screen.getByTestId('quick-ask-input').props.autoFocus).toBe(false);
    await tapAway();

    // 층이 닫힌 채로 나간다.
    await act(async () => open());
    await waitFor(() => expect(world.sent).toEqual(['디자인 채널 만들어 줘']));
    fireEvent.press(screen.getByTestId('shell-ask'));
    await waitFor(() => expect(screen.queryByText('만들었어요', HIDDEN)).toBeTruthy());
    expect(screen.queryByTestId('quick-ask-waiting')).toBeNull();
    await tapAway();
    fireEvent.press(screen.getByTestId('shell-ask'));
    expect(screen.queryByTestId('quick-ask-turns')).toBeNull();
    expect(screen.getByTestId('quick-ask-input').props.autoFocus).toBe(true);
  });

  it('앞의 답이 와도 뒤에 시킨 일이 줄에 있으면 끝난 것이 아니다 — 닫았다 열어도 그 일이 선다', async () => {
    await openAsk();
    await ask('첫 번째 일');
    await waitFor(() => expect(world.sent).toEqual(['첫 번째 일']));
    await ask('두 번째 일');
    await waitFor(() => expect(world.sent).toHaveLength(2));
    await tapAway();
    // 바깥 에이전트는 하나씩 가져간다: 첫 일의 답이 두 번째 말 뒤에 오고, 두 번째 일은 아직 아무도 가져가지 않았다.
    await arrive(row(world.rows.length + 1, COMETTO, '첫 일을 끝냈어요'));
    act(() =>
      markAgentWorking({
        memberId: COMETTO, channelId: DM, state: 'queued', source: 'run', runId: 'run-second', headlines: [], lastActivityAtMs: Date.now(),
        server: {phase: 'queued', leaseState: 'none', queuePosition: 1, aheadTotal: 0, queuedAtMs: Date.now()},
      }),
    );
    for (let time = 0; time < 2; time += 1) {
      fireEvent.press(screen.getByTestId('shell-ask'));
      await waitFor(() => expect(screen.queryByText('첫 일을 끝냈어요', HIDDEN)).toBeTruthy());
      expect(screen.getAllByTestId('quick-ask-said')).toHaveLength(2);
      expect(screen.getByTestId('quick-ask-waiting')).toHaveTextContent('대기 중');
      await tapAway();
    }
  });

  it('앞에 남은 일이 있으면 그 수를 말하고, 줄어드는지 다시 묻는다 — 내 차례가 오면 묻기를 그친다', async () => {
    const reread = jest.spyOn(runProgress, 'nudgeRunProgress');
    const line = (aheadTotal: number) =>
      act(() =>
        markAgentWorking({
          memberId: COMETTO, channelId: DM, state: 'queued', source: 'run', runId: 'run-line', headlines: [], lastActivityAtMs: Date.now(),
          server: {phase: 'queued', leaseState: 'none', queuePosition: aheadTotal + 1, aheadTotal, queuedAtMs: Date.now()},
        }),
      );
    await openAsk();
    await ask('줄 서는 일');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    // 서버가 수를 주기 전에는 짐작하지 않는다.
    expect(doing()).toBe('답하는 중');
    line(2);
    expect(screen.getByTestId('quick-ask-waiting')).toHaveTextContent('앞에 2건');
    reread.mockClear();
    await pass(2 * AHEAD_REREAD_MS + 100);
    expect(reread.mock.calls).toEqual([[DM], [DM]]);
    // 줄에 서 있던 시간은 「오래 걸린다」로 치지 않는다: 차례가 온 때부터 센다.
    await pass(SLOW_ANSWER_MS);
    // 내 차례지만 아직 아무도 가져가지 않았다. 답하는 중이라고도, 받았다고도 하지 않는다.
    line(0);
    expect(screen.getByTestId('quick-ask-waiting')).toHaveTextContent('대기 중');
    act(() => markAgentWorking({memberId: COMETTO, channelId: DM, state: 'working', source: 'run', runId: 'run-line', headlines: [], lastActivityAtMs: Date.now()}));
    expect(doing()).toBe('답하는 중');
    reread.mockClear();
    await pass(SLOW_ANSWER_MS - 1_500);
    expect(doing()).toBe('답하는 중');
    await pass(3_000);
    expect(screen.getByTestId('quick-ask-waiting')).toHaveTextContent(/닫아도/);
    expect(reread).not.toHaveBeenCalled();
    reread.mockRestore();
  });

  it('대화를 여는 사이 로그아웃하면 그 글은 나가지 않는다', async () => {
    let open = (): void => {};
    world.dmHeld = new Promise<void>(resolve => { open = resolve; });
    await openAsk();
    await ask('디자인 채널 만들어 줘');
    screen.unmount();
    await act(async () => open());
    await pass(500);
    expect(world.sent).toEqual([]);
  });

  it('쉬게 된 에이전트에는 이어서 보내지 않고, 쓰던 말은 남는다', async () => {
    world.answer = seq => row(seq, COMETTO, '했어요');
    await openAsk();
    await ask('채널 만들어 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '하나 더 만들어 줘');
    world.members = [cometto({asleep: true})];
    await act(async () => void (await client?.refetchQueries({queryKey: ['roster', WS]})));
    expect(await screen.findByTestId('quick-ask-resting')).toHaveTextContent('코메토에게는 지금 시킬 수 없어요');
    expect(screen.getByTestId('quick-ask-input').props.editable).toBe(false);
    // 자판의 「보내기」가 잠기기 바로 앞에 눌렸어도 보내지 않는다.
    act(() => screen.getByTestId('quick-ask-input').props.onSubmitEditing({nativeEvent: {text: '하나 더 만들어 줘'}}));
    await pass(500);
    expect(world.sent).toHaveLength(1);
    expect(typed()).toBe('하나 더 만들어 줘');
  });

  it('다시 볼 수 없는 연결 코드를 복사하지 않고 닫으려 하면 한 번 말리고, 다시 닫으면 닫힌다', async () => {
    world.secret = '시험에-쓰는-보기-코드';
    world.answer = seq => card(seq, APPROVAL);
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    await openAsk();
    await ask('Hermes 데려와 줘');
    fireEvent.press(await approveOf(APPROVAL));
    await screen.findByText('시험에-쓰는-보기-코드', HIDDEN);
    say.mockClear();
    await tapAway();
    expect(layer()).toBeTruthy();
    expect(say).toHaveBeenCalledWith(LINK_ONCE_LEAD);
    await pass(500);
    await tapAway();
    expect(layer()).toBeNull();
  });

  it('연결 코드를 복사했으면 말리지 않는다', async () => {
    world.secret = '시험에-쓰는-보기-코드';
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    await ask('Hermes 데려와 줘');
    fireEvent.press(await approveOf(APPROVAL));
    await screen.findByTestId('card-approval-link-once-copy');
    await pass(CONFIRM_ARM_MS + 100);
    fireEvent.press(screen.getByTestId('card-approval-link-once-copy'));
    await pass(100);
    await tapAway();
    expect(layer()).toBeNull();
  });

  it('알림을 눌러 다른 곳으로 가면 말리지 않고 바로 걷힌다', async () => {
    world.secret = '시험에-쓰는-보기-코드';
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    await ask('Hermes 데려와 줘');
    fireEvent.press(await approveOf(APPROVAL));
    await screen.findByText('시험에-쓰는-보기-코드', HIDDEN);
    act(() => dismissTemporarySurfaces());
    expect(layer()).toBeNull();
  });

  it('적은 말이 1:1 로 한 번 나가고, 옛 대화는 보이지 않고 답만 선다', async () => {
    world.rows = [row(1, ME, '옛날에 시킨 일'), row(2, COMETTO, '옛 답')];
    world.answer = seq => row(seq, COMETTO, '이름은 무엇으로 할까요');
    await openAsk();
    expect(screen.getByTestId('quick-ask-starter-channel')).toBeTruthy();
    await ask('디자인 채널 만들어 줘');
    await waitFor(() => expect(world.sent).toEqual(['디자인 채널 만들어 줘']));
    const turns = within(screen.getByTestId('quick-ask-turns'));
    await waitFor(() => expect(turns.getByText('이름은 무엇으로 할까요', HIDDEN)).toBeTruthy());
    expect(turns.getAllByTestId('quick-ask-said')).toHaveLength(1);
    expect(turns.queryByText('옛 답', HIDDEN)).toBeNull();
    expect(screen.queryByTestId('quick-ask-waiting')).toBeNull();
    expect(world.opened).toBe(1);
  });

  it('카드마다 따로 승인한다 — 누른 카드의 승인만 가고 다른 카드는 그대로 기다린다', async () => {
    world.answer = seq => [card(seq, APPROVAL, '디자인-리뷰'), card(seq + 1, SECOND, '디자인-공지')];
    await openAsk();
    await ask('채널 두 개 만들어 줘');
    const second = await approveOf(SECOND);
    expect(world.decided).toEqual([]);
    fireEvent.press(second);
    // 같은 순간에 한 번 더 눌러도 결정은 한 번이다.
    fireEvent.press(second);
    await waitFor(() => expect(world.decided).toEqual([[SECOND, true]]));
    await waitFor(() => expect(screen.queryByTestId(`card-approval-${SECOND}-approve`)).toBeNull());
    expect(screen.getByTestId(`card-approval-${APPROVAL}-approve`)).toBeTruthy();
    expect(world.decided).toHaveLength(1);
  });

  it('카드가 막 올라온 순간과 하나를 정한 바로 뒤에는 어느 단추도 눌리지 않는다 — 밀려 올라온 다음 카드가 정해지지 않는다', async () => {
    world.answer = seq => [card(seq, APPROVAL, '디자인-리뷰'), card(seq + 1, SECOND, '디자인-공지')];
    /** 카드의 단추가 받지 못하고 이 자리가 대신 받는다. 뒤의 「빈 곳」으로 새면 층이 닫힌다. */
    const held = () => {
      const {pointerEvents, onStartShouldSetResponder} = screen.getByTestId('quick-ask-turns').props;
      return pointerEvents === 'box-only' && onStartShouldSetResponder?.() === true;
    };
    await openAsk();
    await ask('채널 두 개 만들어 줘');
    await screen.findByTestId(`card-approval-${SECOND}-approve`);
    expect(held()).toBe(true);
    const first = await approveOf(APPROVAL);
    expect(held()).toBe(false);
    fireEvent.press(first);
    await waitFor(() => expect(screen.queryByTestId(`card-approval-${APPROVAL}-approve`)).toBeNull());
    expect(held()).toBe(true);
    fireEvent.press(await approveOf(SECOND));
    await waitFor(() => expect(world.decided).toEqual([[APPROVAL, true], [SECOND, true]]));
  });

  it('옛 대화에서 기다리던 카드는 층에 서지 않고, 승인은 방금 시킨 일의 카드로만 간다', async () => {
    world.rows = [row(1, ME, '옛날에 시킨 일'), card(2, APPROVAL, '옛-채널')];
    world.answer = seq => card(seq, SECOND, '새-채널');
    await openAsk();
    await ask('새 채널 만들어 줘');
    const approve = await approveOf(SECOND);
    expect(screen.queryByTestId(`card-approval-${APPROVAL}-approve`)).toBeNull();
    expect(within(screen.getByTestId('quick-ask-turns')).queryByText('옛-채널', HIDDEN)).toBeNull();
    fireEvent.press(approve);
    await waitFor(() => expect(world.decided).toEqual([[SECOND, true]]));
  });

  it('대화를 열지 못하면 까닭을 말하고 쓴 말을 돌려놓는다', async () => {
    world.dmFails = true;
    await openAsk();
    await ask('디자인 채널 만들어 줘');
    expect(await screen.findByTestId('quick-ask-error')).toBeTruthy();
    expect(screen.getByTestId('quick-ask-input').props.value).toBe('디자인 채널 만들어 줘');
    expect(world.sent).toEqual([]);
  });

  it('상대가 하나면 이름만 있다 — 화살표도 목록도 없고, 코메토를 톡 눌러도 목록이 펴지지 않는다', async () => {
    await openAsk();
    expect(whom()).toHaveTextContent('코메토');
    expect(whom().props.accessibilityRole).toBe('header');
    expect(screen.queryByTestId('quick-ask-open')).toBeNull();
    fireEvent.press(screen.getByTestId('quick-ask-who', HIDDEN));
    expect(screen.queryByTestId('quick-ask-choose')).toBeNull();
  });

  it('상대가 둘이면 위쪽의 이름을 눌러 고르고, 고른 상대가 하단 줄에도 남는다', async () => {
    world.members = [cometto(), helper];
    await openAsk();
    expect(screen.getByTestId('quick-ask-who').props.accessibilityLabel).toBe('누구에게 시킬지 고르기 · 지금 코메토');
    // 고르는 얼굴 줄은 없다. 목록은 이름을 눌러야 펴진다.
    expect(screen.queryByTestId('quick-ask-choose')).toBeNull();
    unfold();
    expect(screen.getByTestId('quick-ask-who', HIDDEN).props.accessibilityState).toEqual({expanded: true});
    // 펴져 있는 동안 화면을 읽어 주는 기능은 목록 안에만 있다.
    expect(screen.queryByTestId('quick-ask-input')).toBeNull();
    expect(screen.getByTestId('quick-ask-agent-cometto')).toBeChecked();
    expect(screen.getByTestId('quick-ask-agent-hermes')).not.toBeChecked();
    pick('hermes');
    expect(whom()).toHaveTextContent('Hermes');
    // 고르면 걷힌다.
    await pass(ASK_MENU.closeMs + 50);
    expect(screen.queryByTestId('quick-ask-choose')).toBeNull();
    // 코메토의 몸은 코메토만 한다. 다른 에이전트는 제 얼굴이 동그라미를 채운다.
    expect(screen.queryByTestId('quick-ask-cometto', HIDDEN)).toBeNull();
    expect(within(screen.getByTestId('quick-ask-seat', HIDDEN)).getByTestId('avatar-agent', HIDDEN)).toBeTruthy();
    expect(screen.queryByTestId('quick-ask-starter-channel')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('shell-ask', HIDDEN).props.accessibilityLabel).toContain('Hermes'));
    // 서버에 남아 맥과 같은 얼굴이다(ADR-0239 D7).
    await waitFor(() => expect(world.mainAgentPuts).toEqual([HELPER]));
  });

  it('목록은 바깥을 누르거나 뒤로 가면 걷히고 층은 남는다', async () => {
    world.members = [cometto(), helper];
    await openAsk();
    unfold();
    await pass(ASK_MENU.openMs + 50);
    fireEvent.press(screen.getByTestId('quick-ask-menu-away'));
    await pass(ASK_MENU.closeMs + 50);
    expect(screen.queryByTestId('quick-ask-choose')).toBeNull();
    expect(layer()).toBeTruthy();
    unfold();
    act(() => screen.getByTestId('quick-ask-layer').props.onAccessibilityEscape());
    await pass(400);
    expect(screen.queryByTestId('quick-ask-choose')).toBeNull();
    expect(layer()).toBeTruthy();
    act(() => screen.getByTestId('quick-ask-layer').props.onAccessibilityEscape());
    await pass(400);
    expect(layer()).toBeNull();
  });

  it('목록은 한 번에 여섯 줄까지다 — 더 있으면 안에서 구르고, 고른 줄이 보이게 선다', async () => {
    const more = (at: number) => member(`dddddddd-1111-4111-8111-${String(at).padStart(12, '0')}`, {displayName: `봇 ${at}`, handle: `bot${at}`, classification: 'team'});
    world.members = [cometto(), helper, ...[1, 2, 3, 4].map(more)];
    await openAsk();
    unfold();
    expect(screen.getByTestId('quick-ask-choose').props.scrollEnabled).toBe(false);
    pick('cometto');
    world.members = [...world.members, more(5), more(6)];
    world.mainAgent = String((more(6) as {id: string}).id);
    await act(async () => void (await client?.refetchQueries({queryKey: ['roster', WS]})));
    await pass(ASK_MENU.closeMs + 50);
    pick('bot6');
    await pass(ASK_MENU.closeMs + 50);
    unfold();
    const list = screen.getByTestId('quick-ask-choose');
    expect(list.props.scrollEnabled).toBe(true);
    // 여덟 줄에서 여섯 줄이 보인다: 맨 아래 줄이 보이려면 두 줄을 굴린다. 큰 글자면 줄도 함께 자란다.
    const {height} = StyleSheet.flatten(screen.getByTestId('quick-ask-agent-bot6').props.style) as {height: number};
    expect(height).toBeGreaterThanOrEqual(ASK_LAYER.menuRow);
    expect(list.props.contentOffset).toEqual({x: 0, y: 2 * height});
  });

  it('고르는 바로 그 순간에 보내도 고른 에이전트에게 간다', async () => {
    world.members = [cometto(), helper];
    await openAsk();
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '배포 상태 알려 줘');
    // 다시 그리기도, 고른 것을 서버에 적는 것도 기다리지 않는다.
    const input = screen.getByTestId('quick-ask-input');
    unfold();
    const hermes = screen.getByTestId('quick-ask-agent-hermes');
    act(() => {
      fireEvent.press(hermes);
      fireEvent(input, 'submitEditing', {nativeEvent: {text: '배포 상태 알려 줘'}});
    });
    await waitFor(() => expect(world.sent).toEqual(['배포 상태 알려 줘']));
    expect(world.dmWith).toEqual([HELPER]);
  });

  it('서버에 적힌 상대로 서고, 고른 것을 적지 못해도 고른 얼굴로 가며 그렇게 말한다', async () => {
    world.members = [cometto(), helper];
    world.mainAgent = HELPER;
    world.mainAgentPutStatus = 500;
    await openAsk();
    const name = () => String(screen.getByTestId('shell-ask', HIDDEN).props.accessibilityLabel);
    await waitFor(() => expect(name()).toContain('Hermes'));
    pick('cometto');
    expect(await screen.findByTestId('quick-ask-error')).toHaveTextContent(/저장하지 못했어요. 이번에는 코메토에게 가요/);
    expect(world.mainAgentPuts).toEqual([COMETTO]);
    expect(whom()).toHaveTextContent('코메토');
    // 다음에 열 때의 얼굴은 서버에 적힌 그대로다.
    await waitFor(() => expect(name()).toContain('Hermes'));
  });

  it('길이 없는 서버에서는 이 폰의 선택으로 남고, 서버가 갖춰지면 비어 있을 때 한 번 올린다', async () => {
    world.members = [cometto(), helper];
    world.mainAgent = 'absent';
    await openAsk();
    pick('hermes');
    await act(async () => {});
    const name = () => String(screen.getByTestId('shell-ask', HIDDEN).props.accessibilityLabel);
    await waitFor(() => expect(name()).toContain('Hermes'));
    expect(screen.queryByTestId('quick-ask-error')).toBeNull();
    world.mainAgent = null;
    await act(async () => void (await client?.refetchQueries({queryKey: ['main-agent']})));
    expect(world.mainAgentPuts).toEqual([HELPER]);
    await act(async () => void (await client?.refetchQueries({queryKey: ['main-agent']})));
    expect(world.mainAgentPuts).toEqual([HELPER]);
    expect(name()).toContain('Hermes');
  });
});

/** 자판이 오르고 내린다. */
let keyboardEars: [string, (event: object) => void][] = [];
const keyboard = (height: number, duration?: number) =>
  act(() => {
    for (const [name, hear] of keyboardEars) {
      if (name === (height > 0 ? 'keyboardDidShow' : 'keyboardDidHide')) hear({endCoordinates: {height}, duration});
    }
  });
/** 앱을 뒤로 보내거나 앞으로 가져온다. */
let appEars: ((status: AppStateStatus) => void)[] = [];
const app = (status: AppStateStatus) =>
  act(async () => {
    Object.defineProperty(AppState, 'currentState', {value: status, configurable: true, writable: true});
    for (const hear of [...appEars]) hear(status);
  });
const listen = () => {
  keyboardEars = [];
  jest.spyOn(Keyboard, 'addListener').mockImplementation((name, hear) => {
    const ear = [name, hear] as [string, (event: object) => void];
    keyboardEars.push(ear);
    return {remove: () => void (keyboardEars = keyboardEars.filter(each => each !== ear))} as ReturnType<typeof Keyboard.addListener>;
  });
  appEars = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation((name, hear) => {
    if (name === 'change') appEars.push(hear as never);
    return {remove: () => void (appEars = appEars.filter(each => each !== hear))} as ReturnType<typeof AppState.addEventListener>;
  });
  Object.defineProperty(AppState, 'currentState', {value: 'active', configurable: true, writable: true});
};
const face = () => screen.getByTestId('shell-ask', HIDDEN);
/** 층을 열어 코메토에게 하나, 이어서 Hermes 에게 하나 시킨다. 둘 다 하는 중이다. */
async function askBoth(): Promise<void> {
  world.members = [cometto(), helper];
  await openAsk();
  await ask('코메토에게 시킨 일');
  await waitFor(() => expect(world.sent).toHaveLength(1));
  await turnOf(COMETTO, DM);
  keyboard(336);
  pick('hermes');
  await ask('헤르메스에게 시킨 일');
  await waitFor(() => expect(world.sent).toHaveLength(2));
  await turnOf(HELPER, DM2);
  keyboard(0);
}

describe('다른 에이전트 고르기 (확정 시안 phone-1228 1 A)', () => {
  beforeEach(listen);

  it('시킨 뒤에도 언제든 다시 고를 수 있고, 하나가 일하는 동안 다른 쪽에 시킨다', async () => {
    world.members = [cometto(), helper];
    await openAsk();
    await ask('코메토에게 시킨 일');
    await waitFor(() => expect(world.sent).toEqual(['코메토에게 시킨 일']));
    pick('hermes');
    // 새 자리는 비어 있고, 앞의 일은 거기 그대로 있다.
    expect(screen.queryByTestId('quick-ask-turns')).toBeNull();
    await ask('헤르메스에게 시킨 일');
    await waitFor(() => expect(world.sent).toEqual(['코메토에게 시킨 일', '헤르메스에게 시킨 일']));
    expect(world.dmWith).toEqual([COMETTO, HELPER]);
    expect(screen.getByTestId('quick-ask-said')).toHaveTextContent('헤르메스에게 시킨 일');
    keyboard(336);
    pick('cometto');
    expect(screen.getByTestId('quick-ask-said')).toHaveTextContent('코메토에게 시킨 일');
    expect(doing()).toBe('답하는 중');
  });

  it('이름은 늘 위에 있고, 하는 일은 답이 올 자리에서 말한다 — 답이 오면 그 말풍선은 사라진다', async () => {
    world.members = [cometto(), helper];
    await openAsk();
    pick('hermes');
    await ask('포장 사례 알아봐 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    // 답하는 중이면 점 셋뿐이다. 「답하는 중」이라는 글은 화면에 없고 화면을 읽어 주는 기능만 듣는다.
    expect(doing()).toBe('답하는 중');
    expect(within(screen.getByTestId('quick-ask-waiting')).queryByText('답하는 중', HIDDEN)).toBeNull();
    expect(screen.getByTestId('quick-ask-working', HIDDEN)).toBeTruthy();
    // 바깥 에이전트가 정말 가져간 때에만 「받았어요」다. 아직이면 줄에 있다. 하는 중이 아니므로 둘레도 숨 쉬지 않는다.
    await turnOf(HELPER, DM2, {state: 'queued', server: facts({phase: 'queued', aheadTotal: 0})});
    expect(screen.getByTestId('quick-ask-waiting')).toHaveTextContent('대기 중');
    expect(screen.queryByTestId('quick-ask-working', HIDDEN)).toBeNull();
    await turnOf(HELPER, DM2, {state: 'queued', server: facts({phase: 'claimed', leaseState: 'live'})});
    expect(screen.getByTestId('quick-ask-waiting')).toHaveTextContent('받았어요');
    await turnOf(HELPER, DM2, {headlines: ['포장 사례 다섯 곳 보는 중'], server: facts({phase: 'running', leaseState: 'live'})});
    expect(screen.getByTestId('quick-ask-waiting')).toHaveTextContent('포장 사례 다섯 곳 보는 중');
    expect(screen.getByTestId('quick-ask-working', HIDDEN)).toBeTruthy();
    act(() => clearAgentWorking(DM2, HELPER));
    await arrive(row2(2, HELPER, '네 가지로 모았어요'));
    expect(screen.queryByTestId('quick-ask-waiting')).toBeNull();
    expect(screen.queryByTestId('quick-ask-state')).toBeNull();
    expect(screen.queryByTestId('quick-ask-working', HIDDEN)).toBeNull();
    expect(whom()).toHaveTextContent('Hermes');
  });

  it('위쪽은 자판이 올라도 답이 와도 같은 크기이고, 얼굴 줄은 어디에도 없다', async () => {
    await pin(true);
    world.members = [cometto(), helper];
    const top = () => {
      const seat = StyleSheet.flatten(screen.getByTestId('quick-ask-seat', HIDDEN).props.style) as {width: number; height: number; transform: Record<string, number>[]};
      return {width: seat.width, height: seat.height, scale: seat.transform.find(each => 'scale' in each)!.scale};
    };
    await openAsk();
    const small = {width: ASK_LAYER.face, height: ASK_LAYER.face, scale: 1};
    expect(ASK_LAYER.face).toBe(62);
    expect(top()).toEqual(small);
    keyboard(336);
    expect(top()).toEqual(small);
    expect(screen.queryByTestId('quick-ask-agent-hermes', HIDDEN)).toBeNull();
    await ask('포장 사례 알아봐 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    expect(top()).toEqual(small);
    keyboard(0);
    await arrive(row(2, COMETTO, '네 가지로 모았어요'));
    expect(top()).toEqual(small);
  });

  it('다른 에이전트의 안 본 답은 이름 곁의 점과 그 줄의 점으로 알리고, 보면 걷힌다', async () => {
    await askBoth();
    expect(screen.queryByTestId('quick-ask-fresh', HIDDEN)).toBeNull();
    act(() => clearAgentWorking(DM, COMETTO));
    await arrive(row(2, COMETTO, '채널을 만들었어요'));
    expect(screen.getByTestId('quick-ask-fresh', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('quick-ask-who').props.accessibilityLabel).toBe('누구에게 시킬지 고르기 · 지금 Hermes, 새 답');
    unfold();
    expect(screen.getByTestId('quick-ask-fresh-cometto', HIDDEN)).toBeTruthy();
    expect(screen.queryByTestId('quick-ask-fresh-hermes', HIDDEN)).toBeNull();
    pick('cometto');
    await pass(ASK_MENU.closeMs + 50);
    expect(screen.queryByTestId('quick-ask-fresh', HIDDEN)).toBeNull();
    unfold();
    expect(screen.queryByTestId('quick-ask-fresh-cometto', HIDDEN)).toBeNull();
  });

  it('넘치는 글 답은 시킨 말부터 보이고, 카드가 서면 단추가 보이게 끝까지 내려간다', async () => {
    await openAsk();
    await ask('길게 답해 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    const {scrollTo} = ScrollView.prototype as unknown as {scrollTo: jest.Mock};
    const grow = (height: number) => fireEvent(screen.getByTestId('quick-ask-scroll'), 'contentSizeChange', 370, height);
    fireEvent(screen.getAllByTestId('quick-ask-turn')[0]!, 'layout', {nativeEvent: {layout: {x: 0, y: 40, width: 370, height: 39}}});
    await arrive(row(2, COMETTO, '긴 답'));
    scrollTo.mockClear();
    grow(4_000);
    expect(scrollTo).toHaveBeenLastCalledWith({y: 40, animated: false});
    // 시킨 말이 자리를 다 차지할 만큼 길면(큰 글자) 답부터 보인다.
    const place = (at: number, y: number, height: number) =>
      fireEvent(screen.getAllByTestId('quick-ask-turn')[at]!, 'layout', {nativeEvent: {layout: {x: 0, y, width: 370, height}}});
    place(0, 40, 2_000);
    place(1, 2_056, 1_900);
    grow(4_001);
    expect(scrollTo).toHaveBeenLastCalledWith({y: 2_056, animated: false});
    await arrive(card(3, APPROVAL));
    grow(4_200);
    // 끝까지: 4,200 에서 보이는 높이만큼 앞이다.
    expect(scrollTo.mock.lastCall[0].y).toBeGreaterThan(3_100);
    // 손으로 올려 읽는 중이면 새 글이 와도 그대로 둔다.
    fireEvent(screen.getByTestId('quick-ask-scroll'), 'scrollBeginDrag', {});
    fireEvent.scroll(screen.getByTestId('quick-ask-scroll'), {nativeEvent: {contentOffset: {x: 0, y: 300}, contentSize: {width: 370, height: 4_200}, layoutMeasurement: {width: 370, height: 500}}});
    scrollTo.mockClear();
    await arrive(row(4, COMETTO, '이어서'));
    grow(4_300);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('시킬 수 없는 에이전트는 흐리게 서고 그 줄에 까닭이 있다. 누르면 고르지 않고 까닭을 읽어 준다', async () => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    world.members = [cometto(), member(HELPER, {displayName: 'Hermes', handle: 'hermes', classification: 'team', paused: true})];
    await openAsk();
    unfold();
    expect(screen.getByTestId('quick-ask-off-hermes', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('quick-ask-note-hermes')).toHaveTextContent('일시정지 중이에요');
    expect(screen.getByTestId('quick-ask-agent-hermes').props.accessibilityLabel).toBe('Hermes, 일시정지 중이에요');
    pick('hermes');
    expect(say).toHaveBeenCalledWith('일시정지 중이에요');
    // 목록은 그대로 펴져 있고 고른 것도 그대로다.
    expect(screen.getByTestId('quick-ask-agent-cometto')).toBeChecked();
    expect(whom()).toHaveTextContent('코메토');
    pick('cometto');
    await pass(ASK_MENU.closeMs + 50);
    await ask('배포 상태 알려 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    expect(world.dmWith).toEqual([COMETTO]);
    expect(world.mainAgentPuts).toEqual([]);
  });

  it('한동안 오지 않은 바깥 에이전트는 「쉬는 중」이고 고를 수 있다 — 일하는 중이면 그렇게 말하지 않는다', async () => {
    world.members = [cometto(), member(HELPER, {displayName: 'Hermes', handle: 'hermes', classification: 'team', hostOnline: false})];
    await openAsk();
    unfold();
    expect(screen.getByTestId('quick-ask-note-hermes')).toHaveTextContent('쉬는 중');
    expect(screen.queryByTestId('quick-ask-off-hermes', HIDDEN)).toBeNull();
    pick('hermes');
    expect(whom()).toHaveTextContent('Hermes');
    await ask('포장 사례 알아봐 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    unfold();
    expect(screen.queryByTestId('quick-ask-note-hermes')).toBeNull();
  });

  it('답이 선 에이전트를 고르면 자판을 올려 가리지 않고, 빈 자리면 바로 쓸 수 있다', async () => {
    await askBoth();
    const focus = jest.spyOn(TextInput.prototype as unknown as {focus: () => void}, 'focus');
    focus.mockClear();
    pick('cometto');
    expect(focus).not.toHaveBeenCalled();
  });

  it('전에 시킨 일 둘을 권하고, 누르면 채우기만 한다 — 1:1 이 없으면 새로 열지 않고 비워 둔다', async () => {
    world.members = [cometto(), helper];
    world.dms = [DM2];
    world.rows2 = [row2(1, ME, '가장 옛 말'), row2(2, ME, '배송 안내 문장 줄여 줘'), row2(3, HELPER, '줄였어요'), row2(4, ME, '카드 인사말 써 줘'), row2(5, ME, '카드 인사말 써 줘')];
    await openAsk();
    expect(screen.queryByTestId('quick-ask-past-0')).toBeNull();
    pick('hermes');
    expect(await screen.findByTestId('quick-ask-past-0')).toHaveTextContent('카드 인사말 써 줘');
    expect(screen.getByTestId('quick-ask-past-1')).toHaveTextContent('배송 안내 문장 줄여 줘');
    expect(screen.queryByTestId('quick-ask-past-2')).toBeNull();
    fireEvent.press(screen.getByTestId('quick-ask-past-1'));
    expect(typed()).toBe('배송 안내 문장 줄여 줘');
    await pass(500);
    expect(world.sent).toEqual([]);
    expect(world.opened).toBe(0);
  });

  it('한 에이전트의 대화를 여는 사이 다른 에이전트로 옮겨도, 못 연 까닭과 쓴 말은 그 에이전트 앞에 있다', async () => {
    let open = (): void => {};
    world.members = [cometto(), helper];
    world.dmHeld = new Promise<void>(resolve => { open = resolve; });
    world.dmFails = true;
    await openAsk();
    await ask('코메토에게만 할 말');
    keyboard(336);
    pick('hermes');
    await act(async () => open());
    await pass(100);
    // 코메토에게 쓴 말이 Hermes 앞의 입력칸에 들어오면 그대로 Hermes 에게 보내진다.
    expect(typed()).toBe('');
    expect(screen.queryByTestId('quick-ask-error')).toBeNull();
    pick('cometto');
    expect(typed()).toBe('코메토에게만 할 말');
    expect(screen.getByTestId('quick-ask-error')).toBeTruthy();
  });

  it('연결 코드가 떠 있을 때 다른 에이전트를 보고 있어도, 닫으려 하면 그 카드로 돌아가 한 번 말린다', async () => {
    world.members = [cometto(), helper];
    world.secret = '시험에-쓰는-보기-코드';
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    await ask('Hermes 데려와 줘');
    fireEvent.press(await approveOf(APPROVAL));
    await screen.findByText('시험에-쓰는-보기-코드', HIDDEN);
    keyboard(336);
    pick('hermes');
    await pass(1_000);
    expect(screen.queryByText('시험에-쓰는-보기-코드', HIDDEN)).toBeNull();
    await tapAway();
    // 코드는 사라지지 않았고 그 자리로 돌아왔다.
    expect(layer()).toBeTruthy();
    expect(screen.getByText('시험에-쓰는-보기-코드', HIDDEN)).toBeTruthy();
    await pass(500);
    await tapAway();
    expect(layer()).toBeNull();
  });
});

describe('답이 오지 않을 때 (확정 시안 ask-other 「연결이 끊기면」 · 「오래 안 받으면」)', () => {
  beforeEach(listen);
  const askHermes = async (text: string) => {
    world.members = [cometto(), helper];
    await openAsk();
    pick('hermes');
    await ask(text);
    await waitFor(() => expect(world.sent).toHaveLength(1));
  };

  it('연결이 끊긴 에이전트: 서버의 한 줄이 가운데에 서고, 시킨 말은 다른 에이전트를 고르면 입력칸으로 돌아온다', async () => {
    await askHermes('요즘 포장은 어떤지 알아봐 줘');
    await arrive(skipped(2, 'hosted_connection_unavailable', 'Hermes의 연결이 끊겨 있어서 답하지 못했어요. [켜는 방법](https://example.com)'));
    // 에이전트가 한 말이 아니다: 말풍선도, 반김도 아니고 기다리는 중도 아니다.
    expect(screen.getByTestId('quick-ask-notice')).toHaveTextContent('Hermes의 연결이 끊겨 있어서 답하지 못했어요. 켜는 방법');
    expect(within(screen.getByTestId('quick-ask-turns')).queryByTestId('message-row')).toBeNull();
    // 까닭은 한 번만 말한다.
    expect(screen.queryByTestId('quick-ask-state')).toBeNull();
    expect(screen.queryByTestId('quick-ask-working', HIDDEN)).toBeNull();
    pick('cometto');
    expect(typed()).toBe('요즘 포장은 어떤지 알아봐 줘');
    await ask('요즘 포장은 어떤지 알아봐 줘');
    await waitFor(() => expect(world.dmWith).toEqual([HELPER, COMETTO]));
  });

  it('끊긴 것을 안 얼굴은 다른 에이전트를 보고 있어도 흐리게 남고, 누르면 까닭을 말한다 — 다시 열면 다시 시켜 볼 수 있다', async () => {
    await askHermes('요즘 포장은 어떤지 알아봐 줘');
    unfold();
    expect(screen.queryByTestId('quick-ask-off-hermes', HIDDEN)).toBeNull();
    await arrive(skipped(2, 'hosted_connection_unavailable', 'Hermes의 연결이 끊겨 있어서 답하지 못했어요.'));
    expect(screen.getByTestId('quick-ask-off-hermes', HIDDEN)).toBeTruthy();
    pick('cometto');
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    pick('hermes');
    expect(screen.getByTestId('quick-ask-off-hermes', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('quick-ask-note-hermes')).toHaveTextContent('연결이 꺼져 있어요');
    expect(say).toHaveBeenCalledWith('연결이 꺼져 있어요');
    expect(whom()).toHaveTextContent('코메토');
    fireEvent.press(screen.getByTestId('quick-ask-menu-away'));
    await tapAway();
    fireEvent.press(face());
    await screen.findByTestId('quick-ask-layer');
    unfold();
    expect(screen.queryByTestId('quick-ask-off-hermes', HIDDEN)).toBeNull();
  });

  it('같은 까닭의 줄은 10분에 한 번만 온다 — 다시 시켜도 까닭을 말하고, 답하는 중이라고 하지 않는다', async () => {
    world.delivery = {state: 'connection_unavailable'};
    await askHermes('첫 번째');
    expect(screen.getByTestId('quick-ask-waiting')).toBeTruthy();
    // 줄이 오지 않는다.
    await pass(CUT_WAIT_MS + 100);
    expect(screen.queryByTestId('quick-ask-waiting')).toBeNull();
    expect(screen.getByTestId('quick-ask-notice')).toHaveTextContent('Hermes의 연결이 끊겨 있어서 답하지 못했어요.');
    expect(screen.queryByTestId('quick-ask-state')).toBeNull();
  });

  it('소유자의 승인을 기다리는 대화면 그렇게 말하고, 연결 탓이라고 하지 않는다', async () => {
    world.delivery = {state: 'awaiting_owner', ownerMemberId: ME};
    await askHermes('첫 번째');
    await pass(CUT_WAIT_MS + 100);
    expect(screen.getByTestId('quick-ask-notice')).toHaveTextContent('한지후님이 이 대화를 승인해야 Hermes에게 전달돼요.');
    expect(screen.queryByTestId('quick-ask-state')).toBeNull();
    expect(screen.queryByText(/꺼져/, HIDDEN)).toBeNull();
  });

  it('5분 넘게 아무도 가져가지 않으면 「아직 받지 않았어요」이고, 까닭은 서버가 아는 때에만 붙는다', async () => {
    world.liveness = 'unresponsive';
    await askHermes('요즘 포장은 어떤지 알아봐 줘');
    await turnOf(HELPER, DM2, {state: 'queued', server: facts({phase: 'queued', aheadTotal: 0, queuedAtMs: Date.now() - 5 * 60_000 - 1})});
    await waitFor(() => expect(screen.getByTestId('quick-ask-waiting')).toHaveTextContent('아직 받지 않았어요연결이 꺼져 있을 수 있어요'));
    expect(screen.queryByTestId('quick-ask-working', HIDDEN)).toBeNull();
  });

  it('답 없이 끝난 일은 기다리지 않는다 — 끝난 것을 본 때에만 그렇게 말하고, 앞의 일이 끝난 것으로 새 일을 끝내지 않는다', async () => {
    await askHermes('첫 번째');
    await turnOf(HELPER, DM2, {runId: 'run-one'});
    act(() => clearAgentWorking(DM2, HELPER));
    // 신호가 사라진 것만으로는 모른다.
    await pass(ENDED_WAIT_MS + 1_000);
    expect(doing()).toBe('답하는 중');
    act(() => seedEndedRuns(['run-one']));
    await pass(ENDED_WAIT_MS + 1_000);
    expect(ended()).toBe('답 없이 끝났어요');
    await ask('두 번째');
    await waitFor(() => expect(world.sent).toHaveLength(2));
    await pass(ENDED_WAIT_MS + 1_000);
    expect(doing()).toBe('답하는 중');
  });
});

describe('닫은 뒤 (확정 시안 ask-cometto 2 C · ask-other 3 A)', () => {
  beforeEach(listen);

  it('일하는 쪽이 고개를 내밀고, 둘이 함께 일하면 둘 다 보인다', async () => {
    await askBoth();
    // 층이 열려 있는 동안에는 뒤의 칸이 따로 움직이지 않는다.
    expect(screen.queryByTestId('ask-peek', HIDDEN)).toBeNull();
    await tapAway();
    expect(within(face()).getByTestId('ask-peek-cometto-work')).toBeTruthy();
    expect(within(face()).getByTestId('ask-peek-hermes-work')).toBeTruthy();
    expect(face().props.accessibilityLabel).toBe('Hermes에게 시키기, 코메토 답하는 중, Hermes 답하는 중');
    // 칸의 폭과 자리는 그대로다. 다른 단추를 밀지 않는다.
    const {width, left} = StyleSheet.flatten(face().props.style) as {width: number; left: number};
    expect({width, left}).toEqual({width: tabWidthFor(750, 4), left: SHELL.barPadding + 2 * (tabWidthFor(750, 4) + SHELL.barGap)});
  });

  it('코메토가 아닌 둘이 함께 일해도 둘 다 보인다', async () => {
    world.members = [cometto(), helper, scout];
    await openAsk();
    pick('hermes');
    await ask('헤르메스에게 시킨 일');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    await turnOf(HELPER, DM2);
    keyboard(336);
    pick('grokbot');
    await ask('그록봇에게 시킨 일');
    await waitFor(() => expect(world.sent).toHaveLength(2));
    await turnOf(SCOUT, DM3);
    keyboard(0);
    await tapAway();
    const at = (id: string) => (StyleSheet.flatten(within(face()).getByTestId(id).props.style) as {left: number}).left;
    // 나중에 시킨 쪽이 오른쪽이고, 칸의 가운데에서 둘이 같은 만큼 떨어진다.
    const [left, right] = [at('ask-peek-hermes-work'), at('ask-peek-grokbot-work')];
    expect(left + ASK_PEEK.plateOfTwo / 2 + right + ASK_PEEK.plateOfTwo / 2).toBe(ASK_PEEK.tile);
    expect(right - left).toBeGreaterThan(ASK_PEEK.plateOfTwo);
    expect(within(face()).queryByTestId(/ask-peek-cometto/)).toBeNull();
  });

  it('승인하고 바로 닫아도 이어서 하는 일에 고개를 내밀고 그 답에 점이 선다', async () => {
    await pin(false);
    world.waits = [APPROVAL];
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    await ask('디자인 채널 만들어 줘');
    await turnOf(COMETTO, DM, {state: 'awaiting_approval', runId: 'r1'});
    fireEvent.press(await approveOf(APPROVAL));
    await waitFor(() => expect(world.decided).toHaveLength(1));
    await pass(200);
    await tapAway();
    // 승인한 일이 다시 돌기까지는 틈이 있다.
    await pass(3_000);
    await turnOf(COMETTO, DM, {runId: 'r1'});
    expect(within(face()).getByTestId('ask-peek-cometto-work')).toBeTruthy();
    act(() => clearAgentWorking(DM, COMETTO));
    await arrive(row(world.rows.length + 1, COMETTO, '채널을 만들었어요'));
    await pass(PEEK_DOT_MS + 50);
    expect(screen.getByTestId('shell-ask-dot')).toBeTruthy();
    fireEvent.press(face());
    expect(screen.getByText('채널을 만들었어요', HIDDEN)).toBeTruthy();
  });

  it('승인한 뒤 한참 아무 일도 없으면 다 본 일로 걷힌다', async () => {
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    await ask('디자인 채널 만들어 줘');
    fireEvent.press(await approveOf(APPROVAL));
    await waitFor(() => expect(world.decided).toHaveLength(1));
    await tapAway();
    await pass(11_000);
    fireEvent.press(face());
    await screen.findByTestId('quick-ask-input');
    expect(screen.queryByTestId('quick-ask-said', HIDDEN)).toBeNull();
  });

  it('답이 오면 한 번 반기고, 점이 서고, 내려간다 — 누르면 그 답으로 돌아간다', async () => {
    await pin(false);
    await askBoth();
    await tapAway();
    act(() => clearAgentWorking(DM2, HELPER));
    await arrive(row2(2, HELPER, '아홉 개가 포장 이야기예요'));
    expect(within(face()).getByTestId('ask-peek-hermes-greet')).toBeTruthy();
    expect(screen.queryByTestId('shell-ask-dot')).toBeNull();
    await pass(PEEK_DOT_MS + 50);
    expect(screen.getByTestId('shell-ask-dot')).toBeTruthy();
    await pass(PEEK_GREET_MS - PEEK_DOT_MS + 50);
    await pass(PEEK_SINK_MS + 50);
    // Hermes 는 내려갔고 코메토는 아직 일한다. 점은 볼 때까지 남는다.
    expect(within(face()).queryByTestId(/ask-peek-hermes/)).toBeNull();
    expect(within(face()).getByTestId('ask-peek-cometto-work')).toBeTruthy();
    expect(screen.getByTestId('shell-ask-dot')).toBeTruthy();
    expect(face().props.accessibilityLabel).toContain('Hermes 새 답');

    fireEvent.press(face());
    expect(screen.getByText('아홉 개가 포장 이야기예요', HIDDEN)).toBeTruthy();
    expect(screen.queryByText('코메토에게 시킨 일', HIDDEN)).toBeNull();
    await tapAway();
    expect(screen.queryByTestId('shell-ask-dot')).toBeNull();
    // 다 본 일은 걷히고, 다음에 누르면 하는 중인 쪽 앞에 선다.
    fireEvent.press(face());
    expect(screen.getByTestId('quick-ask-said')).toHaveTextContent('코메토에게 시킨 일');
  });

  it('닫혀 있는 동안에는 읽음을 옮기지 않고 보고 있다고도 하지 않는다 — 다시 열어 봤을 때 그 대화의 차례로 옮긴다', async () => {
    // 코메토의 1:1 은 글의 차례가 훨씬 크다. 하나로 견주면 Hermes 의 읽음이 영영 옮겨지지 않는다.
    world.rows = Array.from({length: 40}, (_, at) => row(at + 1, at % 2 === 0 ? ME : COMETTO, `옛 글 ${at + 1}`));
    world.readTo = {[DM]: 40, [DM2]: 0};
    await askBoth();
    await arrive(row(world.rows.length + 1, COMETTO, '코메토의 답'));
    keyboard(336);
    pick('cometto');
    await pass(500);
    expect(world.reads).toContainEqual([DM, 42]);
    await tapAway();
    world.reads = [];
    act(() => clearAgentWorking(DM2, HELPER));
    await arrive(row2(2, HELPER, '못 본 답'));
    await pass(1_000);
    expect(world.reads).toEqual([]);
    expect(viewedConversation()).toBeNull();
    fireEvent.press(face());
    expect(viewedConversation()?.channelId).toBe(DM2);
    await waitFor(() => expect(world.reads).toEqual([[DM2, 2]]));
  });

  it('한 층에서 에이전트를 옮겨 가며 봐도 대화마다 제 차례로 읽음을 옮긴다', async () => {
    world.rows = Array.from({length: 40}, (_, at) => row(at + 1, at % 2 === 0 ? ME : COMETTO, `옛 글 ${at + 1}`));
    world.readTo = {[DM]: 40, [DM2]: 0};
    await askBoth();
    await arrive(row(world.rows.length + 1, COMETTO, '코메토의 답'));
    keyboard(336);
    pick('cometto');
    await pass(500);
    expect(world.reads).toContainEqual([DM, 42]);
    act(() => clearAgentWorking(DM2, HELPER));
    await arrive(row2(2, HELPER, 'Hermes 의 답'));
    await pass(500);
    expect(world.reads).not.toContainEqual([DM2, 2]);
    pick('hermes');
    // 코메토의 차례(42)와 견주면 2 는 이미 알린 것이 된다.
    await waitFor(() => expect(world.reads).toContainEqual([DM2, 2]));
  });

  it('그 1:1 을 직접 읽으면 점이 걷힌다', async () => {
    world.members = [cometto(), helper];
    await openAsk();
    pick('hermes');
    await ask('헤르메스에게 시킨 일');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    await turnOf(HELPER, DM2);
    await tapAway();
    act(() => clearAgentWorking(DM2, HELPER));
    await arrive(row2(2, HELPER, '답'));
    await pass(PEEK_GREET_MS + PEEK_SINK_MS + 200);
    expect(screen.getByTestId('shell-ask-dot')).toBeTruthy();
    world.readTo = {[DM2]: 2};
    await act(async () => void (await client?.refetchQueries({queryKey: ['read-state']})));
    await waitFor(() => expect(screen.queryByTestId('shell-ask-dot')).toBeNull());
    expect(face().props.accessibilityLabel).toBe('Hermes에게 시키기');
  });

  it('앱을 뒤로 보냈다 와도 같다 — 그 사이 놓친 답을 읽어 와 점이 선다', async () => {
    await askBoth();
    await tapAway();
    await app('background');
    // 소켓이 내려가 있어 소식이 오지 않는다.
    world.rows2.push(row2(2, HELPER, '뒤에 있는 동안 온 답'));
    act(() => clearAgentWorking(DM2, HELPER));
    await pass(20_000);
    expect(screen.queryByTestId('shell-ask-dot')).toBeNull();
    await app('active');
    await pass(PEEK_GREET_MS + PEEK_SINK_MS + 200);
    expect(screen.getByTestId('shell-ask-dot')).toBeTruthy();
    fireEvent.press(face());
    expect(screen.getByText('뒤에 있는 동안 온 답', HIDDEN)).toBeTruthy();
  });

  it('답 없이 끝나면 고개를 내리고 점이 선다', async () => {
    await askBoth();
    await tapAway();
    act(() => clearAgentWorking(DM2, HELPER));
    act(() => seedEndedRuns([`run-${HELPER.slice(0, 4)}`]));
    await pass(ENDED_WAIT_MS + 100);
    await pass(PEEK_SINK_MS + 100);
    expect(within(face()).queryByTestId(/ask-peek-hermes/)).toBeNull();
    expect(screen.getByTestId('shell-ask-dot')).toBeTruthy();
    expect(face().props.accessibilityLabel).toContain('Hermes 답 없이 끝났어요');
    fireEvent.press(face());
    expect(ended()).toBe('답 없이 끝났어요');
    await tapAway();
    expect(screen.queryByTestId('shell-ask-dot')).toBeNull();
  });
});

describe('되풀이하는 움직임은 언제 멈추나 (ADR-0179 증보 2026-12-25)', () => {
  beforeEach(listen);
  /** 지금 돌고 있는 되풀이의 수. */
  const watchLoops = () => {
    let going = 0;
    const loop = Animated.loop;
    jest.spyOn(Animated, 'loop').mockImplementation((...args) => {
      const made = loop(...args);
      let on = false;
      return {
        ...made,
        start: (...rest: Parameters<typeof made.start>) => {
          if (!on) going += 1;
          on = true;
          made.start(...rest);
        },
        stop: () => {
          if (on) going -= 1;
          on = false;
          made.stop();
        },
      };
    });
    return () => going;
  };

  it('동작 줄이기면 층에서도 하단 줄에서도 되풀이가 하나도 없다', async () => {
    await pin(true);
    const loops = watchLoops();
    await askBoth();
    expect(screen.getByTestId('quick-ask-working', HIDDEN)).toBeTruthy();
    expect(loops()).toBe(0);
    await tapAway();
    expect(within(face()).getByTestId('ask-peek-hermes-work')).toBeTruthy();
    expect(loops()).toBe(0);
    // 반기지 않고 바로 점이 선다.
    act(() => clearAgentWorking(DM2, HELPER));
    await arrive(row2(2, HELPER, '답'));
    expect(within(face()).queryByTestId(/ask-peek-hermes/)).toBeNull();
    expect(screen.getByTestId('shell-ask-dot')).toBeTruthy();
  });

  it('앱이 뒤에 있는 동안 멈추고, 하단 줄에서는 1분 뒤 고개를 내민 채 멈춘다', async () => {
    await pin(false);
    const loops = watchLoops();
    await askBoth();
    expect(loops()).toBeGreaterThan(0);
    await app('background');
    expect(loops()).toBe(0);
    await app('active');
    expect(loops()).toBeGreaterThan(0);
    await tapAway();
    expect(loops()).toBeGreaterThan(0);
    // 대화가 하단 줄을 덮은 동안에도 멈춘다.
    fireEvent.press(screen.getByTestId(`sidebar-row-channel:${GENERAL}`));
    await screen.findByTestId('conversation-pane');
    await pass(1_000);
    expect(loops()).toBe(0);
    fireEvent.press(screen.getByTestId('header-back'));
    await pass(1_000);
    expect(loops()).toBeGreaterThan(0);
    await pass(PEEK_BUSY_MS + 100);
    expect(within(face()).getByTestId('ask-peek-hermes-work')).toBeTruthy();
    expect(loops()).toBe(0);
  });
});

/** 묶음 문법의 승인 카드(`intent` · `decision_mode`). 바깥 에이전트의 카드가 이 모양이다. */
const bundle = (seq: number, rows: [string, string][], extra: object = {}, action: object = {}) =>
  row(seq, COMETTO, '승인 요청', {
    type: 'approval_request',
    props: {
      approval_id: APPROVAL, run_id: 'r1', status: 'pending', title: '에이전트 데려오기', action_type: 'workspace_action', channel_id: DM,
      intent: '새 에이전트를 데려오려고 해요', can_decide: true, decision_mode: 'inline',
      action: {id: 'agent.invite', rows: rows.map(([label, value]) => ({label, value})), ...action},
      ...extra,
    },
  });
/** 서 있던 글이 바뀌어 실시간으로 온다. */
async function edited(next: Record<string, unknown>): Promise<void> {
  const store = storeOf(String(next.channelId));
  store.splice(store.findIndex(each => each.id === next.id), 1, next);
  await act(async () => {
    for (const ear of ears.filter(each => each.channelId === next.channelId)) {
      ear.onMessage({
        type: 'message.edited', v: 1, ts: Date.now(), seq: next.seq,
        payload: {
          id: next.id, channel_id: next.channelId, seq: next.seq, type: next.type, body: next.body, props: next.props, state: 'sent',
          author_member_id: next.authorMemberId, hlc_ts: Number(next.seq) + 1_000, hlc_count: 0, created_at_ms: next.createdAtMs, edited_at_ms: Date.now(),
        },
      });
    }
  });
}
/** 풀어 줄 때까지 답을 붙든다. */
function hold(): {held: Promise<void>; let: () => Promise<void>} {
  let go = (): void => {};
  const held = new Promise<void>(resolve => { go = resolve; });
  return {held, let: async () => { await act(async () => go()); await pass(50); }};
}
const paused = (id: string, extra: object) => member(id, {classification: 'team', paused: true, ...extra});
const reroster = () => act(async () => void (await client?.refetchQueries({queryKey: ['roster', WS]})));
const CODE = '시험에-쓰는-보기-코드';

describe('쓰던 말이 다른 에이전트에게 가지 않는다', () => {
  beforeEach(listen);

  it('쓰는 사이 고른 에이전트가 쉬게 되면 그 얼굴에 머물러 까닭을 말하고 보내기를 잠근다 — 손으로 고르면 그쪽으로 간다', async () => {
    world.members = [cometto(), helper];
    world.mainAgent = HELPER;
    await openAsk();
    await waitFor(() => expect(whom()).toHaveTextContent('Hermes'));
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), 'Hermes에게만 할 말');
    world.members = [cometto(), paused(HELPER, {displayName: 'Hermes', handle: 'hermes'})];
    await reroster();
    expect(whom()).toHaveTextContent('Hermes');
    expect(screen.getByTestId('quick-ask-resting')).toHaveTextContent(/Hermes/);
    expect(typed()).toBe('Hermes에게만 할 말');
    await ask('Hermes에게만 할 말');
    await pass(500);
    expect(world.dmWith).toEqual([]);
    // 닫았다 다시 열어도 그 말은 Hermes 앞에 있다.
    await tapAway();
    fireEvent.press(face());
    expect(typed()).toBe('Hermes에게만 할 말');
    expect(whom()).toHaveTextContent('Hermes');
    // 손으로 고른 것은 그대로 간다.
    pick('cometto');
    await ask('Hermes에게만 할 말');
    await waitFor(() => expect(world.dmWith).toEqual([COMETTO]));
  });

  it('쓰던 말을 받을 에이전트가 명부에서 사라져도 코메토로 넘어가지 않는다', async () => {
    world.members = [cometto(), helper, scout];
    await openAsk();
    pick('hermes');
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), 'Hermes에게만 할 말');
    world.members = [cometto(), scout];
    await reroster();
    expect(screen.getByTestId('quick-ask-resting')).toHaveTextContent('Hermes에게는 지금 시킬 수 없어요');
    await ask('Hermes에게만 할 말');
    await pass(500);
    expect(world.dmWith).toEqual([]);
  });

  it('고른 것을 서버에 적지 못해도 쓰던 말은 고른 에이전트에게 간다', async () => {
    world.members = [cometto(), helper];
    world.mainAgentPutStatus = 503;
    await openAsk();
    pick('hermes');
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), 'Hermes에게만 할 말');
    await screen.findByTestId('quick-ask-error');
    await ask('Hermes에게만 할 말');
    await waitFor(() => expect(world.dmWith).toEqual([HELPER]));
  });

  it('서버에 적힌 상대가 늦게 와도 쓰기 시작한 뒤에는 받는 쪽이 바뀌지 않는다', async () => {
    const saved = hold();
    world.members = [cometto(), helper];
    world.mainAgent = HELPER;
    world.mainAgentHeld = saved.held;
    await openAsk();
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '코메토에게 쓴 말');
    await saved.let();
    // 하단 줄의 얼굴은 서버의 답을 따라갔다. 쓰던 말의 상대는 그대로다.
    await waitFor(() => expect(String(face().props.accessibilityLabel)).toContain('Hermes'));
    expect(whom()).toHaveTextContent('코메토');
    await ask('코메토에게 쓴 말');
    await waitFor(() => expect(world.dmWith).toEqual([COMETTO]));
  });
});

describe('처음 시키는 에이전트 (새 1:1)', () => {
  beforeEach(listen);

  it('명부가 새 1:1 을 바로 알고, 원장이 카드를 모르면 곧장 다시 물어 승인 단추가 선다', async () => {
    world.waits = [];
    await openAsk();
    const roster = hold();
    world.rosterHeld = roster.held;
    await ask('디자인 채널 만들어 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    // 실시간이 듣는 방은 명부에서 읽는다. 명부의 다음 읽기(30초)를 기다리지 않는다.
    const rows = client?.getQueryData<{id: string; channelIds: string[]}[]>(['roster', WS]) ?? [];
    expect(rows.find(each => each.id === COMETTO)?.channelIds).toContain(DM);
    await roster.let();

    const ledger = hold();
    world.approvalsHeld = ledger.held;
    world.waits = [APPROVAL];
    await arrive(card(2, APPROVAL));
    await pass(200);
    // 원장을 다시 읽는 동안에는 다른 데서 정하라고도, 누가 정하는지도 말하지 않는다.
    expect(screen.getByTestId('card-approval-elsewhere', HIDDEN)).toHaveTextContent('확인 중');
    await ledger.let();
    await pass(200);
    expect(screen.getByTestId(`card-approval-${APPROVAL}-approve`, HIDDEN)).toBeTruthy();
  });

  it('묶음 카드도 원장을 읽는 동안에는 「확인 중」이고, 정말 내가 정할 것이 아니면 그 뒤에 그렇게 말한다', async () => {
    world.waits = [];
    await openAsk();
    await ask('Hermes 데려와 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    const ledger = hold();
    world.approvalsHeld = ledger.held;
    await arrive(bundle(2, [['이름', 'Hermes']], {can_decide: false}));
    await pass(200);
    const waiting = () => screen.getByTestId('request-bundle-waiting', HIDDEN);
    expect(waiting()).toHaveTextContent('확인 중');
    await ledger.let();
    await pass(200);
    expect(waiting()).not.toHaveTextContent('확인 중');
  });

  it('승인 카드가 층을 닫은 뒤에 와도 점이 선다', async () => {
    world.waits = [];
    await openAsk();
    await ask('디자인 채널 만들어 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    await tapAway();
    world.waits = [APPROVAL];
    await arrive(card(2, APPROVAL));
    await pass(PEEK_GREET_MS + PEEK_SINK_MS + 200);
    expect(screen.getByTestId('shell-ask-dot')).toBeTruthy();
    fireEvent.press(face());
    expect(await screen.findByTestId(`card-approval-${APPROVAL}-approve`)).toBeTruthy();
  });

  it('가장 새 글을 읽지 못하면 보내지 않고 까닭을 말한다 — 옛 승인 카드가 방금 시킨 일처럼 서지 않는다', async () => {
    world.rows = [row(1, ME, '지난주의 말'), card(2, APPROVAL)];
    world.newestFails = true;
    await openAsk();
    await ask('배포 상태 알려 줘');
    expect(await screen.findByTestId('quick-ask-error')).toBeTruthy();
    await pass(500);
    expect(screen.queryByText('지난주의 말', HIDDEN)).toBeNull();
    expect(screen.queryByTestId(`card-approval-${APPROVAL}-approve`, HIDDEN)).toBeNull();
    expect(world.sent).toEqual([]);
    expect(typed()).toBe('배포 상태 알려 줘');
    // 방금 생긴 1:1 에는 옛 말이 없다: 읽지 못해도 보낸다.
    world.rows = [];
    world.dmCreated = true;
    await ask('배포 상태 알려 줘');
    await waitFor(() => expect(world.sent).toEqual(['배포 상태 알려 줘']));
  });
});

describe('승인을 누르고 답이 오기 전에 떠나도 연결 코드를 잃지 않는다', () => {
  beforeEach(listen);
  const approveHeld = async () => {
    const decision = hold();
    world.members = [cometto(), helper];
    world.secret = CODE;
    world.decisionHeld = decision.held;
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    await ask('Hermes 데려와 줘');
    fireEvent.press(await approveOf(APPROVAL));
    await waitFor(() => expect(world.decided).toHaveLength(1));
    return decision;
  };
  const code = () => screen.queryByText(CODE, HIDDEN);

  it('닫은 뒤에 코드가 오면 그 카드로 층이 다시 서고, 첫 닫기는 한 번 말린다. 닫으면 남지 않는다', async () => {
    const decision = await approveHeld();
    await tapAway();
    expect(layer()).toBeNull();
    await decision.let();
    await waitFor(() => expect(layer()).toBeTruthy());
    expect(code()).toBeTruthy();
    await tapAway();
    expect(layer()).toBeTruthy();
    await pass(500);
    await tapAway();
    expect(layer()).toBeNull();
    // 한 번 보인 코드는 층과 함께 사라진다(ADR-0186 D4). 저절로 다시 서지도 않는다.
    await pass(2_000);
    expect(layer()).toBeNull();
    fireEvent.press(face());
    await screen.findByTestId('quick-ask-layer');
    expect(code()).toBeNull();
  });

  it('닫히는 사이에 와도 잃지 않는다', async () => {
    const decision = await approveHeld();
    await pass(CONFIRM_ARM_MS);
    fireEvent.press(screen.getByTestId('quick-ask-close'));
    await decision.let();
    await pass(400);
    expect(layer()).toBeTruthy();
    expect(code()).toBeTruthy();
  });

  it('다른 에이전트로 옮긴 사이에 와도 남아 있고, 닫으려 하면 그 카드로 돌아가 말린다', async () => {
    const decision = await approveHeld();
    keyboard(336);
    pick('hermes');
    await pass(1_000);
    await decision.let();
    expect(code()).toBeNull();
    const down = jest.spyOn(Keyboard, 'dismiss');
    await tapAway();
    expect(layer()).toBeTruthy();
    expect(code()).toBeTruthy();
    // 작은 폰에서는 자판이 올라와 있으면 코드의 끝만 보인다.
    expect(down).toHaveBeenCalled();
    // 그 사이 다시 그려진 카드에서도 같은 승인을 두 번 보내지 않는다.
    expect(world.decided).toHaveLength(1);
  });

  it('돌아온 카드는 답이 오기 전이면 보내는 중이고 다시 눌리지 않는다', async () => {
    const decision = await approveHeld();
    keyboard(336);
    pick('hermes');
    await pass(1_000);
    pick('cometto');
    await pass(1_000);
    const button = screen.getByTestId(`card-approval-${APPROVAL}-approve`, HIDDEN);
    expect(button).toHaveTextContent('보내는 중');
    expect(button.props.accessibilityState).toMatchObject({disabled: true, busy: true});
    fireEvent.press(button);
    // 화면을 읽어 주는 기능의 「승인」은 단추를 거치지 않는다.
    const cards = screen.getAllByTestId('message-row', HIDDEN).filter(each => (each.props.accessibilityActions ?? []).some((action: {name: string}) => action.name === 'momoApprove'));
    expect(cards).toHaveLength(1);
    fireEvent(cards[0]!, 'accessibilityAction', {nativeEvent: {actionName: 'momoApprove'}});
    await pass(100);
    expect(world.decided).toHaveLength(1);
    await decision.let();
    expect(code()).toBeTruthy();
  });

  it('카드가 답보다 먼저 끝나면 받는 중이라고 말하고, 코드를 복사했으면 닫을 때 말리지 않는다', async () => {
    const decision = hold();
    world.secret = CODE;
    world.decisionHeld = decision.held;
    const asked = bundle(2, [['이름', 'Hermes']]);
    await openAsk();
    await ask('Hermes 데려와 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    await arrive(asked);
    await pass(1000);
    fireEvent.press(await approveOf(APPROVAL));
    await waitFor(() => expect(world.decided).toHaveLength(1));
    await edited({...asked, props: {...(asked.props as object), status: 'approved', approval_status: 'approved', decided_by: ME, decided_at_ms: Date.now()}});
    expect(screen.getByTestId('request-bundle-receiving', HIDDEN)).toHaveTextContent('응답을 받는 중이에요.');
    await decision.let();
    expect(screen.queryByTestId('request-bundle-receiving', HIDDEN)).toBeNull();
    expect(code()).toBeTruthy();
    await pass(CONFIRM_ARM_MS + 100);
    fireEvent.press(screen.getByTestId('card-approval-link-once-copy', HIDDEN));
    await pass(50);
    await tapAway();
    expect(layer()).toBeNull();
  });
});

describe('잘못 눌리지 않는다', () => {
  beforeEach(listen);

  it('점이 선 얼굴을 두 번 톡 해도 열린 답이 바로 닫히지 않는다', async () => {
    await askBoth();
    await tapAway();
    act(() => clearAgentWorking(DM2, HELPER));
    await arrive(row2(2, HELPER, '아홉 개가 포장 이야기예요'));
    await pass(PEEK_GREET_MS + PEEK_SINK_MS + 200);
    fireEvent.press(face());
    await pass(120);
    // 두 번째 톡은 막 선 층의 빈 곳에 떨어진다.
    fireEvent.press(screen.getByTestId('quick-ask-close'));
    fireEvent.press(screen.getByTestId('quick-ask-blank'));
    await pass(400);
    expect(screen.getByText('아홉 개가 포장 이야기예요', HIDDEN)).toBeTruthy();
    await tapAway();
    expect(layer()).toBeNull();
  });

  it('층의 묶음 카드는 값을 접지 않는다. 서버가 줄여 보낸 값이 있으면 한 번 더 묻는다', async () => {
    const five: [string, string][] = [['이름', 'Hermes'], ['하는 일', '포장 조사'], ['채널', '#general'], ['권한', '글 읽기'], ['비용', '한 달 2만 원']];
    await openAsk();
    await ask('Hermes 데려와 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    await arrive(bundle(2, five));
    expect(screen.getAllByTestId('request-bundle-value', HIDDEN)).toHaveLength(5);
    expect(screen.queryByText(/외 \d+건/, HIDDEN)).toBeNull();
    await pass(1000);
    fireEvent.press(await approveOf(APPROVAL));
    await waitFor(() => expect(world.decided).toEqual([[APPROVAL, true]]));
  });

  it('다 보여 줄 수 없는 카드는 한 번에 승인되지 않는다', async () => {
    const many = Array.from({length: 14}, (_, at): [string, string] => [`값 ${at + 1}`, String(at + 1)]);
    await openAsk();
    await ask('Hermes 데려와 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    await arrive(bundle(2, many));
    fireEvent.press(await approveOf(APPROVAL));
    await pass(200);
    expect(world.decided).toEqual([]);
  });

  it('카드가 있는 자리로 돌아온 바로 뒤와 서버의 한 줄이 선 바로 뒤에는 아무 단추도 눌리지 않는다', async () => {
    const touch = () => screen.getByTestId('quick-ask-turns').props.pointerEvents;
    await askBoth();
    await arrive(card(2, APPROVAL));
    keyboard(336);
    await pass(CONFIRM_ARM_MS + 100);
    pick('cometto');
    expect(touch()).toBe('box-only');
    await pass(CONFIRM_ARM_MS + 100);
    expect(touch()).toBe('auto');
    // 자리는 그대로이고 줄만 는다.
    pick('hermes');
    await arrive(row2(2, HELPER, '받았어요'));
    await pass(CONFIRM_ARM_MS + 100);
    expect(touch()).toBe('auto');
    await arrive(skipped(3, 'other', 'Hermes에게 말을 전하지 못했어요.'));
    expect(screen.getByTestId('quick-ask-notice')).toBeTruthy();
    expect(touch()).toBe('box-only');
    await pass(CONFIRM_ARM_MS + 100);
    expect(touch()).toBe('auto');
  });
});

describe('대화를 여는 동안 쓴 둘째 글', () => {
  beforeEach(listen);

  it('여는 동안에는 보내기가 꺼지고 쓰던 글이 그대로 있다가, 열리면 보낸다', async () => {
    const dm = hold();
    world.dmHeld = dm.held;
    await openAsk();
    await ask('첫 글');
    await ask('둘째 글');
    expect(typed()).toBe('둘째 글');
    expect(screen.getByTestId('quick-ask-send')).toBeDisabled();
    await dm.let();
    await waitFor(() => expect(world.sent).toEqual(['첫 글']));
    expect(typed()).toBe('둘째 글');
    expect(screen.getByTestId('quick-ask-send')).toBeEnabled();
    await ask('둘째 글');
    await waitFor(() => expect(world.sent).toEqual(['첫 글', '둘째 글']));
  });

  it('열지 못하면 첫 글은 못 보낸 말풍선으로 남는다. 둘째 글을 보내도 사라지지 않고, 다시 보낼 수 있다', async () => {
    const dm = hold();
    world.dmHeld = dm.held;
    world.dmFails = true;
    await openAsk();
    await ask('첫 글');
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '둘째 글');
    await dm.let();
    expect(await screen.findByTestId('quick-ask-error')).toBeTruthy();
    const unsent = () => within(screen.getByTestId('quick-ask-unsent', HIDDEN));
    expect(unsent().getByText('첫 글', HIDDEN)).toBeTruthy();
    expect(typed()).toBe('둘째 글');
    world.dmFails = false;
    await ask('둘째 글');
    await waitFor(() => expect(world.sent).toEqual(['둘째 글']));
    expect(screen.queryByTestId('quick-ask-error')).toBeNull();
    expect(unsent().getByText('첫 글', HIDDEN)).toBeTruthy();
    fireEvent.press(unsent().getByRole('button', {name: /다시 보내기/, ...HIDDEN}));
    await waitFor(() => expect(world.sent).toEqual(['둘째 글', '첫 글']));
    expect(screen.queryByTestId('quick-ask-unsent', HIDDEN)).toBeNull();
  });
});

describe('말로 시키기 (#8098, ADR-0232 증보 1)', () => {
  beforeEach(listen);
  afterEach(() => {
    mockVoice = null;
  });
  /** 손으로 움직이는 가짜 귀. */
  function seatVoice({onDevice = true, permission = 'granted' as DictationPermission} = {}) {
    const ears = new Map<keyof DictationEvents, Set<(event: never) => void>>();
    let id = 0;
    const calls = {start: jest.fn(), stop: jest.fn(), cancel: jest.fn()};
    const tell = <K extends keyof DictationEvents>(event: K, body: Omit<DictationEvents[K], 'id'>) =>
      act(async () => ears.get(event)?.forEach(hear => hear({id, ...body} as never)));
    mockVoice = {
      availability: async () => ({onDevice, permission}),
      askPermission: async () => permission,
      start: async next => {
        id = next;
        calls.start();
      },
      stop: async () => void calls.stop(),
      cancel: async () => void calls.cancel(),
      addListener: (event, hear) => {
        const all = ears.get(event) ?? new Set();
        ears.set(event, all.add(hear as never));
        return {remove: () => void all.delete(hear as never)};
      },
    };
    return {
      calls,
      hear: (text: string) => tell('onHeard', {text}),
      close: (why: DictationEnd) => tell('onClosing', {why}),
      end: async (text: string, why: DictationEnd = 'stopped') => {
        await tell('onEnded', {text, why});
        await pass(500);
      },
    };
  }
  const mic = () => screen.queryByTestId('quick-ask-mic');
  const openVoice = async () => {
    await openAsk();
    await act(async () => {});
  };
  const press = () => act(async () => fireEvent.press(mic()!));

  it('마이크는 보내기의 왼쪽에 있다', async () => {
    seatVoice();
    await openVoice();
    expect(mic()!.props.accessibilityLabel).toBe('말로 시키기');
    const ids = screen.getAllByTestId(/^quick-ask-(mic|send)$/).map(each => each.props.testID as string);
    expect(ids).toEqual(['quick-ask-mic', 'quick-ask-send']);
  });

  it.each([
    ['받아쓰기 부품이 없는 앱', () => {}],
    ['이 언어를 스스로 알아듣지 못하는 기기', () => void seatVoice({onDevice: false})],
  ])('안 되는 곳에는 마이크가 아예 없고 나머지는 그대로다 — %s', async (_where, seat) => {
    seat();
    await openVoice();
    expect(mic()).toBeNull();
    await ask('손으로 쓴 말');
    await waitFor(() => expect(world.sent).toEqual(['손으로 쓴 말']));
  });

  it('빈 칸에서 듣는 동안 안내 글은 보이지 않는다: 물결과 들은 글이 그 자리에 선다', async () => {
    seatVoice();
    await openVoice();
    const hintOpacity = () => StyleSheet.flatten(screen.getByTestId('quick-ask-placeholder', HIDDEN).props.style).opacity;
    expect(hintOpacity()).toBeUndefined();
    await press();
    expect(hintOpacity()).toBe(0);
  });

  it('누르면 자판이 내려가고 들은 말이 쓰던 글 뒤에 보인다. 다시 누르면 그 글이 남고, 스스로 보내지 않는다', async () => {
    const voice = seatVoice();
    const down = jest.spyOn(Keyboard, 'dismiss');
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    await openVoice();
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '급한 일:');
    await press();
    expect(down).toHaveBeenCalled();
    expect(voice.calls.start).toHaveBeenCalledTimes(1);
    expect(mic()!.props.accessibilityLabel).toBe('그만 듣기');
    await voice.hear('다음 주 배송이');
    expect(screen.getByTestId('quick-ask-hearing')).toHaveTextContent('급한 일: 다음 주 배송이');    // 아직 쓰던 글이 아니다.
    expect(screen.getByTestId('quick-ask-input', HIDDEN).props.value).toBe('급한 일:');
    await press();
    expect(voice.calls.stop).toHaveBeenCalledTimes(1);
    await voice.end('다음 주 배송이 늦는 주문만 골라 줘');
    expect(screen.queryByTestId('quick-ask-hearing')).toBeNull();
    expect(typed()).toBe('급한 일: 다음 주 배송이 늦는 주문만 골라 줘');
    expect(say.mock.calls.filter(([text]) => text.includes('배송'))).toEqual([['급한 일: 다음 주 배송이 늦는 주문만 골라 줘']]);
    await pass(2_000);
    expect(world.sent).toEqual([]);
    // 이제 사람이 보낸다.
    fireEvent.press(screen.getByTestId('quick-ask-send'));
    await waitFor(() => expect(world.sent).toEqual(['급한 일: 다음 주 배송이 늦는 주문만 골라 줘']));
  });

  it('듣는 동안과 끝맺는 동안에는 단추도 자판의 보내기도 보내지 않는다', async () => {
    const voice = seatVoice();
    await openVoice();
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '쓰던 글');
    const send = () => {
      const input = screen.getByTestId('quick-ask-input', HIDDEN);
      // 자판의 보내기는 칸이 잠겨 있어도 늦게 올 수 있다: 받는 쪽을 바로 부른다.
      act(() => input.props.onSubmitEditing({nativeEvent: {text: '쓰던 글'}}));
      fireEvent.press(screen.getByTestId('quick-ask-send'));
    };
    await press();
    expect(screen.getByTestId('quick-ask-send')).toBeDisabled();
    send();
    await voice.close('stopped');
    expect(mic()).toBeDisabled();
    send();
    await pass(200);
    expect(world.sent).toEqual([]);
    await voice.end('');
    send();
    await waitFor(() => expect(world.sent).toEqual(['쓰던 글']));
  });

  it('허용되지 않았으면 눌렀을 때 까닭과 「설정 열기」를 말하고, 다시 쓰기 시작하면 걷힌다', async () => {
    seatVoice({permission: 'denied'});
    const settings = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    await openVoice();
    // 누르기 전에는 말하지 않는다.
    expect(screen.queryByTestId('quick-ask-deaf')).toBeNull();
    await press();
    expect(screen.getByTestId('quick-ask-deaf')).toHaveTextContent('마이크와 음성 인식을 허용해야 들을 수 있어요설정 열기');
    fireEvent.press(screen.getByTestId('quick-ask-settings'));
    expect(settings).toHaveBeenCalledTimes(1);
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '손으로 쓴다');
    expect(screen.queryByTestId('quick-ask-deaf')).toBeNull();
  });

  it('듣다가 멈추면 한 줄로 말하고 쓰던 글은 그대로 둔다', async () => {
    const voice = seatVoice();
    await openVoice();
    fireEvent.changeText(screen.getByTestId('quick-ask-input'), '쓰던 글');
    await press();
    await voice.hear('다음 주');
    await voice.end('', 'failed');
    expect(screen.getByTestId('quick-ask-deaf')).toHaveTextContent('듣지 못했어요. 마이크를 다시 눌러 주세요.');
    expect(screen.queryByTestId('quick-ask-settings')).toBeNull();
    expect(typed()).toBe('쓰던 글');
    await press();
    expect(screen.queryByTestId('quick-ask-deaf')).toBeNull();
    expect(voice.calls.start).toHaveBeenCalledTimes(2);
  });

  it('듣다가 층을 닫으면 마이크가 바로 닫히고, 이미 한 말은 쓰던 글에 남는다', async () => {
    const voice = seatVoice();
    await openVoice();
    await press();
    await voice.hear('다음 주 배송');
    await pass(CONFIRM_ARM_MS);
    fireEvent.press(screen.getByTestId('quick-ask-close'));
    expect(voice.calls.stop).toHaveBeenCalledTimes(1);
    await pass(400);
    expect(layer()).toBeNull();
    await voice.end('다음 주 배송');
    fireEvent.press(face());
    expect(typed()).toBe('다음 주 배송');
    expect(world.sent).toEqual([]);
  });
});

describe('움직임이 이어진다', () => {
  beforeEach(listen);

  it('자판이 올라도 굴러가는 상자의 높이와 굴린 자리는 그대로이고, 상자가 자판과 같은 길이와 곡선으로 옮겨 간다', async () => {
    await pin(false);
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    await ask('디자인 채널 만들어 줘');
    await approveOf(APPROVAL);
    const scroll = () => screen.getByTestId('quick-ask-scroll', HIDDEN);
    fireEvent(scroll(), 'contentSizeChange', 370, 1_400);
    await pass(500);
    const {scrollTo} = ScrollView.prototype as unknown as {scrollTo: jest.Mock};
    const from = scrollTo.mock.lastCall[0].y as number;
    fireEvent.scroll(scroll(), {nativeEvent: {contentOffset: {x: 0, y: from}, contentSize: {width: 370, height: 1_400}, layoutMeasurement: {width: 370, height: 700}}});
    const box = StyleSheet.flatten(scroll().props.style).maxHeight;
    const inset = scroll().props.contentInset as {top: number; bottom: number};
    scrollTo.mockClear();
    const timing = jest.spyOn(Animated, 'timing');
    keyboard(336, 310);
    expect(StyleSheet.flatten(scroll().props.style).maxHeight).toBe(box);
    expect(scrollTo).not.toHaveBeenCalled();
    // 보이는 높이가 준 만큼만 상자를 올린다: 카드의 단추가 그대로 보인다.
    const lift = (scroll().props.contentInset as {top: number}).top - inset.top;
    expect(lift).toBeGreaterThan(100);
    const glide = timing.mock.calls.find(([, config]) => config.toValue === -(inset.top + lift));
    expect(glide?.[1]).toMatchObject({duration: 310, easing: KEYBOARD_EASING, useNativeDriver: true});
    // 창은 글이 다 옮겨 간 뒤에 준다.
    const window = () => StyleSheet.flatten(screen.getByTestId('quick-ask-window', HIDDEN).props.style).height as number;
    const before = window();
    await pass(400);
    expect(window()).toBeLessThan(before);
    // 자판이 내려가는 순간 새 글이 함께 서고, 굴린 소식은 아직 오지 않았다. 그래도 상자가 창을 다 덮는다: 덮지 못한 아래가 비면 마지막 카드가 안 보인다.
    fireEvent(scroll(), 'contentSizeChange', 370, 2_200);
    scrollTo.mockClear();
    keyboard(0, 250);
    // 방금 굴린 자리를 안다: 다시 굴리지 않고 상자만 옮긴다.
    expect(scrollTo).not.toHaveBeenCalled();
    await pass(400);
    const {top} = scroll().props.contentInset as {top: number};
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThanOrEqual((box as number) - window());
    // 보이는 끝은 새 글의 끝이다.
    expect(scrollTo.mock.lastCall[0].y + top + window()).toBe(2_200);
  });

  it.each([400, 1_400])('글이 %i일 때 자판이 올라 창이 줄어도 상자는 줄지 않아 옮긴 뒤에도 창을 다 덮는다', async tall => {
    await pin(false);
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    await ask('디자인 채널 만들어 줘');
    await approveOf(APPROVAL);
    const scroll = () => screen.getByTestId('quick-ask-scroll', HIDDEN);
    fireEvent(scroll(), 'contentSizeChange', 370, tall);
    await pass(500);
    // 자리가 이 글보다 좁아질 만큼 올린다.
    keyboard(900, 250);
    await pass(400);
    const window = StyleSheet.flatten(screen.getByTestId('quick-ask-window', HIDDEN).props.style).height as number;
    const {top} = scroll().props.contentInset as {top: number};
    expect(top).toBeGreaterThan(0);
    // 높이를 적지 않으면 창에 맞춰 줄어들고, 그만큼 아래가 빈다.
    expect(StyleSheet.flatten(scroll().props.style).height).toBeGreaterThanOrEqual(top + window);
  });

  it('자판이 오른 채 넘치기 시작한 글도 자판이 내려갈 때 위가 비지 않는다 — 옮길 수 있는 만큼만 옮기고 나머지는 굴린다', async () => {
    await pin(false);
    world.answer = seq => card(seq, APPROVAL);
    await openAsk();
    keyboard(336, 250);
    await ask('디자인 채널 만들어 줘');
    await approveOf(APPROVAL);
    const scroll = () => screen.getByTestId('quick-ask-scroll', HIDDEN);
    fireEvent(scroll(), 'contentSizeChange', 370, 1_400);
    await pass(500);
    const {scrollTo} = ScrollView.prototype as unknown as {scrollTo: jest.Mock};
    scrollTo.mockClear();
    keyboard(0, 250);
    expect((scroll().props.contentInset as {top: number}).top).toBe(0);
    const window = StyleSheet.flatten(screen.getByTestId('quick-ask-window', HIDDEN).props.style).height as number;
    expect(scrollTo).toHaveBeenLastCalledWith({y: 1_400 - window, animated: true});
  });

  it('얼굴은 하단 줄에서 위쪽으로 넘치지 않고 날아가고, 이름과 말은 같은 스프링의 시계로 그 뒤에 나타난다', async () => {
    await pin(false);
    const spring = jest.spyOn(Animated, 'spring');
    await openAsk();
    const springs = spring.mock.calls.map(([, config]) => config);
    const of = ({stiffness, damping}: {stiffness: number; damping: number}) =>
      springs.filter(config => 'stiffness' in config && config.stiffness === stiffness && config.damping === damping);
    // 자리의 스프링은 감쇠비가 1 이상이다: 넘치면 얼굴이 화면 위쪽의 검은 칸에 닿는다. 넘치는 것은 크기뿐이다.
    expect(ASK_FACE_SPRING.damping).toBeGreaterThanOrEqual(2 * Math.sqrt(ASK_FACE_SPRING.stiffness));
    expect(of(ASK_FACE_SPRING)).toHaveLength(1);
    // 길이로 도는 움직임이나 JS 의 늦춤이면, 첫 그림에서 화면이 멈칫한 만큼 이름이 건너뛰어 얼굴보다 먼저 뜬다.
    const [tag] = of(ASK_TAG_SPRING);
    expect(tag).toMatchObject({...ASK_TAG_SPRING, toValue: 1, useNativeDriver: true});
    expect(tag?.delay ?? 0).toBe(0);
    // 얼굴이 자리에 거의 다 온 뒤에 나타나기 시작한다(두 스프링 모두 0 → 1).
    const first = (at: (ms: number) => number, value: number) => {
      let ms = 0;
      while (at(ms) < value) ms += 1;
      return ms;
    };
    const steady = ({stiffness}: {stiffness: number}) => (ms: number) => {
      const own = (Math.sqrt(stiffness) * ms) / 1000;
      return 1 - Math.exp(-own) * (1 + own);
    };
    expect(ASK_TAG_SPRING.damping).toBe(2 * Math.sqrt(ASK_TAG_SPRING.stiffness));
    expect(steady(ASK_FACE_SPRING)(first(steady(ASK_TAG_SPRING), ASK_TAG_SEEN[0]))).toBeGreaterThan(0.93);
    expect(first(steady(ASK_TAG_SPRING), ASK_TAG_SEEN[1])).toBeLessThan(420);
    // 막 연 층에서는 아직 보이지 않는다.
    expect(StyleSheet.flatten(screen.getByTestId('quick-ask-name', HIDDEN).props.style).opacity).toBe(0);
  });
});

// 우리 워커가 돌리는 에이전트다: 생존 판정이 없고(404) `agent.run.event`도 오지 않는다. 서버의 줄은 기다리는 동안에만 있고, 부탁한 사람에게만 수가 있다.
describe('우리 서버의 에이전트에게 시키고 기다린다 (ADR-0245 CQ7, #8097)', () => {
  const RUN = '0199aa11-2222-7000-8000-0000000000d1';
  const sockets = jest.requireMock('centrifuge') as {
    __clients: {getSubscription: (name: string) => {__emit: (event: string, frame: unknown) => void} | null}[];
    __reset: () => void;
  };
  beforeEach(() => {
    listen();
    sockets.__reset();
    world.members = [cometto(), {...helper, channelIds: [GENERAL, DM2]}];
    world.dms = [DM2];
  });
  const wait = (turnsAhead?: number) => {
    const call = world.rows2[0];
    world.runs = [{
      id: RUN, channelId: DM2, agentMemberId: HELPER, triggerMessageId: call?.id, triggerSummary: call?.body, status: 'queued', phase: 'queued',
      leaseState: 'none', stepCount: 0, hasWorkItem: false, ...(turnsAhead === undefined ? {} : {turnsAhead}), createdAtMs: Date.now(), updatedAtMs: Date.now(),
    }];
  };
  const frame = (run_status: string) =>
    act(async () => {
      const socket = sockets.__clients[sockets.__clients.length - 1];
      socket?.getSubscription(centrifugoAgentChannelName(WS, DM2, HELPER))?.__emit('publication', {
        data: {type: 'agent.status', v: 1, ts: Date.now(), payload: {run_id: RUN, agent_member_id: HELPER, channel_id: DM2, run_status, phase: run_status === 'queued' ? 'queued' : 'thinking'}},
      });
    });
  const reads = () => (globalThis.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes(`${DM2}/agent-runs/progress`)).length;
  async function askHermes(turnsAhead: number): Promise<void> {
    await openAsk();
    pick('hermes');
    await ask('회의록을 정리해 줘');
    await waitFor(() => expect(world.sent).toHaveLength(1));
    wait(turnsAhead);
    await frame('queued');
    await pass(100);
  }

  it('층: 앞의 수를 말하고 5초마다 한 번만 다시 읽는다. 시작하면 바로 「답하는 중」이고 그만 읽는다', async () => {
    await askHermes(2);
    expect(doing()).toBe('앞에 2건');
    wait(1);
    const before = reads();
    await pass(WAITING_REREAD_MS);
    expect(doing()).toBe('앞에 1건');
    // 줄에서 기다린 시간은 오래 걸리는 것으로 치지 않고, 90초가 지나도 5분이 지나도 남는다.
    await pass(6 * 60_000);
    expect(doing()).toBe('앞에 1건');
    expect(reads() - before).toBe(1 + (6 * 60_000) / WAITING_REREAD_MS);
    await frame('running');
    expect(doing()).toBe('답하는 중');
    const started = reads();
    await pass(SLOW_ANSWER_MS - 1_000);
    expect(doing()).toBe('답하는 중');
    expect(reads()).toBe(started);
  });

  it('층: 바로 다음이면(0) 숫자도 「대기 중」도 말하지 않는다', async () => {
    await askHermes(0);
    expect(doing()).toBe('답하는 중');
  });

  it('1:1 대화에서 부른 글과 이름 알약이 같은 수를 말하고 입력창 위는 비운다', async () => {
    await askHermes(2);
    await tapAway();
    fireEvent.press(await screen.findByTestId(`sidebar-row-dm:${DM2}`));
    await screen.findByTestId('conversation-pane');
    await pass(1_000);
    const said = () => [screen.queryByTestId('request-waiting-line')?.props.accessibilityLabel ?? null, screen.getByTestId('conversation-info-button').props.accessibilityLabel];
    expect(screen.queryByTestId('composer-rail')).toBeNull();
    expect(said()[0]).toBe('Hermes · 앞에 2건');
    expect(said()[1]).toBe('Hermes, 앞에 2건');
    // 글 아래 줄이 이미 말하므로 같은 글의 칩은 되풀이하지 않는다.
    expect(screen.queryByTestId('request-status-chip')).toBeNull();
    wait(1);
    await pass(WAITING_REREAD_MS);
    expect(said()[0]).toBe('Hermes · 앞에 1건');
    expect(said()[1]).toBe('Hermes, 앞에 1건');
    // 앱이 뒤에 있으면 읽지 않고, 돌아오면 한 번 읽는다.
    const before = reads();
    await app('background');
    await pass(10_000);
    expect(reads()).toBe(before);
    await app('active');
    await pass(100);
    expect(reads()).toBe(before + 1);

    await frame('running');
    expect(screen.queryByTestId('request-waiting-line')).toBeNull();
    // 일이 시작되면 이름 알약만 말하고 아래는 점 셋만 뛴다. 레일은 빈 칸도 남기지 않는다.
    expect(screen.queryByTestId('composer-working-text')).toBeNull();
    expect(screen.queryByTestId('composer-rail')).toBeNull();
    expect(said()[1]).toBe('Hermes, 작업 중');
    expect(screen.queryByTestId('talk-doing')).toBeNull();
    expect(screen.getByTestId('typing-bubble', {includeHiddenElements: true})).toBeTruthy();
  });
});
