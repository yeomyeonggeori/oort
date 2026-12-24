import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {stopSendLine} from '../src/features/conversation/sendLine';
import AppShell from '../src/shell/AppShell';
import {plusMenuGeometry} from '../src/shell/PlusMenu';
import {SHELL, shellGeometry, tabWidthFor} from '../src/shell/ShellChrome';
import {__setNonSecretStore} from '../src/storage/kv';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';

// 폰의 「코메토에게 시키기」 (#8125 · #8126, 확정 시안 b2): 하단 줄의 부르기 칸 → 시트 → 1:1 로 보내기 → 답과 승인이 그 시트 안에.
// 셸 · 보내기 줄 · 타임라인 · 승인 카드는 제품의 것이고 서버만 가짜다.

const WS = '22222222-2222-4222-8222-222222222222';
const ME = '11111111-1111-4111-8111-111111111111';
const COMETTO = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const HELPER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const GENERAL = '33333333-3333-4333-8333-333333333333';
const DM = '44444444-4444-4444-8444-444444444444';
const APPROVAL = '55555555-5555-4555-8555-555555555555';
const SELF: Member = {id: ME, workspaceId: WS, kind: 'human', displayName: '한지후', handle: 'jihu'};

interface World {
  members: object[];
  rows: Record<string, unknown>[];
  sent: string[];
  decided: boolean[];
  opened: number;
  dmFails: boolean;
  answer: ((seq: number) => Record<string, unknown>) | null;
  /** 서버에 적힌 내 에이전트. `absent` 는 길이 없는 옛 서버다. */
  mainAgent: string | null | 'absent';
  mainAgentPuts: (string | null)[];
  mainAgentPutStatus: number;
  /** 명부의 답을 이때까지 붙든다. */
  rosterHeld: Promise<void> | null;
  /** 명부 읽기가 실패한다(오프라인 · 서버 5xx). */
  rosterFails?: boolean;
}
let world: World;

const member = (id: string, extra: object) => ({
  id, workspaceId: WS, kind: 'agent', status: 'active', role: 'member', displayName: id, handle: id.slice(0, 4),
  channelCount: 1, channelIds: [GENERAL], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
});
const cometto = (extra: object = {}) =>
  member(COMETTO, {displayName: '코메토', handle: 'cometto', defaultIdentity: true, asleep: false, paused: false, classification: 'team', ...extra});
const helper = member(HELPER, {displayName: 'Hermes', handle: 'hermes', classification: 'team'});
const row = (seq: number, author: string, body: string, extra: object = {}) => ({
  id: `99999999-0000-4000-8000-${String(seq).padStart(12, '0')}`, channelId: DM, seq, hlcTs: seq, hlcCount: 0,
  authorMemberId: author, type: 'text', body, state: 'sent', createdAtMs: Date.now(), ...extra,
});

function json(status: number, body: unknown): Response {
  return {status, ok: status < 300, text: async () => JSON.stringify(body)} as unknown as Response;
}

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
      }
      return json(200, {agentMemberId: world.mainAgent});
    }
    if (url.endsWith('/dms') && method === 'POST') {
      world.opened += 1;
      if (world.dmFails) throw new TypeError('Network request failed');
      return json(200, {created: false, channel: {id: DM, workspaceId: WS, kind: 'dm', muted: false, memberIds: [ME, COMETTO]}});
    }
    if (url.includes('/decision')) {
      const body = JSON.parse(String(init?.body)) as {approve: boolean};
      world.decided.push(body.approve);
      return json(200, {approval_id: APPROVAL, status: body.approve ? 'approved' : 'rejected', decided_by: ME, decided_at_ms: Date.now()});
    }
    if (url.includes('/messages') && method === 'POST') {
      const body = (JSON.parse(String(init?.body)) as {body: string}).body;
      world.sent.push(body);
      const sent = row(world.rows.length + 1, ME, body);
      world.rows.push(sent);
      if (world.answer) world.rows.push(world.answer(world.rows.length + 1));
      return json(200, sent);
    }
    if (url.includes(`/channels/${DM}/messages`)) {
      return json(200, {messages: url.includes('after=') ? [] : url.includes('limit=1') && !url.includes('limit=10') ? world.rows.slice(-1) : world.rows});
    }
    if (url.includes('/messages')) return json(200, {messages: []});
    if (url.includes('/roster')) {
      await world.rosterHeld;
      if (world.rosterFails) return json(503, {error: {message: 'nope'}});
      return json(200, {members: [member(ME, {kind: 'human', role: 'owner', displayName: '한지후', handle: 'jihu'}), ...world.members]});
    }
    if (url.includes('/channels')) {
      return json(200, {channels: [{id: GENERAL, workspaceId: WS, kind: 'public', name: 'general', muted: false}]});
    }
    if (url.includes('/read-state')) return json(200, {read_states: []});
    if (url.includes('/approvals')) {
      return json(200, {approvals: world.decided.length > 0 ? [] : [{
        id: APPROVAL, workspace_id: WS, run_id: 'r1', channel_id: DM, requested_by: COMETTO, action_type: 'workspace_action', status: 'pending',
        expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now() - 1000, payload: {},
      }]});
    }
    if (url.includes('/inbox')) return json(404, {error: {code: 'not_found', message: 'not found'}});
    return json(200, {});
  }) as unknown as typeof fetch;
}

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
async function openSheet(): Promise<void> {
  await renderShell();
  fireEvent.press(await screen.findByTestId('shell-ask'));
  await screen.findByTestId('quick-ask-input');
}
async function ask(text: string): Promise<void> {
  fireEvent.changeText(screen.getByTestId('quick-ask-input'), text);
  fireEvent(screen.getByTestId('quick-ask-input'), 'submitEditing', {nativeEvent: {text}});
  await act(async () => {});
}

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
  world = {members: [cometto()], rows: [], sent: [], decided: [], opened: 0, dmFails: false, answer: null, mainAgent: null, mainAgentPuts: [], mainAgentPutStatus: 200, rosterHeld: null};
  installFetch();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({
    accessToken: 'test-access', refreshToken: 'test-refresh', member: SELF,
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  });
});
afterEach(() => {
  cleanup();
  client?.clear();
  stopSendLine();
  __resetSessionStore();
  __setNonSecretStore(null);
  __resetServerBaseCache();
  jest.useRealTimers();
});

