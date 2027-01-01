import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {deskKey} from '@momo/core/features/moderation/deskList';
import {act, render, screen, waitFor} from '@testing-library/react-native';
import {File, Paths} from 'expo-file-system';
import React from 'react';

import {Timeline} from '../src/features/conversation/Timeline';
import {useHidden} from '../src/features/moderation/hiddenContext';
import {FIRST_ANSWER_MS, HiddenProvider} from '../src/features/moderation/HiddenProvider';
import {RealtimeContext} from '../src/realtime/RealtimeProvider';
import {SessionProvider, useAuthGate, useSession} from '../src/session/useSession';
import {ASKER, BOT, CH, directory, leaks, loud, LOUD, MARK, ME, messageId, NOW, PEER, rest, roster, say, SELF, WS} from './fixtures/hidden';
import {createDeferred, drainRender, installFetch, jsonResponse, makeQueryClient, mmkvStore, renderWithQuery, resetSession, signIn} from './testkit';

// 신고 목록이 글보다 먼저다 (ADR-0241 D5의 「목록이 글보다 먼저예요」 · 「새로 깐 기기」 · 옛 서버). 서버만 가짜다. 글이 그려질 때마다 표식을
// 세므로, 한 번이라도 비쳤으면 잡힌다.

const BAD = 2;
const OWNER = `${WS}:${ME}`;
const mine = (...seqs: number[]) => ({reports: seqs.map(seq => ({target: {kind: 'message', id: messageId(seq)}, reportedAtMs: 1, state: 'received'}))});
const kept = () => new File(Paths.document, 'oort-hidden-messages.json');
const people = () => new File(Paths.document, 'oort-blocked-people.json');
const stored = () => (kept().exists ? kept().textSync() : undefined);
/** 기기에 둔 신고한 글. 차단한 사람은 없다고 적어 둔다: 한쪽 목록만 있으면 다른 쪽의 답을 기다린다. */
const store = (...ids: string[]) => {
  kept().write(JSON.stringify(ids));
  people().write(JSON.stringify(ids.slice(0, 1)));
};

/** 차단 목록의 답. 보통은 차단이 없는 옛 서버다. */
let blocks: () => Promise<Response> | Response;
let blockReads: number;
let requests: Record<string, unknown>;
let resolves: string[];
let reply: () => Promise<Response> | Response;
let reads: number;
let seen: Set<string>;
let personal: {onFrame(frame: unknown): void; onResync(): void} | null;
let hidden!: ReturnType<typeof useHidden>;
let session!: ReturnType<typeof useSession>;
let client: ReturnType<typeof makeQueryClient>;

beforeEach(() => {
  resetSession();
  signIn(SELF);
  reads = 0;
  seen = new Set();
  personal = null;
  client = makeQueryClient();
  reply = () => jsonResponse(200, mine(BAD));
  blocks = () => jsonResponse(404, {error: {code: 'not_found', message: 'x'}});
  blockReads = 0;
  requests = {};
  resolves = [];
  installFetch((url, init) => {
    if (url.endsWith('/roster')) return jsonResponse(200, {members: roster});
    if (url.endsWith('/members/me/blocks')) {
      blockReads += 1;
      return blocks();
    }
    if (url.endsWith('/message-refs/resolve')) {
      resolves.push(...(JSON.parse(String(init!.body)) as {messageIds: string[]}).messageIds);
      return jsonResponse(200, {refs: requests});
    }
    if (!url.endsWith('/moderation/reports/mine')) return jsonResponse(404, {});
    reads += 1;
    return reply();
  });
});
afterEach(async () => {
  await drainRender();
  jest.restoreAllMocks();
});

