import type {Member} from '@momo/core/lib/api';
import type {MessageNewEvent} from '@momo/core/lib/realtimeEvents';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, renderHook, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {resetAgentWorking} from '../src/features/agents/workingSignal';
import {useLatestConversations, useListenToRooms} from '../src/features/home/latest/useLatestConversations';
import {initialOf} from '../src/features/home/latest/homeRows';
import {LATEST_HOME} from '../src/features/home/latest/layout';
import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {usePins} from '../src/features/home/latest/usePins';
import {RealtimeContext} from '../src/realtime/RealtimeProvider';
import {SessionProvider} from '../src/session/useSession';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// 폰 첫 화면 2판 (#8126, ADR-0239). 서버는 `fetch` 하나만 가짜다. 재는 것은 틀리면 조용히 새거나 잃는 것들이다: 옛 서버의 예전 목록 · 미리 보기 글이 남지
// 않는 것 · 늦은 답이 새 글을 덮지 않는 것 · 읽지 못한 고정을 덮어쓰지 않는 것 · 미리 보기가 읽음을 보내지 않는 것. 인물은 모두 가상이다.

const WS = '22222222-2222-4222-8222-222222222222';
const ME = '11111111-1111-4111-8111-111111111111';
const JIAN = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const BOT = 'cccccccc-1111-4111-8111-cccccccccccc';
const SELF: Member = {id: ME, workspaceId: WS, kind: 'human', displayName: '한여름', handle: 'yeoreum'};
const person = (id: string, displayName: string, kind = 'human') => ({
  id, workspaceId: WS, kind, status: 'active', displayName, handle: id.slice(0, 4), channelCount: 0, channelIds: ['ch-box', 'ch-ship'], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const CHANNELS = [
  {id: 'ch-box', workspaceId: WS, kind: 'public', name: '겨울-상자', muted: false},
  {id: 'ch-ship', workspaceId: WS, kind: 'public', name: '배송', muted: false},
];
const line = (channelId: string, text: string, seq = 10, author = JIAN) => ({
  channelId, lastMessage: {id: `${channelId}-${seq}`, seq, authorMemberId: author, createdAtMs: Date.now() - 60_000 + seq, type: 'text', text, edited: false},
});

type Answer = {status: number; body: unknown};
let latest: () => Answer | Promise<Answer>;
let prefs: () => Answer;
let readPut: () => Answer;
let runs: unknown[];
let cancel: () => Answer;
/** 진행 목록은 방금 끝난 일도 준다. 도는 일의 목록(`runs`)에서는 빠진다. */
let ended: unknown[] | null;
let calls: {method: string; path: string; body: string}[];
const sent = (method: string, end: string) => calls.filter(call => call.method === method && call.path.endsWith(end));

function installFetch(): void {
  calls = [];
  latest = () => ({status: 200, body: {conversations: [line('ch-box', '리본은 빨강으로 가요', 12), line('ch-ship', '성수 쪽 늦어요')]}});
  prefs = () => ({status: 200, body: {prefs: {version: 1, sections: [{id: 's1', name: '내 것', order: 0, channelIds: ['ch-ship']}], starredChannelIds: []}}});
  readPut = () => ({status: 200, body: {channel_id: 'ch-box', last_read_seq: 12, latest_seq: 12, unread_count: 0, mention_count: 0}});
  runs = [];
  ended = null;
  cancel = () => ({status: 200, body: {runId: 'run-1', status: 'cancelled', linkedWorkSessionIds: [], workSessionsTerminated: false}});
  globalThis.fetch = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const path = new URL(url).pathname;
    const method = init?.method ?? 'GET';
    calls.push({method, path, body: init?.body ?? ''});
    const pick = async (): Promise<Answer> => {
      if (path.endsWith('/conversations/latest')) return latest();
      if (path.endsWith('/sidebar-prefs')) return method === 'PUT' ? {status: 200, body: JSON.parse(init?.body ?? '{}')} : prefs();
      if (path.endsWith('/agent-runs/progress')) return {status: 200, body: {runs: (ended ?? runs).filter(run => path.includes(`/${(run as {channelId: string}).channelId}/`))}};
      if (path.endsWith('/agent-runs')) return {status: 200, body: {runs}};
      if (path.endsWith('/roster')) return {status: 200, body: {members: [person(ME, '한여름'), person(JIAN, '백지안'), person(BOT, '배송 길잡이', 'agent')]}};
      if (path.endsWith('/read-state')) {
        return method === 'PUT' ? readPut() : {status: 200, body: {read_states: [{channel_id: 'ch-box', last_read_seq: 9, latest_seq: 12, unread_count: 3, mention_count: 0, latest_readable_seq: 12, closed_at_seq: null}]}};
      }
      if (path.endsWith('/ch-ship/messages')) return {status: 200, body: {messages: [{id: 'm-asked', channelId: 'ch-ship', seq: 10, hlcTs: 1, hlcCount: 0, authorMemberId: ME, type: 'text', body: '지연된 곳을 정리해 줘', state: 'sent', createdAtMs: 1}]}};
      if (path.endsWith('/cancel')) return cancel();
      if (path.endsWith('/messages')) return {status: 200, body: {messages: [{id: 'm1', channelId: 'ch-box', seq: 12, hlcTs: 1, hlcCount: 0, authorMemberId: JIAN, type: 'text', body: '견본 받았어요', state: 'sent', createdAtMs: 1}]}};
      if (path.endsWith('/channels')) return {status: 200, body: {channels: CHANNELS}};
      return {status: 404, body: {error: {code: 'not_found', message: 'not found'}}};
    };
    const {status, body} = await pick();
    return {status, ok: status < 400, headers: {get: () => null}, text: async () => JSON.stringify(body), json: async () => body} as unknown as Response;
  }) as unknown as typeof fetch;
}

