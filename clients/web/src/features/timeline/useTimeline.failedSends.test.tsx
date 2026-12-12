// @vitest-environment jsdom
// #5221 → #6804: 보내지 못한 글. (1) 스스로 다시 보내기(코어 보내기 줄 #6720): 다시 보내도 되는 실패는 실패 줄 없이 같은 멱등 키로 간격을 두고
// 다시 보내고, 처음 보낸 때부터 5분이 지나거나 서버가 거절했을 때만 실패 줄이 선다. 한 대화에 한 줄(앞 글이 끝나기 전 뒤 글의 요청 0건).
// (2) 글은 보낸 때부터 이 기기에 남는다: 채널 이동 · 새로고침에도 잃지 않고, 5분 안이면 이어 보낸다. 판정은 코어이고 여기서는 훅이 그 줄을
// **그대로 지나는지**를 가짜 시계로 잰다(실제 서버 0).

import { act, createElement, useEffect, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Message } from "@momo/core/lib/api";
import { NetworkError, type RestOutcome } from "@momo/core/lib/http";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import type { SendFailureKind } from "@momo/core/features/connection/sendFailure";
import type { SendEntry } from "@momo/core/features/connection/sendQueue";
import { clearAllDrafts, readFailedSends, readStoredSends } from "@/features/chat/draftStore";
import { getCurrentSlot } from "@/lib/session";
import { useTimeline } from "./useTimeline";
import { acquireSendLine, createSendLine, useSessionSendLine } from "./sendLine";
import type { RealtimeHandle } from "@/lib/realtime";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const CH_B = "00000000-0000-7000-8000-000000000003";
const ME = "00000000-0000-7000-8000-0000000001ff";
const MSG = "00000000-0000-7000-8000-00000000e002";

const api = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  sendThreadReply: vi.fn(),
  fetchMessages: vi.fn(),
  observers: new Set<(outcome: unknown) => void>(),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    sendMessage: api.sendMessage,
    sendThreadReply: api.sendThreadReply,
    fetchMessages: api.fetchMessages,
    fetchReactionSnapshot: vi.fn(async () => ({ reactions: [] })),
    fetchChannelPins: vi.fn(async () => ({ pins: [] })),
    fetchMessageUnfurls: vi.fn(async () => ({ unfurls: [] })),
  };
});

// 서버에 닿았다는 신호(REST 결과 관찰기)를 시험이 직접 낸다.
vi.mock("@momo/core/lib/http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/http")>();
  return {
    ...actual,
    subscribeRestOutcome: (observer: (outcome: unknown) => void) => {
      api.observers.add(observer);
      return () => api.observers.delete(observer);
    },
  };
});

const realtime = {
  subscribeChannel: () => () => undefined,
  subscribeAgent: () => () => undefined,
  subscribeTyping: () => () => undefined,
  subscribeWorkSession: () => () => undefined,
  subscribeCascade: () => () => undefined,
  subscribeHuddle: () => () => undefined,
  reconnect: () => undefined,
  dispose: () => undefined,
} as unknown as RealtimeHandle;

type Out = {
  send: ((body: string) => Promise<void>) | null;
  resend: ((id: string) => Promise<void>) | null;
  resendAll: (() => Promise<void>) | null;
  discard: ((id: string) => PendingMessage | null) | null;
  pending: PendingMessage[];
  messages: Message[];
  failureKinds: ReadonlyMap<string, SendFailureKind>;
  /** #6852 - 행마다 보내기 줄의 기록(단계 · 이유). */
  sendEntries: ReadonlyMap<string, SendEntry>;
  discardAll: (() => number) | null;
  /** #6920 - 「모두 지우기」가 지금 지울 수. */
  discardableCount: number;
};
const out: Out = {
  send: null,
  resend: null,
  resendAll: null,
  discard: null,
  pending: [],
  messages: [],
  failureKinds: new Map(),
  sendEntries: new Map(),
  discardAll: null,
  discardableCount: 0,
};

function Probe({ channelId, rt = realtime }: { channelId: string; rt?: RealtimeHandle }): ReactElement {
  const t = useTimeline(rt, WS, channelId, ME);
  useEffect(() => {
    out.send = t.send;
    out.resend = t.resend;
    out.resendAll = (t as { resendAll?: () => Promise<void> }).resendAll ?? null;
    out.discard = t.discard;
    out.pending = t.pending;
    out.messages = t.state.messages;
    out.failureKinds =
      (t as { failureKinds?: ReadonlyMap<string, SendFailureKind> }).failureKinds ?? new Map();
    out.sendEntries = t.sendEntries;
    out.discardAll = t.discardAll;
    out.discardableCount = t.discardableCount;
  });
  return createElement("div");
}

let root: Root | null = null;
let host: HTMLElement | null = null;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (q: string) => ({
        matches: false,
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
  }
});

async function mount(channelId: string = CH): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(Probe, { channelId }));
  });
}
async function show(channelId: string, rt?: RealtimeHandle): Promise<void> {
  await act(async () => {
    root?.render(createElement(Probe, { channelId, ...(rt ? { rt } : {}) }));
  });
}
async function unmount(): Promise<void> {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
}