const rail = {subscribePersonal: (_id: string, on: NonNullable<typeof personal>) => {
  personal = on;
  return () => {
    personal = null;
  };
}};
function Probe() {
  hidden = useHidden();
  session = useSession();
  return null;
}
/** 그린 그림마다 표식을 센다. */
const watch = () => {
  try {
    leaks().forEach(mark => seen.add(mark));
  } catch {
    // 첫 그림이 서기 전이다.
  }
};
const app = (member = SELF, wanted = true) => (
  <React.Profiler id="app" onRender={() => queueMicrotask(watch)}>
    <SessionProvider member={member}>
      <RealtimeContext.Provider value={{rail: rail as never, status: 'connected', subscriptionsWanted: wanted}}>
        <HiddenProvider>
          <Probe />
          <Timeline messages={[say(1, PEER, '보통 글'), loud(BAD)]} directory={directory} channelId={CH} channelKind="public" status="ready" reachedStart myMemberId={ME} nowMs={NOW} />
        </HiddenProvider>
      </RealtimeContext.Provider>
    </SessionProvider>
  </React.Profiler>
);
const open = (member = SELF) => {
  const view = renderWithQuery(app(member), client);
  watch();
  return view;
};
const plain = () => screen.queryAllByTestId('message-row').length;
const covered = () => screen.queryAllByTestId('hidden-message').length;

describe('새로 깐 앱의 첫 화면', () => {
  it('답이 올 때까지 글을 그리지 않고, 온 다음에도 신고한 글은 한 번도 비치지 않는다', async () => {
    const answer = createDeferred<Response>();
    reply = () => answer.promise;
    open();
    await rest();
    expect([plain(), covered()]).toEqual([0, 0]);
    await act(async () => answer.resolve(jsonResponse(200, mine(BAD))));
    await waitFor(() => expect([plain(), covered()]).toEqual([1, 1]));
    expect([...seen]).toEqual([]);
  });

  it('같은 재료로 신고한 것이 없으면 그 글이 보인다', async () => {
    reply = () => jsonResponse(200, mine());
    open();
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    await rest();
    expect(seen.has(MARK.name)).toBe(true);
    expect(hidden.canReport).toBe(true);
  });

  it('1초가 지나도 답이 없으면 글을 보이고, 답이 오면 그때 가린다', async () => {
    const answer = createDeferred<Response>();
    reply = () => answer.promise;
    open();
    await rest(FIRST_ANSWER_MS - 300);
    expect(plain()).toBe(0);
    await waitFor(() => expect(leaks()).toContain(MARK.body), {timeout: 2_000});
    expect(hidden.canReport).toBe(false);
    await act(async () => answer.resolve(jsonResponse(200, mine(BAD))));
    await waitFor(() => expect(covered()).toBe(1));
    expect(leaks()).toEqual([]);
  });
});

describe('못 읽었을 때', () => {
  it('1초를 채우지 않고 글을 보인다. 이어진 뒤에 답이 오면 그때 가린다', async () => {
    reply = () => jsonResponse(500, {});
    open();
    await rest(FIRST_ANSWER_MS / 5);
    expect(leaks()).toContain(MARK.body);
    expect(hidden.canReport).toBe(false);
    reply = () => jsonResponse(200, mine(BAD));
    act(() => personal!.onResync());
    await waitFor(() => expect(leaks()).toEqual([]));
  });
});

describe('알 수 없는 답', () => {
  it('앱이 내려가지 않는다: 못 읽은 것으로 보고 글을 보인다', async () => {
    // 볼 때마다 시각이 달라야 끝나지 않는 그리기가 드러난다. 빠른 기계에서는 같은 1ms 안에서 멎어 보인다.
    let clock = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => (clock += 1));
    reply = () => jsonResponse(200, {});
    open();
    await rest(FIRST_ANSWER_MS / 5);
    expect(leaks()).toContain(MARK.body);
    expect(hidden.canReport).toBe(false);
  });
});

