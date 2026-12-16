import {stopSendLine} from '../src/features/conversation/sendLine';
import type {Member, Message} from '@momo/core/lib/api';
import {isStrictlyOrdered} from '@momo/core/features/timeline/model';
import {
  isStreamRunEnded,
  STREAM_CUT_OFF_MARK_KEY,
  STREAM_PROPS_KEY,
  streamStopMarkKey,
} from '@momo/core/features/timeline/streamStop';
import {centrifugoChannelName} from '@momo/core/lib/realtimeEvents';
import {act, cleanup, renderHook, waitFor} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {endedRunIds, resetEndedRuns} from '../src/features/agents/endedRuns';
import {createChannelRail, type ChannelRail} from '../src/realtime/channelRail';
import {
  RECOVERY_MARKER_TTL_MS,
  useTimeline,
} from '../src/features/conversation/useTimeline';
import {
  __resetSessionStore,
  sessionPort,
} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// =============================================================================
// The timeline hook: what it loads, what it receives, what it sends.
//
// Judgment functions rather than snapshots — every assertion below is about a
// decision (does a gap get healed, does a retry reuse its key, does a duplicate
// seq collapse) and not about how anything looks.
//
// The replay case is the one worth naming. Spike #837 gate 3 measured
// centrifuge-js on Hermes recovering **25/25 publications with missing 0** over
// a 25-second cut, against a real Centrifugo. That measurement is not repeated
// here — it was about the library and the runtime, and it is done. What IS
// repeated is the property the app must have on top of it: that 25 recovered
// publications flushed synchronously behind `subscribed` all land, in seq
// order, with nothing missing and nothing duplicated, and that a resubscribe
// which did NOT recover heals over REST instead.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const CH = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const BASE = 'https://api.example.com';

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '한지후',
  handle: 'jihu',
};

function message(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `msg-${seq}`,
    channelId: CH,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb',
    type: 'text',
    body: `메시지 ${seq}`,
    state: 'sent',
    createdAtMs: 1_700_000_000_000 + seq * 1000,
    ...over,
  };
}

