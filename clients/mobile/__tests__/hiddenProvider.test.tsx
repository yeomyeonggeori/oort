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
import {CH, directory, leaks, loud, MARK, ME, messageId, NOW, PEER, rest, say, SELF, WS} from './fixtures/hidden';
import {createDeferred, drainRender, installFetch, jsonResponse, makeQueryClient, mmkvStore, renderWithQuery, resetSession, signIn} from './testkit';

// 신고 목록이 글보다 먼저다 (ADR-0241 D5의 「목록이 글보다 먼저예요」 · 「새로 깐 기기」 · 옛 서버). 서버만 가짜다. 글이 그려질 때마다 표식을
// 세므로, 한 번이라도 비쳤으면 잡힌다.

const BAD = 2;
const OWNER = `${WS}:${ME}`;
const mine = (...seqs: number[]) => ({reports: seqs.map(seq => ({target: {kind: 'message', id: messageId(seq)}, reportedAtMs: 1, state: 'received'}))});
const kept = () => new File(Paths.document, 'oort-hidden-messages.json');
const stored = () => (kept().exists ? kept().textSync() : undefined);
const store = (...ids: string[]) => kept().write(JSON.stringify(ids));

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
  installFetch(url => {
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
    act(() => hidden.hold(messageId(BAD)));
    act(() => hidden.hide(messageId(BAD)));
    expect(leaks()).toContain(MARK.body);
    expect(stored()).toContain(messageId(BAD));
    act(() => hidden.hold(null));
    expect(leaks()).toEqual([]);
  });
});
