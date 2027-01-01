import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Channel, RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React, {useState} from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {readDraft} from '../src/features/conversation/drafts';
import {firstMessageDraftKey} from '../src/features/conversation/FirstMessagePage';
import ConversationScreen from '../src/screens/ConversationScreen';
import PushProvider from '../src/push/PushProvider';
import {RealtimeProvider} from '../src/realtime/RealtimeProvider';
import {PersonLayer, type PersonView} from '../src/features/conversation/PersonLayer';
import {SessionProvider} from '../src/session/useSession';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {pinReduceMotion} from './fixtures/reduceMotion';

const mockCalls: string[] = [];
jest.mock('../src/features/conversation/usePersonalAgentCall', () => ({
  usePersonalAgentCall: ({channel}: {channel: {id: string} | null}) => ({
    tryCall: (body: string) => {
      mockCalls.push(`${channel?.id}: ${body}`);
      return false;
    },
    notice: null,
    dismissNotice: () => {},
  }),
}));

// 얼굴 카드 → 1:1 프로필 → 첫 글 (#8126, owner 2026-12-23): **글을 보내기 전까지 서버에 대화를 만들지 않는다.** 서버는 `fetch` 하나만 가짜다.
// 인물은 모두 가상이다(이도현 · 박서연 · 달무리 도우미).

const WS = '22222222-2222-4222-8222-222222222222';
const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const HERE = 'ch-general';

const person = (id: string, displayName: string, handle: string): RosterMember =>
  ({
    id, workspaceId: WS, kind: 'human', status: 'active', displayName, handle, role: 'member',
    channelCount: 1, channelIds: [HERE], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
  }) as RosterMember;
const MEMBERS = [person(SELF, '이도현', 'dohyun'), person(OTHER, '박서연', 'seoyeon')];
const BOT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const DIRECTORY = makeDirectory([...MEMBERS, {...person(BOT, '달무리 도우미', 'dalmuri'), kind: 'agent', ownerHumanId: SELF}]);
const GENERAL = {id: HERE, workspaceId: WS, kind: 'public', name: 'general', muted: false};
const LINE = {id: 'm-here', channelId: HERE, seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: OTHER, type: 'text', body: '안녕하세요, 서연이에요', state: 'sent', createdAtMs: 1};
const ME = {id: SELF, workspaceId: WS, kind: 'human' as const, displayName: '이도현', handle: 'dohyun'};
const DM = {id: 'ch-dm', workspaceId: WS, kind: 'dm', memberIds: [SELF, OTHER], muted: false} as unknown as Channel;

let posts: {url: string; body: Record<string, unknown>}[] = [];
let openStatus = 200;
function installFetch(): void {
  posts = [];
  openStatus = 200;
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const answer = (status: number, body: unknown) =>
      ({ok: status < 400, status, headers: {get: () => null}, text: async () => JSON.stringify(body), json: async () => body}) as unknown as Response;
    if ((init?.method ?? 'GET') === 'GET') {
      if (url.includes('/roster')) return answer(200, {members: MEMBERS});
      if (url.includes(`/channels/${HERE}/messages`)) return answer(200, {messages: [LINE]});
      if (url.includes('/messages')) return answer(200, {messages: []});
      if (/\/channels(\?|$)/.test(url)) return answer(200, {channels: [GENERAL, ...(posts.some(post => post.url.endsWith('/dms')) ? [DM] : [])]});
      if (url.includes('/read-state')) return answer(200, {read_states: []});
      return answer(200, {});
    }
    posts.push({url, body: JSON.parse(init?.body ?? '{}') as Record<string, unknown>});
    if (url.endsWith('/messages')) return answer(200, {id: 'm1', channelId: DM.id, seq: 1, body: '안녕하세요', authorMemberId: SELF, createdAtMs: 1});
    return answer(openStatus, openStatus === 200 ? {channel: DM, created: true} : {error: {message: 'nope'}});
  }) as unknown as typeof fetch;
}

const onEnter = jest.fn();
let client: QueryClient;
function Host({dms, first}: {dms: Channel[]; first: PersonView}): React.JSX.Element | null {
  const [view, setView] = useState<PersonView | null>(first);
  return view === null ? null : (
    <PersonLayer
      person={view}
      onChange={setView}
      workspaceId={WS}
      channelId={HERE}
      selfMemberId={SELF}
      peerId={null}
      dms={dms}
      directory={DIRECTORY}
      online
      nowMs={1}
      onOpenInfo={jest.fn()}
      onEnter={onEnter}
      onEnlargeAvatar={jest.fn()}
    />
  );
}
const show = (dms: Channel[] = [], first: PersonView = {memberId: OTHER, view: 'card'}) =>
  render(
    <QueryClientProvider client={client}>
      <SessionProvider member={ME}>
        <Host dms={dms} first={first} />
      </SessionProvider>
    </QueryClientProvider>,
  );