describe('기기에 둔 목록', () => {
  it('읽은 목록을 사람과 워크스페이스의 이름을 적어 둔다. 글도 이름도 사유도 적지 않는다', async () => {
    open();
    await waitFor(() => expect(covered()).toBe(1));
    expect(JSON.parse(stored()!)).toEqual([OWNER, messageId(BAD)]);
    // 지워도 옛 값이 파일에 남는 저장소에는 두지 않는다.
    expect([...mmkvStore.values()].join()).not.toContain(messageId(BAD));
  });

  it('있으면 답을 기다리지 않고 첫 그림부터 가린다. 서버에 닿지 못해도 그대로다', async () => {
    store(OWNER, messageId(BAD));
    const answer = createDeferred<Response>();
    reply = () => answer.promise;
    open();
    expect([plain(), covered()]).toEqual([1, 1]);
    await act(async () => answer.resolve(jsonResponse(503, {})));
    await rest();
    expect([plain(), covered(), [...seen]]).toEqual([1, 1, []]);
  });

  it('다른 사람이나 다른 워크스페이스의 것은 쓰지 않고 기다린다', async () => {
    for (const other of [`${WS}:${PEER}`, `00000000-0000-7000-8000-000000000002:${ME}`]) {
      store(other);
      reply = () => new Promise(() => undefined);
      client = makeQueryClient();
      const view = open();
      await rest();
      expect(plain()).toBe(0);
      view.unmount();
    }
    expect([...seen]).toEqual([]);
  });
});

describe('로그아웃', () => {
  it('누르면 기기의 목록이 지워지고, 떠나 있던 읽기의 답이 늦게 와도 다시 적히지 않는다', async () => {
    store(OWNER, messageId(BAD));
    const answer = createDeferred<Response>();
    reply = () => answer.promise;
    open();
    expect(stored()).toContain(messageId(BAD));
    act(() => session.signOut());
    expect(stored()).toBeUndefined();
    await act(async () => answer.resolve(jsonResponse(200, mine(BAD, 1))));
    await rest();
    expect(stored()).toBeUndefined();
  });

  it('누르지 않아도 세션이 끝나 화면이 내려가면 지워진다', async () => {
    const view = open();
    await waitFor(() => expect(stored()).toContain(messageId(BAD)));
    view.unmount();
    expect(stored()).toBeUndefined();
  });

  it('만료된 채 앱을 켜 로그인 화면으로 가도 지워진다', async () => {
    resetSession();
    store(OWNER, messageId(BAD));
    function Gate() {
      useAuthGate();
      return null;
    }
    render(<Gate />);
    await waitFor(() => expect(stored()).toBeUndefined());
  });
});

describe('신고가 없는 옛 서버', () => {
  it('404면 글이 그대로 보이고, 신고도 없고, 둔 것도 지운다', async () => {
    store(OWNER, messageId(BAD));
    reply = () => jsonResponse(404, {error: {code: 'not_found', message: 'x'}});
    open();
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    expect([hidden.canReport, stored()]).toEqual([false, undefined]);
  });
});

