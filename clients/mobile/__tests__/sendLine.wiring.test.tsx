import {aiConsentOff} from '@momo/core/testkit';
import NetInfo from '@react-native-community/netinfo';
import type {Member} from '@momo/core/lib/api';
import {fetchWithDeadline} from '@momo/core/lib/http';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, renderHook} from '@testing-library/react-native';
import React from 'react';
import {AppState} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {
  ConnectionProvider,
  NO_FEED,
  type SocketFeed,
} from '../src/features/connection/ConnectionProvider';
import {readFailedSends} from '../src/features/conversation/failedSends';
import {stopSendLine} from '../src/features/conversation/sendLine';
import {useTimeline} from '../src/features/conversation/useTimeline';
import type {ChannelRail} from '../src/realtime/channelRail';
import {SessionProvider} from '../src/session/useSession';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// =============================================================================
// 폰의 보내기 줄 배선 (#6805) — 대화 화면(`useTimeline`) → 세션의 보내기 줄(`sendLine.ts`) → 코어 실행기(#6720).
//
// 가짜는 `fetch`(서버) 하나와 시계뿐이다. 보내기 요청은 진짜 `sendMessage` → `fetchWithDeadline`(15초 마감 · REST 결과 알림)을 지나고, 신호는
// 진짜 연결 공급자(`ConnectionProvider`)를 지난다: 기기 온라인은 `NetInfo`, 소켓은 전송이 부르는 `feedRef`, 앱 앞뒤는 `AppState`. 다른 요청의
// 답도 진짜 `fetchWithDeadline` 이 알린다 - 그래서 「보내기 길 자기 답은 신호가 아니다」는 울타리까지 함께 잰다.
//
// 숫자는 상수가 아니라 글자 그대로(5분 = 300_000ms · 15초 마감 · 20건 · 3건)로 단정한다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const CH = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const CH2 = 'aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const BASE = 'https://api.example.com';
const T0 = 1_700_000_000_000;
const SELF: Member = {id: SELF_ID, workspaceId: WS, kind: 'human', displayName: '한지후', handle: 'jihu'};

const netInfo = NetInfo as unknown as {__emit: (state: unknown) => void};
const nativeCalls = (jest.requireMock('expo-haptics') as {__calls: string[]}).__calls;
const rail = {subscribeChannel: jest.fn(() => () => undefined)} as unknown as ChannelRail;

/** 보내기 요청 하나의 답: 닿지 못함 · 끝내 답 없음(마감까지) · 상태 코드 · 확정. */
type Answer = 'network' | 'hang' | 'ok' | {status: number; code?: string};

interface Post {
  at: number;
  channelId: string;
  clientMsgId: string;
  body: string;
}

let posts: Post[] = [];
let answer: (post: Post, index: number) => Answer = () => 'ok';
let othersReachable = true;

function response(status: number, body: unknown): Response {
  return {status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body)} as unknown as Response;
}

function installFetch(): void {
  globalThis.fetch = jest.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const sendPath = /\/channels\/([^/]+)\/messages$/.exec(url);
    if (method === 'POST' && sendPath !== null) {
      const body = JSON.parse(String(init?.body)) as {clientMsgId: string; body: string};
      const post: Post = {at: Date.now(), channelId: decodeURIComponent(sendPath[1]), clientMsgId: body.clientMsgId, body: body.body};
      posts.push(post);
      const plan = answer(post, posts.length - 1);
      if (plan === 'network') return Promise.reject(new TypeError('Network request failed'));
      if (plan === 'hang') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      if (plan === 'ok') {
        return Promise.resolve(
          response(200, {
            id: `srv-${post.clientMsgId}`, channelId: post.channelId, seq: posts.length, hlcTs: posts.length, hlcCount: 0,
            authorMemberId: SELF_ID, type: 'text', body: post.body, state: 'sent', createdAtMs: post.at,
          }),
        );
      }
      return Promise.resolve(
        response(plan.status, {error: {message: 'refused', ...(plan.code === undefined ? {} : {code: plan.code})}}),
      );
    }
    if (!othersReachable) return Promise.reject(new TypeError('Network request failed'));
    const consent = aiConsentOff(url, method);
    if (consent) return Promise.resolve(response(200, consent));
    if (url.includes('/messages')) return Promise.resolve(response(200, {messages: []}));
    return Promise.resolve(response(200, {}));
  }) as unknown as typeof fetch;
}

const feedRef: React.MutableRefObject<SocketFeed> = {current: NO_FEED};
function wrapper({children}: {children: React.ReactNode}) {
  return <ConnectionProvider feedRef={feedRef}>{children}</ConnectionProvider>;
}
const mount = (channel = CH) =>
  renderHook(({id}: {id: string}) => useTimeline(rail, WS, id, SELF_ID), {wrapper, initialProps: {id: channel}});