let client: QueryClient;
const wrap = ({children}: {children: React.ReactNode}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
const openHome = async () => {
  render(<AppShell member={SELF} />, {wrapper: wrap});
  await waitFor(() => expect(screen.getByTestId('home-list')).toBeTruthy());
};

// 이 배치는 꺼 둔 갈래다(owner 2026-12-24). 부품이 살아 있는지는 켜고 잰다.
const shipped = LATEST_HOME.on;
beforeEach(() => {
  LATEST_HOME.on = true;
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({accessToken: 'a', refreshToken: 'r', realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket', member: SELF});
  resetAgentWorking();
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}}});
  installFetch();
});
afterEach(() => {
  cleanup();
  client.clear();
  resetAgentWorking();
  LATEST_HOME.on = shipped;
});

describe('폰 첫 화면 2판', () => {
  it('배치는 꺼져 나간다: 마지막 글을 주는 서버에서도 채널 · DM 묶음이 서고, 새 배치의 읽기는 당겨도 나가지 않는다', async () => {
    expect(shipped).toBe(false);
    LATEST_HOME.on = false;
    render(<AppShell member={SELF} />, {wrapper: wrap});
    await waitFor(() => expect(screen.getByTestId('sidebar-row-channel:ch-box')).toBeTruthy());
    for (const id of ['home-list', 'home-filters', 'home-waiting']) expect(screen.queryByTestId(id)).toBeNull();
    await act(async () => void (await screen.getByTestId('sidebar-list').props.refreshControl.props.onRefresh()));
    for (const end of ['/conversations/latest', '/sidebar-prefs', '/agent-runs']) expect(sent('GET', end)).toHaveLength(0);
  });

  it('마지막 글을 모르는 옛 서버에서는 예전 목록이 그대로 선다', async () => {
    latest = () => ({status: 404, body: {error: {code: 'not_found', message: 'not found'}}});
    render(<AppShell member={SELF} />, {wrapper: wrap});
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
    expect(screen.queryByTestId('home-list')).toBeNull();
    expect(screen.queryByTestId('home-filters')).toBeNull();
    expect(sent('GET', '/sidebar-prefs')).toHaveLength(0);
  });

  it('줄은 누가 무슨 말을 했는지 말하고, 새 답에 없는 방의 글은 바로 사라진다', async () => {
    await openHome();
    expect(await screen.findByText('백지안: 성수 쪽 늦어요')).toBeTruthy();
    latest = () => ({status: 200, body: {conversations: [line('ch-box', '리본은 빨강으로 가요', 12)]}});
    await act(async () => void (await client.refetchQueries({queryKey: ['conversations-latest', WS]})));
    await waitFor(() => expect(screen.queryByText('백지안: 성수 쪽 늦어요')).toBeNull());
    expect(screen.getByTestId('home-row-ch-ship')).toBeTruthy();
  });

  it('바빠서 못 읽으면(503) 앞의 화면을 지킨다', async () => {
    await openHome();
    await screen.findByText('백지안: 성수 쪽 늦어요');
    latest = () => ({status: 503, body: {error: {code: 'conversations_busy', message: 'busy'}}});
    await act(async () => void (await client.refetchQueries({queryKey: ['conversations-latest', WS]})));
    expect(screen.getByText('백지안: 성수 쪽 늦어요')).toBeTruthy();
  });

  it('꾹 눌러 미리 보면 글이 서고, 읽음은 보내지 않는다', async () => {
    await openHome();
    const row = await screen.findByTestId('home-row-ch-box');
    fireEvent(row, 'touchStart', {nativeEvent: {pageX: 100, pageY: 300}});
    fireEvent(row, 'longPress');
    expect(await screen.findByTestId('channel-sheet-pin')).toBeTruthy();
    // 자리를 재지 못해도 카드는 선다.
    expect(await screen.findByText('견본 받았어요', {includeHiddenElements: true})).toBeTruthy();
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(0);
  });

  it('읽음을 저장하지 못하면 메뉴를 여는 대신 되돌리기 자리에서 말하고, 줄은 안 읽은 채로 돌아온다', async () => {
    await openHome();
    await screen.findByTestId('home-badge-unread');
    readPut = () => ({status: 500, body: {error: {code: 'boom', message: 'boom'}}});
    swipeRight('home-row-ch-box');
    await waitFor(() => expect(sent('PUT', '/channels/ch-box/read-state')).toHaveLength(1));
    expect(await screen.findByText('바꾸지 못했어요. 다시 해 주세요.')).toBeTruthy();
    expect(screen.queryByTestId('home-toast-undo')).toBeNull();
    expect(screen.queryByTestId('channel-action-sheet')).toBeNull();
    expect(screen.getByTestId('home-badge-unread')).toBeTruthy();
  });

  it('읽음을 되돌리면 처음 안 읽은 글부터 다시 안 읽음이다', async () => {
    await openHome();
    await screen.findByTestId('home-badge-unread');
    swipeRight('home-row-ch-box');
    fireEvent.press(await screen.findByTestId('home-toast-undo'));
    await waitFor(() => expect(sent('PUT', '/channels/ch-box/read-state')).toHaveLength(2));
    expect(JSON.parse(sent('PUT', '/channels/ch-box/read-state')[1]?.body ?? '{}')).toEqual({last_read_seq: 9, mark_unread_before_seq: 10});
  });

  it('오래 아무도 가져가지 않은 요청을 「일하는 중」이라 하지 않고, 줄을 누르면 「취소」가 있는 그 글로 간다', async () => {
    const asked = Date.now() - 5 * 3_600_000;
    runs = [{id: 'run-1', channelId: 'ch-ship', agentMemberId: BOT, triggerMessageId: 'm-asked', triggerSummary: '비밀 요약', status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, ahead: [], createdAtMs: asked, updatedAtMs: asked}];
    await openHome();
    expect(await screen.findByText('배송 길잡이: 아직 받지 않았어요')).toBeTruthy();
    expect(JSON.stringify(client.getQueryData(['home-active-rooms', WS]))).not.toContain('비밀');
    fireEvent.press(screen.getByTestId('home-row-ch-ship'));
    // 대화 안에도 같은 「취소」가 있다 — 새 첫 화면에는 「작업 중」 카드가 없어서 이것이 그 자리를 잇는다.
    expect(await screen.findByTestId('run-exception-stop-run-1-arm')).toBeTruthy();
    expect(screen.queryByTestId('jump-missed')).toBeNull();
  });

  it('그 줄을 꾹 누르면 요청을 거둘 수 있다 — 한 번 묻고, 옛 글이어도 되고, 실패하면 물음이 남는다', async () => {
    const asked = Date.now() - 5 * 3_600_000;
    runs = [{id: 'run-1', channelId: 'ch-ship', agentMemberId: BOT, triggerMessageId: 'm-long-ago', status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, ahead: [], createdAtMs: asked, updatedAtMs: asked}];
    await openHome();
    await screen.findByText('배송 길잡이: 아직 받지 않았어요');
    const hold = (id: string) => {
      const row = screen.getByTestId(id);
      fireEvent(row, 'touchStart', {nativeEvent: {pageX: 100, pageY: 300}});
      fireEvent(row, 'longPress');
    };
    hold('home-row-ch-ship');
    fireEvent.press(await screen.findByTestId('channel-sheet-cancel-request'));
    const go = await screen.findByTestId('channel-request-cancel-go');
    expect(sent('POST', '/cancel')).toHaveLength(0);
    // 위험 단추는 서고 나서 잠깐 눌림을 받지 않는다. 사람이 읽고 누르는 만큼 기다린다.
    const press = async () => {
      await act(async () => {
        await new Promise<void>(resolve => setTimeout(resolve, CONFIRM_ARM_MS + 40));
      });
      fireEvent.press(screen.getByTestId('channel-request-cancel-go'));
    };
    expect(go).toBeTruthy();
    cancel = () => ({status: 500, body: {error: {code: 'boom', message: 'boom'}}});
    await press();
    expect(await screen.findByText('취소하지 못했어요. 다시 해 주세요.')).toBeTruthy();
    cancel = () => ({status: 200, body: {runId: 'run-1', status: 'cancelled', linkedWorkSessionIds: [], workSessionsTerminated: false}});
    ended = runs.map(run => ({...(run as object), status: 'cancelled', phase: 'cancelled', updatedAtMs: Date.now(), endedAtMs: Date.now()}));
    runs = [];
    await press();
    expect(await screen.findByText('요청을 취소했어요')).toBeTruthy();
    expect(sent('POST', '/agent-runs/run-1/cancel')).toHaveLength(2);
    await waitFor(() => expect(screen.queryByText('배송 길잡이: 아직 받지 않았어요')).toBeNull());
  });

  it('[한계] 그 글이 아직 읽어 오지 않은 옛 글이면 거기까지 가지 못하고, 그렇다고 말한다', async () => {
    const asked = Date.now() - 5 * 3_600_000;
    runs = [{id: 'run-1', channelId: 'ch-ship', agentMemberId: BOT, triggerMessageId: 'm-long-ago', status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, ahead: [], createdAtMs: asked, updatedAtMs: asked}];
    await openHome();
    await screen.findByText('배송 길잡이: 아직 받지 않았어요');
    fireEvent.press(screen.getByTestId('home-row-ch-ship'));
    expect(await screen.findByTestId('jump-missed')).toBeTruthy();
    expect(screen.queryByTestId('run-exception-stop-run-1-arm')).toBeNull();
  });
});