describe('다른 기기와 이어진다', () => {
  beforeEach(() => {
    reply = () => jsonResponse(200, mine());
  });
  const start = async () => {
    open();
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    reply = () => jsonResponse(200, mine(BAD));
  };

  it('다른 기기에서 신고하면 개인 통로의 신호로 다시 읽어 가린다. 다른 신호에는 읽지 않는다', async () => {
    await start();
    act(() => personal!.onFrame({type: 'channel.read'}));
    await rest();
    expect(reads).toBe(1);
    const stale = jest.spyOn(client, 'invalidateQueries');
    act(() => personal!.onFrame({type: 'moderation.changed'}));
    await waitFor(() => expect(leaks()).toEqual([]));
    expect(reads).toBe(2);
    // 관리자의 처리함도 같은 신호로 묵은 것이 된다.
    expect(stale).toHaveBeenCalledWith({queryKey: deskKey(WS, ME)});
  });

  it('이어질 때마다 다시 읽는다. 켜고 처음 이어질 때도 그렇다: 읽고 나서 이어지기까지의 신고를 놓쳤을 수 있다', async () => {
    await start();
    act(() => personal!.onResync());
    await waitFor(() => expect(leaks()).toEqual([]));
    expect(reads).toBe(2);
    act(() => personal!.onResync());
    await waitFor(() => expect(reads).toBe(3));
  });

  it('기기에 목록이 있고 켤 때의 읽기가 실패했어도, 처음 이어지면 다시 읽어 그 사이 신고한 글을 가린다', async () => {
    store(OWNER, messageId(1));
    reply = () => jsonResponse(502, {});
    open();
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    await rest();
    reply = () => jsonResponse(200, mine(1, BAD));
    act(() => personal!.onResync());
    await waitFor(() => expect(leaks()).toEqual([]));
  });

  it.each([['실패해도', 502, {}], ['이어지기 전의 답이어도', 200, mine(1)]])('켤 때의 읽기가 오는 중에 이어졌으면, 그 읽기가 %s 끝난 뒤에 한 번 더 읽는다', async (_name, status, body) => {
    store(OWNER, messageId(1));
    const answer = createDeferred<Response>();
    reply = () => answer.promise;
    open();
    act(() => personal!.onResync());
    await rest();
    reply = () => jsonResponse(200, mine(1, BAD));
    await act(async () => answer.resolve(jsonResponse(status, body)));
    await waitFor(() => expect(leaks()).toEqual([]));
  });

  it('방금 신고한 글은 바로 가려지고, 신고보다 먼저 떠난 읽기의 답이 늦게 와도 다시 비치지 않는다', async () => {
    await start();
    const late = createDeferred<Response>();
    reply = () => late.promise;
    act(() => hidden.hide(messageId(BAD).toUpperCase()));
    expect(leaks()).toEqual([]);
    await act(async () => late.resolve(jsonResponse(200, mine())));
    await rest();
    expect(leaks()).toEqual([]);
    expect(JSON.parse(stored()!)).toEqual([OWNER, messageId(BAD)]);
  });

  it('붙잡은 글만 그대로 서 있고, 놓으면 가려진다. 붙잡은 동안에도 기기에는 적혀 있다', async () => {
    await start();
    act(() => hidden.hold({id: messageId(BAD)}));
    act(() => hidden.hide(messageId(BAD)));
    expect(leaks()).toContain(MARK.body);
    expect(stored()).toContain(messageId(BAD));
    act(() => hidden.hold(null));
    expect(leaks()).toEqual([]);
  });
});