type View = ReturnType<typeof mount>;

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}
/** `ms` 동안 `step` 마다 시계를 밀며 행의 모양을 모은다(사이에 실패 모양이 한 번이라도 섰나). */
async function watch(view: View, ms: number, step = 100): Promise<Set<string>> {
  const seen = new Set<string>();
  for (let t = 0; t < ms; t += step) {
    await advance(step);
    for (const row of view.result.current.pending) seen.add(row.status);
  }
  return seen;
}
async function send(view: View, body: string) {
  await act(async () => {
    await view.result.current.send(body);
  });
}
const online = (on: boolean) => act(() => netInfo.__emit({isConnected: on, isInternetReachable: on}));
const socket = (up: boolean) =>
  act(() => feedRef.current({kind: 'raw', status: up ? 'connected' : 'disconnected'}));
/** 다른 화면의 요청 하나(진짜 `fetchWithDeadline`): 그 답이 「서버가 답했다 / 닿지 못했다」 신호다. */
async function otherRequest() {
  await act(async () => {
    await fetchWithDeadline(`${BASE}/v1/ping`).catch(() => undefined);
  });
}
function appState(status: 'active' | 'background') {
  (AppState as unknown as {currentState: string}).currentState = status;
  const register = AppState.addEventListener as unknown as jest.Mock;
  for (const call of register.mock.calls) {
    if (call[0] === 'change') act(() => (call[1] as (next: string) => void)(status));
  }
}

let random: jest.SpyInstance;
beforeEach(async () => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin({
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: SELF,
  });
  posts = [];
  answer = () => 'ok';
  othersReachable = true;
  nativeCalls.length = 0;
  (AppState as unknown as {currentState: string}).currentState = 'active';
  random = jest.spyOn(Math, 'random').mockReturnValue(0);
  installFetch();
});
afterEach(() => {
  stopSendLine();
  cleanup();
  random.mockRestore();
  jest.useRealTimers();
});

