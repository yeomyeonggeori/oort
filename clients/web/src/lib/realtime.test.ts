import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxEvent } from "@momo/core/features/inbox/serverInbox";
import type { ScheduledMessageFrame } from "@momo/core/features/scheduled/events";
import type {
  AgentProgressEvent,
  MessageNewEvent,
  RealtimeStatus,
  SubscribedRecoveryContext,
  UnfurlEvent,
} from "@momo/core/lib/realtimeEvents";

type PublicationHandler = (ctx: { data?: unknown }) => void;
type SubscribedHandler = (ctx?: SubscribedRecoveryContext) => void;

interface FakeSubscriptionRecord {
  name: string;
  options: Record<string, unknown>;
  state: string;
  unsubscribedTimes: number;
  handlers: {
    subscribed: SubscribedHandler[];
    publication: PublicationHandler[];
  };
}

const mocks = vi.hoisted(() => ({
  options: null as Record<string, unknown> | null,
  getToken: null as null | (() => Promise<string>),
  handlers: new Map<string, () => void>(),
  subscriptions: [] as FakeSubscriptionRecord[],
  /** 마지막으로 만들어진 가짜 구독. 테스트가 여기에 프레임을 흘린다. */
  sub: null as FakeSubscriptionRecord | null,
  channels: [] as string[],
  subscribedChannels: [] as string[],
  newSubscriptions: 0,
  byChannel: new Map<string, PublicationHandler[]>(),
  publication: [] as PublicationHandler[],
  get listeners(): PublicationHandler[] {
    return this.publication;
  },
  subscribed: [] as SubscribedHandler[],
}));

vi.mock("centrifuge", () => {
  class FakeCentrifuge {
    constructor(_url: string, options: Record<string, unknown> = {}) {
      mocks.options = options;
      mocks.getToken =
        typeof options.getToken === "function"
          ? (options.getToken as () => Promise<string>)
          : null;
    }
    on(name: string, handler: () => void): void {
      mocks.handlers.set(name, handler);
    }
    connect(): void {}
    disconnect(): void {}
    getSubscription(): null {
      return null;
    }
    newSubscription(name: string, options: Record<string, unknown> = {}) {
      mocks.channels.push(name);
      mocks.newSubscriptions += 1;
      const channelPubs = mocks.byChannel.get(name) ?? [];
      mocks.byChannel.set(name, channelPubs);
      const record: FakeSubscriptionRecord = {
        name,
        options,
        state: "unsubscribed",
        unsubscribedTimes: 0,
        handlers: { subscribed: [], publication: [] },
      };
      mocks.subscriptions.push(record);
      mocks.sub = record;
      const removeFrom = <T,>(list: T[], item: T) => {
        const index = list.indexOf(item);
        if (index >= 0) list.splice(index, 1);
      };
      return {
        get state() {
          return record.state;
        },
        on(event: string, fn: unknown) {
          if (event === "subscribed") {
            record.handlers.subscribed.push(fn as SubscribedHandler);
            mocks.subscribed.push(fn as SubscribedHandler);
          } else if (event === "publication") {
            record.handlers.publication.push(fn as PublicationHandler);
            mocks.publication.push(fn as PublicationHandler);
            channelPubs.push(fn as PublicationHandler);
          }
        },
        off(event: string, fn: unknown) {
          if (event === "subscribed") {
            removeFrom(record.handlers.subscribed, fn as SubscribedHandler);
            removeFrom(mocks.subscribed, fn as SubscribedHandler);
          } else if (event === "publication") {
            removeFrom(record.handlers.publication, fn as PublicationHandler);
            removeFrom(mocks.publication, fn as PublicationHandler);
            removeFrom(channelPubs, fn as PublicationHandler);
          }
        },
        subscribe() {
          record.state = "subscribed";
          mocks.subscribedChannels.push(name);
        },
        unsubscribe() {
          record.state = "unsubscribed";
          record.unsubscribedTimes += 1;
        },
      };
    }
    removeSubscription(): void {}
  }
  return { Centrifuge: FakeCentrifuge };
});

const MEMBER = "00000000-0000-7000-8000-000000000101";

async function openRealtime(
  url: string,
  onStatus: (status: RealtimeStatus) => void = () => {},
  selfMemberId?: string
) {
  const { createRealtime } = await import("./realtime");
  return createRealtime(url, onStatus, selfMemberId);
}

beforeEach(() => {
  mocks.options = null;
  mocks.getToken = null;
  mocks.handlers.clear();
  mocks.subscriptions = [];
  mocks.sub = null;
  mocks.channels = [];
  mocks.subscribedChannels = [];
  mocks.newSubscriptions = 0;
  mocks.byChannel = new Map();
  mocks.publication = [];
  mocks.subscribed = [];
  vi.resetModules();
});