/** A `message.new` frame as the relay publishes it. */
function frame(seq: number, over: Record<string, unknown> = {}) {
  return {
    type: 'message.new',
    v: 1,
    ts: 1_700_000_000_000 + seq * 1000,
    seq,
    payload: {
      id: `msg-${seq}`,
      channel_id: CH,
      seq,
      type: 'text',
      body: `메시지 ${seq}`,
      author_member_id: 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb',
      hlc_ts: seq,
      hlc_count: 0,
      created_at_ms: 1_700_000_000_000 + seq * 1000,
      ...over,
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

interface Routes {
  /** Answers `GET .../messages`, keyed by the query string it was called with. */
  messages?: (url: string) => Response | Promise<Response>;
  send?: (body: Record<string, unknown>) => Response;
}

interface FetchLog {
  mock: jest.Mock;
  urls: string[];
  sendBodies: Record<string, unknown>[];
}

function installFetch(routes: Routes = {}): FetchLog {
  const urls: string[] = [];
  const sendBodies: Record<string, unknown>[] = [];
  const mock = jest.fn(async (url: string, init?: RequestInit) => {
    urls.push(url);
    if (url.includes('/reactions')) return jsonResponse(200, {});
    if (url.includes('/messages') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      sendBodies.push(body);
      return routes.send
        ? routes.send(body)
        : jsonResponse(
            200,
            message(100, {
              authorMemberId: SELF_ID,
              body: String(body.body),
              id: 'server-echo',
            }),
          );
    }
    if (url.includes('/messages')) {
      return routes.messages
        ? routes.messages(url)
        : jsonResponse(200, {messages: []});
    }
    if (url.includes('/read-state')) return jsonResponse(200, {});
    throw new Error(`unrouted request: ${url}`);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return {mock, urls, sendBodies};
}

/**
 * A rail backed by the faked Centrifuge, so the code under test is the real
 * `createChannelRail` — refcount, frame narrowing and all — rather than a
 * hand-written stand-in that could disagree with it.
 */
function makeRail(): {
  rail: ChannelRail;
  subscription: () => {
    __subscribed: (options?: {
      recovered?: boolean;
      publications?: unknown[];
    }) => void;
    __emit: (event: string, ctx: unknown) => void;
    unsubscribeCount: number;
  };
} {
  const centrifuge = jest.requireMock('centrifuge') as {
    Centrifuge: new (url: string, options: unknown) => never;
  };
  const client = new centrifuge.Centrifuge('ws://stub', {});
  const rail = createChannelRail(() => client as never);
  return {
    rail,
    subscription: () =>
      (client as unknown as {
        getSubscription: (name: string) => never;
      }).getSubscription(centrifugoChannelName(WS, CH)),
  };
}

function renderTimeline(rail: ChannelRail | null) {
  return renderHook(() => useTimeline(rail, WS, CH, SELF_ID));
}

beforeEach(() => {
  (
    jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
  ).__store.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin({
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: SELF,
  });
  (jest.requireMock('centrifuge') as {__reset: () => void}).__reset();
  resetEndedRuns();
});

afterEach(cleanup);

describe('읽기 — seq 가 유일한 순서 권위다', () => {
  it('내림차순 페이지를 오름차순으로 접는다', async () => {
    installFetch({
      messages: () =>
        jsonResponse(200, {messages: [message(3), message(1), message(2)]}),
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.state.messages.map(m => m.seq)).toEqual([1, 2, 3]);
    expect(isStrictlyOrdered(result.current.state.messages)).toBe(true);
    expect(result.current.state.oldestSeq).toBe(1);
    expect(result.current.state.newestSeq).toBe(3);
  });

  it('불러오기 실패는 오류 상태이고, 서버 영어는 새어 나오지 않는다', async () => {
    installFetch({
      messages: () => jsonResponse(500, {error: {message: 'boom'}}),
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.state.messages).toEqual([]);
  });

  it('위로 더 불러오면 before 커서로 요청한다', async () => {
    let call = 0;
    const log = installFetch({
      messages: () => {
        call += 1;
        return call === 1
          ? jsonResponse(200, {messages: [message(10), message(11)], nextBefore: 10})
          : jsonResponse(200, {messages: [message(8), message(9)]});
      },
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    await act(async () => {
      await result.current.loadOlder();
    });

    expect(log.urls.some(u => u.includes('before=10'))).toBe(true);
    expect(result.current.state.messages.map(m => m.seq)).toEqual([8, 9, 10, 11]);
    // The server said there is nothing older, so the list stops asking.
    expect(result.current.reachedStart).toBe(true);
  });

  // #5757 · #5763: 실제 서버는 글이 든 쪽에는 언제나 `nextBefore` 숫자를 주고(대화 맨 처음이 든 쪽 포함),
  // 더 옛 글이 없는 빈 쪽에만 `nextBefore: null` 을 준다. 코어 `fetchMessages` 가 이를 끝으로 읽지 못하면
  // 빈 대화나 맨 위에서 옛 쪽 읽기가 끝없이 되풀이된다.
  it('빈 대화의 머리 읽기(messages: [], nextBefore: null)는 곧장 끝이고, 더 읽지 않는다', async () => {
    const log = installFetch({
      messages: () => jsonResponse(200, {messages: [], nextBefore: null}),
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.reachedStart).toBe(true);

    await act(async () => {
      await result.current.loadOlder();
    });
    expect(log.urls.filter(u => u.includes('before='))).toHaveLength(0);
  });

  it('실제 쪽 나눔 뒤 빈 쪽(nextBefore: null)에서 끝이 한 번만 서고 그 뒤 다시 읽지 않는다', async () => {
    const log = installFetch({
      messages: url => {
        if (url.includes('before=10')) {
          return jsonResponse(200, {messages: [message(9), message(8)], nextBefore: 8});
        }
        if (url.includes('before=8')) {
          return jsonResponse(200, {messages: [], nextBefore: null});
        }
        return jsonResponse(200, {messages: [message(11), message(10)], nextBefore: 10});
      },
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.reachedStart).toBe(false);

    // 둘째 쪽(마지막 글 쪽)도 실제 서버처럼 숫자 `nextBefore: 8` 을 준다 — 아직 끝이 아니다.
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(result.current.state.messages.map(m => m.seq)).toEqual([8, 9, 10, 11]);
    expect(result.current.reachedStart).toBe(false);

    // 셋째 읽기(`before=8`)가 빈 쪽 + `nextBefore: null` — 여기서 끝이 한 번만 선다.
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(result.current.reachedStart).toBe(true);

    // 끝이 선 뒤에는 다시 불러도 옛 쪽 요청이 나가지 않는다.
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(log.urls.filter(u => u.includes('before='))).toEqual([
      expect.stringContaining('before=10'),
      expect.stringContaining('before=8'),
    ]);
  });

  it('같은 순간 loadOlder 를 두 번 불러도 옛 쪽 읽기는 한 번만 나간다 (#5763)', async () => {
    let releaseOlder: ((res: Response) => void) | null = null;
    const log = installFetch({
      messages: url => {
        if (url.includes('before=10')) {
          return new Promise<Response>(resolve => {
            releaseOlder = resolve;
          });
        }
        return jsonResponse(200, {messages: [message(11), message(10)], nextBefore: 10});
      },
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    await act(async () => {
      void result.current.loadOlder();
      void result.current.loadOlder();
      await Promise.resolve();
    });
    expect(log.urls.filter(u => u.includes('before='))).toHaveLength(1);

    await act(async () => {
      releaseOlder?.(jsonResponse(200, {messages: [message(9), message(8)], nextBefore: 8}));
      await Promise.resolve();
    });
    expect(result.current.state.messages.map(m => m.seq)).toEqual([8, 9, 10, 11]);
    expect(log.urls.filter(u => u.includes('before='))).toHaveLength(1);
  });
});

describe('받기 — 실시간과 리플레이', () => {
  it('publication 을 seq 로 접고, 같은 seq 는 중복되지 않는다', async () => {
    installFetch({messages: () => jsonResponse(200, {messages: [message(1)]})});
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => {
      subscription().__subscribed({recovered: false});
      subscription().__emit('publication', {data: frame(2)});
      subscription().__emit('publication', {data: frame(2)});
    });

    expect(result.current.state.messages.map(m => m.seq)).toEqual([1, 2]);
  });

  it('끊겼다 복구된 재구독은 25건을 전부 받고 빠짐이 0이다', async () => {
    // The app-side reproduction of spike gate 3 (25/25 · missing 0).
    installFetch({messages: () => jsonResponse(200, {messages: [message(1)]})});
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => {
      subscription().__subscribed({recovered: false});
    });

    // 25 publications missed during the cut, replayed on the resubscribe.
    const missed = Array.from({length: 25}, (_, i) => frame(i + 2));
    act(() => {
      subscription().__subscribed({recovered: true, publications: missed});
    });

    const seqs = result.current.state.messages.map(m => m.seq);
    expect(seqs).toEqual(Array.from({length: 26}, (_, i) => i + 1));
    expect(isStrictlyOrdered(result.current.state.messages)).toBe(true);
    // missing 0.
    expect(seqs.length).toBe(26);
    expect(result.current.resume.lastRecovered).toBe(true);
    expect(result.current.resume.resubscribeCount).toBe(1);

    // The recovery marker states how far it was restored, and says the rail —
    // not REST — did it.
    await waitFor(() => expect(result.current.recoveryMarkers.length).toBe(1));
    expect(result.current.recoveryMarkers[0]).toMatchObject({
      seq: 26,
      source: 'replay',
    });
  });

  it('복구 표지는 표지보다 새 메시지가 오면 걷힌다 (#4016)', async () => {
    installFetch({messages: () => jsonResponse(200, {messages: [message(1)]})});
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() => {
      subscription().__subscribed({recovered: false});
    });
    act(() => {
      subscription().__subscribed({recovered: true, publications: [frame(2), frame(3)]});
    });
    await waitFor(() => expect(result.current.recoveryMarkers.length).toBe(1));
    // 복구된 구간 안의 행(seq <= 표지)은 표지를 걷지 않는다.
    act(() => {
      subscription().__emit('publication', {data: frame(3)});
    });
    expect(result.current.recoveryMarkers.length).toBe(1);

    act(() => {
      subscription().__emit('publication', {data: frame(4)});
    });
    expect(result.current.recoveryMarkers).toEqual([]);
  });

  it('복구 표지는 새 메시지가 없어도 일정 시간 뒤 걷힌다 (#4016)', async () => {
    jest.useFakeTimers();
    try {
      installFetch({messages: () => jsonResponse(200, {messages: [message(1)]})});
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      act(() => {
        subscription().__subscribed({recovered: true, publications: [frame(2)]});
      });
      await waitFor(() => expect(result.current.recoveryMarkers.length).toBe(1));

      act(() => {
        // waitFor 가 가짜 시계를 몇 번 돌렸을 수 있어 경계에서 한참 앞(−1초)과 뒤(+1초)로 잰다.
        jest.advanceTimersByTime(RECOVERY_MARKER_TTL_MS - 1_000);
      });
      expect(result.current.recoveryMarkers.length).toBe(1);
      act(() => {
        jest.advanceTimersByTime(2_000);
      });
      expect(result.current.recoveryMarkers).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('복구되지 않은 재구독은 REST ?after 로 메운다', async () => {
    let call = 0;
    const log = installFetch({
      messages: () => {
        call += 1;
        if (call === 1) return jsonResponse(200, {messages: [message(1)]});
        // The backfill page, ascending.
        if (call === 2) return jsonResponse(200, {messages: [message(2), message(3)]});
        // 끊긴 사이 온 한 줄 — 이번에는 되찾은 것이 있다(#4292: 빈손이면 표지가 서지 않는다).
        if (call === 3) return jsonResponse(200, {messages: [message(4)]});
        return jsonResponse(200, {messages: []});
      },
    });
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => {
      subscription().__subscribed({recovered: false});
    });
    // First subscribe: backfills, but records no marker — there was no gap to
    // heal, so a "재연결됨" line would be a reconnection that never happened.
    await waitFor(() => expect(result.current.state.messages.length).toBe(3));
    expect(result.current.recoveryMarkers).toEqual([]);

    await act(async () => {
      subscription().__subscribed({recovered: false});
    });

    await waitFor(() => expect(result.current.recoveryMarkers.length).toBe(1));
    expect(result.current.recoveryMarkers[0].source).toBe('backfill');
    expect(log.urls.some(u => u.includes('after=1'))).toBe(true);
  });

  // ===========================================================================
  // 표지는 「끊겼던 구간이 있었고 그것을 메웠다」는 말이다 — 메운 것이 없으면 서지 않는다 (#4292).
  //
  // 소켓이 흔들리는 서버 쪽 사고는 모든 기기에 한꺼번에 닿고, 재연결마다 표지가 서던 때는 **메시지가 하나도 안 왔는데** 목록이
  // 행 하나만큼 미끄러졌다 돌아왔다(맨 아래 행의 창 좌표를 프레임마다 잰 값은 `measure/steady.tsx`, PR 본문의 표).
  // ===========================================================================
  it('꼬리를 읽었더니 빈손이면 — 메운 것이 없으므로 — 표지를 세우지 않는다 (#4292)', async () => {
    let call = 0;
    const log = installFetch({
      messages: () => {
        call += 1;
        return call === 1
          ? jsonResponse(200, {messages: [message(1)]})
          : jsonResponse(200, {messages: []});
      },
    });
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const tailReads = () => log.urls.filter(url => url.includes('after=')).length;

    act(() => {
      subscription().__subscribed({recovered: false});
    });
    await waitFor(() => expect(tailReads()).toBe(1));

    // 재구독이 두 번 — 둘 다 REST 꼬리를 읽고 둘 다 빈손이다.
    for (let round = 2; round <= 3; round += 1) {
      await act(async () => {
        subscription().__subscribed({recovered: false});
      });
      await waitFor(() => expect(tailReads()).toBe(round));
      // 읽기가 돌아와 `.then` 이 돈 뒤까지 비운다.
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }

    expect(result.current.state.messages.map(m => m.seq)).toEqual([1]);
    expect(result.current.recoveryMarkers).toEqual([]);
  });

  it('레일이 되쏜 것이 없으면(recovered 인데 publications 가 비었다) 표지를 세우지 않는다 (#4292)', async () => {
    installFetch({messages: () => jsonResponse(200, {messages: [message(1)]})});
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() => {
      subscription().__subscribed({recovered: false});
    });

    // `recovered: true` 는 「끊긴 구간을 이을 수 있었다」일 뿐 그 구간에 무엇이 있었다는 말이 아니다. 아무도 말하지 않은
    // 구간의 복구에도 참이다.
    for (let round = 0; round < 3; round += 1) {
      await act(async () => {
        subscription().__subscribed({recovered: true, publications: []});
      });
    }
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(result.current.resume.resubscribeCount).toBe(3);
    expect(result.current.resume.lastRecovered).toBe(true);
    expect(result.current.recoveryMarkers).toEqual([]);
  });

  // ===========================================================================
  // 내가 보낸 줄은 복구한 것이 아니다 (#4292, 2026-10-24 실기 사례).
  //
  // 앱을 백그라운드에서 다시 연 직후 메시지 두 개를 보냈다. 소켓이 15초 유예 뒤 끊겼다 다시 붙는 중이었고, 재구독 복구가 끝나자 **방금
  // 내가 보낸 두 줄 아래에** 「재연결됨, 여기까지 복구」 표지가 붙었다. 운영 로그에는 그 시간대 오류가 0건이다 — 서버가 아니라 표지 판정이다.
  // 복구가 들여온 것이 내 줄뿐이거나 이미 타임라인에 있던 줄이면 복구한 것이 없다. 표지는 **다른 사람(또는 에이전트)의 새 메시지**를
  // 들여왔을 때만 선다. 「새것」은 seq 가 아니라 id 로 가린다(내 REST 응답이 먼저 들어와 seq 를 올려 두어도, 더 작은 seq 로 뒤늦게 닿은
  // 남의 줄은 새것이다).
  // ===========================================================================
  describe('내가 보낸 줄은 복구한 것이 아니다 (#4292)', () => {
    const OTHER_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
    const tick = () =>
      act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    const head = () => jsonResponse(200, {messages: [message(1)]});
    const empty = () => jsonResponse(200, {messages: []});

    it('되쏘기에 실려 온 것이 내 줄뿐이면 표지를 세우지 않는다 — 줄은 들어온다', async () => {
      installFetch({messages: head});
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });

      await act(async () => {
        subscription().__subscribed({
          recovered: true,
          publications: [
            frame(2, {author_member_id: SELF_ID}),
            frame(3, {author_member_id: SELF_ID}),
          ],
        });
      });
      await tick();

      expect(result.current.state.messages.map(m => m.seq)).toEqual([1, 2, 3]);
      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('내 REST 응답이 먼저 들어와 있었다면 같은 줄이 되쏘기로 와도 표지를 세우지 않는다', async () => {
      installFetch({messages: head});
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      await act(async () => {
        await result.current.send('안녕');
      });
      // 확정 응답이 이 줄을 이미 들였다(seq 100, id server-echo).
      expect(result.current.state.messages.map(m => m.id)).toContain('server-echo');

      await act(async () => {
        subscription().__subscribed({
          recovered: true,
          publications: [
            frame(100, {id: 'server-echo', author_member_id: SELF_ID, body: '안녕'}),
          ],
        });
      });
      await tick();

      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('꼬리 읽기가 가져온 것이 내 줄뿐이면 표지를 세우지 않는다 — 가져온 수는 그대로 센다', async () => {
      let call = 0;
      installFetch({
        messages: () => {
          call += 1;
          if (call === 1) return head();
          if (call === 3) {
            return jsonResponse(200, {
              messages: [
                message(2, {authorMemberId: SELF_ID}),
                message(3, {authorMemberId: SELF_ID}),
              ],
            });
          }
          return empty();
        },
      });
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      await tick();

      await act(async () => {
        subscription().__subscribed({recovered: false});
      });
      await waitFor(() => expect(result.current.state.messages.length).toBe(3));
      await tick();

      expect(result.current.resume.lastBackfillCount).toBe(2);
      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('읽는 사이 내 REST 응답이 먼저 들어왔다면(같은 줄이 꼬리 읽기에도 실려 온다) 표지를 세우지 않는다', async () => {
      let call = 0;
      let release: (response: Response) => void = () => undefined;
      installFetch({
        messages: () => {
          call += 1;
          if (call === 1) return head();
          // 세 번째 읽기(재구독의 꼬리)는 붙잡아 둔다.
          if (call === 3) {
            return new Promise<Response>(resolve => {
              release = resolve;
            });
          }
          return empty();
        },
      });
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      await tick();
      await act(async () => {
        subscription().__subscribed({recovered: false});
      });
      await waitFor(() => expect(call).toBe(3));

      // 읽는 동안 내 확정 응답이 같은 줄을 먼저 들인다.
      await act(async () => {
        await result.current.send('안녕');
      });
      await act(async () => {
        release(
          jsonResponse(200, {
            messages: [
              message(100, {authorMemberId: SELF_ID, id: 'server-echo', body: '안녕'}),
            ],
          }),
        );
      });
      await tick();

      expect(result.current.resume.lastBackfillCount).toBe(1);
      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('남의 줄이라도 이미 타임라인에 있던 줄이 되쏘기에 또 실려 오면 표지를 세우지 않는다 — 새것은 id 로 가린다', async () => {
      installFetch({messages: head});
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      // 실시간으로 남의 줄이 먼저 왔다.
      act(() => {
        subscription().__emit('publication', {data: frame(2)});
      });
      expect(result.current.state.messages.map(m => m.seq)).toEqual([1, 2]);

      await act(async () => {
        subscription().__subscribed({recovered: true, publications: [frame(2)]});
      });
      await tick();

      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('읽는 사이 남의 줄이 실시간으로 먼저 들어왔다면(같은 줄이 꼬리 읽기에도 실려 온다) 표지를 세우지 않는다', async () => {
      let call = 0;
      let release: (response: Response) => void = () => undefined;
      installFetch({
        messages: () => {
          call += 1;
          if (call === 1) return head();
          if (call === 3) {
            return new Promise<Response>(resolve => {
              release = resolve;
            });
          }
          return empty();
        },
      });
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      await tick();
      await act(async () => {
        subscription().__subscribed({recovered: false});
      });
      await waitFor(() => expect(call).toBe(3));

      act(() => {
        subscription().__emit('publication', {data: frame(2)});
      });
      await act(async () => {
        release(jsonResponse(200, {messages: [message(2)]}));
      });
      await tick();

      expect(result.current.resume.lastBackfillCount).toBe(1);
      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('위로 더 불러온 줄(loadOlder)의 수정 프레임이 되쏘기로 와도 표지를 세우지 않는다 — 그 쪽의 id 도 이미 든 것이다', async () => {
      let call = 0;
      installFetch({
        messages: () => {
          call += 1;
          if (call === 1) {
            return jsonResponse(200, {messages: [message(10), message(11)], nextBefore: 10});
          }
          if (call === 3) return jsonResponse(200, {messages: [message(8), message(9)]});
          return empty();
        },
      });
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      await tick();
      await act(async () => {
        await result.current.loadOlder();
      });
      expect(result.current.state.messages.map(m => m.seq)).toEqual([8, 9, 10, 11]);

      // 끊긴 사이 남이 그 오래된 줄(seq 8)을 고쳤다 — 새 줄이 아니라 이미 든 줄의 수정이다.
      await act(async () => {
        subscription().__subscribed({
          recovered: true,
          publications: [{...frame(8, {body: '고쳐 썼어요'}), type: 'message.edited'}],
        });
      });
      await tick();

      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('작성자 id 의 대소문자가 달라도 내 줄이다 — 표지를 세우지 않는다 (uuidEq)', async () => {
      installFetch({messages: head});
      const {rail, subscription} = makeRail();
      const me = 'AbCdEf12-1111-4111-8111-AAAAAAAAAAAA';
      const {result} = renderHook(() => useTimeline(rail, WS, CH, me));
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });

      await act(async () => {
        subscription().__subscribed({
          recovered: true,
          publications: [frame(2, {author_member_id: me.toLowerCase()})],
        });
      });
      await tick();

      expect(result.current.state.messages.map(m => m.seq)).toEqual([1, 2]);
      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('줄 id 의 대소문자가 달라도 이미 든 줄이다 — 되쏘기에 또 실려 와도 표지를 세우지 않는다', async () => {
      installFetch({messages: head});
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      act(() => {
        subscription().__emit('publication', {data: frame(2)});
      });

      await act(async () => {
        subscription().__subscribed({
          recovered: true,
          publications: [frame(2, {id: 'MSG-2'})],
        });
      });
      await tick();

      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('줄 id 가 대문자로 든 뒤 소문자로 되쏘여 와도 이미 든 줄이다 — 등록도 같은 접기로 한다 (#4328)', async () => {
      installFetch({messages: head});
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      // 실시간으로 남의 줄이 **대문자 id** 로 먼저 왔다 — 병합 문이 이 id 를 접어서 등록해야 한다.
      act(() => {
        subscription().__emit('publication', {data: frame(2, {id: 'MSG-2'})});
      });

      await act(async () => {
        subscription().__subscribed({recovered: true, publications: [frame(2)]});
      });
      await tick();

      expect(result.current.recoveryMarkers).toEqual([]);
    });

    it('남의 줄이 함께 오면 표지가 선다 — 그 줄이 내 줄보다 작은 seq 로 뒤늦게 닿아도 (seq 가 아니라 id 로 새것을 가린다)', async () => {
      installFetch({messages: head});
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);
      await waitFor(() => expect(result.current.status).toBe('ready'));
      act(() => {
        subscription().__subscribed({recovered: false});
      });
      await act(async () => {
        await result.current.send('안녕');
      });
      // 내 확정 줄이 가장 새 seq(100)를 이미 쥐고 있다. 남의 줄(seq 99)은 그보다 작지만 이 타임라인에는 처음이다.
      await act(async () => {
        subscription().__subscribed({
          recovered: true,
          publications: [
            frame(99, {author_member_id: OTHER_ID}),
            frame(100, {id: 'server-echo', author_member_id: SELF_ID, body: '안녕'}),
          ],
        });
      });
      await tick();

      expect(result.current.state.messages.map(m => m.seq)).toEqual([1, 99, 100]);
      expect(result.current.recoveryMarkers).toHaveLength(1);
      expect(result.current.recoveryMarkers[0].source).toBe('replay');
    });
  });

  // 꼬리 읽기는 한 페이지(50줄)가 가득 차면 다음 페이지를 이어 읽는다. 「남의 새 줄이 있었는가」의 판정은 코어(`judgeRecoveryMarker`,
  // #4328)가 하고, 페이지를 가로지르는 누계는 훅이 앞선 판정을 코어에 넘겨 잇는다 — 그 이음이 끊기면 마지막 페이지의 판정만 남는다.
  it('꼬리가 두 페이지로 와도 첫 페이지의 남의 새 줄이 지워지지 않는다 — 앞선 판정을 이어 누계한다 (#4328)', async () => {
    let call = 0;
    installFetch({
      messages: () => {
        call += 1;
        if (call === 1) return jsonResponse(200, {messages: [message(1)]});
        // 세 번째 읽기(재구독의 꼬리, 첫 페이지): 가득 찬 한 페이지 — 남의 새 줄은 이 페이지의 첫 줄뿐이고 나머지는 내 줄이다.
        if (call === 3) {
          return jsonResponse(200, {
            messages: Array.from({length: 50}, (_, i) =>
              message(100 + i, i === 0 ? {} : {authorMemberId: SELF_ID}),
            ),
          });
        }
        // 네 번째 읽기(둘째 페이지): 내 줄뿐이다.
        if (call === 4) {
          return jsonResponse(200, {
            messages: [message(200, {authorMemberId: SELF_ID})],
          });
        }
        return jsonResponse(200, {messages: []});
      },
    });
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() => {
      subscription().__subscribed({recovered: false});
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    await act(async () => {
      subscription().__subscribed({recovered: false});
    });

    await waitFor(() => expect(result.current.recoveryMarkers.length).toBe(1));
    expect(result.current.resume.lastBackfillCount).toBe(51);
    expect(result.current.recoveryMarkers[0]).toMatchObject({
      source: 'backfill',
      seq: 200,
    });
  });

  it('삭제 프레임은 행을 제자리에서 지우고 seq 는 남긴다', async () => {
    installFetch({
      messages: () => jsonResponse(200, {messages: [message(1), message(2)]}),
    });
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => {
      subscription().__emit('publication', {
        data: {
          type: 'message.deleted',
          v: 1,
          ts: 1_700_000_100_000,
          seq: 1,
          payload: {message_id: 'msg-1'},
        },
      });
    });

    // The row stays and keeps its seq: removing it would leave a gap that the
    // next reconnect could not tell apart from one this client never received.
    expect(result.current.state.messages.map(m => m.seq)).toEqual([1, 2]);
    expect(result.current.state.messages[0].state).toBe('deleted');
    expect(result.current.state.messages[0].body).toBeUndefined();
  });

  it('마지막 구독자가 놓을 때만 채널을 내린다', async () => {
    installFetch();
    const {rail, subscription} = makeRail();
    const first = renderTimeline(rail);
    const second = renderTimeline(rail);
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    await waitFor(() => expect(second.result.current.status).toBe('ready'));

    const sub = subscription();
    first.unmount();
    expect(sub.unsubscribeCount).toBe(0); // the second reader is still there
    second.unmount();
    expect(sub.unsubscribeCount).toBe(1);
  });
});

describe('보내기 — 낙관적 반영과 화해', () => {
  it('보내는 즉시 pending 이 뜨고, 서버 응답이 seq 를 준다', async () => {
    const log = installFetch();
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    await act(async () => {
      await result.current.send('안녕하세요');
    });

    // The POST carried an idempotency key minted through the boot polyfill —
    // React Native has no `crypto` global, so this is proof it was installed.
    expect(log.sendBodies).toHaveLength(1);
    expect(String(log.sendBodies[0].clientMsgId)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // Settled: the response is the seq-authoritative echo.
    expect(result.current.pending).toEqual([]);
    expect(result.current.state.messages.map(m => m.body)).toContain('안녕하세요');
  });

  it('실패하면 그 자리에 남아 재시도를 제안하고, 키를 그대로 다시 쓴다', async () => {
    let attempt = 0;
    const log = installFetch({
      send: () => {
        attempt += 1;
        // 서버가 받지 않은 글(거절)은 곧바로 실패 줄이다. 서버에 닿지 못했거나 5xx 면 보내기 줄이 먼저 스스로 다시 보낸다(#6805).
        return attempt === 1
          ? jsonResponse(422, {error: {message: 'boom'}})
          : jsonResponse(200, message(100, {authorMemberId: SELF_ID, body: '안녕'}));
      },
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    await act(async () => {
      await result.current.send('안녕');
    });
    expect(result.current.pending).toHaveLength(1);
    expect(result.current.pending[0].status).toBe('failed');

    const key = result.current.pending[0].clientMsgId;
    await act(async () => {
      await result.current.resend(key);
    });

    // The SAME key: a failed POST may still have committed, and the key is
    // what turns that ambiguity into "the server returns the original message"
    // rather than a second copy.
    expect(log.sendBodies.map(b => b.clientMsgId)).toEqual([key, key]);
    expect(result.current.pending).toEqual([]);
  });

  it('완료된 첨부 id를 일반 메시지 REST와 낙관적 행에 함께 싣는다', async () => {
    const attachment = {
      id: 'attachment-photo',
      name: 'photo.jpg',
      mime: 'image/jpeg',
      sizeBytes: 4,
    };
    const log = installFetch();
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    await act(async () => {
      await result.current.send('', undefined, [attachment]);
    });

    expect(log.sendBodies[0]).toMatchObject({
      body: '',
      attachmentIds: ['attachment-photo'],
    });
  });

  it('스레드 답글도 같은 message REST에 rootId와 첨부 id를 함께 싣는다', async () => {
    const attachment = {
      id: 'attachment-file',
      name: 'brief.pdf',
      mime: 'application/pdf',
      sizeBytes: 8,
    };
    const log = installFetch();
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    await act(async () => {
      await result.current.sendReply('root-message', '', [attachment]);
    });

    expect(log.sendBodies[0]).toMatchObject({
      body: '',
      rootId: 'root-message',
      attachmentIds: ['attachment-file'],
    });
  });

  it('실시간 에코가 POST 응답을 앞질러도 중복이 남지 않는다', async () => {
    // The realtime frame does NOT carry client_msg_id, so this settlement can
    // only be decided on content: same author, same body, seq above the newest
    // that existed when the send started.
    // The POST hangs: the write committed on the server but the response was
    // lost. This is the case that used to leave a row reported as "sending" for
    // the rest of the session.
    let resolveSend: ((value: Response) => void) | undefined;
    globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/reactions')) return jsonResponse(200, {});
      if (url.includes('/messages') && init?.method === 'POST') {
        return new Promise<Response>(resolve => {
          resolveSend = resolve;
        });
      }
      if (url.includes('/messages')) return jsonResponse(200, {messages: []});
      throw new Error(`unrouted: ${url}`);
    }) as unknown as typeof fetch;

    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    // Held rather than awaited: this send does not resolve until the end of the
    // test, so awaiting it here would deadlock the assertions it exists for.
    let inFlight: Promise<void> | undefined;
    act(() => {
      inFlight = result.current.send('먼저 도착');
    });
    await waitFor(() => expect(result.current.pending).toHaveLength(1));

    // The relay delivers my own message before my POST resolved.
    act(() => {
      subscription().__emit('publication', {
        data: frame(7, {author_member_id: SELF_ID, body: '먼저 도착'}),
      });
    });

    await waitFor(() => expect(result.current.pending).toEqual([]));
    expect(
      result.current.state.messages.filter(m => m.body === '먼저 도착'),
    ).toHaveLength(1);

    // Let the abandoned request finish so it does not outlive the test. The
    // late response merges by seq onto the row that is already there, which is
    // the other half of "중복 0".
    await act(async () => {
      resolveSend?.(
        jsonResponse(200, message(7, {authorMemberId: SELF_ID, body: '먼저 도착'})),
      );
      await inFlight;
    });
    expect(
      result.current.state.messages.filter(m => m.body === '먼저 도착'),
    ).toHaveLength(1);
  });
});

describe('#1166 — 페이지 읽기가 run 의 종결을 들고 온다', () => {
  const RUN = '019F9AB9-6DA4-7BE7-9BC9-4A3872D921FF';

  /** 닫는 PATCH 가 못 닿은 반쪽 답 — 열린 채로 남은 스트림. */
  function halfAnswer(runEnded?: boolean): Message {
    return message(4, {
      body: '그 파일을 열어 보면 첫 줄에',
      props: {[STREAM_PROPS_KEY]: {rev: 9, streaming: true}, run_id: RUN},
      ...(runEnded === undefined ? {} : {runEnded}),
    });
  }

  /**
   * **리로드 폐곡선, 훅을 통째로 지나서.**
   *
   * 이 세션은 그 run 의 터미널 프레임을 본 적이 없다 — 새로 뜬 앱이 하는 일은
   * REST 한 판을 긷는 것뿐이다. `applyBatch` 의 씨딩을 지우면 아래 꼬리가
   * `null` 로 돌아가고, 반쪽 답이 완결된 답의 옷을 입는다(ADR-0155 C안).
   */
  it('첫 페이지가 종결을 심어 꼬리가 선다', async () => {
    installFetch({
      messages: () => jsonResponse(200, {messages: [halfAnswer(true)]}),
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);

    await waitFor(() => expect(result.current.status).toBe('ready'));
    const row = result.current.state.messages[0];
    expect(endedRunIds().has(RUN.toLowerCase())).toBe(true);
    expect(streamStopMarkKey(row, isStreamRunEnded(row, endedRunIds()))).toBe(
      STREAM_CUT_OFF_MARK_KEY,
    );
  });

  it('서버가 말하지 않으면 그 답은 도착 중인 채로 남는다', async () => {
    installFetch({
      messages: () => jsonResponse(200, {messages: [halfAnswer()]}),
    });
    const {rail} = makeRail();
    const {result} = renderTimeline(rail);

    await waitFor(() => expect(result.current.status).toBe('ready'));
    const row = result.current.state.messages[0];
    expect(endedRunIds().size).toBe(0);
    expect(
      streamStopMarkKey(row, isStreamRunEnded(row, endedRunIds())),
    ).toBeNull();
  });
});

// =============================================================================
// #2633 — 첫 구독이 머리 페이지보다 먼저 와도 방의 역사 전체를 긷지 않는다.
//
// 복구되지 않은 첫 `subscribed` 는 REST `?after` 로 꼬리를 메운다 — 머리 읽기가
// 끝난 뒤와 구독이 선 뒤 사이의 틈을 막으려는 것이다. 그런데 레일의 답(웹소켓 한
// 왕복)이 머리 읽기(HTTP·DB 한 왕복)보다 먼저 오면 그 순간 기준 seq 가 없다
// (`newestSeqRef` = null). 역채움은 `after=0` 에서 시작하고, 가득 찬 페이지가 오는
// 동안 계속 읽는다 — 방을 열 때마다 방의 처음부터 끝까지(#2584 R3 관찰 1, 리뷰어
// 탐침 `[edge4-o1]`, 워커의 Release 요청 로그 `limit=50` → `limit=50&after=0`).
//
// 가짜 서버는 방 하나를 통째로 든다: 머리 읽기는 가장 새 50행을 내림차순으로,
// `?after=N` 은 seq > N 을 오름차순으로 `limit` 만큼 답한다(서버
// `list_channel_page` 의 After 분기와 같은 모양).
// =============================================================================

/** 1..rows 의 방. 머리·`?after` 두 읽기에 서버처럼 답한다. */
function longRoom(rows: number, later: number[] = []) {
  const seqs = [...Array.from({length: rows}, (_, i) => i + 1), ...later];
  return (url: string): Response => {
    const limit = Number(/[?&]limit=(\d+)/.exec(url)?.[1] ?? 50);
    const after = /[?&]after=(\d+)/.exec(url);
    if (after !== null) {
      const since = Number(after[1]);
      return jsonResponse(200, {
        messages: seqs.filter(seq => seq > since).slice(0, limit).map(seq => message(seq)),
      });
    }
    const head = seqs.slice(-limit).reverse();
    return jsonResponse(200, {
      messages: head.map(seq => message(seq)),
      ...(seqs.length > limit ? {nextBefore: head[head.length - 1]} : {}),
    });
  };
}

/** 이 방의 메시지 읽기들(GET)의 질의 문자열, 나간 순서대로. */
function messageReads(log: FetchLog): string[] {
  return log.urls
    .filter(url => url.includes('/messages'))
    .map(url => url.split('?')[1] ?? '');
}

/** 머리 읽기(`after`·`before` 없는 첫 요청)만 붙들어 두는 서버. */
function holdingHead(answer: (url: string) => Response) {
  let release: (() => void) | null = null;
  const route = (url: string): Response | Promise<Response> => {
    if (/[?&](after|before)=/.test(url) || release !== null) return answer(url);
    return new Promise<Response>(resolve => {
      release = () => resolve(answer(url));
    });
  };
  return {route, release: () => release?.()};
}

describe('#2633 — 첫 구독이 머리 페이지보다 먼저 와도 방 역사 전체를 긷지 않는다', () => {
  it.each([60, 3000])(
    '%i행 방 — after=0 역채움이 없고, 방 진입 읽기 수는 방 길이와 무관하게 2회다',
    async rows => {
      const head = holdingHead(longRoom(rows));
      const log = installFetch({messages: head.route});
      const {rail, subscription} = makeRail();
      const {result} = renderTimeline(rail);

      // 레일이 먼저 답한다 — 머리 읽기는 아직 오는 중이다.
      await act(async () => {
        subscription().__subscribed({recovered: false});
      });
      await act(async () => {
        head.release();
      });
      await waitFor(() => expect(result.current.status).toBe('ready'));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
      });

      const reads = messageReads(log);
      // 방 진입의 메시지 읽기 수 — 수리 전에는 방 길이에 비례했다.
      expect(reads.length).toBe(2); // 머리 한 번 + 머리 뒤 꼬리 한 번
      expect(reads.filter(query => /[?&]after=0\b/.test(query))).toEqual([]);
      expect(reads[1]).toBe(`limit=50&after=${rows}`);
      expect(result.current.state.messages.length).toBe(50);
    },
  );

  it('미뤄 둔 역채움은 머리 페이지의 끝에서 시작한다 — 그 사이 레일로 온 행 뒤가 아니라', async () => {
    // 머리 읽기가 서버에서 먼저 돌았다(3000까지). 그 뒤 3001..3004 가 커밋됐고,
    // 레일은 구독 뒤의 3005 만 가져왔다. 틈(3001..3004)은 REST 만 메울 수 있다.
    // 머리의 답은 서버가 3000까지만 알던 때의 스냅샷이다.
    const head = holdingHead(longRoom(3000));
    let answeredHead = false;
    const log = installFetch({
      messages: url => {
        if (!/[?&](after|before)=/.test(url) && !answeredHead) {
          answeredHead = true;
          return head.route(url);
        }
        return longRoom(3000, [3001, 3002, 3003, 3004, 3005])(url);
      },
    });
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);

    await act(async () => {
      subscription().__subscribed({recovered: false});
      subscription().__emit('publication', {data: frame(3005)});
    });
    await act(async () => {
      head.release();
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await waitFor(() =>
      expect(result.current.state.messages.some(m => m.seq === 3002)).toBe(true),
    );

    const reads = messageReads(log);
    expect(reads.filter(query => /[?&]after=0\b/.test(query))).toEqual([]);
    expect(reads).toContain('limit=50&after=3000');
    const seqs = result.current.state.messages.map(m => m.seq);
    expect(seqs.slice(-6)).toEqual([3000, 3001, 3002, 3003, 3004, 3005]);
  });

  it('머리 읽기가 실패하면 미뤄 둔 역채움도 하지 않는다 — 오류 상태에서 방 역사를 긷지 않는다', async () => {
    let failHead: (() => void) | null = null;
    const log = installFetch({
      messages: url => {
        if (!/[?&](after|before)=/.test(url)) {
          return new Promise<Response>(resolve => {
            failHead = () => resolve(jsonResponse(500, {error: {message: 'boom'}}));
          });
        }
        return longRoom(3000)(url);
      },
    });
    const {rail, subscription} = makeRail();
    const {result} = renderTimeline(rail);

    await act(async () => {
      subscription().__subscribed({recovered: false});
    });
    await act(async () => {
      failHead?.();
    });
    await waitFor(() => expect(result.current.status).toBe('error'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(messageReads(log).filter(query => /[?&]after=/.test(query))).toEqual(
      [],
    );
  });
});

// 보내기 줄은 세션에 하나라(#6805) 시험 사이에 거둔다: 앞 시험이 남긴 글이 다음 시험의 요청 수에 섞이지 않게.
afterEach(() => stopSendLine());
