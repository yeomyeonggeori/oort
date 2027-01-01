import '../src/boot/polyfills';
import '../src/boot/coreHost';

import type {Message, RosterMember} from '@momo/core/lib/api';
import {QueryClientProvider} from '@tanstack/react-query';
import {act, fireEvent, render, screen, within as inside} from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import React from 'react';
import {AppState, StyleSheet} from 'react-native';

import {clearAllDrafts} from '../src/features/conversation/drafts';
import {PersonLayer, type PersonView} from '../src/features/conversation/PersonLayer';
import {ReplySwipeContainer} from '../src/features/conversation/ReplySwipeContainer';
import {DOOR_WAIT_MS} from '../src/features/conversation/roomDoor';
import {stopSendLine} from '../src/features/conversation/sendLine';
import {markTyping, resetTyping} from '../src/features/conversation/typingSignals';
import {HiddenProvider} from '../src/features/moderation/HiddenProvider';
import {RealtimeContext} from '../src/realtime/RealtimeProvider';
import ConversationScreen from '../src/screens/ConversationScreen';
import {SessionProvider} from '../src/session/useSession';
import {directory, leaks, LOUD, MARK, ME, messageId, NOW, PEER, roster, say, SELF, words, WS} from './fixtures/hidden';
import {createDeferred, drainRender, installAppClock, installFetch, jsonResponse, makeQueryClient, resetSession, settle, signIn} from './testkit';

// 막힌 1:1 (ADR-0241 D6 · D11, 9절 「막힌 1:1」). 대화 화면 · 스레드 · 보내기 줄까지 제품의 길 그대로이고 서버와 실시간만 가짜다.

const DM = '00000000-0000-7000-8000-000000000301';
const OTHER = '00000000-0000-7000-8000-000000000302';
const GROUP = '00000000-0000-7000-8000-000000000303';
const LOCKED = '지금은 메시지를 보낼 수 없어요';
const ok = (body: unknown) => jsonResponse(200, body);
const refuse = (status: number, code: string) => jsonResponse(status, {error: {code, message: 'x'}});
const delivery = (canSend?: boolean) => ok({agentMemberId: null, ownerMemberId: null, state: null, ...(canSend === undefined ? {} : {canSend})});
const blockedByMe = () => ok({blocks: [{memberId: LOUD, blockedAtMs: 1}]});
const nobody = () => ok({blocks: []});

const {default: NATIVE} = jest.requireActual('@react-native/jest-preset/jest/MockNativeMethods') as {default: {measureInWindow: jest.Mock}};
let server: {
  door: (channelId: string) => Response | Promise<Response>;
  blocks: () => Response;
  send: () => Response;
  openDm: () => Response;
  unblock: () => Response | Promise<Response>;
  members: RosterMember[];
  messages: Message[];
  pins: unknown[];
};
let calls: string[];
/** 개인 통로. 어느 기기에서든 차단하거나 풀면 신호가 온다. */
let personal: ((frame: unknown) => void)[];
let rails: {room: string; onMessage(event: unknown): void}[];