const T0 = 1_800_000_000_000;
let online = true;

beforeEach(async () => {
  // 가짜 시계: 간격 · 5분 · 마감을 실제로 기다리지 않는다. 흔들기 난수는 가장 짧은 쪽(0)으로 고정한다(사다리 0 · 0.4 · 1.2 · 2.8 · 6.0초 …).
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(T0);
  vi.spyOn(Math, "random").mockReturnValue(0);
  online = true;
  vi.spyOn(window.navigator, "onLine", "get").mockImplementation(() => online);
  api.sendMessage.mockReset();
  api.sendThreadReply.mockReset();
  api.fetchMessages.mockReset();
  api.fetchMessages.mockResolvedValue({ messages: [], nextBefore: undefined });
  api.observers.clear();
  localStorage.clear();
  sessionStorage.clear();
  await mount();
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  clearAllDrafts();
  vi.useRealTimers();
});

function confirmedMessage(body: string, seq = 1, id = MSG): Message {
  return {
    id,
    channelId: CH,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: ME,
    type: "text",
    body,
    state: "sent",
    createdAtMs: seq,
  };
}

const network = () => new NetworkError("unreachable", 15_000);
const echo = async (_w: string, _c: string, id: string, body: string) => confirmedMessage(body, 1, `m-${id}`);

/** 가짜 시계를 `ms`만큼 돌린다(그 사이의 요청 · 답 · 렌더까지). */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** 연결이 돌아왔다는 신호(브라우저 online). */
async function backOnline(): Promise<void> {
  online = true;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(1);
  });
}

/** 보낸다. 첫 요청의 답이 오거나 기다리기 시작하면 돌아온다. 마지막 행의 열쇠를 돌려준다. */
async function sendNow(body: string): Promise<string> {
  await act(async () => {
    await out.send!(body);
  });
  return out.pending[out.pending.length - 1]?.clientMsgId ?? (api.sendMessage.mock.calls.at(-1)?.[2] as string);
}

/** 곧바로 실패 줄이 서는 실패(서버 거절 · 알 수 없는 오류)로 한 글을 보낸다. */
async function sendRejected(body: string, error: unknown = new ApiError(400, "bad")): Promise<string> {
  api.sendMessage.mockRejectedValueOnce(error);
  return sendNow(body);
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { promise, resolve, reject };
}

const keysCalled = () => api.sendMessage.mock.calls.map((call) => call[2] as string);

