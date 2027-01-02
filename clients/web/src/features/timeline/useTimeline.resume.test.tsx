// @vitest-environment jsdom
// 연결이 다시 이어지면 놓친 글을 다시 읽는다. 「재연결됨, 여기까지 복구」 줄은 세우지 않는다(#8092, owner 2027-01-02): 끊긴 동안의 말은 연결 표시가 한다.
// 실제 useTimeline 을 가짜 RealtimeHandle 로 굴려, 놓친 글이 빠짐없이 한 번씩 들어오는지와 목록에 글 아닌 줄이 서지 않는지를 잰다.

import { createElement, useEffect, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { buildTimelineItems } from "@momo/core/features/timeline/model";
import { useTimeline, type ResumeInfo } from "./useTimeline";
import type { RealtimeHandle } from "@/lib/realtime";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const OTHER = "00000000-0000-7000-8000-000000000101";
const OTHER_2 = "00000000-0000-7000-8000-000000000102";

/** 글자(e)가 든 id 라 대소문자를 바꾸면 실제로 다른 문자열이 된다. */
const id = (n: number) => `0199eeee-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ECHO = "0199eeee-0000-7000-8000-0000000000ec";

const rest = vi.hoisted(() => ({
  head: [] as unknown[],
  older: [] as unknown[],
  /** `?after` 읽기에 차례로 답한다. 비면 빈 페이지. Promise 를 넣으면 그 읽기를 붙잡아 둘 수 있다. */
  tail: [] as Array<unknown[] | Promise<unknown[]>>,
  tailReads: 0,
  echo: ((_body: string) => ({})) as (body: string) => unknown,
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchMessages: vi.fn(
      async (
        _workspaceId: string,
        _channelId: string,
        opts?: { before?: number; after?: number }
      ) => {
        if (opts?.before != null) {
          return { messages: rest.older, nextBefore: undefined };
        }
        if (opts?.after != null) {
          rest.tailReads += 1;
          const next = rest.tail.shift() ?? [];
          return { messages: await next };
        }
        return {
          messages: rest.head,
          nextBefore: rest.older.length > 0 ? 1 : undefined,
        };
      }
    ),
    sendMessage: vi.fn(
      async (_w: string, _c: string, _key: string, body: string) =>
        rest.echo(body)
    ),
    fetchReactionSnapshot: vi.fn(async () => ({ reactions: [] })),
    fetchChannelPins: vi.fn(async () => ({ pins: [] })),
    fetchMessageUnfurls: vi.fn(async () => ({ unfurls: [] })),
  };
});

type Handlers = Parameters<RealtimeHandle["subscribeChannel"]>[2];
const rail: { handlers: Handlers | null } = { handlers: null };

const realtime = {
  subscribeChannel: (_ws: string, _ch: string, handlers: Handlers) => {
    rail.handlers = handlers;
    return () => {
      rail.handlers = null;
    };
  },
  subscribeAgent: () => () => undefined,
  subscribeTyping: () => () => undefined,
  subscribeWorkSession: () => () => undefined,
  subscribeCascade: () => () => undefined,
  subscribeHuddle: () => () => undefined,
  reconnect: () => undefined,
  dispose: () => undefined,
} as unknown as RealtimeHandle;

const out: {
  resume: ResumeInfo | null;
  messages: Message[];
  status: string;
  loadOlder: (() => Promise<void>) | null;
  send: ((body: string) => Promise<void>) | null;
} = {
  resume: null,
  messages: [],
  status: "loading",
  loadOlder: null,
  send: null,
};

function Probe({ me }: { me: string }): ReactElement {
  const t = useTimeline(realtime, WS, CH, me);
  useEffect(() => {
    out.resume = t.resume;
    out.messages = t.state.messages;
    out.status = t.status;
    out.loadOlder = t.loadOlder;
    out.send = t.send;
  });
  return createElement("div");
}

let root: Root | null = null;
let host: HTMLElement | null = null;

function defaultMatchMedia(q: string) {
  return {
    matches: false,
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: defaultMatchMedia,
    });
  }
});

beforeEach(() => {
  rest.head = [];
  rest.older = [];
  rest.tail = [];
  rest.tailReads = 0;
  rest.echo = (body) => message(ECHO, 100, ME, body);
  out.resume = null;
  out.messages = [];
  out.status = "loading";
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  rail.handlers = null;
});

/** REST 가 주는 모양(camelCase). */
function message(
  msgId: string,
  seq: number,
  author: string = OTHER,
  body = "확인했어요"
): Message {
  return {
    id: msgId,
    channelId: CH,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: author,
    type: "text",
    body,
    state: "sent",
    createdAtMs: 1_700_000_000_000 + seq * 1000,
  };
}

/** 레일이 주는 모양(snake_case 프레임). */
function frame(
  msgId: string,
  seq: number,
  author: string = OTHER,
  type = "message.new",
  body = "확인했어요"
) {
  return {
    type,
    v: 1,
    ts: 1_700_000_000_000 + seq * 1000,
    seq,
    payload: {
      id: msgId,
      channel_id: CH,
      seq,
      hlc_ts: seq,
      hlc_count: 0,
      author_member_id: author,
      type: "text",
      body,
      state: "sent",
      created_at_ms: 1_700_000_000_000 + seq * 1000,
    },
  } as unknown as Parameters<NonNullable<Handlers["onMessage"]>>[0];
}

const tick = () =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });

async function mount(me: string = ME): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(Probe, { me }));
  });
  await tick();
  expect(out.status).toBe("ready");
}

/** 첫 구독 — 꼬리 읽기 한 번이 `rest.tail` 에서 한 칸을 먹는다. */
async function subscribeFirst(): Promise<void> {
  await act(async () => {
    rail.handlers?.onSubscribed({ recovered: false });
  });
  await tick();
}

/** 복구되지 않은 재구독 — REST `?after` 로 꼬리를 메운다. */
async function resubscribeNotRecovered(): Promise<void> {
  await act(async () => {
    rail.handlers?.onSubscribed({ recovered: false });
  });
  await tick();
}

/**
 * 레일이 끊겼다 붙고 끊긴 구간을 되쏜다. centrifuge-js 는 되쏜 publication 을 `subscribed` 직후 **같은 호출 스택**에서
 * 흘리므로 둘은 한 `act` 몸통 안에서 동기로 부른다.
 */
async function replay(frames: ReturnType<typeof frame>[] = []): Promise<void> {
  await act(async () => {
    rail.handlers?.onSubscribed({ recovered: true });
    for (const f of frames) rail.handlers?.onMessage(f);
  });
  await tick();
}

/** 이미 있던 줄이 실시간으로 먼저 닿는다. */
async function live(f: ReturnType<typeof frame>): Promise<void> {
  await act(async () => {
    rail.handlers?.onMessage(f);
  });
}

/** 목록에는 날짜와 글뿐이다. */
const rowKinds = () => [...new Set(buildTimelineItems(out.messages, {}).map((item) => item.kind))].sort();

describe("다시 이어지면 놓친 글만 들어온다 (#8092)", () => {
  it("레일이 되쏜 글", async () => {
    rest.head = [message(id(1), 1)];
    await mount();
    await subscribeFirst();
    await replay([frame(id(2), 2), frame(id(3), 3, OTHER_2)]);
    expect(out.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(out.resume?.lastRecovered).toBe(true);
    expect(rowKinds()).toEqual(["day", "message"]);
  });

  it("꼬리를 다시 읽어 온 글: 한 쪽이 가득 차면 다음 쪽까지", async () => {
    rest.head = [message(id(1), 1)];
    await mount();
    await subscribeFirst();
    const firstPage = Array.from({ length: 50 }, (_, i) => message(id(100 + i), 100 + i, i === 0 ? OTHER : ME));
    rest.tail = [firstPage, [message(id(200), 200, ME)]];
    const readsBefore = rest.tailReads;
    await resubscribeNotRecovered();
    expect(rest.tailReads - readsBefore).toBe(2);
    expect(out.resume?.lastBackfillCount).toBe(51);
    expect(out.messages).toHaveLength(52);
    expect(rowKinds()).toEqual(["day", "message"]);
  });

  it("읽는 사이 실시간으로 먼저 온 글은 두 번 서지 않는다", async () => {
    rest.head = [message(id(1), 1)];
    await mount();
    await subscribeFirst();
    let release: (rows: unknown[]) => void = () => undefined;
    rest.tail = [new Promise<unknown[]>((resolve) => { release = resolve; })];
    await act(async () => {
      rail.handlers?.onSubscribed({ recovered: false });
    });
    await live(frame(id(2).toUpperCase(), 2));
    await act(async () => {
      release([message(id(2), 2)]);
    });
    await tick();
    expect(out.messages.map((m) => m.seq)).toEqual([1, 2]);
  });
});