describe('부르기 칸의 자리', () => {
  it.each([320, 375, 390, 430])('%i 폭에서 네 칸과 + 가 한 묶음으로 가운데에 서고 넘치지 않는다', width => {
    const bar = shellGeometry(width, 4);
    expect(bar.barLeft).toBeCloseTo(width - bar.plusRight);
    expect(bar.barLeft).toBeGreaterThanOrEqual(16);
    expect(bar.gap).toBe(SHELL.plusGap);
    expect(tabWidthFor(width, 4)).toBeGreaterThanOrEqual(44);
    // + 메뉴의 오른쪽 끝은 옮겨 간 + 를 따라간다.
    expect(plusMenuGeometry(width, 4).right).toBeCloseTo(width - bar.plusRight);
  });

  it('인박스와 검색 사이의 단추다 — 탭이 아니고, 눌러도 탭이 바뀌지 않는다', async () => {
    await renderShell();
    const slot = await screen.findByTestId('shell-ask');
    expect(slot.props.accessibilityRole).toBe('button');
    const style = StyleSheet.flatten(slot.props.style);
    const step = tabWidthFor(750, 4) + SHELL.barGap;
    expect(style.left).toBe(SHELL.barPadding + 2 * step);
    expect(StyleSheet.flatten(screen.getByTestId('tab-search').props.style).marginLeft).toBe(step);
    fireEvent.press(slot);
    await screen.findByTestId('quick-ask-sheet');
    expect(screen.getByTestId('tab-home', HIDDEN).props.accessibilityState).toEqual({selected: true});
  });

  it('명부를 받는 동안에도 자리를 비워 둔다 — 받은 뒤 다른 단추가 움직이지 않는다', async () => {
    let arrive = (): void => {};
    world.rosterHeld = new Promise<void>(resolve => { arrive = resolve; });
    mountShell();
    const places = () => ['tab-home', 'tab-inbox', 'tab-search'].map(id => {
      const {width, marginLeft} = StyleSheet.flatten(screen.getByTestId(id).props.style) as {width: number; marginLeft: number};
      return {id, width, marginLeft};
    });
    await screen.findByTestId('tab-search');
    expect(screen.queryByTestId('shell-ask', HIDDEN)).toBeNull();
    const before = places();
    await act(async () => arrive());
    await screen.findByTestId('shell-ask');
    expect(places()).toEqual(before);
  });

  it('명부 읽기가 실패해도 자리를 비워 둔다 — 다시 읽혀 돌아올 때 다른 단추가 움직이지 않는다', async () => {
    world.rosterFails = true;
    mountShell();
    const gap = () => StyleSheet.flatten(screen.getByTestId('tab-search').props.style).marginLeft as number;
    await screen.findByTestId('tab-search');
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

  it('부를 에이전트가 없는 공간에는 칸이 없고 탭은 예전 폭이다', async () => {
    world.members = [];
    await renderShell();
    expect(screen.queryByTestId('shell-ask', HIDDEN)).toBeNull();
    expect(StyleSheet.flatten(screen.getByTestId('tab-search').props.style).marginLeft).toBe(0);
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
    const release = await pinReduceMotion(true);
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
    release();
  });
});

describe('시키기', () => {
  it('적은 말이 1:1 로 한 번 나가고, 옛 대화는 보이지 않고 답만 선다', async () => {
    world.rows = [row(1, ME, '옛날에 시킨 일'), row(2, COMETTO, '옛 답')];
    world.answer = seq => row(seq, COMETTO, '이름은 무엇으로 할까요');
    await openSheet();
    expect(screen.getByTestId('quick-ask-starter-channel')).toBeTruthy();
    await ask('디자인 채널 만들어 줘');
    await waitFor(() => expect(world.sent).toEqual(['디자인 채널 만들어 줘']));
    const sheet = within(screen.getByTestId('quick-ask-turns'));
    await waitFor(() => expect(sheet.getByText('이름은 무엇으로 할까요', HIDDEN)).toBeTruthy());
    expect(sheet.getAllByTestId('quick-ask-said')).toHaveLength(1);
    expect(sheet.queryByText('옛 답', HIDDEN)).toBeNull();
    expect(screen.queryByTestId('quick-ask-waiting')).toBeNull();
    expect(world.opened).toBe(1);
  });

  it('승인 카드가 시트 안에서 그대로 정해진다', async () => {
    world.answer = seq =>
      row(seq, COMETTO, '채널 만들기', {
        type: 'approval_request',
        props: {
          approval_id: APPROVAL, run_id: 'r1', status: 'pending', title: '채널 만들기', action_type: 'workspace_action', channel_id: DM,
          action: {id: 'channel.create', rows: [{label: '채널', value: '디자인'}], required_role: 'admin'},
        },
      });
    await openSheet();
    await ask('디자인 채널 만들어 줘');
    const approve = await screen.findByTestId(`card-approval-${APPROVAL}-approve`);
    expect(world.decided).toEqual([]);
    fireEvent.press(approve);
    await waitFor(() => expect(world.decided).toEqual([true]));
  });

  it('대화를 열지 못하면 까닭을 말하고 쓴 말을 돌려놓는다', async () => {
    world.dmFails = true;
    await openSheet();
    await ask('디자인 채널 만들어 줘');
    expect(await screen.findByTestId('quick-ask-error')).toBeTruthy();
    expect(screen.getByTestId('quick-ask-input').props.value).toBe('디자인 채널 만들어 줘');
    expect(world.sent).toEqual([]);
  });

  it('상대가 하나면 얼굴에 화살표가 서지 않는다', async () => {
    await openSheet();
    expect(screen.getByTestId('quick-ask-input')).toBeTruthy();
    expect(screen.queryByTestId('quick-ask-choose-more')).toBeNull();
  });

  it('상대가 둘이면 얼굴을 눌러 고르고, 고른 상대가 단추에도 남는다', async () => {
    world.members = [cometto(), helper];
    await openSheet();
    // 고를 수 있다는 것은 얼굴 옆의 작은 화살표가 말한다.
    expect(within(screen.getByTestId('quick-ask-choose')).getByTestId('quick-ask-choose-more')).toBeTruthy();
    fireEvent.press(screen.getByTestId('quick-ask-choose'));
    fireEvent.press(screen.getByTestId('quick-ask-agent-hermes'));
    expect(screen.queryByTestId('quick-ask-starter-channel')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('shell-ask', HIDDEN).props.accessibilityLabel).toContain('Hermes'));
    // 서버에 남아 맥과 같은 얼굴이다(ADR-0239 D7).
    await waitFor(() => expect(world.mainAgentPuts).toEqual([HELPER]));
  });

  it('서버에 적힌 상대로 서고, 적지 못하면 앞의 얼굴로 돌아가 그렇게 말한다', async () => {
    world.members = [cometto(), helper];
    world.mainAgent = HELPER;
    world.mainAgentPutStatus = 500;
    await openSheet();
    const name = () => String(screen.getByTestId('shell-ask', HIDDEN).props.accessibilityLabel);
    await waitFor(() => expect(name()).toContain('Hermes'));
    fireEvent.press(screen.getByTestId('quick-ask-choose'));
    fireEvent.press(screen.getByTestId('quick-ask-agent-cometto'));
    expect(await screen.findByTestId('quick-ask-error')).toHaveTextContent(/바꾸지 못했어요/);
    expect(world.mainAgentPuts).toEqual([COMETTO]);
    await waitFor(() => expect(name()).toContain('Hermes'));
  });

  it('길이 없는 서버에서는 이 폰의 선택으로 남고, 서버가 갖춰지면 비어 있을 때 한 번 올린다', async () => {
    world.members = [cometto(), helper];
    world.mainAgent = 'absent';
    await openSheet();
    fireEvent.press(screen.getByTestId('quick-ask-choose'));
    fireEvent.press(screen.getByTestId('quick-ask-agent-hermes'));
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