// ADR-0227 D6 · 마3-17 (#6176): 실시간 연결은 그것을 만든 계정의 것이다. 다시 붙을 때 받는 토큰은 그 계정의 것만,
// 계정이 바뀐 뒤 앞 연결로 온 발행은 어떤 손에도 닿지 않는다(캐시에 0건).
describe("a realtime connection belongs to the account that made it", () => {
  const ORIGIN = "https://a.test";
  const WS = "00000000-0000-0000-0000-0000000000a1";
  const memberOf = (id: string) => ({ id, workspaceId: WS, kind: "human" as const, displayName: "김도현", handle: "dohyeon" });
  const newMessage = {
    type: "message.new",
    v: 1,
    ts: 1_700_000_000_000,
    seq: 3,
    payload: {
      message_id: "m-3",
      channel_id: "c-1",
      workspace_id: WS,
      author_member_id: "m-a",
      body: "안녕하세요",
      seq: 3,
      created_at: "2026-12-01T00:00:00Z",
    },
  };

  let member = memberOf("m-a");
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ token: "rt-token" }), { status: 200 }));

  beforeEach(async () => {
    member = memberOf("m-a");
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockClear();
    const { installCoreHost } = await import("@momo/core/runtime/host");
    installCoreHost({
      apiBase: () => ORIGIN,
      absoluteApiBase: () => ORIGIN,
      buildMode: () => "test",
      session: {
        getAccessToken: () => `at-${member.id}`,
        getRefreshToken: () => `rt-${member.id}`,
        getPersistedSession: () => ({ refreshToken: "rt", realtimeWebSocketUrl: "wss://a.test/ws", member }),
        applyLogin: () => {},
        applyRotation: () => {},
        markAuthExpired: () => {},
        clearSession: () => {},
        accountOrigin: () => ORIGIN,
      },
    });
  });

  afterEach(async () => {
    const { resetCoreHost } = await import("@momo/core/runtime/host");
    resetCoreHost();
    vi.unstubAllGlobals();
  });

  async function connectedAsA() {
    const handle = await openRealtime("wss://a.test/ws");
    const { nextSessionEpoch } = await import("@momo/core/lib/sessionStamp");
    const seen: unknown[] = [];
    handle.subscribeChannel(WS, "c-1", { onSubscribed: () => {}, onMessage: (event) => seen.push(event) });
    const switchAccount = () => {
      nextSessionEpoch();
      member = memberOf("m-b");
    };
    return { seen, switchAccount };
  }

  it("delivers while its account is current, and nothing once the app switched away", async () => {
    const { seen, switchAccount } = await connectedAsA();
    for (const emit of mocks.listeners) emit({ data: newMessage });
    expect(seen).toHaveLength(1);
    switchAccount();
    for (const emit of mocks.listeners) emit({ data: { ...newMessage, seq: 4 } });
    expect(seen).toHaveLength(1);
  });

  it("its token callback answers its own account's token, and refuses after a switch without a request", async () => {
    const { switchAccount } = await connectedAsA();
    await expect(mocks.getToken?.()).resolves.toBe("rt-token");
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer at-m-a");
    fetchMock.mockClear();
    switchAccount();
    await expect(mocks.getToken?.()).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// =============================================================================
// `subscribeAgent`의 replay 게이트에 뚫린 **하나의 구멍**을 잠근다 (goal WEB-WP1).
//
// agent 네임스페이스는 서버에서 force_recovery다(infra/centrifugo.json). 그래서
// 재구독은 끊긴 동안의 프레임을 통째로 되재생하고, 그걸 그대로 접으면 이미 끝난
// 턴이 시계를 달고 화면에 되살아난다 — 그래서 배치를 버린다. 그런데 **그 배치가
// 곧, 끊긴 사이에 끝난 턴의 종료 프레임이 다시 제안되는 유일한 자리**이기도
// 하다. 노트북 뚜껑을 1분 닫았다 열면 그 사이 끝난 run의 종료를 우리는 영영 못
// 보고, 사이드바 배지와 컴포저 줄은 90초 TTL이 쓸어 갈 때까지 「작업 중」을
// 주장한다. 작업 패널은 그것을 더 나쁘게 만든다: 사람이 **읽고 있는** 표면에
// 살아 있는 상태 칩이 남는다.
//
// RN이 같은 구멍을 같은 core 술어로 이미 뚫었다(clients/mobile channelRail.ts,
// issue 994 2R H1). 두 클라가 "이 턴이 끝났는가"에 다르게 답하지 않도록 웹도 그것을
// 쓴다. 안전한 이유는 `isTerminalProgressFrame`의 주석에 있다: 종료 프레임을
// 접는 경로는 run 표에서 **지우기만** 하므로 턴을 만들 수도, 새로고칠 수도,
// 시계를 움직일 수도 없다.
// =============================================================================
describe("subscribeAgent replay gate", () => {
  const WORKSPACE = "00000000-0000-7000-8000-000000000001";
  const CHANNEL = "00000000-0000-7000-8000-000000000201";
  const AGENT = "AAAAAAAA-AAAA-7AAA-8AAA-AAAAAAAAA613";
  const RUN = "9F1C8B2A-0000-7000-8000-00000000RUN1";

  function status(
    phase: string,
    runStatus: string
  ): AgentProgressEvent {
    return {
      type: "agent.status",
      v: 1,
      ts: Date.now(),
      payload: {
        run_id: RUN,
        agent_member_id: AGENT,
        channel_id: CHANNEL,
        phase,
        run_status: runStatus,
      },
    } as AgentProgressEvent;
  }

  function partial(text: string): AgentProgressEvent {
    return {
      type: "agent.partial",
      v: 1,
      ts: Date.now(),
      payload: { run_id: RUN, channel_id: CHANNEL, text_delta: text },
    };
  }

  /**
   * 실물 그대로의 재생 순서. centrifuge-js는 회복된 publication을
   * `subscribed` 직후 **동기적으로** 흘리고(`_handleSubscribeResult`), 게이트는
   * 다음 마이크로태스크에서 내려간다. 그래서 배치는 await 없이 이어 붙인다.
   */
  function replayBatch(frames: readonly AgentProgressEvent[]): void {
    const sub = mocks.sub;
    if (!sub) throw new Error("no subscription was created");
    for (const fn of sub.handlers.subscribed) fn({ recovered: true });
    for (const frame of frames) {
      for (const fn of sub.handlers.publication) fn({ data: frame });
    }
  }

  function liveFrame(frame: AgentProgressEvent): void {
    const sub = mocks.sub;
    if (!sub) throw new Error("no subscription was created");
    for (const fn of sub.handlers.publication) fn({ data: frame });
  }

  async function subscribe(): Promise<{
    seen: AgentProgressEvent[];
    stop: () => void;
  }> {
    const handle = await openRealtime("ws://replay.invalid/connection/websocket");
    const seen: AgentProgressEvent[] = [];
    const stop = handle.subscribeAgent(WORKSPACE, CHANNEL, AGENT, {
      onEvent: (event) => seen.push(event),
    });
    return { seen, stop };
  }

  it("회복 배치의 진행 프레임은 버린다 (끝난 턴을 되살리지 않는다)", async () => {
    const { seen, stop } = await subscribe();
    replayBatch([
      status("thinking", "running"),
      partial("끊긴 사이에 흘러간 부분 응답"),
      status("streaming", "running"),
    ]);
    expect(seen).toHaveLength(0);
    stop();
  });

  it("회복 배치의 종료 프레임은 통과시킨다 (그 자리가 유일한 기회다)", async () => {
    const { seen, stop } = await subscribe();
    replayBatch([
      status("thinking", "running"),
      partial("중간 조각"),
      status("done", "succeeded"),
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0].type).toBe("agent.status");
    expect((seen[0] as { payload: { run_status: string } }).payload.run_status).toBe(
      "succeeded"
    );
    stop();
  });

  it("phase가 error로 끝난 프레임도 종료 프레임이다", async () => {
    const { seen, stop } = await subscribe();
    replayBatch([status("error", "running")]);
    expect(seen).toHaveLength(1);
    stop();
  });

  it("`agent.partial`은 종료 프레임이 될 수 없다", async () => {
    const { seen, stop } = await subscribe();
    // 종료를 말할 수 있는 필드(`run_status`)가 이 프레임에는 없다. 재생된
    // partial에는 참으로 남은 말이 하나도 없으므로 예외에 끼지 않는다.
    replayBatch([partial("긴 답의 마지막 조각")]);
    expect(seen).toHaveLength(0);
    stop();
  });

  it("게이트가 내려간 뒤의 라이브 프레임은 전부 통과한다", async () => {
    const { seen, stop } = await subscribe();
    replayBatch([status("thinking", "running")]);
    expect(seen).toHaveLength(0);
    // 게이트는 다음 마이크로태스크에서 내려간다.
    await Promise.resolve();
    liveFrame(status("streaming", "running"));
    liveFrame(partial("라이브 조각"));
    expect(seen).toHaveLength(2);
    stop();
  });

  it("회복이 아닌 구독은 아무것도 막지 않는다", async () => {
    const { seen, stop } = await subscribe();
    const sub = mocks.sub;
    if (!sub) throw new Error("no subscription");
    for (const fn of sub.handlers.subscribed) fn({ recovered: false });
    liveFrame(status("thinking", "running"));
    expect(seen).toHaveLength(1);
    stop();
  });

  it("agent 프레임이 아닌 것은 어느 쪽으로도 새지 않는다", async () => {
    const { seen, stop } = await subscribe();
    const sub = mocks.sub;
    if (!sub) throw new Error("no subscription");
    for (const fn of sub.handlers.subscribed) fn({ recovered: false });
    for (const fn of sub.handlers.publication) {
      fn({ data: { type: "message.new", v: 1, ts: Date.now(), payload: {} } });
      fn({ data: { type: "agent.status", v: 1, ts: Date.now() } }); // payload 없음
      fn({ data: undefined });
    }
    expect(seen).toHaveLength(0);
    stop();
  });
});

// Forwarding fact for subscribeChannel: the port must hand the handler
// both recovered and hasRecoveredPublications. Transport (what Centrifugo
// actually puts on `ch:` after truncated history) belongs to live transport verification.
describe("subscribeChannel recovery context forwarding", () => {
  async function subscribe(): Promise<{
    seen: SubscribedRecoveryContext[];
    stop: () => void;
  }> {
    const handle = await openRealtime(
      "ws://recovery.invalid/connection/websocket"
    );
    const seen: SubscribedRecoveryContext[] = [];
    const stop = handle.subscribeChannel("w-1", "c-1", {
      onSubscribed: (ctx) => seen.push({ ...ctx }),
      onMessage: () => {},
    });
    return { seen, stop };
  }

  it("부분 복구 컨텍스트를 좁히지 않고 넘긴다", async () => {
    const { seen, stop } = await subscribe();
    const ctx: SubscribedRecoveryContext = {
      recovered: false,
      hasRecoveredPublications: true,
    };
    for (const fn of mocks.subscribed) fn(ctx);
    expect(seen).toEqual([
      { recovered: false, hasRecoveredPublications: true },
    ]);
    stop();
  });

  it("recovered true 도 그대로 넘긴다", async () => {
    const { seen, stop } = await subscribe();
    for (const fn of mocks.subscribed) {
      fn({ recovered: true, hasRecoveredPublications: true });
    }
    expect(seen).toEqual([
      { recovered: true, hasRecoveredPublications: true },
    ]);
    stop();
  });

  it("이미 살아 있는 방 구독에 붙으면 onAttachedLive 를 부른다 — 처음 붙인 손에는 부르지 않는다 (#5885)", async () => {
    const handle = await openRealtime("ws://recovery.invalid/connection/websocket");
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = handle.subscribeChannel("w-1", "c-1", { onSubscribed: () => {}, onMessage: () => {}, onAttachedLive: first });
    const stopSecond = handle.subscribeChannel("w-1", "c-1", { onSubscribed: () => {}, onMessage: () => {}, onAttachedLive: second });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    stopSecond();
    stopFirst();
  });

  it("필드가 없는 컨텍스트를 recovered:false 로 다시 만들지 않는다", async () => {
    const { seen, stop } = await subscribe();
    for (const fn of mocks.subscribed) fn({});
    expect(seen).toEqual([{}]);
    expect(seen[0]).not.toHaveProperty("recovered");
    expect(seen[0]).not.toHaveProperty("hasRecoveredPublications");
    stop();
  });
});

// #786 / #5201: 소켓의 `connecting`은 읽는 사람에게 두 가지를 뜻하고 centrifuge-js에게는 하나다.
// 첫 `connected` 전의 `connecting`은 여는 중의 핸드셰이크이고 「연결 중」이 맞다. 한 번 붙은 뒤의
// `connecting`은 모든 끊김마다 들어가는 재연결 고리라, 사용자에게는 「연결이 아님」이다. `createRealtime`이
// 그 둘을 가른다(MOMO-613, `everConnected`). 연결 상태 모델(`@momo/core/features/connection/model`)은
// 이 매핑을 전제로 `connecting`과 `disconnected`를 같은 틈으로 읽는다. 이 시험이 그 매핑을 고정한다.
//
// 가짜 centrifuge는 `on(이름, 처리기)`로 처리기를 기억해, 시험이 `connecting`·`connected`·`disconnected`를
// 손으로 쏠 수 있게 한다(다른 realtime 시험의 가짜는 처리기를 버린다).
describe("createRealtime 상태 매핑 (#786)", () => {
  type Raw = "connecting" | "connected" | "disconnected";

  async function rail(): Promise<{ reported: RealtimeStatus[]; emit: (raw: Raw) => void }> {
    const reported: RealtimeStatus[] = [];
    await openRealtime("ws://status.invalid/connection/websocket", (status) => reported.push(status));
    return {
      reported,
      emit(raw) {
        const handler = mocks.handlers.get(raw);
        if (handler === undefined) throw new Error(`createRealtime registered no "${raw}" handler`);
        handler();
      },
    };
  }

  it("첫 연결 전의 connecting은 connecting으로 남는다(여는 중의 핸드셰이크)", async () => {
    const { reported, emit } = await rail();
    emit("connecting");
    emit("connecting");
    emit("connecting");
    expect(reported).toEqual(["connecting", "connecting", "connecting"]);
  });

  it("한 번 붙은 뒤의 connecting은 disconnected로 보고하고, 다시 붙으면 connected다", async () => {
    const { reported, emit } = await rail();
    emit("connecting");
    emit("connected");
    emit("connecting");
    emit("connected");
    expect(reported).toEqual(["connecting", "connected", "disconnected", "connected"]);
  });

  it("centrifuge가 알리는 disconnected는 첫 연결 전이든 뒤든 disconnected 그대로다", async () => {
    const before = await rail();
    before.emit("disconnected");
    expect(before.reported).toEqual(["disconnected"]);

    mocks.handlers.clear();
    const after = await rail();
    after.emit("connected");
    after.emit("disconnected");
    expect(after.reported).toEqual(["connected", "disconnected"]);
  });
});

// #5660 · 서버 #5667(ADR-0124 증보 4): `followed_unread.updated`는 내 개인 채널로 온다. 실제 `createRealtime`의 배선을 잠근다 — 같은 채널
// 구독을 인박스 신호와 함께 쓰고(소켓·구독이 늘지 않는다), 이 신호만 듣고, 인박스 손잡이에는 넘기지 않는다.
describe("the personal channel carries followed-thread reply signals (#5667, #5660)", () => {
  const FOLLOWED_FRAME = {
    type: "followed_unread.updated",
    v: 1,
    ts: 1_799_999_000_000,
    payload: {
      workspace_id: "00000000-0000-7000-8000-000000000001",
      member_id: MEMBER.toUpperCase(),
      channel_id: "00000000-0000-7000-8000-000000000201",
      root_id: "00000000-0000-7000-8000-0000000003E1",
    },
  };

  it("shares the inbox subscription, hears only its own frame, and resyncs on (re)subscribe", async () => {
    const handle = await openRealtime("ws://followed.invalid/connection/websocket");
    let signals = 0;
    let resyncs = 0;
    const inbox: InboxEvent[] = [];
    const stopFollowed = handle.subscribeFollowedUnread?.(MEMBER, {
      onSignal: () => (signals += 1),
      onResync: () => (resyncs += 1),
    });
    const stopInbox = handle.subscribeInbox?.(MEMBER, { onEvent: (event) => inbox.push(event), onResync: () => {} });

    expect(mocks.channels).toEqual([`user:read-state#${MEMBER.toUpperCase()}`]);
    expect(mocks.newSubscriptions).toBe(1);
    for (const emit of mocks.publication) {
      emit({ data: FOLLOWED_FRAME });
      emit({ data: { type: "inbox_item.created", v: 1, payload: { item_id: "X1" } } });
      emit({ data: { type: "scheduled_message.updated", v: 1, payload: {} } });
      emit({ data: "not a frame" });
    }
    expect(signals).toBe(1);
    // 인박스 손잡이는 이 신호를 받지 않는다(인박스 목록을 다시 읽을 까닭이 없다).
    expect(inbox).toEqual([{ type: "inbox_item.created", itemId: "X1" }]);

    for (const subscribed of mocks.subscribed) subscribed();
    expect(resyncs).toBe(1);

    stopFollowed?.();
    for (const emit of mocks.publication) emit({ data: FOLLOWED_FRAME });
    expect(signals).toBe(1);
    stopInbox?.();
  });
});

// #8126: `dm.members.changed`는 내 개인 채널로 온다. 같은 채널 구독을 인박스 · 답글 신호와 나눠 쓰고(구독이 늘지 않는다),
// 이 신호만 골라 듣는다. 되돌리면 빨개지는 줄: `realtime.ts`의 `subscribeDmMembers`에서 `attach(readStateRailChannelName(memberId), ...)`
// 또는 `dmMembersChangedChannelId` 분기를 빼면 실패한다.
describe("the personal channel carries DM member change signals (#8126)", () => {
  const CHANNEL_ID = "00000000-0000-7000-8000-000000000201";
  const DM_MEMBERS_FRAME = {
    type: "dm.members.changed",
    payload: {
      channel_id: CHANNEL_ID,
    },
  };

  it("shares the personal subscription, hears only dm.members.changed, and resyncs on (re)subscribe", async () => {
    const handle = await openRealtime("ws://dm-members.invalid/connection/websocket");
    const received: string[] = [];
    let resyncs = 0;
    const inbox: InboxEvent[] = [];
    const stopDmMembers = handle.subscribeDmMembers?.(MEMBER, {
      onSignal: (channelId) => received.push(channelId),
      onResync: () => (resyncs += 1),
    });
    const stopInbox = handle.subscribeInbox?.(MEMBER, {
      onEvent: (event) => inbox.push(event),
      onResync: () => {},
    });
    const stopFollowed = handle.subscribeFollowedUnread?.(MEMBER, {
      onSignal: () => {},
      onResync: () => {},
    });

    expect(mocks.channels).toEqual([`user:read-state#${MEMBER.toUpperCase()}`]);
    expect(mocks.newSubscriptions).toBe(1);
    for (const emit of mocks.publication) {
      emit({ data: DM_MEMBERS_FRAME });
      emit({ data: { type: "inbox_item.created", v: 1, payload: { item_id: "X1" } } });
      emit({ data: { type: "followed_unread.updated", v: 1, payload: { channel_id: CHANNEL_ID } } });
      emit({ data: { type: "dm.members.changed" } });
      emit({ data: "dm.members.changed" });
      emit({ data: null });
    }
    expect(received).toEqual([CHANNEL_ID]);
    expect(inbox).toEqual([{ type: "inbox_item.created", itemId: "X1" }]);

    for (const subscribed of mocks.subscribed) subscribed();
    expect(resyncs).toBe(1);

    stopDmMembers?.();
    for (const emit of mocks.publication) emit({ data: DM_MEMBERS_FRAME });
    expect(received).toEqual([CHANNEL_ID]);
    stopFollowed?.();
    stopInbox?.();
  });
});

// #5660: 돌아온 순간 소켓을 다시 열지 정하는 사실 하나 — 「소켓이 서버에게서 마지막으로 무언가 들은 시각」. centrifuge-js 는 서버 핑을
// 밖으로 알리지 않아서, `createRealtime`이 centrifuge 에 넘기는 웹소켓이 받은 것마다 시각을 적는다. 이 시험은 그 웹소켓이 실제로
// centrifuge 에 넘어가고(`websocket` 옵션), 받은 것이 있을 때만 시각이 움직이는지 고정한다.
describe("createRealtime 의 「마지막으로 들은 시각」 (#5660)", () => {
  /** 브라우저 웹소켓 흉내: 네트워크 없이 `message` 사건만 쏠 수 있다. */
  class FakeSocket extends EventTarget {
    static last: FakeSocket | null = null;
    constructor(
      readonly url: string | URL,
      readonly protocols?: string | string[]
    ) {
      super();
      FakeSocket.last = this;
    }
  }

  beforeEach(() => {
    FakeSocket.last = null;
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-11T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("받은 것이 없으면 null 이고, 소켓이 무언가 받을 때마다 그 시각이 된다", async () => {
    const handle = await openRealtime("ws://heard.invalid/connection/websocket", () => undefined);
    expect(handle.lastHeardAt?.()).toBeNull();

    const Socket = mocks.options?.websocket as (new (url: string) => EventTarget) | undefined;
    expect(typeof Socket).toBe("function");
    const socket = new Socket!("ws://heard.invalid/connection/websocket");
    expect(socket).toBeInstanceOf(FakeSocket); // 브라우저 웹소켓을 감싼 것이지 새로 만든 전송이 아니다

    expect(handle.lastHeardAt?.()).toBeNull(); // 열기만 해서는 들은 것이 아니다
    vi.setSystemTime(new Date("2026-11-11T12:00:25Z"));
    socket.dispatchEvent(new Event("message")); // 서버 핑
    expect(handle.lastHeardAt?.()).toBe(Date.parse("2026-11-11T12:00:25Z"));

    vi.setSystemTime(new Date("2026-11-11T12:00:50Z"));
    socket.dispatchEvent(new Event("open"));
    expect(handle.lastHeardAt?.()).toBe(Date.parse("2026-11-11T12:00:25Z"));
    socket.dispatchEvent(new Event("message"));
    expect(handle.lastHeardAt?.()).toBe(Date.parse("2026-11-11T12:00:50Z"));
  });

  it("웹소켓이 없는 곳에서는 centrifuge 가 스스로 고르게 둔다(옵션을 넘기지 않는다)", async () => {
    vi.stubGlobal("WebSocket", undefined);
    const handle = await openRealtime("ws://heard.invalid/connection/websocket", () => undefined);
    expect(mocks.options).not.toBeNull();
    expect("websocket" in mocks.options!).toBe(false);
    expect(handle.lastHeardAt?.()).toBeNull();
  });

  it("addEventListener 없는 가짜 웹소켓이면 감싸지 않아 연결이 그대로 열리고 추적만 꺼진다 (#5700)", async () => {
    class BareSocket {
      static opened = 0;
      constructor(readonly url: string | URL) {
        BareSocket.opened += 1;
      }
    }
    vi.stubGlobal("WebSocket", BareSocket);
    const handle = await openRealtime("ws://heard.invalid/connection/websocket", () => undefined);
    expect("websocket" in mocks.options!).toBe(false); // centrifuge 가 전역 웹소켓을 그대로 쓴다
    expect(handle.lastHeardAt?.()).toBeNull();
  });
});

// 개인 채널로 옮겨 온 방 프레임 (ADR-0177 증보 2026-11-14 D17, #5825): 1:1 에서 상대가 나간 방의 하한 아래 옛 글에 대한 뒤늦은 이벤트는
// 방 채널이 아니라 볼 수 있는 멤버의 개인 채널로 온다. 방 구독이 그 프레임도 방 채널로 온 것과 같이 처리하는지, 다른 방의 것·개인 채널
// 본래의 신호는 넘기지 않는지, 멤버를 모르는 판(옛 호출)은 개인 채널을 듣지 않는지를 잰다.
describe("개인 채널로 옮겨 온 방 프레임", () => {
  const WS = "00000000-0000-7000-8000-000000000001";
  const ROOM = "00000000-0000-7000-8000-000000000302";
  const OTHER = "00000000-0000-7000-8000-000000000303";
  const ME = MEMBER;
  const PERSONAL = `user:read-state#${ME.toUpperCase()}`;
  const roomName = (ch: string) => `ch:ws${WS.toUpperCase()}.${ch.toUpperCase()}`;

  const edited = (room: string | null) => ({
    type: "message.edited",
    v: 1,
    ts: 1_800_000_000_000,
    seq: 3,
    payload: {
      id: "m-3",
      channel_id: ROOM,
      seq: 3,
      type: "text",
      body: "고친 옛 글",
      author_member_id: ME,
      hlc_ts: 1,
      hlc_count: 0,
    },
    ...(room === null ? {} : { room_channel: room }),
  });

  function emit(channel: string, data: unknown): void {
    for (const handler of [...(mocks.byChannel.get(channel) ?? [])]) handler({ data });
  }

  it("이 방의 것이면 방 채널로 온 것과 같이 처리하고, 다른 방의 것·room_channel 없는 신호는 넘기지 않는다", async () => {
    const handle = await openRealtime("ws://relay.invalid/connection/websocket", () => {}, ME);
    const seen: MessageNewEvent[] = [];
    const stop = handle.subscribeChannel(WS, ROOM, { onSubscribed: () => {}, onMessage: (event) => seen.push(event) });
    expect(mocks.subscribedChannels).toContain(PERSONAL);

    emit(PERSONAL, edited(roomName(ROOM).toLowerCase())); // 대소문자를 가리지 않는다
    emit(PERSONAL, edited(roomName(OTHER)));
    emit(PERSONAL, { type: "inbox_item.created", v: 1, payload: { id: "i-1" } });
    emit(PERSONAL, edited(null));
    expect(seen.map((event) => event.payload.body)).toEqual(["고친 옛 글"]);

    // 방 채널로 온 것도 그대로다.
    emit(roomName(ROOM), edited(null));
    expect(seen).toHaveLength(2);

    stop();
    emit(PERSONAL, edited(roomName(ROOM)));
    expect(seen).toHaveLength(2);
  });

  it("멤버를 모르는 판은 개인 채널을 듣지 않는다(지금까지와 같다)", async () => {
    const handle = await openRealtime("ws://relay.invalid/connection/websocket");
    const seen: MessageNewEvent[] = [];
    handle.subscribeChannel(WS, ROOM, { onSubscribed: () => {}, onMessage: (event) => seen.push(event) });
    expect(mocks.subscribedChannels).not.toContain(PERSONAL);
  });
});

// The workspace roll-call rail (ADR-0160 ②, #4692): a subscription held only to be
// COUNTED. These tests read what the rail asks Centrifugo for (the channel, its
// options, when it is joined and left), which is the whole of its contract: it has
// no handler, so there is nothing else to observe.
describe("the workspace roll-call rail (#4692)", () => {
  const WS = "5a3209bf-023b-45f9-bf76-d28f83b16e0b";
  const OTHER_WS = "00000000-0000-7000-8000-0000000000aa";

  async function handle() {
    return openRealtime("ws://rollcall.invalid/connection/websocket");
  }

  it("joins `online:ws<WORKSPACE>` in the server's upper case, without recovery or positioning", async () => {
    const realtime = await handle();
    realtime.joinOnlineRollCall?.(WS);

    expect(mocks.subscriptions).toHaveLength(1);
    const [rollCall] = mocks.subscriptions;
    expect(rollCall?.name).toBe(`online:ws${WS.toUpperCase()}`);
    expect(rollCall?.state).toBe("subscribed");
    // `history_size: 0` — there is no past to recover, and asking for it would be a flag nobody reads.
    expect(rollCall?.options).toEqual({ recoverable: false, positioned: false });
  });

  it("leaving ends the subscription, and joining again after that subscribes afresh", async () => {
    const realtime = await handle();
    const leave = realtime.joinOnlineRollCall?.(WS);
    leave?.();
    expect(mocks.subscriptions[0]?.state).toBe("unsubscribed");

    realtime.joinOnlineRollCall?.(WS);
    expect(mocks.subscriptions.filter((s) => s.state === "subscribed")).toHaveLength(1);
  });

  it("two joins of one workspace share one subscription and the first leave does not end the other's", async () => {
    const realtime = await handle();
    const leaveFirst = realtime.joinOnlineRollCall?.(WS);
    const leaveSecond = realtime.joinOnlineRollCall?.(WS);
    expect(mocks.subscriptions).toHaveLength(1);

    leaveFirst?.();
    expect(mocks.subscriptions[0]?.state).toBe("subscribed");
    leaveFirst?.(); // a double cleanup must not release someone else's hold
    expect(mocks.subscriptions[0]?.state).toBe("subscribed");

    leaveSecond?.();
    expect(mocks.subscriptions[0]?.state).toBe("unsubscribed");
  });

  it("each workspace has its own roll-call, and none of them is a conversation rail", async () => {
    const realtime = await handle();
    realtime.joinOnlineRollCall?.(WS);
    realtime.joinOnlineRollCall?.(OTHER_WS);
    const names = mocks.subscriptions.map((s) => s.name);
    expect(names).toEqual([
      `online:ws${WS.toUpperCase()}`,
      `online:ws${OTHER_WS.toUpperCase()}`,
    ]);
    for (const name of names) {
      expect(name.split(".")).toHaveLength(1); // no `.<channel>` segment
    }
  });
});

describe("the personal channel carries scheduled-message signals (ADR-0208 D12)", () => {
  function scheduledFrameWire(overrides: Record<string, unknown> = {}) {
    return {
      type: "scheduled_message.updated",
      v: 1,
      ts: 1_799_999_000_000,
      payload: {
        workspace_id: "00000000-0000-7000-8000-000000000001",
        member_id: MEMBER.toUpperCase(),
        scheduled_message_id: "00000000-0000-7000-8000-0000000004A1",
        channel_id: "00000000-0000-7000-8000-000000000201",
        status: "failed",
        failure_reason: "sessions_ended",
        send_at_ms: 1_800_000_000_000,
        rev: 2,
        ...overrides,
      },
    };
  }

  it("delivers a scheduled_message.updated frame, read by the core, on the member's personal channel", async () => {
    const handle = await openRealtime("ws://scheduled.invalid/connection/websocket");
    const seen: ScheduledMessageFrame[] = [];
    const stop = handle.subscribeScheduled?.(MEMBER, {
      onEvent: (frame) => seen.push(frame),
      onResync: () => {},
    });

    expect(mocks.channels).toEqual([`user:read-state#${MEMBER.toUpperCase()}`]);
    for (const emit of mocks.publication) emit({ data: scheduledFrameWire() });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      status: "failed",
      failureReason: "sessions_ended",
      rev: 2,
      scheduledMessageId: "00000000-0000-7000-8000-0000000004A1",
    });
    stop?.();
  });

  it("ignores every other frame of that channel: inbox and read-state signals are not scheduled signals", async () => {
    const handle = await openRealtime("ws://scheduled.invalid/connection/websocket");
    const seen: ScheduledMessageFrame[] = [];
    handle.subscribeScheduled?.(MEMBER, { onEvent: (frame) => seen.push(frame), onResync: () => {} });

    for (const emit of mocks.publication) {
      emit({ data: { type: "inbox_item.created", v: 1, payload: { item_id: "X" } } });
      emit({ data: { type: "read_state.updated", v: 1, payload: {} } });
      emit({ data: scheduledFrameWire({ status: "sending" }) });
      emit({ data: "not a frame" });
    }

    expect(seen).toEqual([]);
  });

  it("shares one subscription with the inbox signals and keeps the two readers apart", async () => {
    const handle = await openRealtime("ws://scheduled.invalid/connection/websocket");
    const scheduled: ScheduledMessageFrame[] = [];
    const inbox: InboxEvent[] = [];
    const stopScheduled = handle.subscribeScheduled?.(MEMBER, {
      onEvent: (frame) => scheduled.push(frame),
      onResync: () => {},
    });
    const stopInbox = handle.subscribeInbox?.(MEMBER, { onEvent: (event) => inbox.push(event), onResync: () => {} });

    // 한 채널 한 구독이다(`attach`가 세어 공유한다).
    expect(mocks.newSubscriptions).toBe(1);
    for (const emit of mocks.publication) {
      emit({ data: scheduledFrameWire() });
      emit({ data: { type: "inbox_item.created", v: 1, payload: { item_id: "X1" } } });
    }
    expect(scheduled.map((frame) => frame.status)).toEqual(["failed"]);
    expect(inbox).toEqual([{ type: "inbox_item.created", itemId: "X1" }]);

    // 하나가 놓아도 다른 하나의 구독은 살아 있다.
    stopScheduled?.();
    for (const emit of mocks.publication) emit({ data: { type: "inbox_item.created", v: 1, payload: { item_id: "X2" } } });
    expect(inbox).toHaveLength(2);
    stopInbox?.();
  });

  it("asks the caller to read again whenever the channel (re)subscribes", async () => {
    const handle = await openRealtime("ws://scheduled.invalid/connection/websocket");
    let resyncs = 0;
    const stop = handle.subscribeScheduled?.(MEMBER, { onEvent: () => {}, onResync: () => (resyncs += 1) });
    for (const fire of mocks.subscribed) fire();
    expect(resyncs).toBe(1);
    stop?.();
    // 놓은 뒤에는 부르지 않는다.
    for (const fire of mocks.subscribed) fire();
    expect(resyncs).toBe(1);
  });
});

describe("personal channel, unread (#8202)", () => {
  it("hands over a frame without a time, on the member's own channel, and stops when released", async () => {
    const handle = await openRealtime("ws://personal.invalid/connection/websocket");
    const seen: unknown[] = [];
    const stop = handle.subscribePersonal?.("m-1", { onFrame: (frame) => seen.push(frame), onResync: () => {} });
    expect(mocks.channels).toEqual(["user:read-state#M-1"]);
    // 서버가 프로젝트 업무의 변화에 보내는 그대로다(ADR-0236 D10): `ts`가 없다.
    const frame = { type: "work_item.changed", v: 1, payload: { project_id: "p", work_item_id: "i", work_item_number: 3 } };
    for (const emit of mocks.publication) emit({ data: frame });
    expect(seen).toEqual([frame]);
    stop?.();
    for (const emit of mocks.publication) emit({ data: frame });
    expect(seen).toHaveLength(1);
  });
});

describe("channel unfurl rail", () => {
  it("delivers both the live projection and its removal", async () => {
    const handle = await openRealtime("ws://unfurl.invalid/connection/websocket");
    const seen: UnfurlEvent[] = [];
    const stop = handle.subscribeChannel("w-1", "c-1", {
      onSubscribed: () => {},
      onMessage: () => {},
      onUnfurl: (event) => seen.push(event),
    });

    for (const emit of mocks.publication) {
      emit({
        data: {
          type: "message.unfurl",
          v: 1,
          ts: 1_700_000_000_000,
          seq: 9,
          payload: {
            message_id: "m-1",
            channel_id: "c-1",
            unfurls: [
              {
                id: "u-1",
                message_id: "m-1",
                url: "https://example.com",
                status: "ok",
              },
            ],
          },
        },
      });
      emit({
        data: {
          type: "message.unfurl.removed",
          v: 1,
          ts: 1_700_000_000_100,
          seq: 9,
          payload: { message_id: "m-1", channel_id: "c-1" },
        },
      });
    }

    expect(seen.map((event) => event.type)).toEqual([
      "message.unfurl",
      "message.unfurl.removed",
    ]);
    if (seen[0]?.type === "message.unfurl") {
      expect(seen[0].payload.unfurls[0]?.messageId).toBe("m-1");
    }
    stop();
  });
});

// 업무 얇은 프레임(#7271): 작업 세션 레일과 같은 방 구독에서 `work_item.*`만 업무 손으로 가고, ACP 손에는 닿지 않는다.
describe("work item thin frames on the work session rail", () => {
  it("hands work_item frames to onWorkItem only, and nothing else to it", async () => {
    const handle = await openRealtime("ws://work-item.invalid/connection/websocket");
    const workItem: unknown[] = [];
    const acp: unknown[] = [];
    const none = () => undefined;
    const stop = handle.subscribeWorkSession("w-1", "c-1", {
      onLifecycle: none, onToolTransition: none, onObserver: none, onResync: none,
      onAcpEvent: (frame) => acp.push(frame),
      onWorkItem: (frame) => workItem.push(frame),
    });
    const frames = [
      { type: "work_item.event", v: 1, payload: { work_item_number: 7 } },
      { type: "work_item.changed", v: 1, payload: { work_item_number: 8 } },
      { type: "message.new", v: 1, payload: {} },
    ];
    for (const emit of mocks.publication) for (const data of frames) emit({ data });
    expect(workItem.map((f) => (f as { type: string }).type)).toEqual(["work_item.event", "work_item.changed"]);
    expect(acp).toEqual([]);
    stop();
  });
});
