import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {stopSendLine} from '../src/features/conversation/sendLine';
import AppShell from '../src/shell/AppShell';
import {ASK_BUTTON, askButtonFrame} from '../src/shell/AskButton';
import {plusMenuGeometry} from '../src/shell/PlusMenu';
import {SHELL, shellGeometry} from '../src/shell/ShellChrome';
import {__setNonSecretStore} from '../src/storage/kv';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {installAppClock, SHELL_WAIT_TEST_TIMEOUT_MS} from './fixtures/fakeClock';

// 폰의 「코메토에게 시키기」 (#8125, 확정 시안 폰 「가」): + 바로 위의 단추 → 시트 → 1:1 로 보내기 → 답과 승인이 그 시트 안에.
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
async function renderShell(): Promise<void> {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  render(
    <QueryClientProvider client={client}>
      <AppShell member={SELF} />
    </QueryClientProvider>,
  );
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
  world = {members: [cometto()], rows: [], sent: [], decided: [], opened: 0, dmFails: false, answer: null};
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

describe('코메토 단추의 자리', () => {
  it.each([320, 375, 390, 430])('%i 폭에서 + 바로 위 같은 줄에 서고 겹치지 않는다', width => {
    const frame = askButtonFrame(width);
    expect(frame.left).toBe(shellGeometry(width).plusLeft);
    expect(frame.bottom).toBeGreaterThanOrEqual(SHELL.bottom + SHELL.barHeight);
    expect(ASK_BUTTON.size).toBe(SHELL.plus);
    // + 메뉴는 이 자리에 뜬다 — 그래서 메뉴가 열린 동안 단추가 물러난다.
    expect(plusMenuGeometry(width).bottom).toBeLessThan(frame.bottom + ASK_BUTTON.size);
  });

  it('+ 메뉴가 열리면 물러나고 닫히면 돌아온다. 목록 끝은 단추만큼 더 비운다', async () => {
    await renderShell();
    await screen.findByTestId('shell-ask');
    const pad = StyleSheet.flatten(screen.getByTestId('sidebar-list').props.contentContainerStyle).paddingBottom;
    expect(pad).toBeGreaterThan(askButtonFrame(390).bottom + ASK_BUTTON.size);
    fireEvent.press(screen.getByTestId('shell-plus'));
    expect(screen.queryByTestId('shell-ask')).toBeNull();
    fireEvent.press(screen.getByTestId('plus-menu-scrim', HIDDEN));
    expect(await screen.findByTestId('shell-ask')).toBeTruthy();
  });

  it('시킬 상대가 없거나 코메토가 잠들어 있으면 단추가 없다', async () => {
    world.members = [cometto({asleep: true})];
    await renderShell();
    expect(screen.queryByTestId('shell-ask', HIDDEN)).toBeNull();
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

  it('상대가 둘이면 얼굴을 눌러 고르고, 고른 상대가 단추에도 남는다', async () => {
    world.members = [cometto(), helper];
    await openSheet();
    fireEvent.press(screen.getByTestId('quick-ask-choose'));
    fireEvent.press(screen.getByTestId('quick-ask-agent-hermes'));
    expect(screen.queryByTestId('quick-ask-starter-channel')).toBeNull();
    expect(screen.getByTestId('shell-ask', HIDDEN).props.accessibilityLabel).toContain('Hermes');
  });
});