beforeEach(() => {
  // Jest의 재기는 답하지 않는다. 기기처럼 바로 답하게 한다.
  NATIVE.measureInWindow.mockImplementation((done: (...at: number[]) => void) => done(0, 300, 390, 60));
  installAppClock();
  resetSession();
  signIn(SELF);
  clearAllDrafts();
  resetTyping();
  calls = [];
  personal = [];
  rails = [];
  (AppState as unknown as {currentState: string}).currentState = 'active';
  server = {
    door: () => delivery(true),
    blocks: nobody,
    send: () => refuse(409, 'dm_unavailable'),
    openDm: () => refuse(409, 'dm_unavailable'),
    unblock: () => jsonResponse(204, {}),
    members: roster,
    messages: [
      say(1, ME, '내 글', {channelId: DM, thread: {reply_count: 1, last_reply_seq: 9, last_reply_at: 1}} as never),
      say(2, LOUD, MARK.body, {channelId: DM}),
    ],
    pins: [],
  };
  installFetch(async (url, init) => {
    const {pathname} = new URL(url);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${pathname.replace(`/v1/workspaces/${WS}`, '')}`);
    const room = /\/channels\/([^/]+)\//.exec(pathname)?.[1] ?? '';
    if (pathname.endsWith('/agent-dm-delivery')) return server.door(room);
    if (method === 'DELETE' && pathname.includes('/blocks/')) return server.unblock();
    if (method === 'PUT' && pathname.includes('/blocks/')) return ok({memberId: LOUD, blockedAtMs: 1});
    if (pathname.endsWith('/members/me/blocks')) return server.blocks();
    if (pathname.endsWith('/reports/mine')) return ok({reports: []});
    if (pathname.endsWith('/roster')) return ok({members: server.members});
    if (pathname.endsWith('/channels')) {
      const dms = [DM, OTHER].map(id => ({id, workspaceId: WS, kind: 'dm', muted: false, memberIds: [ME, id === DM ? LOUD : PEER]}));
      return ok({channels: [...dms, {id: GROUP, workspaceId: WS, kind: 'public', name: '전시', muted: false, memberIds: [ME, LOUD, PEER]}]});
    }
    if (method === 'POST' && pathname.endsWith('/dms')) return server.openDm();
    if (method === 'POST' && pathname.endsWith('/messages')) return server.send();
    if (method === 'POST' && pathname.endsWith('/replies')) return server.send();
    if (pathname.endsWith('/replies')) return ok({messages: [say(9, LOUD, '답글이에요', {channelId: DM, rootId: messageId(1)})], hasMore: false});
    if (pathname.endsWith('/pins')) return ok({pins: server.pins});
    if (pathname.endsWith('/messages')) {
      return ok({messages: room.toLowerCase() === DM ? server.messages : room.toLowerCase() === GROUP ? [say(5, LOUD, '채널에 쓴 글', {channelId: GROUP})] : [], hasMore: false});
    }
    return refuse(404, 'not_found');
  });
});
afterEach(async () => {
  NATIVE.measureInWindow.mockReset();
  stopSendLine();
  await drainRender();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const by = (id: string) => screen.getByTestId(id);
const gone = (id: string) => screen.queryByTestId(id) === null;
const press = (id: string) => fireEvent.press(by(id));
const asked = (part: string) => calls.filter(call => call.includes(part)).length;
const input = () => screen.queryByTestId('composer-input');
const type = (text: string) => {
  fireEvent.changeText(by('composer-input'), text);
  press('composer-send');
};
const signal = async () => {
  act(() => personal.forEach(on => on({type: 'moderation.changed'})));
  await settle(50);
};
/** 상대의 새 글이 실시간으로 온다. */
const arrive = async (seq: number) => {
  const {id, createdAtMs, body} = say(seq, LOUD, '이제 돼요');
  const payload = {id, channel_id: DM, seq, type: 'text', body, author_member_id: LOUD, hlc_ts: createdAtMs, hlc_count: 0, created_at_ms: createdAtMs, state: 'sent'};
  act(() => rails.filter(({room}) => room === DM).forEach(on => on.onMessage({type: 'message.new', v: 1, ts: Date.now(), seq, payload})));
  await settle(50);
};
/** 앱을 뒤로 보냈다가 돌아온다. */
const leaveAndReturn = async () => {
  for (const status of ['background', 'active'] as const) {
    (AppState as unknown as {currentState: string}).currentState = status;
    for (const [name, on] of (AppState.addEventListener as unknown as jest.Mock).mock.calls) if (name === 'change') act(() => (on as (next: string) => void)(status));
    await settle(50);
  }
};
/** 이제부터 그 칸이 한 번이라도 섰는지 본다. */
let painted: (() => void)[] = [];
function watchFor(id: string): () => boolean {
  let seen = false;
  painted.push(() => { seen ||= screen.queryByTestId(id) !== null; });
  return () => seen;
}

const rail = {
  subscribeChannel: (_ws: string, room: string, on: {onMessage(event: unknown): void}) => {
    const mine = {room: room.toLowerCase(), onMessage: on.onMessage};
    rails.push(mine);
    return () => { rails = rails.filter(one => one !== mine); };
  },
  subscribePersonal: (_id: string, on: {onFrame?: (frame: unknown) => void}) => {
    const mine = (frame: unknown) => on.onFrame?.(frame);
    personal.push(mine);
    return () => { personal = personal.filter(one => one !== mine); };
  },
};
const live = {rail: new Proxy(rail, {get: (to, name) => (to as Record<string | symbol, unknown>)[name] ?? (() => () => undefined)}), status: 'connected', subscriptionsWanted: true} as never;
let go!: (room: string) => void;
function Shell() {
  const [room, setRoom] = React.useState(DM);
  go = setRoom;
  return <ConversationScreen channelId={room} title="대화" onBack={() => {}} />;
}
const shell = (node: React.ReactNode) =>
  render(
    <React.Profiler id="room" onRender={() => queueMicrotask(() => painted.forEach(look => { try { look(); } catch { /* 첫 그림 전이다. */ } }))}>
      <QueryClientProvider client={makeQueryClient()}>
        <SessionProvider member={SELF}>
          <RealtimeContext.Provider value={live}><HiddenProvider>{node}</HiddenProvider></RealtimeContext.Provider>
        </SessionProvider>
      </QueryClientProvider>
    </React.Profiler>,
  );
async function open() {
  painted = [];
  shell(<Shell />);
  await settle(200);
  expect(asked('/agent-dm-delivery')).toBeGreaterThan(0);
}
/** 그 글을 꾹 눌러 선 메뉴의 모든 줄. */
async function menu(at: number) {
  fireEvent(screen.getAllByTestId('message-row')[at]!, 'touchStart', {nativeEvent: {pageX: 200, pageY: 320, locationX: 200, locationY: 20}});
  fireEvent(screen.getAllByTestId('message-press')[at]!, 'longPress');
  await settle(50);
  const rows = () => screen.queryAllByTestId(/^(sheet-(?!backdrop|scroll|back$|more$|caption|time)|quick-reaction|all-reactions)/).map(({props}) => String(props.testID));
  const near = rows();
  if (gone('sheet-more')) return near;
  press('sheet-more');
  await settle(50);
  return [...near, ...rows()];
}

describe('막힌 쪽', () => {
  beforeEach(() => { server.door = () => delivery(false); });

  it('잠긴 칸에 한 문장뿐이다: 글 칸 · 첨부 · 이모티콘 · 보내기가 없고, 까닭도 말하지 않는다', async () => {
    await open();
    expect(by('composer-locked')).toHaveTextContent(LOCKED);
    for (const id of ['composer-input', 'composer-attach', 'composer-expression', 'composer-send', 'composer-pill', 'door-unsent', 'conversation-add-agent']) expect([id, gone(id)]).toEqual([id, true]);
    expect(inside(by('composer-locked')).queryAllByRole('button')).toEqual([]);
    expect(words()).not.toContain('차단');
    // 옛 글과 이름은 그대로다.
    expect(leaks()).toEqual(expect.arrayContaining([MARK.body, MARK.name]));
  });

  it('떠나거나 멈춘 사람과의 1:1도 글자까지 같은 칸이다', async () => {
    await open();
    const before = words(screen.toJSON() && by('composer-locked').props.children);
    await drainRender();
    for (const members of [roster.filter(one => one.id !== LOUD), roster.map(one => (one.id === LOUD ? {...one, status: 'suspended' as const} : one))]) {
      server.members = members as RosterMember[];
      await open();
      expect(by('composer-locked')).toHaveTextContent(LOCKED);
      expect(words(by('composer-locked').props.children)).toBe(before);
      await drainRender();
    }
  });

  it('메뉴에서 답장 · 스레드 · 반응 · 고치기 · 고정하기가 빠지고, 복사 · 지우기는 남는다. 밀어서 답장도 없다', async () => {
    await open();
    expect(await menu(0)).toEqual(['sheet-copy', 'sheet-delete']);
    press('sheet-backdrop');
    await settle(600);
    expect(await menu(1)).toEqual(['sheet-copy', 'sheet-report', 'sheet-block']);
    expect(screen.UNSAFE_getAllByType(ReplySwipeContainer).map(({props}) => props.enabled)).not.toContain(true);
  });

  it('같은 메뉴가 열린 방에서는 모두 있다', async () => {
    server.door = () => delivery(true);
    await open();
    expect(by('conversation-add-agent')).toBeTruthy();
    expect(await menu(0)).toEqual(expect.arrayContaining(['sheet-quote', 'sheet-reply', 'sheet-copy', 'sheet-edit', 'all-reactions', 'sheet-pin', 'sheet-delete']));
    expect(screen.UNSAFE_getAllByType(ReplySwipeContainer).map(({props}) => props.enabled)).toContain(true);
  });

  it('고정돼 있던 글은 고정 풀기만 남는다', async () => {
    server.pins = [{messageId: messageId(2), channelId: DM, seq: 2, authorMemberId: LOUD, type: 'text', state: 'sent', body: 'x', createdAtMs: 1, pinnedBy: ME, pinnedAtMs: 1}];
    await open();
    expect(await menu(1)).toContain('sheet-pin');
    expect(by('sheet-pin')).toHaveTextContent('고정 해제하기');
  });

  it('스레드의 답글 칸도 같다', async () => {
    await open();
    press('thread-rollup');
    await settle(200);
    expect(by('thread-composer-locked')).toHaveTextContent(LOCKED);
    expect(input()).toBeNull();
    expect(gone('thread-lead-react')).toBe(true);
  });

  it('잠긴 방에 새 글이 오면 다시 묻는다: 상대가 풀었다는 뜻이다. 열린 방에서는 묻지 않는다', async () => {
    await open();
    const before = asked('/agent-dm-delivery');
    expect(before).toBe(1);
    server.door = () => delivery(true);
    await arrive(10);
    expect(input()).not.toBeNull();
    expect(asked('/agent-dm-delivery')).toBe(before + 1);
    await arrive(11);
    expect(asked('/agent-dm-delivery')).toBe(before + 1);
  });

  it('앱으로 돌아오면 다시 묻는다', async () => {
    await open();
    const before = asked('/agent-dm-delivery');
    server.door = () => delivery(true);
    await leaveAndReturn();
    expect(asked('/agent-dm-delivery')).toBe(before + 1);
    expect(input()).not.toBeNull();
  });
});

describe('차단한 쪽', () => {
  beforeEach(() => {
    server.blocks = blockedByMe;
    server.door = () => delivery(false);
  });

  it('칸 자리에 「○○ 님을 차단했어요」와 「차단 풀기」가 서고, 옛 글은 가리지 않는다', async () => {
    await open();
    expect(by('door-mine')).toHaveTextContent(`${MARK.name} 님을 차단했어요차단 풀기`);
    expect(words()).not.toContain(LOCKED);
    expect(words()).toContain(MARK.body);
    expect([gone('hidden-message'), input()]).toEqual([true, null]);
  });

  it('스레드의 칸도 같다', async () => {
    await open();
    press('thread-rollup');
    await settle(200);
    expect(inside(by('thread-composer-locked')).getByTestId('door-mine')).toHaveTextContent(/차단했어요/);
  });

  it('풀면 열린 칸이 돌아온다', async () => {
    await open();
    server.door = () => delivery(true);
    server.blocks = nobody;
    press('door-unblock');
    await settle(200);
    expect(input()).not.toBeNull();
    expect(calls).toContain(`DELETE /members/me/blocks/${LOUD}`);
  });

  it('서로 차단했으면, 나만 풀었을 때 열린 칸을 거치지 않고 잠긴 칸이 선다', async () => {
    await open();
    const opened = watchFor('composer-input');
    server.blocks = nobody;
    press('door-unblock');
    await settle(200);
    expect(by('composer-locked')).toHaveTextContent(LOCKED);
    expect(opened()).toBe(false);
  });

  it('다른 기기에서 풀면 신호로 열린 칸이 돌아오고, 그사이 까닭 없는 잠긴 칸이 스치지 않는다', async () => {
    await open();
    const flashed = watchFor('door-locked');
    server.door = () => delivery(true);
    server.blocks = nobody;
    await signal();
    await settle(200);
    expect(input()).not.toBeNull();
    expect(flashed()).toBe(false);
  });

  it('문이 답할 때까지 단추는 바쁘고, 잠긴 칸이 스치지 않는다', async () => {
    const door = createDeferred<Response>();
    await open();
    const flashed = watchFor('door-locked');
    server.blocks = nobody;
    server.door = () => door.promise;
    press('door-unblock');
    await settle(100);
    expect(by('door-unblock').props.accessibilityState).toMatchObject({busy: true});
    await act(async () => door.resolve(delivery(true)));
    await settle(50);
    expect(input()).not.toBeNull();
    expect(flashed()).toBe(false);
  });

  it('다른 방에서 풀었으면 그 1:1을 다시 열 때 옛 답으로 잠긴 채 시작하지 않는다', async () => {
    await open();
    act(() => go(OTHER));
    await settle(100);
    server.blocks = nobody;
    server.door = () => delivery(true);
    await signal();
    const flashed = watchFor('door-locked');
    act(() => go(DM));
    await settle(200);
    expect(input()).not.toBeNull();
    expect(flashed()).toBe(false);
  });

  it('못 풀었으면 그렇다고 말하고 그대로다', async () => {
    server.unblock = () => refuse(500, 'internal');
    await open();
    press('door-unblock');
    await settle(100);
    expect(by('door-error')).toHaveTextContent('차단을 풀지 못했어요');
    expect(gone('door-mine')).toBe(false);
  });
});

describe('쓰다가 막혔을 때', () => {
  const WORDS = '내일 두 시에 볼까요?';

  it('거절(409)을 받으면 칸이 잠기고, 쓰던 글이 「보내지 못한 글」로 남아 복사할 수 있다. 줄로는 남지 않는다', async () => {
    await open();
    server.door = () => delivery(false);
    type(WORDS);
    await settle(200);
    expect(calls.filter(call => call === `POST /channels/${DM}/messages`)).toHaveLength(1);
    expect(by('door-unsent')).toHaveTextContent(/보내지 못한 글.*내일 두 시에 볼까요\?/);
    expect(by('door-locked')).toHaveTextContent(LOCKED);
    expect(gone('pending-row')).toBe(true);
    press('door-copy');
    await settle(100);
    expect((Clipboard as unknown as {__box: {value: string | null}}).__box.value).toBe(WORDS);
    expect(by('door-copy')).toHaveTextContent('복사했어요');
  });

  it('풀리면 남긴 글이 칸으로 돌아온다', async () => {
    await open();
    server.door = () => delivery(false);
    type(WORDS);
    await settle(200);
    server.door = () => delivery(true);
    await leaveAndReturn();
    expect(input()?.props.value).toBe(WORDS);
  });

  it('스레드에서 쓴 답글도 그 스레드의 칸에 남는다', async () => {
    await open();
    press('thread-rollup');
    await settle(200);
    server.door = () => delivery(false);
    fireEvent.changeText(screen.getAllByTestId('composer-input').at(-1)!, WORDS);
    fireEvent.press(screen.getAllByTestId('composer-send').at(-1)!);
    await settle(200);
    expect(inside(by('thread-composer-locked')).getByTestId('door-unsent')).toHaveTextContent(/내일 두 시에 볼까요\?/);
  });
});

describe('언제 묻나', () => {
  /** 입력칸이 자리만 지키고 있는가. 칸이 없으면 `null`. */
  const veilOf = () => {
    const shown = screen.queryByTestId('composer-input', {includeHiddenElements: true});
    for (let node = shown as unknown as {props: {style?: unknown}; parent: never} | null; node !== null; node = node.parent) {
      const style = typeof node.props.style === 'function' ? undefined : (StyleSheet.flatten(node.props.style as never) as {opacity?: number} | undefined);
      if (style?.opacity === 0) return true;
    }
    return shown === null ? null : false;
  };

  it('답이 늦으면 1초 동안 자리만 지키고, 그 뒤에는 열린 칸으로 시작했다가 답이 오면 잠근다', async () => {
    const late = createDeferred<Response>();
    server.door = () => late.promise;
    await open();
    expect(veilOf()).toBe(true);
    await settle(DOOR_WAIT_MS);
    expect(veilOf()).toBe(false);
    await act(async () => late.resolve(delivery(false)));
    await settle(50);
    expect(by('composer-locked')).toHaveTextContent(LOCKED);
  });

  it('지난번에 잠겨 있던 방은 다시 열면 답을 기다리지 않고 잠긴 채 시작한다. 열 때마다 묻는다', async () => {
    server.door = room => delivery(room.toLowerCase() !== DM);
    await open();
    act(() => go(OTHER));
    await settle(100);
    expect(input()).not.toBeNull();
    const before = asked(`${DM}/agent-dm-delivery`);
    server.door = () => new Promise(() => undefined);
    act(() => go(DM));
    expect(by('composer-locked')).toHaveTextContent(LOCKED);
    await settle(50);
    expect(asked(`${DM}/agent-dm-delivery`)).toBe(before + 1);
  });

  it.each([['그 칸이 없는 옛 서버', () => delivery()], ['길이 없는 옛 서버(404)', () => refuse(404, 'not_found')]])('%s에서는 열려 있다', async (_name, answer) => {
    server.door = answer;
    await open();
    expect([gone('composer-locked'), veilOf()]).toEqual([true, false]);
  });
});

describe('대화 화면에서 여는 프로필', () => {
  const more = async () => {
    await settle(600);
    press('conversation-info-more');
    await settle(50);
  };

  it('1:1의 머리에서 열어도 「더 보기」에 차단하기가 선다', async () => {
    await open();
    press('conversation-info-button');
    await more();
    expect([gone('conversation-info-report'), gone('conversation-info-block')]).toEqual([false, false]);
  });

  it('채널에서 얼굴을 눌러 열어도 차단하고, 같은 자리에서 푼다', async () => {
    await open();
    act(() => go(GROUP));
    await settle(200);
    press('profile-avatar-target');
    await settle(600);
    press('profile-open-page');
    await more();
    press('conversation-info-block');
    await settle(700);
    server.blocks = blockedByMe;
    press('block-confirm');
    await settle(700);
    expect([asked('PUT /members/me/blocks'), by('blocked-tag')]).toEqual([1, expect.anything()]);
    await more();
    server.blocks = nobody;
    press('conversation-info-unblock');
    await settle(700);
    expect([asked('DELETE /members/me/blocks'), gone('blocked-tag')]).toEqual([1, true]);
  });
});

describe('입력 중', () => {
  const typing = async () => {
    await open();
    jest.setSystemTime(NOW);
    act(() => markTyping({type: 'typing', ts: NOW, payload: {channel_id: DM, member_id: LOUD, expires_at: NOW + 6_000}} as never));
    await settle(600);
    return !gone('typing-slot');
  };

  it('차단한 사람의 것은 그 사람과의 1:1에서도 그리지 않는다. 차단하지 않았으면 그린다', async () => {
    expect(await typing()).toBe(true);
    await drainRender();
    resetTyping();
    server.blocks = blockedByMe;
    expect(await typing()).toBe(false);
  });
});

describe('아직 방이 없는 첫 글', () => {
  function First() {
    const [view, setView] = React.useState<PersonView | null>({memberId: LOUD, view: 'first'});
    return view === null ? null : (
      <PersonLayer
        person={view} onChange={setView} workspaceId={WS} channelId={OTHER} selfMemberId={ME} peerId={null} dms={[]} directory={directory} online nowMs={NOW}
        onOpenInfo={() => {}} onEnter={() => {}} onEnlargeAvatar={() => {}}
      />
    );
  }

  it('방을 만들 수 없다는 거절을 받으면 그때 잠기고, 쓴 글이 남는다', async () => {
    shell(<First />);
    await settle(100);
    type('처음 인사드려요');
    await settle(200);
    expect(by('composer-locked')).toHaveTextContent(new RegExp(LOCKED));
    expect(by('door-unsent')).toHaveTextContent(/처음 인사드려요/);
    expect([gone('first-message-error'), input()]).toEqual([true, null]);
  });

  it('내가 차단한 사람이면 처음부터 「차단 풀기」가 선다', async () => {
    server.blocks = blockedByMe;
    shell(<First />);
    await settle(100);
    expect(by('door-mine')).toHaveTextContent(/차단했어요/);
    expect(input()).toBeNull();
  });
});