/** 옆으로 분명히 민다: 목록의 줄이 아니라 줄을 감싼 자리가 받는다. */
function swipeRight(id: string): void {
  let node = screen.getByTestId(id).parent;
  while (node !== null && typeof node.props.onMoveShouldSetResponderCapture !== 'function') node = node.parent;
  if (node === null) throw new Error('밀 수 있는 줄이 아니다');
  const {props} = node;
  let at = 0;
  let before = 20;
  const touch = (x: number) => {
    at += 16;
    const from = before;
    before = x;
    const point = {identifier: 0, touches: [], target: 1, pageX: x, pageY: 300, locationX: x, locationY: 10, timestamp: at};
    return {
      nativeEvent: {...point, touches: [point], changedTouches: [point]},
      touchHistory: {
        numberActiveTouches: 1, indexOfSingleActiveTouch: 0, mostRecentTimeStamp: at,
        touchBank: [{touchActive: true, startTimeStamp: 1, startPageX: 20, startPageY: 300, currentPageX: x, currentPageY: 300, currentTimeStamp: at, previousPageX: from, previousPageY: 300, previousTimeStamp: at - 16}],
      },
      persist: () => {},
    };
  };
  act(() => {
    props.onStartShouldSetResponderCapture(touch(20));
    expect(props.onMoveShouldSetResponderCapture(touch(60))).toBe(true);
    props.onResponderGrant(touch(60));
    props.onResponderMove(touch(160));
    props.onResponderRelease(touch(160));
  });
}