describe("스스로 다시 보내기 (#6804)", () => {
  // 지키는 것: 다시 보내도 되는 실패는 실패 줄 없이 같은 열쇠 · 같은 본문으로 다시 나가고, 서버가 이미 받았어도 한 메시지가 된다.
  it("네트워크로 못 보낸 글은 실패 줄 없이 간격을 두고 같은 멱등 키로 다시 나가 한 메시지가 된다(행은 내내 보내는 중)", async () => {
    api.sendMessage.mockRejectedValueOnce(network()).mockRejectedValueOnce(network()).mockImplementation(echo);
    const statuses: string[] = [];
    const id = await sendNow("월요일 공지");
    statuses.push(out.pending[0]!.status);
    for (let i = 0; i < 20; i++) {
      await advance(100);
      const status = out.pending[0]?.status;
      if (status !== undefined && statuses[statuses.length - 1] !== status) statuses.push(status);
    }
    expect(statuses).toEqual(["sending"]);
    expect(out.failureKinds.size).toBe(0);
    expect(keysCalled()).toEqual([id, id, id]);
    expect(new Set(api.sendMessage.mock.calls.map((call) => call[3]))).toEqual(new Set(["월요일 공지"]));
    expect(out.pending).toEqual([]);
    expect(out.messages.map((m) => m.body)).toEqual(["월요일 공지"]);
  });

  // 지키는 것: 서버가 거절한 글(4xx)과 알 수 없는 오류는 다시 보내지 않고 곧바로 실패 줄이다. 신호가 와도 나가지 않는다.
  it("서버가 거절한 글과 알 수 없는 오류는 곧바로 실패 줄이고, 연결이 돌아와도 저절로 나가지 않는다", async () => {
    await sendRejected("너무 긴 글", new ApiError(413, "message too large"));
    await sendRejected("알 수 없는 실패", new Error("boom"));
    expect(out.pending.map((p) => p.status)).toEqual(["failed", "failed"]);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    await backOnline();
    await advance(60_000);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(out.pending.map((p) => p.status)).toEqual(["failed", "failed"]);
  });

  // 지키는 것: 실패 줄은 처음 보낸 때부터 5분에 한 번 선다. 그 전에는 0, 그 뒤로는 손으로 누르기 전에 요청 0건.
  it("내내 닿지 못하면 5분에 실패 줄이 한 번 서고(그 전 0), 그 뒤 신호에는 더 보내지 않는다", async () => {
    api.sendMessage.mockRejectedValue(network());
    const id = await sendNow("안 닿는 글");
    await advance(299_000);
    expect(out.pending[0]?.status).toBe("sending");
    const count = api.sendMessage.mock.calls.length;
    expect(count).toBeGreaterThanOrEqual(10);
    expect(count).toBeLessThanOrEqual(20);
    await advance(1_001);
    expect(out.pending[0]?.status).toBe("failed");
    expect(out.failureKinds.get(id)).toBe("server");
    await backOnline();
    await advance(60_000);
    expect(api.sendMessage.mock.calls.length).toBe(count);
    // 손으로 누르면 새 5분으로 같은 열쇠가 나간다.
    api.sendMessage.mockImplementation(echo);
    await act(async () => {
      await out.resend!(id);
    });
    expect(keysCalled().at(-1)).toBe(id);
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 서버가 직접 낸 5xx는 세 번까지만(약 1.2초), 1 · 2건째에는 실패 줄 0. 이유는 지금 문장(서버 거절의 종류), 뒤 글은 이어서 나간다.
  it("서버가 직접 낸 500은 요청 3건 뒤에만 실패 줄이 서고, 뒤에 줄 선 글은 이어서 나간다", async () => {
    api.sendMessage.mockImplementation(async (_w: string, _c: string, id: string, body: string) => {
      if (body === "앞 글") throw new ApiError(500, "boom");
      return confirmedMessage(body, 2, `m-${id}`);
    });
    const a = await sendNow("앞 글");
    await act(async () => {
      void out.send!("뒤 글");
    });
    await advance(1_000);
    expect(keysCalled().filter((key) => key === a)).toHaveLength(2);
    expect(out.pending.find((p) => p.clientMsgId === a)?.status).toBe("sending");
    await advance(300);
    expect(keysCalled().filter((key) => key === a)).toHaveLength(3);
    expect(out.pending.map((p) => [p.body, p.status])).toEqual([["앞 글", "failed"]]);
    expect(out.failureKinds.get(a)).toBe("rejected");
    expect(out.messages.map((m) => m.body)).toEqual(["뒤 글"]);
  });

  // 지키는 것: 기기가 꺼져 있으면 요청을 하나도 내지 않고, 온라인 사건이 오면 곧바로 보낸다.
  it("기기가 꺼져 있으면 요청 0건, online 이 오면 곧바로 보낸다", async () => {
    online = false;
    api.sendMessage.mockImplementation(echo);
    await act(async () => {
      void out.send!("꺼진 동안의 글");
    });
    await advance(20_000);
    expect(api.sendMessage).toHaveBeenCalledTimes(0);
    expect(out.pending[0]?.status).toBe("sending");
    await backOnline();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 다른 요청에 서버가 답했다(응답 < 500)는 사실은 「닿지 못함 → 닿음」의 신호다. 5xx 응답이나 응답 없음은 아니다.
  it("다른 요청이 닿지 못했다가 서버가 답하면 기다리던 글을 곧바로 보내고, 5xx · 응답 없음은 신호가 아니다", async () => {
    api.sendMessage.mockRejectedValue(network());
    const id = await sendNow("서버가 돌아오면 가는 글");
    // 사다리: 0 · 0.4 · 1.2 · 2.8 · 6.0초, 다음은 12.4초.
    await advance(7_000);
    expect(keysCalled().filter((key) => key === id)).toHaveLength(5);
    const emit = (outcome: RestOutcome) => {
      act(() => {
        for (const observer of [...api.observers]) observer(outcome);
      });
    };
    const base = { at: 1, method: "GET", target: "/v1/x" } as const;
    emit({ ...base, kind: "network", failure: "unreachable" });
    emit({ ...base, kind: "response", status: 502 });
    await advance(10);
    expect(keysCalled().filter((key) => key === id)).toHaveLength(5);
    api.sendMessage.mockImplementation(echo);
    emit({ ...base, kind: "response", status: 200 });
    await advance(10);
    expect(keysCalled().filter((key) => key === id)).toHaveLength(6);
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 보내는 중인 행은 신호가 와도 같은 열쇠의 요청을 하나 더 내지 않는다.
  it("보내는 중인 행은 신호가 와도 두 번 나가지 않는다", async () => {
    const inflight = deferred<Message>();
    api.sendMessage.mockReturnValueOnce(inflight.promise);
    await act(async () => {
      void out.send!("가는 중");
    });
    expect(out.pending[0]?.status).toBe("sending");
    await backOnline();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    await act(async () => {
      inflight.resolve(confirmedMessage("가는 중"));
    });
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 실행기에 넘기는 요청에는 마감이 있다. 답이 끝내 오지 않아도 그 대화가 막힌 채로 남지 않는다.
  it("답이 끝내 오지 않는 요청: 마감(15초) 뒤 다음 시도가 나가고, 5분에 실패 줄이 서고, 그 뒤 새 글은 나간다", async () => {
    api.sendMessage.mockImplementation(() => new Promise<Message>(() => undefined));
    const id = await (async () => {
      await act(async () => {
        void out.send!("매달린 글");
      });
      return out.pending[0]!.clientMsgId;
    })();
    await advance(14_999);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    // 15초에 마감 → 시간 초과(다시 보내는 실패) → 사다리 첫 칸(0.4초) 뒤 둘째 시도.
    await advance(400);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    await advance(2);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(keysCalled()).toEqual([id, id]);
    expect(out.pending[0]?.status).toBe("sending");
    await advance(300_000);
    expect(out.pending.find((p) => p.clientMsgId === id)?.status).toBe("failed");
    api.sendMessage.mockImplementation(echo);
    await act(async () => {
      await out.send!("다음 글");
    });
    expect(out.messages.map((m) => m.body)).toEqual(["다음 글"]);
  });
});

describe("한 대화에 한 줄 · 중복 없음 (#6804)", () => {
  // 지키는 것: 한 대화 안에서 앞 글이 끝나기 전에 뒤 글의 요청 0건. 잇달아 보낸 세 글이 보낸 차례로 선다.
  it("A · B · C를 잇달아 보내고 A만 두 번 실패: 요청 차례 A · A · A · B · C, 확정본도 A · B · C 차례", async () => {
    let seq = 0;
    let aFails = 2;
    api.sendMessage.mockImplementation(async (_w: string, _c: string, id: string, body: string) => {
      if (body === "A" && aFails-- > 0) throw network();
      seq += 1;
      return confirmedMessage(body, seq, `m-${id}`);
    });
    await act(async () => {
      void out.send!("A");
      void out.send!("B");
      void out.send!("C");
    });
    expect(api.sendMessage.mock.calls.map((call) => call[3])).toEqual(["A"]);
    await advance(2_000);
    expect(api.sendMessage.mock.calls.map((call) => call[3])).toEqual(["A", "A", "A", "B", "C"]);
    expect(out.messages.map((m) => m.body)).toEqual(["A", "B", "C"]);
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 답을 잃은 성공 뒤 다시 보내도 같은 열쇠라 화면의 줄은 하나다.
  it("서버가 받고 답만 잃었다(첫 요청은 연결이 끊겨 실패, 다시 보낸 같은 열쇠는 같은 글을 돌려받음): 화면의 줄은 1개", async () => {
    // 목 서버의 멱등 계약: 같은 열쇠는 처음 저장한 글을 그대로 돌려준다.
    api.sendMessage.mockRejectedValueOnce(network()).mockImplementation(async () => confirmedMessage("한 번만", 3));
    const id = await sendNow("한 번만");
    await advance(2_000);
    expect(out.messages.filter((m) => m.body === "한 번만")).toHaveLength(1);
    expect(out.pending).toEqual([]);
    expect(keysCalled().every((key) => key === id)).toBe(true);
  });
});

describe("원인 한 줄과 모두 다시 보내기", () => {
  // 지키는 것: 실패 행마다 원인 종류가 실제 실패를 따라간다.
  it("실패한 행마다 원인 종류를 알린다: 오프라인 · 서버에 닿지 못함 · 서버 거절 · 알 수 없음은 없음", async () => {
    const c = await sendRejected("서버가 거절", new ApiError(403, "forbidden"));
    const d = await sendRejected("알 수 없음", new Error("boom"));
    api.sendMessage.mockRejectedValue(network());
    const b = await sendNow("서버가 안 닿음");
    await advance(301_000);
    online = false;
    api.sendMessage.mockClear();
    await act(async () => {
      void out.send!("꺼진 채로");
    });
    const a = out.pending.at(-1)!.clientMsgId;
    await advance(301_000);
    expect(api.sendMessage).toHaveBeenCalledTimes(0);
    expect(out.failureKinds.get(a)).toBe("offline");
    expect(out.failureKinds.get(b)).toBe("server");
    expect(out.failureKinds.get(c)).toBe("rejected");
    expect(out.failureKinds.has(d)).toBe(false);
  });

  // 지키는 것: 모두 다시 보내기는 보낸 순서대로, 같은 키로 다시 보낸다. #6852(W-9 ③): 서버가 거절한 글은 다시 보내도 같은 답이라 세우지 않는다
  // (알약의 「M개 모두 다시 보내기」가 센 수와 보내는 수가 같다). 거절된 글은 실패 줄로 남는다(연필 · 지우기).
  it("모두 다시 보내기는 거절이 아닌 실패 행만 보낸 순서대로 같은 키로 다시 보내고, 거절된 글은 남는다", async () => {
    const a = await sendRejected("첫째", new Error("boom"));
    const b = await sendRejected("둘째", new ApiError(403, "no"));
    const c = await sendRejected("셋째", new ApiError(400, "bad"));
    const d = await sendRejected("넷째", new Error("boom"));
    api.sendMessage.mockImplementation(echo);
    await act(async () => {
      await out.resendAll!();
    });
    expect(keysCalled().slice(4)).toEqual([a, d]);
    expect(out.pending.map((p) => [p.clientMsgId, p.status])).toEqual([
      [b, "failed"],
      [c, "failed"],
    ]);
    expect(out.sendEntries.get(b)?.stage).toBe("rejected");
    expect(out.sendEntries.get(c)?.stage).toBe("rejected");
  });

  // 지키는 것: 앞 글이 다시 닿지 못하면 뒤 글은 앞지르지 않고 기다린다(한 줄). 서버가 거절한 글 뒤의 글은 이어 간다.
  it("모두 다시 보내기: 앞 글이 닿지 못하는 동안 뒤 글의 요청 0건, 앞 글이 거절되면 뒤 글은 이어 나간다", async () => {
    // 다시 보낼 수 있는 실패(알 수 없는 오류)로 둔다 - 거절된 글은 모두 다시 보내기가 세우지 않는다(#6852).
    const a = await sendRejected("첫째", new Error("boom"));
    const b = await sendRejected("둘째", new Error("boom"));
    api.sendMessage.mockRejectedValue(network());
    await act(async () => {
      void out.resendAll!();
    });
    await advance(5_000);
    expect(new Set(keysCalled().slice(2))).toEqual(new Set([a]));
    expect(out.pending.map((p) => p.status)).toEqual(["sending", "sending"]);
    api.sendMessage.mockReset();
    api.sendMessage.mockRejectedValueOnce(new ApiError(400, "bad")).mockImplementation(echo);
    await advance(30_000);
    expect(keysCalled()).toEqual([a, b]);
    expect(out.pending.map((p) => [p.clientMsgId, p.status])).toEqual([[a, "failed"]]);
  });
});

describe("모두 지우기와 기다리는 글의 기록 (#6852)", () => {
  // 지키는 것: 「모두 지우기」는 이 대화의 실패한 줄(거절 포함)만 지우고, 보내는 중인 글은 건드리지 않는다. 지운 글의 요청은 더 나가지 않는다.
  it("모두 지우기는 실패한 줄(거절 포함)만 지우고 보내는 중인 글은 남긴다", async () => {
    const a = await sendRejected("첫째", new Error("boom"));
    const b = await sendRejected("둘째", new ApiError(403, "no"));
    api.sendMessage.mockReturnValueOnce(deferred<Message>().promise);
    await act(async () => {
      void out.send!("가는 중");
    });
    const sending = out.pending.at(-1)!.clientMsgId;
    let gone = 0;
    await act(async () => {
      gone = out.discardAll!();
    });
    expect(gone).toBe(2);
    expect(out.pending.map((p) => p.clientMsgId)).toEqual([sending]);
    expect(out.sendEntries.has(a)).toBe(false);
    expect(out.sendEntries.has(b)).toBe(false);
    expect(out.sendEntries.get(sending)?.stage).toBe("sending");
  });

  // 지키는 것: 기다리는 글을 지우면 그 글의 요청은 더 나가지 않는다(W-3 ② — 줄의 메뉴가 부르는 지우기).
  it("스스로 다시 보내며 기다리는 글을 지우면 그 뒤 요청 0건이고 줄에서 빠진다", async () => {
    api.sendMessage.mockRejectedValue(network());
    const id = await sendNow("지울 글");
    await advance(12_000);
    expect(out.sendEntries.get(id)?.stage).toBe("waiting");
    let gone: PendingMessage | null = null;
    await act(async () => {
      gone = out.discard!(id);
    });
    expect(gone).not.toBeNull();
    const calls = api.sendMessage.mock.calls.length;
    await advance(60_000);
    expect(api.sendMessage.mock.calls.length).toBe(calls);
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 줄의 기록이 화면에 닿는다 - 스스로 다시 보내는 동안 단계 · 시도 수가 바뀌고(점이 읽는다), 행의 status 는 내내 보내는 중이다.
  it("스스로 다시 보내는 동안 행은 보내는 중이고, 줄의 기록은 시도 수가 늘어난다", async () => {
    api.sendMessage.mockRejectedValue(network());
    const id = await sendNow("닿지 않는 글");
    await advance(12_000);
    expect(out.pending[0]?.status).toBe("sending");
    const entry = out.sendEntries.get(id);
    expect(entry?.attempts ?? 0).toBeGreaterThanOrEqual(2);
    expect(["waiting", "sending"]).toContain(entry?.stage);
  });
});

describe("글은 보낸 때부터 이 기기에 남는다 (채널 이동 · 새로고침)", () => {
  // 지키는 것: 같은 채널에서 효과만 다시 도는 경우(레일이 늦게 와 구독을 붙인다)에도 실패한 행과 보내는 중인 행을 잃지 않는다.
  it("같은 채널에서 레일이 바뀌어도 실패 행과 보내는 중인 행이 남는다", async () => {
    const failedId = await sendRejected("레일이 바뀌어도 남는 글");
    api.sendMessage.mockReturnValueOnce(deferred<Message>().promise);
    await act(async () => {
      void out.send!("가는 중인 글");
    });
    const sendingId = out.pending[1]!.clientMsgId;
    await show(CH, { ...realtime } as RealtimeHandle);
    expect(out.pending.map((p) => [p.clientMsgId, p.status])).toEqual([
      [failedId, "failed"],
      [sendingId, "sending"],
    ]);
  });

  // 지키는 것: 실행기는 세션에 하나다. 글을 보내고 다른 채널로 옮겨도 이어 보낸다(떠난 채널의 글이 3초 뒤 확정).
  it("보내자마자 다른 채널로 옮겨도 떠난 채널의 글을 이어 보내 3초 뒤 확정되고, 돌아와도 남는 것이 없다", async () => {
    api.sendMessage.mockImplementation(async (_w: string, _c: string, id: string, body: string) => {
      if (Date.now() - T0 < 3_000) throw network();
      return confirmedMessage(body, 1, `m-${id}`);
    });
    const id = await sendNow("떠나도 가는 글");
    await show(CH_B);
    expect(out.pending).toEqual([]);
    // 0 · 0.4 · 1.2 · 2.8초는 닿지 못함. 서버는 3초에 살아나고 사다리의 다음 칸(6.0초)에 확정된다 - 채널 화면은 이미 떠났다.
    await advance(2_900);
    expect(keysCalled()).toEqual([id, id, id, id]);
    await advance(3_200);
    expect(keysCalled()).toEqual([id, id, id, id, id]);
    expect(readStoredSends(WS, ME, Date.now(), getCurrentSlot())).toEqual([]);
    await show(CH);
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 줄은 채널 화면이 아니라 세션의 것이다 - 이 기기에 남지 않는 글(키 모양)도 채널을 옮긴 뒤 이어 보낸다(저장본으로 되살리는 길이 없다).
  it("이 기기에 남지 않는 글도 다른 채널로 옮긴 뒤 이어 보내 확정된다", async () => {
    const secret = `sk-ant-${"b2".repeat(12)}`;
    api.sendMessage.mockImplementation(async (_w: string, _c: string, id: string, body: string) => {
      if (Date.now() - T0 < 3_000) throw network();
      return confirmedMessage(body, 1, `m-${id}`);
    });
    const id = await sendNow(`이 키로 해 주세요 ${secret}`);
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(secret);
    await show(CH_B);
    await advance(6_100);
    expect(keysCalled()).toEqual([id, id, id, id, id]);
    await show(CH);
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 채널을 옮겼다가 돌아와도 실패한 글이 같은 키·같은 본문의 실패 행으로 남아 있다.
  it("채널을 옮겼다 돌아와도 실패한 글이 같은 키의 실패 행으로 남는다. 다른 채널에는 보이지 않는다", async () => {
    const id = await sendRejected("잃으면 안 되는 글");
    await show(CH_B);
    expect(out.pending).toEqual([]);
    await show(CH);
    expect(out.pending).toHaveLength(1);
    expect(out.pending[0]).toMatchObject({
      clientMsgId: id,
      channelId: CH,
      body: "잃으면 안 되는 글",
      status: "failed",
    });
    api.sendMessage.mockResolvedValueOnce(confirmedMessage("잃으면 안 되는 글"));
    await act(async () => {
      await out.resend!(id);
    });
    expect(api.sendMessage.mock.calls[1]?.[2]).toBe(id);
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 새로고침(훅을 새로 만든다)에도 남는다. 원인 한 줄도 같이 돌아온다.
  it("새로고침해도 실패한 글이 남고 원인 한 줄도 돌아온다", async () => {
    const id = await sendRejected("새로고침 전의 글", new ApiError(403, "forbidden"));
    await unmount();
    await mount();
    expect(out.pending).toHaveLength(1);
    expect(out.pending[0]).toMatchObject({ clientMsgId: id, body: "새로고침 전의 글", status: "failed" });
    expect(out.failureKinds.get(id)).toBe("rejected");
  });

  // 지키는 것: 보낸 때부터 남는다. 보내는 중에 새로고침해도 5분 안이면 같은 키로 이어 보낸다(실패 줄이 아니다).
  it("보내는 중에 새로고침하면(pagehide 전에 이미 남아 있음) 5분 안이므로 같은 키로 이어 보낸다", async () => {
    api.sendMessage.mockReturnValueOnce(deferred<Message>().promise);
    await act(async () => {
      void out.send!("보내다 새로고침");
    });
    const id = out.pending[0]!.clientMsgId;
    expect(readFailedSends(WS, CH, ME).map((entry) => entry.row.clientMsgId)).toEqual([id]);
    await unmount();
    api.sendMessage.mockImplementation(echo);
    // 같은 탭을 1초 뒤 새로 고친다: 같은 주인(탭에 묶인 주인 id)이라 20초의 이어받기 기다림 없이 곧바로 이어 보낸다.
    await advance(1_000);
    await mount();
    await advance(10);
    expect(keysCalled()).toEqual([id, id]);
    expect(out.pending).toEqual([]);
    expect(readFailedSends(WS, CH, ME)).toEqual([]);
  });

  // 지키는 것: 5분이 지난 뒤 새로 고치면 실패 줄이고 요청 0건이다.
  it("보내는 중이던 글을 5분이 지나 다시 열면 실패 줄이고 요청 0건", async () => {
    api.sendMessage.mockReturnValueOnce(deferred<Message>().promise);
    await act(async () => {
      void out.send!("너무 오래된 글");
    });
    const id = out.pending[0]!.clientMsgId;
    await unmount();
    vi.setSystemTime(T0 + 360_000);
    await mount();
    await advance(10_000);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(out.pending.map((p) => [p.clientMsgId, p.status])).toEqual([[id, "failed"]]);
  });

  // 지키는 것: 지우면(X) 이 기기에서 완전히 지워진다. 다시 열어도 되살아나지 않는다.
  it("지운 글은 채널을 다시 열어도 되살아나지 않는다", async () => {
    const id = await sendRejected("지울 글");
    act(() => {
      out.discard!(id);
    });
    await show(CH_B);
    await show(CH);
    expect(out.pending).toEqual([]);
    await unmount();
    await mount();
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 보내는 중인 글은 지우지 않는다(서버가 받았을 수 있다).
  it("보내는 중인 글은 지우기가 아무것도 지우지 않는다", async () => {
    api.sendMessage.mockReturnValueOnce(deferred<Message>().promise);
    await act(async () => {
      void out.send!("가는 중");
    });
    const id = out.pending[0]!.clientMsgId;
    let discarded: PendingMessage | null = null;
    act(() => {
      discarded = out.discard!(id);
    });
    expect(discarded).toBeNull();
    expect(out.pending.map((p) => p.clientMsgId)).toEqual([id]);
  });

  // 지키는 것: 사실은 서버가 받았던 글(응답만 유실)은 되살아나지 않고 확정 메시지 하나로만 남는다.
  it("서버가 이미 받았던 글은 되살아난 행이 확정 메시지와 만나 정리되고 남지 않는다", async () => {
    await sendRejected("사실은 갔던 글");
    await unmount();
    api.fetchMessages.mockResolvedValue({ messages: [confirmedMessage("사실은 갔던 글", 5)], nextBefore: undefined });
    await mount();
    expect(out.pending).toEqual([]);
    expect(out.messages.map((m) => m.body)).toEqual(["사실은 갔던 글"]);
    await unmount();
    api.fetchMessages.mockResolvedValue({ messages: [], nextBefore: undefined });
    await mount();
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 로그아웃(clearAllDrafts)이 이 기기의 실패한 글도 함께 지운다(초안과 같은 저장소 규칙).
  it("로그아웃이 남겨 둔 실패한 글도 함께 지운다", async () => {
    await sendRejected("로그아웃 전의 글");
    clearAllDrafts();
    await unmount();
    await mount();
    expect(out.pending).toEqual([]);
  });

  // 지키는 것: 키 모양이 든 글은 이 기기에 남기지 않는다(초안과 같은 규칙, #2942). 그 글은 이 창의 기억에서만 다시 보낸다.
  it("API 키 모양이 든 글은 저장소에 남기지 않는다", async () => {
    const key = `sk-ant-${"a1".repeat(12)}`;
    api.sendMessage.mockRejectedValue(network());
    await sendNow(`이 키로 해 주세요 ${key}`);
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(key);
    await unmount();
    await mount();
    expect(out.pending).toEqual([]);
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(key);
  });
});

// ADR-0177 증보 2026-11-14 D17: 나가기 전에 이미 저장된 글을 같은 키로 다시 보내면 서버가 409 `message_before_leave` 로 답한다.
// 그 글은 나가기 전 대화의 것이라 실패 행으로 남기지 않는다.
describe("보내기 재시도의 409 message_before_leave (D17)", () => {
  const beforeLeave = () => new ApiError(409, "message before leave", "message_before_leave");

  it("다시 보낸 글이 409 message_before_leave 면 실패 행·원인·이 기기의 못 보낸 글 없이 조용히 사라진다", async () => {
    const id = await sendRejected("나가기 전에 쓴 글");
    expect(out.pending.map((p) => p.status)).toEqual(["failed"]);
    expect(readFailedSends(WS, CH, ME).map((entry) => entry.row.clientMsgId)).toEqual([id]);

    api.sendMessage.mockRejectedValueOnce(beforeLeave());
    await act(async () => {
      await out.resend!(id);
    });

    expect(api.sendMessage.mock.calls[1]?.[2]).toBe(id);
    expect(out.pending).toEqual([]);
    expect(out.failureKinds.size).toBe(0);
    expect(readFailedSends(WS, CH, ME)).toEqual([]);
  });

  it("다른 409 는 지금처럼 실패 행이다(서버 거절)", async () => {
    await sendRejected("다른 거절", new ApiError(409, "conflict", "other_conflict"));
    expect(out.pending.map((p) => p.status)).toEqual(["failed"]);
    expect([...out.failureKinds.values()]).toEqual(["rejected"]);
  });
});

describe("줄은 로그인한 셸이 쥔다 (#6804, `useSessionSendLine`)", () => {
  function Holder({ connected }: { connected: boolean }): ReactElement {
    useSessionSendLine({ workspaceId: WS, memberId: ME, connected });
    return createElement("div");
  }
  let shellRoot: Root | null = null;
  let shellHost: HTMLElement | null = null;
  async function holdShell(connected: boolean): Promise<void> {
    if (shellRoot === null) {
      shellHost = document.createElement("div");
      document.body.append(shellHost);
      shellRoot = createRoot(shellHost);
    }
    await act(async () => {
      shellRoot?.render(createElement(Holder, { connected }));
    });
  }
  afterEach(async () => {
    await act(async () => shellRoot?.unmount());
    shellHost?.remove();
    shellRoot = null;
    shellHost = null;
  });

  // 지키는 것: 채널 화면이 내려가도(설정 · 다른 화면) 셸이 쥔 줄은 보내던 글을 이어 보낸다. 기기에 남지 않는 글이라 되살리는 길이 없다.
  it("채널 화면이 내려가도 셸이 살아 있으면 보내던 글이 확정된다", async () => {
    await holdShell(true);
    const secret = `sk-ant-${"c3".repeat(12)}`;
    api.sendMessage.mockImplementation(async (_w: string, _c: string, id: string, body: string) => {
      if (Date.now() - T0 < 3_000) throw network();
      return confirmedMessage(body, 1, `m-${id}`);
    });
    const id = await sendNow(`설정으로 가도 가는 글 ${secret}`);
    await unmount();
    await advance(6_100);
    expect(keysCalled()).toEqual([id, id, id, id, id]);
    await mount();
  });

  // 지키는 것: 소켓이 「끊김 → 붙음」으로 바뀌면 기다리던 글을 사다리를 기다리지 않고 곧바로 보낸다.
  it("소켓이 다시 붙으면 기다리던 글을 곧바로 보낸다(사다리라면 12.4초)", async () => {
    await holdShell(true);
    api.sendMessage.mockRejectedValue(network());
    const id = await sendNow("소켓이 붙으면 가는 글");
    await advance(7_000);
    expect(keysCalled()).toHaveLength(5);
    await holdShell(false);
    await advance(10);
    api.sendMessage.mockImplementation(echo);
    await holdShell(true);
    await advance(10);
    expect(keysCalled()).toEqual([id, id, id, id, id, id]);
    expect(out.pending).toEqual([]);
  });
});

describe("스레드 답글은 같은 줄을 타도 대화 화면에 서지 않는다 (#6897)", () => {
  const ROOT_ID = "00000000-0000-7000-8000-00000000e0ff";
  it("날아가는 동안 · 확정된 뒤 이 화면의 대기 행 · 실패 원인 · 줄 기록 0건, 확정본은 실시간 프레임과 같은 문(applyBatch)으로 루트를 단 채 들어온다", async () => {
    let finish: (message: Message) => void = () => undefined;
    api.sendThreadReply.mockImplementationOnce(() => new Promise<Message>((resolve) => { finish = resolve; }));
    const handle = acquireSendLine({ workspaceId: WS, memberId: ME, slot: getCurrentSlot() });
    try {
      await act(async () => {
        void handle.line.send([
          { clientMsgId: "reply-1", channelId: CH, authorMemberId: ME, body: "답글", rootId: ROOT_ID, createdAtMs: Date.now(), sinceSeq: null, status: "sending" },
        ]);
      });
      expect(api.sendThreadReply).toHaveBeenCalledTimes(1);
      expect(out.pending).toEqual([]);
      expect(out.sendEntries.size).toBe(0);
      await act(async () => {
        finish({ ...confirmedMessage("답글", 2, "m-reply-1"), rootId: ROOT_ID });
      });
      await advance(10);
      expect(out.pending).toEqual([]);
      expect(out.failureKinds.size).toBe(0);
      expect(out.sendEntries.size).toBe(0);
      expect(out.messages.filter((one) => one.id === "m-reply-1").map((one) => one.rootId)).toEqual([ROOT_ID]);
    } finally {
      handle.release();
    }
  });
});

describe("다른 창이 보내는 중인 글 (#6920)", () => {
  // 지키는 것: 코어 기록의 `inFlightElsewhere`는 같은 객체의 값만 바뀐다. 훅은 그 값이 바뀔 때마다 새 지도로 다시 그린다(요청이 나갈 때 · 다른
  // 창이 사라져 표지의 수명이 다할 때). 지울 수도 같이 움직인다.
  it("다른 창의 요청이 나가면 · 끝나면 기록 지도가 새것이 되고(기록 객체는 그대로) 지울 수가 따라 움직인다", async () => {
    const a = await sendRejected("첫째", new Error("boom"));
    const before = out.sendEntries;
    const entry = before.get(a);
    expect(entry?.inFlightElsewhere).toBe(false);
    api.sendMessage.mockReturnValue(deferred<Message>().promise);
    const other = createSendLine({ workspaceId: WS, memberId: ME, slot: getCurrentSlot() }, { ownerId: "other-window" });
    try {
      void other.resend(a);
      await advance(1);
      await act(async () => {
        window.dispatchEvent(new StorageEvent("storage", { key: "other-window-write" }));
      });
      expect(out.sendEntries).not.toBe(before);
      expect(out.sendEntries.get(a)).toBe(entry);
      expect(entry?.inFlightElsewhere).toBe(true);
      expect(out.discardableCount).toBe(0);
      other.stop();
      const during = out.sendEntries;
      await advance(21_000);
      expect(out.sendEntries).not.toBe(during);
      expect(out.sendEntries.get(a)).toBe(entry);
      expect(entry?.inFlightElsewhere).toBe(false);
      expect(out.discardableCount).toBe(1);
    } finally {
      other.stop();
    }
  });
});
