import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ADR-0227 D6 · 마3-17 (#6176): 실시간 연결은 그것을 만든 계정의 것이다. 다시 붙을 때 받는 토큰은 그 계정의 것만,
// 계정이 바뀐 뒤 앞 연결로 온 발행은 어떤 손에도 닿지 않는다(캐시에 0건).

type Listener = (ctx: { data?: unknown }) => void;

const mocks = vi.hoisted(() => ({
  listeners: [] as Listener[],
  getToken: null as null | (() => Promise<string>),
}));

vi.mock("centrifuge", () => {
  class FakeCentrifuge {
    constructor(_url: string, options: { getToken: () => Promise<string> }) {
      mocks.getToken = options.getToken;
    }
    on(): void {}
    connect(): void {}
    disconnect(): void {}
    getSubscription(): null {
      return null;
    }
    newSubscription() {
      const sub = {
        state: "unsubscribed",
        on(name: string, fn: unknown) {
          if (name === "publication") mocks.listeners.push(fn as Listener);
        },
        off(name: string, fn: unknown) {
          if (name !== "publication") return;
          const at = mocks.listeners.indexOf(fn as Listener);
          if (at >= 0) mocks.listeners.splice(at, 1);
        },
        subscribe() {
          sub.state = "subscribed";
        },
        unsubscribe() {
          sub.state = "unsubscribed";
        },
      };
      return sub;
    }
    removeSubscription(): void {}
  }
  return { Centrifuge: FakeCentrifuge };
});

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
  mocks.listeners = [];
  mocks.getToken = null;
  member = memberOf("m-a");
  vi.resetModules();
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

afterEach(() => {
  vi.unstubAllGlobals();
});

async function connectedAsA() {
  const { createRealtime } = await import("./realtime");
  const { nextSessionEpoch } = await import("@momo/core/lib/sessionStamp");
  const handle = createRealtime("wss://a.test/ws", () => {});
  const seen: unknown[] = [];
  handle.subscribeChannel(WS, "c-1", { onSubscribed: () => {}, onMessage: (event) => seen.push(event) });
  const switchAccount = () => {
    nextSessionEpoch();
    member = memberOf("m-b");
  };
  return { seen, switchAccount };
}

describe("a realtime connection belongs to the account that made it", () => {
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