describe('마지막 글의 답과 프레임', () => {
  const inSession = ({children}: {children: React.ReactNode}) => wrap({children: <SessionProvider member={SELF}>{children}</SessionProvider>});
  const payload = {channel_id: 'CH-BOX', type: 'text', author_member_id: JIAN, hlc_ts: 1, hlc_count: 0};
  const frame = (type: 'message.new' | 'message.edited', id: string, seq: number, body: string) =>
    ({type, v: 1, ts: Date.now(), seq, payload: {...payload, id, seq, body, created_at_ms: Date.now()}}) as MessageNewEvent;

  /** 늦게 답하는 읽기를 시작하고, 그 답을 줄 손을 돌려준다. 답은 읽기를 시작할 때의 옛 글이다. */
  async function lateRead(refetch: () => Promise<unknown>) {
    const before = sent('GET', '/conversations/latest').length;
    let answer: (value: Answer) => void = () => {};
    latest = () => new Promise<Answer>(resolve => {
      answer = resolve;
    });
    let reading: Promise<unknown> = Promise.resolve();
    act(() => {
      reading = refetch();
    });
    await waitFor(() => expect(sent('GET', '/conversations/latest').length).toBeGreaterThan(before));
    return () => act(async () => {
      answer({status: 200, body: {conversations: [line('ch-box', '리본은 빨강으로 가요', 12)]}});
      await reading;
    });
  }

  it.each([
    ['새 글', '방금 보냈어요', (feed: ReturnType<typeof useLatestConversations>) => feed.listen.message(frame('message.new', 'new', 13, '방금 보냈어요'))],
    ['고친 글', '리본은 초록으로 가요', (feed: ReturnType<typeof useLatestConversations>) => feed.listen.message(frame('message.edited', 'ch-box-12', 12, '리본은 초록으로 가요'))],
    ['지운 글', undefined, (feed: ReturnType<typeof useLatestConversations>) => feed.listen.deleted('ch-box', {type: 'message.deleted', v: 1, ts: 1, seq: 12, payload: {message_id: 'ch-box-12'}})],
  ])('읽기가 도는 사이 온 것(%s)을 늦게 온 답이 되돌리지 않는다', async (_what, expected, arrive) => {
    const {result} = renderHook(() => useLatestConversations(WS, true), {wrapper: inSession});
    await waitFor(() => expect(result.current.lines['ch-box']?.text).toBe('리본은 빨강으로 가요'));
    const finish = await lateRead(result.current.refetch);
    act(() => arrive(result.current));
    await finish();
    expect(result.current.lines['ch-box']?.text).toBe(expected);
  });

  it('새 글이 1분보다 자주 와도 1분마다 다시 읽고, 일하는 에이전트도 함께 읽는다', async () => {
    jest.useFakeTimers();
    try {
      const {result, unmount} = renderHook(() => useLatestConversations(WS, true), {wrapper: inSession});
      await act(async () => void (await jest.advanceTimersByTimeAsync(100)));
      expect(result.current.state).toBe('ready');
      calls = [];
      for (let at = 0; at < 9; at += 1) {
        act(() => result.current.listen.message(frame('message.new', `n${at}`, 20 + at, '새 글')));
        await act(async () => void (await jest.advanceTimersByTimeAsync(20_000)));
      }
      expect(sent('GET', '/conversations/latest').length).toBeGreaterThanOrEqual(2);
      expect(sent('GET', '/agent-runs').length).toBeGreaterThanOrEqual(2);
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('새 글이 와도 이미 듣던 방의 구독은 그대로 두고, 빠진 방만 끊는다', async () => {
    const started: string[] = [];
    const stopped: string[] = [];
    const rail = {
      subscribeChannel: (_ws: string, id: string) => {
        started.push(id);
        return () => stopped.push(id);
      },
    };
    const live = {rail, status: 'connected', subscriptionsWanted: true} as unknown as React.ContextType<typeof RealtimeContext>;
    const {result, rerender} = renderHook(
      ({ids}: {ids: string[]}) => {
        const feed = useLatestConversations(WS, true);
        useListenToRooms(WS, ids, true, feed.listen);
        return feed;
      },
      {wrapper: ({children}: {children: React.ReactNode}) => inSession({children: <RealtimeContext.Provider value={live}>{children}</RealtimeContext.Provider>}), initialProps: {ids: ['ch-box', 'ch-ship']}},
    );
    await waitFor(() => expect(result.current.lines['ch-box']).toBeDefined());
    act(() => result.current.listen.message(frame('message.new', 'new', 13, '방금 보냈어요')));
    rerender({ids: ['ch-ship', 'ch-box']});
    expect([started, stopped]).toEqual([['ch-box', 'ch-ship'], []]);
    rerender({ids: ['ch-box']});
    expect(stopped).toEqual(['ch-ship']);
  });

  it('이름의 첫 글자: 한글은 첫소리(된소리는 예사소리로), 라틴 글자는 대문자, 그 밖은 #', () => {
    expect(['겨울-상자', '까치', '빵', '하린', 'éclair', 'design', '3층', '事務'].map(initialOf)).toEqual(['ㄱ', 'ㄱ', 'ㅂ', 'ㅎ', 'E', 'D', '#', '#']);
  });

  it('고정을 읽지 못하면 쓰지 않는다 — 통째로 바꿔 쓰는 길이라 다른 기기의 섹션을 지운다', async () => {
    const {result} = renderHook(() => usePins(WS, true), {wrapper: wrap});
    await waitFor(() => expect(result.current.ready).toBe(true));
    prefs = () => ({status: 500, body: {error: {code: 'boom', message: 'boom'}}});
    await act(async () => expect(await result.current.set('ch-box', true)).toBe('failed'));
    expect(sent('PUT', '/sidebar-prefs')).toHaveLength(0);
    expect(result.current.ids).toEqual([]);
  });

  it('고정은 방금 읽은 배치에서 하나만 바꾼다', async () => {
    const {result} = renderHook(() => usePins(WS, true), {wrapper: wrap});
    await waitFor(() => expect(result.current.ready).toBe(true));
    prefs = () => ({status: 200, body: {prefs: {version: 1, sections: [{id: 's2', name: '다른 기기에서', order: 0, channelIds: ['ch-ship']}], starredChannelIds: ['ch-ship']}}});
    await act(async () => expect(await result.current.set('ch-box', true)).toBe('done'));
    expect(JSON.parse(sent('PUT', '/sidebar-prefs')[0]?.body ?? '{}').prefs).toMatchObject({sections: [{id: 's2'}], starredChannelIds: ['ch-ship', 'ch-box']});
  });
});