describe('잠깐의 끊김은 줄이 스스로 다시 보낸다 — 실패 줄은 그 뒤에만', () => {
  it('연결이 2초 끊겼다 돌아오면 실패 줄 0, 앞 글이 끝나기 전 뒤 글의 요청 0, 같은 글은 같은 열쇠 · 같은 본문으로 한 번만 들어간다', async () => {
    answer = post => (post.at < T0 + 2_000 ? 'network' : 'ok');
    const view = mount();
    await advance(0);
    online(true);
    socket(false);
    await send(view, '첫 글');
    await send(view, '둘째 글');
    const [first, second] = view.result.current.pending.map(p => p.clientMsgId);
    const before = await watch(view, 2_000);
    socket(true);
    const after = await watch(view, 1_000);
    expect([...before, ...after]).not.toContain('failed');
    expect(view.result.current.pending).toEqual([]);
    // 앞 글의 마지막 요청(확정) 뒤에만 둘째 글이 나갔다.
    const firstPosts = posts.filter(p => p.clientMsgId === first);
    const secondPosts = posts.filter(p => p.clientMsgId === second);
    expect(secondPosts).toHaveLength(1);
    expect(secondPosts[0].at).toBeGreaterThanOrEqual(firstPosts[firstPosts.length - 1].at);
    expect(new Set(firstPosts.map(p => p.body))).toEqual(new Set(['첫 글']));
    // 소켓이 다시 붙자 0.5초 안에 다시 나갔다(남은 간격을 버린다).
    expect(firstPosts[firstPosts.length - 1].at - (T0 + 2_000)).toBeLessThanOrEqual(500);
    // 확정본은 열쇠마다 하나다.
    expect(view.result.current.state.messages.map(m => m.body)).toEqual(['첫 글', '둘째 글']);
  });

  it('기기가 오프라인이면 요청 0건, 돌아오면 0.5초 안에 다시 보낸다', async () => {
    const view = mount();
    await advance(0);
    online(false);
    await send(view, '비행기에서');
    const seen = await watch(view, 60_000, 1_000);
    expect(posts).toHaveLength(0);
    expect(seen).not.toContain('failed');
    online(true);
    await advance(500);
    expect(posts).toHaveLength(1);
    expect(posts[0].at - (T0 + 60_000)).toBeLessThanOrEqual(500);
    await advance(0);
    expect(view.result.current.pending).toEqual([]);
  });

  it('5분이 지나면 지금의 실패 줄이 선다(그 전에는 0). 진동은 그 마지막 실패에 한 번, 스스로 다시 보낸 시도의 실패에는 0번', async () => {
    answer = () => 'network';
    const view = mount();
    await advance(0);
    online(true);
    await send(view, '닿지 않는 글');
    const seen = await watch(view, 299_000, 1_000);
    expect(seen).not.toContain('failed');
    expect(nativeCalls).toEqual([]);
    await advance(1_000);
    expect(view.result.current.pending.map(p => p.status)).toEqual(['failed']);
    expect(view.result.current.failureKinds.get(view.result.current.pending[0].clientMsgId)).toBe('server');
    expect(nativeCalls).toEqual(['notification:error']);
  });

  it('서버가 거절한 글은 곧바로 실패 줄이다(요청 1건), 뒤에 줄 선 글은 이어서 나간다', async () => {
    answer = post => (post.body === '거절될 글' ? {status: 403} : 'ok');
    const view = mount();
    await advance(0);
    await send(view, '거절될 글');
    await send(view, '뒤 글');
    await advance(0);
    expect(view.result.current.pending.map(p => [p.body, p.status])).toEqual([['거절될 글', 'failed']]);
    expect(posts.map(p => p.body)).toEqual(['거절될 글', '뒤 글']);
    expect(nativeCalls).toEqual(['notification:error']);
  });

  it.each([
    ['500', {status: 500}],
    ['코드가 붙은 503', {status: 503, code: 'storage_unavailable'}],
  ])('서버가 직접 낸 5xx(%s): 요청 3건 뒤에만 실패 줄(1 · 2건째 0, 약 1.5초), 이유는 「서버가 받지 못했어요」, 뒤 글은 이어서 나간다', async (_name, refused) => {
    answer = post => (post.body === '5xx 글' ? refused : 'ok');
    const view = mount();
    await advance(0);
    await send(view, '5xx 글');
    await send(view, '뒤 글');
    const seen = new Set<string>();
    while (posts.filter(p => p.body === '5xx 글').length < 3) {
      for (const row of view.result.current.pending) seen.add(row.status);
      expect(nativeCalls).toEqual([]);
      await advance(50);
    }
    expect(seen).not.toContain('failed');
    await advance(0);
    const failedAt = Date.now() - T0;
    expect(failedAt).toBeLessThanOrEqual(2_000);
    expect(posts.filter(p => p.body === '5xx 글')).toHaveLength(3);
    const [row] = view.result.current.pending;
    expect([row.body, row.status]).toEqual(['5xx 글', 'failed']);
    // 지금 화면의 문구 갈래 「서버가 받지 못했어요」(`rejected`).
    expect(view.result.current.failureKinds.get(row.clientMsgId)).toBe('rejected');
    expect(posts.map(p => p.body)).toEqual(['5xx 글', '5xx 글', '5xx 글', '뒤 글']);
    expect(nativeCalls).toEqual(['notification:error']);
  });

  it('답이 끝내 오지 않는 요청: 15초 마감 뒤 다음 시도가 나가고, 5분에 실패 줄이 선다', async () => {
    answer = () => 'hang';
    const view = mount();
    await advance(0);
    await send(view, '답이 없는 글');
    expect(posts).toHaveLength(1);
    await advance(14_999);
    expect(posts).toHaveLength(1);
    // 마감(15초) + 사다리 첫 간격(0.4초, 난수 최소) 뒤 같은 열쇠로 다시.
    await advance(1 + 400);
    expect(posts).toHaveLength(2);
    expect(posts[1].clientMsgId).toBe(posts[0].clientMsgId);
    const seen = await watch(view, 299_000 - (Date.now() - T0), 1_000);
    expect(seen).not.toContain('failed');
    // 5분에 날아가 있던 요청은 그 마감(15초)에 끝나며 실패가 선다.
    await advance(16_000);
    expect(view.result.current.pending.map(p => p.status)).toEqual(['failed']);
  });
});

describe('한 글의 요청 수 — 실제 연결 신호를 이은 채로', () => {
  /** 5분 내내 보내기만 닿지 못하고, 신호가 2초마다 오간다. 잰 요청 수를 돌려준다. */
  async function measure(withDevice: boolean): Promise<number> {
    answer = () => 'network';
    const view = mount();
    await advance(0);
    online(true);
    socket(true);
    await send(view, '내내 닿지 않는 글');
    for (let t = 0; t < 300_000; t += 2_000) {
      const down = (t / 2_000) % 2 === 0;
      socket(!down);
      othersReachable = !down;
      if (withDevice) online(!down);
      await otherRequest();
      await advance(2_000);
    }
    await advance(1_000);
    expect(view.result.current.pending.map(p => p.status)).toEqual(['failed']);
    return posts.length;
  }

  it.each([
    ['난수 최소', 0, false],
    ['난수 최대', 0.999999, false],
    ['난수 최소 · 기기도 오감', 0, true],
    ['난수 최대 · 기기도 오감', 0.999999, true],
  ])('%s: 사다리 + 당김 상한(20건) 안이다 — 잰 수는 PR에 적는다', async (_name, value, withDevice) => {
    random.mockReturnValue(value);
    const count = await measure(withDevice);
    console.info(`[#6805 요청 수] ${_name}: ${count}`);
    expect(count).toBeGreaterThanOrEqual(14);
    expect(count).toBeLessThanOrEqual(20);
  });
});