describe('차단한 사람의 목록', () => {
  const blocked = (...them: string[]) => jsonResponse(200, {blocks: them.map(memberId => ({memberId, blockedAtMs: 1}))});
  const name = () => screen.queryByTestId('hidden-message')?.props.accessibilityLabel;
  beforeEach(() => {
    reply = () => jsonResponse(200, mine());
  });

  it('답이 올 때까지 글을 그리지 않고, 차단한 사람의 글은 한 번도 비치지 않는다. 기기에는 번호만 둔다', async () => {
    const answer = createDeferred<Response>();
    blocks = () => answer.promise;
    open();
    await rest();
    expect([plain(), covered()]).toEqual([0, 0]);
    await act(async () => answer.resolve(blocked(LOUD.toUpperCase())));
    await waitFor(() => expect(name()).toBe('차단한 사람의 글 보기'));
    expect([...seen]).toEqual([]);
    expect(JSON.parse(people().textSync())).toEqual([OWNER, LOUD]);
  });

  it('기기에 있으면 첫 그림부터 가리고, 서버에 닿지 못해도 그대로다', async () => {
    store(OWNER);
    people().write(JSON.stringify([OWNER, LOUD]));
    blocks = () => jsonResponse(503, {});
    open();
    await waitFor(() => expect([plain(), covered()]).toEqual([1, 1]));
    await rest();
    expect([...seen]).toEqual([]);
  });

  it('차단이 없는 서버(404)면 할 수 없다고 답하고, 신고는 그대로 가린다. 반대도 같다', async () => {
    reply = () => jsonResponse(200, mine(BAD));
    const view = open();
    await waitFor(() => expect(name()).toBe('신고한 글 보기'));
    expect([hidden.canReport, hidden.canBlock]).toEqual([true, false]);
    view.unmount();
    client = makeQueryClient();
    reply = () => jsonResponse(404, {error: {code: 'not_found', message: 'x'}});
    blocks = () => blocked(LOUD);
    open();
    await waitFor(() => expect(name()).toBe('차단한 사람의 글 보기'));
    expect([hidden.canReport, hidden.canBlock]).toEqual([false, true]);
  });

  it('다른 기기에서 차단하거나 풀면 신호로 차단 목록과 읽음 목록을 다시 읽는다. 이어질 때에도 다시 읽는다', async () => {
    blocks = () => blocked();
    open();
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    const stale = jest.spyOn(client, 'invalidateQueries');
    blocks = () => blocked(LOUD);
    act(() => personal!.onFrame({type: 'moderation.changed'}));
    await waitFor(() => expect(leaks()).toEqual([]));
    expect(blockReads).toBe(2);
    expect(stale.mock.calls.map(([filter]) => JSON.stringify(filter?.queryKey)).join()).toContain('read-state');
    blocks = () => blocked();
    act(() => personal!.onResync());
    await waitFor(() => expect(leaks()).toContain(MARK.body));
  });

  it('방금 차단한 것은 바로 가려지고, 차단보다 먼저 떠난 읽기의 답이 늦게 와도 다시 비치지 않는다', async () => {
    blocks = () => blocked();
    open();
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    const late = createDeferred<Response>();
    blocks = () => late.promise;
    act(() => personal!.onFrame({type: 'moderation.changed'}));
    await rest();
    blocks = () => blocked(LOUD);
    act(() => hidden.setBlock(LOUD.toUpperCase(), {memberId: LOUD, blockedAtMs: 2}));
    await waitFor(() => expect(leaks()).toEqual([]));
    seen.clear();
    await act(async () => late.resolve(blocked()));
    await rest();
    expect([...seen]).toEqual([]);
  });

  it('처음 차단한 순간에도 화면의 다른 글이 걷히지 않는다: 명부를 기다리느라 비우지 않는다', async () => {
    blocks = () => blocked();
    open();
    await waitFor(() => expect(plain()).toBe(2));
    const counts: number[] = [];
    const look = setInterval(() => counts.push(plain() + covered()), 1);
    blocks = () => blocked(LOUD);
    act(() => hidden.setBlock(LOUD, {memberId: LOUD, blockedAtMs: 2}));
    expect(hidden.book).not.toBeNull();
    await waitFor(() => expect(covered()).toBe(1));
    await rest(20);
    clearInterval(look);
    expect(counts.length).toBeGreaterThan(0);
    expect(Math.min(...counts)).toBe(2);
  });

  it('로그아웃하면 기기에 두 목록이 모두 남지 않는다', async () => {
    reply = () => jsonResponse(200, mine(BAD));
    blocks = () => blocked(LOUD);
    open();
    await waitFor(() => expect([kept().exists, people().exists]).toEqual([true, true]));
    act(() => session.signOut());
    await rest();
    expect([kept().exists, people().exists]).toEqual([false, false]);
  });

  it('「○○ 님 요청」 글은 부탁한 사람을 한 번에 묻고, 답이 오기 전에는 그리지 않는다', async () => {
    blocks = () => blocked(ASKER);
    const origin = (seq: number) => [{id: messageId(900 + seq), role: 'origin', kind: 'message', ordinal: 0}] as never;
    requests = {[messageId(4)]: [{id: messageId(904), role: 'origin', kind: 'message', ordinal: 0, state: 'ready', onBehalfOfMemberId: ASKER}]};
    renderWithQuery(
      <React.Profiler id="app" onRender={() => queueMicrotask(watch)}>
        <SessionProvider member={SELF}>
          <HiddenProvider>
            <Timeline messages={[say(4, BOT, MARK.body, {refs: origin(4)}), say(5, BOT, '다른 사람의 요청', {refs: origin(5)})]} directory={directory} channelId={CH} channelKind="public" status="ready" reachedStart myMemberId={ME} nowMs={NOW} />
          </HiddenProvider>
        </SessionProvider>
      </React.Profiler>,
      client,
    );
    await waitFor(() => expect(name()).toBe('차단한 사람의 글 보기'));
    await waitFor(() => expect(screen.getByText('다른 사람의 요청')).toBeTruthy());
    expect(seen.has(MARK.body)).toBe(false);
    expect(new Set(resolves)).toEqual(new Set([messageId(4), messageId(5)]));
  });
});