let release: (() => void) | null = null;
beforeEach(async () => {
  release = await pinReduceMotion(true);
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  __resetSessionStore();
  sessionPort.applyLogin({accessToken: 'access-token-1', refreshToken: 'refresh-token-1', realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket', member: ME});
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  onEnter.mockReset();
  installFetch();
});
afterEach(() => {
  cleanup();
  client.clear();
  release?.();
});

async function toFirstMessage(): Promise<void> {
  show();
  fireEvent.press(screen.getByTestId('profile-open-page'));
  expect(screen.getByTestId('conversation-info-page')).toBeTruthy();
  fireEvent.press(screen.getByTestId('conversation-info-message'));
  await screen.findByTestId('first-message-pane');
}

it('대화가 없는 사람: 카드 · 프로필 · 첫 글 장을 열어도 만들지 않는다 — 뒤로 가면 프로필이다', async () => {
  await toFirstMessage();
  fireEvent.press(screen.getAllByTestId('header-back').at(-1)!);
  await waitFor(() => expect(screen.queryByTestId('first-message-pane')).toBeNull());
  expect(screen.getByTestId('conversation-info-page')).toBeTruthy();
  expect(posts).toEqual([]);
});

it('다른 대화에서 연 내 에이전트의 프로필에서도 이름을 고치는 장이 열린다 (확정 시안 3 A)', () => {
  show([], {memberId: BOT, view: 'profile'});
  fireEvent.press(screen.getByTestId('conversation-info-edit'));
  expect(screen.getByTestId('profile-edit-name').props.value).toBe('달무리 도우미');
});

it('보내면 한 번 열고, 글은 그 대화의 보내기에 맡긴다 — 이 장은 스스로 보내지 않는다', async () => {
  await toFirstMessage();
  fireEvent.changeText(screen.getByTestId('composer-input'), '안녕하세요');
  fireEvent.press(screen.getByTestId('composer-send'));
  await waitFor(() => expect(onEnter).toHaveBeenCalledTimes(1));
  expect(onEnter.mock.calls[0][0]).toMatchObject({id: 'ch-dm'});
  expect(onEnter.mock.calls[0][1]).toMatchObject({channelId: 'ch-dm', body: '안녕하세요'});
  expect(posts).toHaveLength(1);
  expect(posts[0].url).not.toMatch(/\/messages$/);
  expect(readDraft(firstMessageDraftKey(OTHER))).toBe('');
});

it('열지 못했으면 쓴 글이 입력창에 돌아온다', async () => {
  await toFirstMessage();
  openStatus = 500;
  fireEvent.changeText(screen.getByTestId('composer-input'), '안녕하세요');
  fireEvent.press(screen.getByTestId('composer-send'));
  await screen.findByTestId('first-message-error');
  expect(screen.getByTestId('composer-input').props.value).toBe('안녕하세요');
  expect(onEnter).not.toHaveBeenCalled();
});

it('보내고 바로 떠나도 글은 간다 — 다시 들어가지는 않는다', async () => {
  await toFirstMessage();
  fireEvent.changeText(screen.getByTestId('composer-input'), '안녕하세요');
  fireEvent.press(screen.getByTestId('composer-send'));
  cleanup();
  await waitFor(() => expect(posts.filter(post => post.url.endsWith('/messages'))).toHaveLength(1));
  expect(posts.at(-1)!.body).toMatchObject({body: '안녕하세요'});
  expect(onEnter).not.toHaveBeenCalled();
});

it('대화가 있는 사람의 「메시지」는 첫 글 장 없이 그 대화로 간다', async () => {
  show([DM]);
  fireEvent.press(screen.getByTestId('profile-open-dm'));
  await waitFor(() => expect(onEnter.mock.calls).toEqual([[expect.objectContaining({id: 'ch-dm'}), undefined]]));
  expect(screen.queryByTestId('first-message-pane')).toBeNull();
});

// 내 개인 에이전트를 부르는 길(#3638)은 그 대화의 보내기에만 있다 — 첫 글이 그 길을 비켜 가면 글만 남고 아무도 불리지 않는다.
it('화면: 첫 글은 새 대화가 선 뒤 그 대화의 보내기로 한 번 나간다 — 개인 에이전트를 부르는 길을 먼저 지난다', async () => {
  mockCalls.length = 0;
  function Shell(): React.JSX.Element {
    const [at, setAt] = useState({channelId: HERE, title: 'general'});
    return <ConversationScreen {...at} onBack={jest.fn()} onOpenConversation={(channelId, title) => setAt({channelId, title})} />;
  }
  render(
    <QueryClientProvider client={client}>
      <SessionProvider member={ME}>
        <PushProvider>
          <RealtimeProvider>
            <Shell />
          </RealtimeProvider>
        </PushProvider>
      </SessionProvider>
    </QueryClientProvider>,
  );
  fireEvent.press(await screen.findByTestId('profile-avatar-target', {}, {timeout: 8000}));
  fireEvent.press(await screen.findByTestId('profile-open-dm'));
  const pane = within(await screen.findByTestId('first-message-pane'));
  const opens = () => posts.filter(post => post.url.endsWith('/dms')).length;
  expect(opens()).toBe(0);
  fireEvent.changeText(pane.getByTestId('composer-input'), '첫 글이에요');
  fireEvent.press(pane.getByTestId('composer-send'));
  await waitFor(() => expect(posts.filter(post => post.url.endsWith('/channels/ch-dm/messages'))).toHaveLength(1), {timeout: 8000});
  expect(opens()).toBe(1);
  expect(mockCalls).toEqual(['ch-dm: 첫 글이에요']);
  expect(screen.queryByTestId('first-message-pane')).toBeNull();
  expect(screen.getByTestId('conversation-title')).toHaveTextContent('박서연');
}, 30000);