describe('앱이 뒤로 갔다 돌아오면 · 다시 켜면 — 벽시계로 다시 잰다', () => {
  it('뒤에 6분 있다 돌아오면(시계는 돌지 않음) 곧바로 실패 줄이다', async () => {
    answer = () => 'network';
    const view = mount();
    await advance(0);
    await send(view, '뒤로 간 글');
    await advance(1_000);
    appState('background');
    // 타이머는 돌리지 않고 벽시계만 6분 민다(뒤에 간 앱의 타이머는 멈춰 있다).
    jest.setSystemTime(T0 + 1_000 + 360_000);
    appState('active');
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.result.current.pending.map(p => p.status)).toEqual(['failed']);
  });

  it('뒤에 2분 있다 돌아오면 이어 보낸다(실패 줄 0)', async () => {
    let failing = true;
    answer = () => (failing ? 'network' : 'ok');
    const view = mount();
    await advance(0);
    await send(view, '잠깐 뒤로 간 글');
    await advance(1_000);
    const before = posts.length;
    appState('background');
    jest.setSystemTime(T0 + 1_000 + 120_000);
    failing = false;
    appState('active');
    await act(async () => {
      await Promise.resolve();
    });
    expect(posts.length).toBe(before + 1);
    await advance(0);
    expect(view.result.current.pending).toEqual([]);
  });

  it('앱을 다시 켜면: 5분 안의 글은 같은 열쇠로 이어 보내고, 넘은 글은 요청 없이 실패 줄이다', async () => {
    answer = () => 'hang';
    const first = mount();
    await advance(0);
    await send(first, '다시 켜도 이어 갈 글');
    const key = posts[0].clientMsgId;
    first.unmount();
    // 앱이 죽었다: 줄이 사라지고 이 기기의 저장본만 남는다.
    stopSendLine();
    expect(readFailedSends(WS, CH, SELF_ID).map(r => r.row.clientMsgId)).toEqual([key]);
    jest.setSystemTime(T0 + 120_000);
    answer = () => 'ok';
    const again = mount();
    await advance(0);
    expect(posts.map(p => p.clientMsgId)).toEqual([key, key]);
    expect(again.result.current.pending).toEqual([]);

    answer = () => 'hang';
    await send(again, '오래 꺼져 있던 글');
    const late = posts[posts.length - 1].clientMsgId;
    again.unmount();
    stopSendLine();
    jest.setSystemTime(Date.now() + 360_000);
    const count = posts.length;
    const third = mount();
    await advance(0);
    expect(posts.length).toBe(count);
    expect(third.result.current.pending.map(p => [p.clientMsgId, p.status])).toEqual([[late, 'failed']]);
    // 되살린 실패에는 진동하지 않는다(이 화면에서 누른 보내기가 아니다).
    expect(nativeCalls).toEqual([]);
  });
});

describe('실행기는 세션에 하나 — 대화를 옮겨도 이어 보낸다', () => {
  it('앱을 다시 켜 세션이 서면, 열지 않은 대화에 남은 글도 5분 안이면 같은 열쇠로 이어 보낸다', async () => {
    answer = () => 'hang';
    const first = mount();
    await advance(0);
    await send(first, '열지 않을 대화의 글');
    const key = posts[0].clientMsgId;
    first.unmount();
    stopSendLine();
    jest.setSystemTime(T0 + 60_000);
    answer = () => 'ok';
    render(
      <QueryClientProvider client={new QueryClient({defaultOptions: {queries: {retry: false}}})}>
        <SessionProvider member={SELF}>{null}</SessionProvider>
      </QueryClientProvider>,
    );
    await advance(0);
    expect(posts.map(p => p.clientMsgId)).toEqual([key, key]);
    expect(readFailedSends(WS, CH, SELF_ID)).toEqual([]);
  });

  it('글을 보내고 다른 대화로 가도 줄이 이어 보내고, 돌아오면 확정되어 있다', async () => {
    let failing = true;
    answer = () => (failing ? 'network' : 'ok');
    const view = mount(CH);
    await advance(0);
    await send(view, '옮겨 가도 갈 글');
    view.rerender({id: CH2});
    await advance(2_000);
    expect(posts.length).toBeGreaterThan(1);
    failing = false;
    await advance(10_000);
    expect(posts[posts.length - 1].body).toBe('옮겨 가도 갈 글');
    expect(readFailedSends(WS, CH, SELF_ID)).toEqual([]);
    view.rerender({id: CH});
    await advance(0);
    expect(view.result.current.pending).toEqual([]);
  });
});
