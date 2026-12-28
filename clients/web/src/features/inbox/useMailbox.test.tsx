// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { parseInboxPage } from "@momo/core/features/inbox/serverInbox";
import { isEntryExcludedByRenotify } from "@momo/core/features/timeline/mentionRenotify";
import type { MailboxEntry, MailboxFilter } from "@momo/core/features/inbox/mailbox";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { useMailbox, useMailboxReadActions, type Mailbox } from "./useMailbox";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const BOT = "00000000-0000-7000-8000-000000000301";
const CH = "00000000-0000-7000-8000-000000000201";
const DM = "00000000-0000-7000-8000-000000000401";

const api = vi.hoisted(() => ({
  fetchInbox: vi.fn(),
  fetchMessages: vi.fn(),
  fetchThreadReplies: vi.fn(),
  markInboxItemRead: vi.fn(),
  markInboxReadAll: vi.fn(),
  markFollowedThreadsRead: vi.fn(),
  advertiseReadState: vi.fn(),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchInbox: api.fetchInbox,
  fetchMessages: api.fetchMessages,
  fetchThreadReplies: api.fetchThreadReplies,
  markInboxItemRead: api.markInboxItemRead,
  markInboxReadAll: api.markInboxReadAll,
  markFollowedThreadsRead: api.markFollowedThreadsRead,
}));
vi.mock("@/features/chat/advertiseReadState", () => ({
  advertiseReadState: api.advertiseReadState,
}));

const offlineState = vi.hoisted(() => ({ value: false }));
vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => offlineState.value,
}));

const channelsValue: {
  data?: { id: string; kind?: string; name: string | null; archivedAtMs?: number }[];
  groups: {
    channels: { id: string; kind?: string; name: string }[];
    dms: { id: string; kind?: string; name: string | null }[];
  };
  isPending?: boolean;
  isLoading: boolean;
  isError: boolean;
  refetch?: () => Promise<{ isError: boolean }>;
} = {
  groups: {
    channels: [{ id: CH, kind: "public", name: "agent-lab" }],
    dms: [{ id: DM, kind: "dm", name: null }],
  },
  isPending: false,
  isLoading: false,
  isError: false,
};
// 채널 읽음 위치 투영(`useReadStates`)의 가짜. 시험이 위치를 갈아 끼운다(#5345). 비어 있으면 「위치를 모른다」이다.
const readStatesValue = {
  byChannel: new Map<string, { lastReadSeq: number }>(),
  data: [],
  isLoading: false,
  dataUpdatedAt: 0,
  refetch: () => undefined,
};
vi.mock("@/features/workspace/useWorkspace", () => ({
  useChannels: () => channelsValue,
  useReadStates: () => readStatesValue,
  applyReadStateToCache: () => undefined,
  applyFollowedThreadShareToCache: () => undefined,
}));

const feedContext = {
  isLoading: false,
  directory: { members: [], byId: new Map() },
  labelFor: (id: string) => (id === CH ? "#agent-lab" : id.slice(0, 8)),
  // 서버가 준 채널 사실(`wire`)이 둘째 인자로 오면 그 사실을 이름에 새긴다: 훅이 `wire`를 안 넘기면 시험이 RED가 된다(#5696).
  placeFor: (id: string, wire?: { name: string | null; kind: string }) =>
    wire !== undefined
      ? { kind: "channel", name: `wire:${wire.name}:${wire.kind}` }
      : id === CH
        ? { kind: "channel", name: "agent-lab" }
        : { kind: "dm", names: ["서연"] },
  actorFor: (id: string) =>
    id === BOT
      ? { name: "그록봇", handle: "grokbot", isAgent: true }
      : { name: "서연", isAgent: false },
};
const needsFeed = {
  items: [],
  // `isLoading`은 채널·디렉터리가 오는 중인 것까지 센다. 원장 자신의 첫 응답 대기는 `ledgerLoading`이다.
  isLoading: false,
  ledgerLoading: false,
  error: false,
  absent: false,
  updatedAtMs: 0,
  refetch: () => undefined,
};
const mentionResults = {
  messages: [],
  allFailed: false,
  isLoading: false,
  updatedAtMs: 0,
};
vi.mock("./useInbox", () => ({
  useFeedContext: () => feedContext,
  useNeedsAction: () => needsFeed,
  useMentionMessages: () => ({ results: mentionResults }),
}));

const wireItem = (id: string, readAt: string | null = null) => ({
  id,
  kind: "reply_to_me",
  reasons: ["reply_to_me"],
  channel: { id: CH, name: "agent-lab", kind: "public" },
  message: { id: `m-${id}`, seq: 4, authorMemberId: BOT, preview: "확인했어요", deleted: false },
  quotedMessage: { id: "q", authorMemberId: ME, preview: "배포?", deleted: false },
  actorMemberId: BOT,
  createdAt: "2026-10-11T04:07:12.123456Z",
  readAt,
});

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let latest: Mailbox | null = null;
let actions: ReturnType<typeof useMailboxReadActions> | null = null;
let client: QueryClient;
/** 개인 채널 구독 손잡이(`subscribeInbox`)를 줄 때만 시험이 채운다. */
let realtimeHandle: SessionContextValue["realtime"] = null;

function Probe({ filter }: { filter: MailboxFilter }) {
  latest = useMailbox(filter);
  actions = useMailboxReadActions();
  return null;
}

function session(): SessionContextValue {
  return {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "s" },
      realtimeWebSocketUrl: "wss://x/connection/websocket",
    },
    workspaceId: WS,
    realtime: realtimeHandle,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

async function render(filter: MailboxFilter): Promise<void> {
  await act(async () => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SessionProvider, { value: session() }, createElement(Probe, { filter }))
      )
    );
  });
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}

beforeAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  latest = null;
  actions = null;
  api.fetchMessages.mockResolvedValue({ messages: [] });
  api.fetchThreadReplies.mockResolvedValue({ messages: [] });
  api.markInboxItemRead.mockResolvedValue({ id: "i1", readAtMs: 1, unreadCount: 2 });
  api.markInboxReadAll.mockResolvedValue({ marked: 3, unreadCount: 0 });
  api.advertiseReadState.mockResolvedValue({
    channelId: CH, lastReadSeq: 4, latestSeq: 4, unreadCount: 0, mentionCount: 0, markedUnreadBeforeSeq: null,
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  readStatesValue.byChannel = new Map();
  realtimeHandle = null;
  offlineState.value = false;
  channelsValue.groups = {
    channels: [{ id: CH, kind: "public", name: "agent-lab" }],
    dms: [{ id: DM, kind: "dm", name: null }],
  };
  delete channelsValue.data;
  delete channelsValue.isPending;
  channelsValue.isError = false;
  delete channelsValue.refetch;
  vi.clearAllMocks();
});

const probeCalls = () =>
  api.fetchInbox.mock.calls.filter((c) => c[1]?.limit === 1);

describe("useMailbox: 서버 투영이 정본", () => {
  beforeEach(() => {
    // fetchInbox 자리에 E2 와이어를 넣고 실제 파서를 통과시킨다.
    api.fetchInbox.mockImplementation((_ws: string, q: { cursor?: string; limit?: number }) =>
      Promise.resolve(
        parseInboxPage(
          q.limit === 1
            ? { items: [], nextCursor: null, unreadCount: 0 }
            : q.cursor === "c1"
              ? { items: [wireItem("i2", "2026-10-11T04:09:00.000001Z")], nextCursor: null, unreadCount: 5 }
              : { items: [wireItem("i1")], nextCursor: "c1", unreadCount: 5 }
        )
      )
    );
  });

  it("서버 항목을 그리고, 읽은 항목은 남고, 구 서버 조합은 한 건도 부르지 않는다", async () => {
    await render("all");
    expect(latest?.source).toBe("server");
    expect(latest?.entries.map((e) => [e.itemId, e.kind, e.unread])).toEqual([["i1", "reply", true]]);
    expect(latest?.serverUnreadCount).toBe(5);
    expect(latest?.hasMore).toBe(true);
    expect(api.fetchMessages).not.toHaveBeenCalled();
  });

  it("서버 항목의 출처는 서버가 준 채널 사실(이름·종류)을 장소 판정에 넘겨 짓는다 (#5696)", async () => {
    await render("all");
    expect(latest?.entries[0]?.source).toEqual({
      kind: "place",
      place: { kind: "channel", name: "wire:agent-lab:public" },
    });
  });

  it("더 보기는 서버가 준 커서를 그대로 보내고 읽은 항목을 이어 붙인다", async () => {
    await render("all");
    await act(async () => {
      latest?.fetchMore();
    });
    for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect(api.fetchInbox).toHaveBeenCalledWith(WS, expect.objectContaining({ cursor: "c1", filter: "all" }));
    expect(latest?.entries.map((e) => [e.itemId, e.unread])).toEqual([["i1", true], ["i2", false]]);
    expect(latest?.hasMore).toBe(false);
  });

  it("필터를 바꿔도 판별은 다시 하지 않는다: 서버 필터로 목록만 다시 묻는다", async () => {
    await render("all");
    await render("reply");
    await render("mention");
    await render("all");
    expect(probeCalls()).toHaveLength(1);
    const filters = api.fetchInbox.mock.calls.filter((c) => c[1]?.limit !== 1).map((c) => c[1].filter);
    expect(filters).toEqual(["all", "reply", "mention"]);
  });

  it("5xx는 구 서버가 아니라 장애다: 후퇴하지 않고 오류를 말한다", async () => {
    const boom = new ApiError(500, "boom");
    api.fetchInbox.mockRejectedValue(boom);
    await render("all");
    expect(latest?.source).toBe("server");
    expect(latest?.error).toBe(true);
    // #5242: 화면이 원인 문장(오프라인 / 서버에 닿지 못함 / 그 밖)을 정하도록 서버 경로의 오류 객체를 그대로 내놓는다.
    expect(latest?.failure).toBe(boom);
    expect(api.fetchMessages).not.toHaveBeenCalled();
  });
});

// 에이전트가 든 대화는 한 줄이다. 접는 규칙은 코어 `agentTalks`가 갖고, 여기는 쪽과 읽음이 그 줄에 맞는지 잰다(#8126).
describe("useMailbox: 에이전트가 든 대화 한 줄", () => {
  const said = (seq: number, over: Record<string, unknown> = {}) => ({
    ...wireItem(`a${seq}`), reasons: ["reply_to_me", "dm"], channel: { id: DM, name: null, kind: "dm" },
    message: { id: `m-a${seq}`, seq, authorMemberId: BOT, preview: `답 ${seq}`, deleted: false }, ...over,
  });
  const asked = () => api.fetchInbox.mock.calls.filter((c) => c[1]?.limit !== 1).map((c) => c[1].cursor ?? null);
  /** `pages`쪽까지는 모두 에이전트의 답이고, 마지막 쪽에만 채널의 글이 하나 있다. */
  const serve = (pages: number) =>
    api.fetchInbox.mockImplementation((_ws: string, q: { cursor?: string; limit?: number }) => {
      if (q.limit === 1) return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 }));
      const page = Number(q.cursor ?? 1);
      const answers = [0, 1, 2].map((i) => said(100 - page * 3 - i));
      return Promise.resolve(parseInboxPage({ items: page === pages ? [wireItem("room")] : answers, nextCursor: page === pages ? null : String(page + 1), unreadCount: 9 }));
    });
  beforeEach(() => {
    const agent = { id: BOT, kind: "agent", status: "active", displayName: "그록봇", handle: "grokbot" };
    feedContext.directory = { members: [agent], byId: new Map([[BOT, agent]]) } as never;
    channelsValue.groups.dms = [{ id: DM, kind: "dm", name: null, memberIds: [ME, BOT] } as never];
  });
  afterEach(() => { feedContext.directory = { members: [], byId: new Map() }; });

  it("한 쪽이 통째로 한 대화여도 뒤에 있는 글이 「더 보기」 없이 선다", async () => {
    serve(3);
    await render("all");
    expect(latest?.entries.map((e) => e.key)).toEqual([`dm:${DM}`, "inbox:room"]);
    expect(latest?.entries[0]?.unreadCount).toBe(6);
    expect(latest?.hasMore).toBe(false);
  });

  it("끝없이 읽지 않는다: 다섯 쪽에서 멈추고, 「더 보기」를 누르면 다시 다섯 쪽까지다", async () => {
    serve(40);
    await render("all");
    expect(asked()).toEqual([null, "2", "3", "4", "5"]);
    expect(latest?.hasMore).toBe(true);
    await act(async () => { latest?.fetchMore(); });
    await render("all");
    expect(asked()).toHaveLength(10);
  });

  it("접힌 것이 없으면 한 쪽만 읽는다", async () => {
    feedContext.directory = { members: [], byId: new Map() };
    serve(3);
    await render("all");
    expect(asked()).toEqual([null]);
  });

  it("읽음은 답 하나가 아니라 대화의 읽은 자리를 마지막 답까지 올린다. 보는 동안 온 답은 조용히 올린다", async () => {
    serve(3);
    await render("all");
    const talk = latest!.entries[0]!;
    await act(async () => { await actions!.markRead(talk); });
    await act(async () => { await actions!.markRead(talk, "arrival_flush"); });
    expect(api.advertiseReadState.mock.calls).toEqual([[WS, DM, 97, "mark_read_menu"], [WS, DM, 97, "arrival_flush"]]);
    expect(api.markInboxItemRead).not.toHaveBeenCalled();
  });

  it("읽은 자리가 접힌 답을 모두 지나면 줄이 읽히고, 서버가 센 수에서도 접힌 만큼 빠진다", async () => {
    serve(3);
    readStatesValue.byChannel = new Map([[DM, { lastReadSeq: 97 }]]);
    await render("all");
    expect(latest?.entries[0]).toMatchObject({ key: `dm:${DM}`, unread: false, unreadCount: 0 });
    expect(latest?.serverUnreadCount).toBe(3);
  });
});

// 처리할 일(승인)은 투영에 저장되지 않아 승인 원장은 투영과 **따로** 오고 따로 실패하고 따로 늦다(#5092
// D2·D3). 투영만 비어 있고 원장이 실패했거나 늦다면 「비어 있어요」는 대기 중인 승인을 모르는 채 하는 말이다.
describe("useMailbox: 승인 원장은 투영과 따로 실패하고 따로 늦는다 (#5092)", () => {
  beforeEach(() => {
    api.fetchInbox.mockResolvedValue({ items: [], nextCursor: null, unreadCount: 0 });
  });
  afterEach(() => {
    needsFeed.error = false;
    needsFeed.isLoading = false;
    needsFeed.ledgerLoading = false;
    needsFeed.absent = false;
    needsFeed.updatedAtMs = 0;
  });

  // 승인이 섞이는 탭(전체·안 읽음·처리할 일)과 아닌 탭. 원장의 말(오류·로딩)은 앞의 셋에만 걸린다(#5116).
  const WITH_TASKS = ["all", "unread", "task"] as const;
  const WITHOUT_TASKS = ["mention", "reply", "dm", "thread"] as const;

  it("원장이 5xx이면 투영이 비어 있어도 서버 경로가 오류를 말한다", async () => {
    needsFeed.error = true;
    for (const filter of WITH_TASKS) {
      await render(filter);
      expect(latest?.source, filter).toBe("server");
      expect(latest?.entries, filter).toEqual([]);
      expect(latest?.error, filter).toBe(true);
    }
  });

  it("승인이 섞이지 않는 탭은 원장이 실패해도 오류를 말하지 않는다 (#5116)", async () => {
    needsFeed.error = true;
    for (const filter of WITHOUT_TASKS) {
      await render(filter);
      expect(latest?.source, filter).toBe("server");
      expect(latest?.error, filter).toBe(false);
    }
  });

  it("원장 404(미제공)는 장애가 아니다: 오류가 아니라 tasksAbsent로 말한다", async () => {
    needsFeed.error = true;
    needsFeed.absent = true;
    await render("task");
    expect(latest?.error).toBe(false);
    expect(latest?.tasksAbsent).toBe(true);
  });

  it("원장이 첫 응답을 기다리는 동안은 투영이 이미 답했어도 서버 경로가 로딩이다", async () => {
    needsFeed.ledgerLoading = true;
    for (const filter of WITH_TASKS) {
      await render(filter);
      expect(latest?.source, filter).toBe("server");
      expect(latest?.isLoading, filter).toBe(true);
    }
  });

  it("승인이 섞이지 않는 탭은 원장을 기다리지 않는다 (#5116)", async () => {
    needsFeed.ledgerLoading = true;
    for (const filter of WITHOUT_TASKS) {
      await render(filter);
      expect(latest?.source, filter).toBe("server");
      expect(latest?.isLoading, filter).toBe(false);
    }
  });

  it("채널·디렉터리가 오는 중인 것은 세지 않는다: 원장이 답했으면 로딩이 아니다 (#5116)", async () => {
    needsFeed.isLoading = true; // 컨텍스트(채널·디렉터리)가 아직 온다. 원장 자신은 답했다.
    needsFeed.ledgerLoading = false;
    for (const filter of WITH_TASKS) {
      await render(filter);
      expect(latest?.isLoading, filter).toBe(false);
    }
  });

  it("원장이 답했다는 사실(ledgerAnswered)은 성공한 응답이 있을 때만 참이다 (#5116)", async () => {
    await render("all");
    expect(latest?.ledgerAnswered, "아직 한 번도 답하지 않음").toBe(false);

    needsFeed.updatedAtMs = 1_800_000_000_000;
    await render("all");
    expect(latest?.ledgerAnswered, "성공한 답이 있음").toBe(true);

    needsFeed.absent = true;
    await render("all");
    expect(latest?.ledgerAnswered, "미제공(404)이면 없음이 답이 아니다").toBe(false);
    needsFeed.absent = false;

    // 투영이 답하지 못해 목록 자체를 비운 동안: 승인이 목록에 없는 것은 원장의 답이 아니다.
    // (앞에서 받아 둔 투영 캐시가 목록을 살리지 않도록 새 캐시·새 루트로 다시 묻는다. 훅은 처음 만난
    // QueryClient를 붙들어서 Provider의 client만 바꿔서는 캐시가 바뀌지 않는다.)
    await act(async () => root?.unmount());
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(host as HTMLElement);
    api.fetchInbox.mockRejectedValue(new ApiError(500, "boom"));
    await render("task");
    expect(latest?.error).toBe(true);
    expect(latest?.entries).toEqual([]);
    expect(latest?.ledgerAnswered, "목록을 비운 동안").toBe(false);
  });
});

describe("useMailbox: 구 서버(404) 후퇴", () => {
  beforeEach(() => {
    api.fetchInbox.mockRejectedValue(new ApiError(404, "not found"));
  });

  it("판별은 한 번만 하고(탭을 오가도 /inbox는 1회), 클라이언트 조합이 DM을 읽는다", async () => {
    await render("all");
    await render("mention");
    await render("dm");
    await render("all");
    expect(api.fetchInbox).toHaveBeenCalledTimes(1);
    expect(latest?.source).toBe("composed");
    expect(latest?.hasMore).toBe(false);
    // 구 서버 경로는 원천이 여럿이라 오류 객체 하나로 말할 수 없다(#5242): 화면은 기기 상태만으로 원인을 정한다.
    expect(latest?.failure).toBeNull();
    // 조합이 실제로 돈다: DM 채널의 최근 메시지를 읽는다.
    expect(api.fetchMessages).toHaveBeenCalledWith(WS, DM, { limit: 20 });
  });
});

describe("useMailbox: 구 서버 경로의 출처 (#5696)", () => {
  const msgOf = (over: Record<string, unknown>) => ({
    id: "m-x",
    channelId: CH,
    seq: 3,
    hlcTs: 1,
    hlcCount: 0,
    type: "text",
    body: "본문",
    createdAtMs: Date.now() - 60_000,
    authorMemberId: ME,
    ...over,
  });
  beforeEach(() => {
    api.fetchInbox.mockRejectedValue(new ApiError(404, "not found"));
  });
  afterEach(() => {
    mentionResults.messages = [];
  });

  it("스레드 안(rootId)의 멘션은 「스레드 · #채널」, 루트 없는 멘션은 「#채널」로 선다", async () => {
    (mentionResults as { messages: unknown[] }).messages = [
      msgOf({ id: "m-in-thread", authorMemberId: BOT, rootId: "m-root", seq: 5 }),
      msgOf({ id: "m-plain", authorMemberId: BOT, seq: 6 }),
    ];
    await render("mention");
    const byId = Object.fromEntries((latest?.entries ?? []).map((e) => [e.messageId, e.source]));
    const place = { kind: "channel", name: "agent-lab" };
    expect(byId["m-in-thread"]).toEqual({ kind: "thread", place });
    expect(byId["m-plain"]).toEqual({ kind: "place", place });
  });

  it("스레드 줄과 DM 줄은 채널·DM 각자의 장소를 받는다", async () => {
    readStatesValue.byChannel = new Map([[CH, { lastReadSeq: 1, latestSeq: 9 }]]) as never;
    api.fetchMessages.mockImplementation((_ws: string, channelId: string) =>
      Promise.resolve({
        messages:
          channelId === CH
            ? [
                msgOf({
                  id: "m-root",
                  thread: { reply_count: 1, last_reply_seq: 9, last_reply_at: Date.now() - 1000 },
                }),
              ]
            : [msgOf({ id: "m-dm", channelId: DM, authorMemberId: BOT, seq: 4 })],
      })
    );
    await render("all");
    const byKey = Object.fromEntries((latest?.entries ?? []).map((e) => [e.key, e.source]));
    expect(byKey["thread:m-root"]).toEqual({
      kind: "thread",
      place: { kind: "channel", name: "agent-lab" },
    });
    expect(byKey[`dm:${DM}`]).toEqual({ kind: "place", place: { kind: "dm", names: ["서연"] } });
  });
});

describe("읽음 처리: 서버 항목은 PUT, 구 서버 항목은 채널 커서", () => {
  const base: MailboxEntry = {
    key: "k", kind: "mention", channelId: CH, channelLabel: "#a", typeLabel: "멘션",
    source: { kind: "place", place: { kind: "channel", name: "a" } }, actor: "서연", actorIsAgent: false, preview: "p", atMs: 0, timeLabel: "방금",
    unread: true, unreadCount: 0, seq: 4, reason: "r",
  };

  beforeEach(() => {
    api.fetchInbox.mockResolvedValue({ items: [], nextCursor: null, unreadCount: 0 });
  });

  it("itemId가 있으면 PUT read만 보내고 채널 읽음 위치는 건드리지 않는다", async () => {
    await render("all");
    await act(async () => {
      await actions?.markRead({ ...base, itemId: "i1" });
    });
    expect(api.markInboxItemRead).toHaveBeenCalledWith(WS, "i1");
    expect(api.advertiseReadState).not.toHaveBeenCalled();
  });

  it("itemId가 없으면 채널 커서를 올린다(구 서버)", async () => {
    await render("all");
    await act(async () => {
      await actions?.markRead(base);
    });
    expect(api.advertiseReadState).toHaveBeenCalledWith(WS, CH, 4, "mark_read_menu");
    expect(api.markInboxItemRead).not.toHaveBeenCalled();
  });

  it("모두 읽음은 read-all에 현재 탭의 서버 필터를 보낸다", async () => {
    await render("all");
    await act(async () => {
      await actions?.markAllRead("reply");
    });
    expect(api.markInboxReadAll).toHaveBeenCalledWith(WS, { filter: "reply" });
  });

  it("모두 읽음은 팀 기억 알림도 읽으므로 「나에게 필요한 일」의 수도 다시 읽는다 (#8126)", async () => {
    await render("all");
    const key = projectQueryKeys.confirmations(WS);
    client.setQueryData(key, { confirmations: [], arrivals: [] });
    await act(async () => { await actions?.markAllRead("all"); });
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  // 메뉴 막대 「모두 읽음 처리」(#5195). 인박스의 read-all은 항목만 읽음으로 하고 채널 위치와 `mention_count`를 그대로 두어서
  // (ADR-0199 D3) 독 배지와 메뉴 막대의 점이 안 꺼진다. 그래서 채널마다 읽음 위치를 올린다 — 사유는 「읽음 처리」 메뉴와 같다.
  it("채널마다 읽음 위치를 올리고, 한 채널의 실패는 나머지를 멈추지 않으며 실패를 센다. 동시에 4개까지다", async () => {
    await render("all");
    let inFlight = 0;
    let peak = 0;
    api.advertiseReadState.mockImplementation(async (_ws: string, channelId: string, seq: number) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;
      if (channelId === "ch-bad") throw new Error("down");
      return { channelId, lastReadSeq: seq, latestSeq: seq, unreadCount: 0, mentionCount: 0, markedUnreadBeforeSeq: null };
    });
    const targets = [
      ...Array.from({ length: 7 }, (_, i) => ({ channelId: `ch-${i}`, seq: 10 + i })),
      { channelId: "ch-bad", seq: 3 },
    ];
    let result: { marked: number; failed: number } | undefined;
    await act(async () => {
      result = await actions?.markChannelsRead(targets);
    });
    expect(api.advertiseReadState.mock.calls.map((c) => [c[1], c[2], c[3]]).sort()).toEqual(
      targets.map((t) => [t.channelId, t.seq, "mark_read_menu"]).sort()
    );
    expect(result).toEqual({ marked: 7, failed: 1 });
    expect(peak).toBe(4);
    // 인박스 항목만 읽는 길이 아니다: 그 길은 점을 못 끈다.
    expect(api.markInboxReadAll).not.toHaveBeenCalled();
    expect(api.markInboxItemRead).not.toHaveBeenCalled();
  });
});

// 메뉴 막대 「모두 읽음 처리」의 스레드 몫(#5690, 서버 #5689). 채널 위치·받은함 항목은 건드리지 않고 스레드 읽음 길만 부른다.
describe("useMailboxReadActions.markFollowedThreads (#5690)", () => {
  const page = (over: object) => ({ readStates: [], markedThreadCount: 0, hasMore: false, ...over });

  it("hasMore가 거짓이 될 때까지 같은 요청을 되부르고, 채널 읽음·인박스 읽음 길은 부르지 않는다", async () => {
    await render("all");
    api.markFollowedThreadsRead
      .mockResolvedValueOnce(page({ markedThreadCount: 100, hasMore: true }))
      .mockResolvedValueOnce(page({ markedThreadCount: 7, hasMore: false }));
    let result: { marked: number; outcome: string } | undefined;
    await act(async () => {
      result = await actions?.markFollowedThreads();
    });
    expect(api.markFollowedThreadsRead).toHaveBeenCalledTimes(2);
    expect(api.markFollowedThreadsRead).toHaveBeenCalledWith(WS);
    expect(result).toEqual({ marked: 107, outcome: "done" });
    expect(api.advertiseReadState).not.toHaveBeenCalled();
    expect(api.markInboxReadAll).not.toHaveBeenCalled();
    expect(api.markInboxItemRead).not.toHaveBeenCalled();
  });

  it("hasMore가 계속 참이어도 상한(10번)에서 멈추고 partial로 알린다", async () => {
    await render("all");
    api.markFollowedThreadsRead.mockResolvedValue(page({ markedThreadCount: 100, hasMore: true }));
    let result: { marked: number; outcome: string } | undefined;
    await act(async () => {
      result = await actions?.markFollowedThreads();
    });
    expect(api.markFollowedThreadsRead).toHaveBeenCalledTimes(10);
    expect(result).toEqual({ marked: 1000, outcome: "partial" });
  });

  it("서버가 이 길을 모르면(404) unsupported이고 던지지 않는다. 그 밖의 실패는 failed로 남기고 다시 누를 수 있다", async () => {
    await render("all");
    api.markFollowedThreadsRead.mockRejectedValueOnce(new ApiError(404, "nf"));
    let result: { marked: number; outcome: string } | undefined;
    await act(async () => {
      result = await actions?.markFollowedThreads();
    });
    expect(result).toEqual({ marked: 0, outcome: "unsupported" });
    api.markFollowedThreadsRead.mockRejectedValueOnce(new Error("down"));
    await act(async () => {
      result = await actions?.markFollowedThreads();
    });
    expect(result).toEqual({ marked: 0, outcome: "failed" });
    api.markFollowedThreadsRead.mockResolvedValueOnce(page({ markedThreadCount: 2 }));
    await act(async () => {
      result = await actions?.markFollowedThreads();
    });
    expect(result).toEqual({ marked: 2, outcome: "done" });
  });
});

// =============================================================================
// 점은 항목 읽음과 채널 읽음 위치를 합쳐 정한다 (#5345, #5331의 웹 판). 규칙은 코어 `isServerItemUnread`다.
//
// 서버는 위치가 전진하는 트랜잭션에서 그 채널의 `seq <= 위치` 항목을 읽음으로 채우지만 그 일은 서버 안에서 끝나서, 이미 받아 둔
// 목록은 그 전 스냅샷으로 남는다(대화를 읽고 15초 안에 받은함으로 돌아오거나 다른 기기가 대화를 읽는 경우). 아래 시험의 가짜 서버는
// 그 스냅샷을 `snapshot()`으로 돌려주고, 위치는 `readStatesValue`로 갈아 끼운다.
// =============================================================================
describe("useMailbox: 점은 항목 읽음과 채널 읽음 위치를 합쳐 정한다 (#5345)", () => {
  // 대문자 id: 서버 응답의 채널 id 와 읽음 위치 투영의 열쇠(`idKey` = 소문자)가 글자 크기만 다를 수 있다.
  const HEX = "0000000a-0000-7000-8000-00000000abcd";
  const OTHER = "0000000b-0000-7000-8000-00000000abcd";
  const dm = (id: string, seq: number, readAt: string | null = null, channelId = HEX) => ({
    id,
    kind: "dm",
    reasons: ["dm"],
    channel: { id: channelId.toUpperCase(), name: null, kind: "dm" },
    message: { id: `m-${id}`, seq, authorMemberId: ME, preview: `dm ${seq}`, deleted: false },
    actorMemberId: ME,
    createdAt: "2026-10-11T04:07:12.123456Z",
    readAt,
  });
  const at = (channelId: string, lastReadSeq: number) => {
    readStatesValue.byChannel = new Map([[channelId, { lastReadSeq }]]);
  };
  const listCalls = () => api.fetchInbox.mock.calls.filter((c) => c[1]?.limit !== 1);
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
  };
  const unreadOf = () => Object.fromEntries((latest?.entries ?? []).map((e) => [e.itemId, e.unread]));
  /** 가짜 서버가 이번 읽기에 돌려줄 목록. 시험이 호출 횟수로 갈라 쓴다. */
  let snapshot: (nth: number) => { items: object[]; unreadCount: number } = () => ({ items: [], unreadCount: 0 });

  beforeEach(() => {
    // 목록 읽기는 한 틱 늦게 답한다: 날아가는 동안(`isFetching`)이 한 번은 그려져야 「읽는 중이면 기다린다」와 「같은 낡음은 한 번만」
    // 가드가 실제 네트워크처럼 시험된다(즉시 풀리는 가짜는 읽는 중 상태가 렌더되지 않아 되풀이가 일어날 길이 없다).
    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number }) => {
      const page = parseInboxPage(
        q.limit === 1
          ? { items: [], nextCursor: null, unreadCount: 0 }
          : { ...snapshot(listCalls().length), nextCursor: null }
      );
      return q.limit === 1 ? Promise.resolve(page) : new Promise((resolve) => setTimeout(() => resolve(page), 10));
    });
  });

  it("위치가 항목에 닿았으면 점이 없고, 못 미치면 남고, 위치를 모르면 항목의 readAt만 본다 (같은 대화의 항목 셋 · 읽은 항목은 점이 다시 켜지지 않는다)", async () => {
    snapshot = () => ({
      items: [
        dm("i3", 3),
        dm("i2", 2),
        dm("i1", 1),
        dm("done", 9, "2026-10-11T04:09:00.000001Z"),
        dm("other", 5, null, OTHER),
      ],
      unreadCount: 4,
    });
    await render("all");
    expect(unreadOf(), "위치를 모른다").toEqual({ i3: true, i2: true, i1: true, done: false, other: true });

    at(HEX, 2);
    await render("all");
    expect(unreadOf(), "위치 2: seq 2 는 닿았고 seq 3 은 못 미쳤다. 위치 밖의 읽은 항목·다른 채널은 그대로").toEqual({
      i3: true,
      i2: false,
      i1: false,
      done: false,
      other: true,
    });
  });

  it("낡은 항목이 있으면 목록을 한 번만 다시 읽고, 서버가 읽음으로 답하면 수도 서버를 따른다", async () => {
    snapshot = (nth) =>
      nth <= 1
        ? { items: [dm("i3", 3), dm("i2", 2), dm("other", 5, null, OTHER)], unreadCount: 3 }
        : {
            items: [
              dm("i3", 3, "2026-10-11T04:09:00.000001Z"),
              dm("i2", 2, "2026-10-11T04:09:00.000001Z"),
              dm("other", 5, null, OTHER),
            ],
            unreadCount: 1,
          };
    at(HEX, 3);
    await render("all");
    await settle();
    expect(listCalls(), "처음 읽기 + 낡은 항목을 알아챈 뒤의 다시 읽기, 그 뒤로는 없다").toHaveLength(2);
    expect(unreadOf()).toEqual({ i3: false, i2: false, other: true });
    expect(latest?.serverUnreadCount).toBe(1);
  });

  it("서버가 다시 읽은 답에서도 안 읽음이라 하면 같은 낡음으로는 더 읽지 않는다 (수는 점을 따라간다) · 위치가 더 전진하면 그때 다시 읽는다", async () => {
    snapshot = () => ({
      items: [dm("i4", 4), dm("i3", 3), dm("i2", 2), dm("other", 5, null, OTHER)],
      unreadCount: 4,
    });
    at(HEX, 3);
    await render("all");
    await settle();
    expect(listCalls(), "같은 낡음(i2·i3)으로는 한 번만").toHaveLength(2);
    expect(unreadOf(), "점은 위치를 따른다: i4(seq 4)와 다른 채널만 남는다").toEqual({ i4: true, i3: false, i2: false, other: true });
    expect(latest?.serverUnreadCount, "서버가 센 4 에서 점이 꺼진 낡은 항목 둘을 뺀다").toBe(2);

    at(HEX, 4);
    await render("all");
    await settle();
    expect(listCalls(), "낡은 항목이 늘었다(i4): 그때 한 번 더").toHaveLength(3);
    expect(latest?.serverUnreadCount).toBe(1);
  });

  it("마운트 재조회가 오는 중이면 그 답을 기다린다: 받아 둔 낡은 목록이 있어도 읽기를 끊고 다시 시작하지 않는다", async () => {
    const cached = parseInboxPage({ items: [dm("i2", 2), dm("i1", 1)], nextCursor: null, unreadCount: 2 });
    // `STALE_MS`(15초)를 넘긴 목록: 마운트가 다시 읽는다.
    client.setQueryData(["inbox", WS, "all"], { pages: [cached], pageParams: [undefined] }, { updatedAt: Date.now() - 60_000 });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number }) =>
      q.limit === 1
        ? Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 }))
        : gate.then(() =>
            parseInboxPage({
              items: [dm("i2", 2, "2026-10-11T04:09:00.000001Z"), dm("i1", 1, "2026-10-11T04:09:00.000001Z")],
              nextCursor: null,
              unreadCount: 0,
            })
          )
    );
    at(HEX, 2);
    await render("all");
    await settle();
    expect(listCalls(), "마운트의 읽기 하나가 날아가는 중").toHaveLength(1);
    expect(unreadOf(), "받아 둔 목록도 위치를 따라 이미 점이 없다").toEqual({ i2: false, i1: false });
    await act(async () => { release(); });
    await settle();
    expect(listCalls(), "그 답이 오면 더 읽을 것이 없다").toHaveLength(1);
    expect(latest?.serverUnreadCount).toBe(0);
  });

  // 안 맞던 길이 아니다: 다른 기기가 항목 하나만 읽음으로 누르면 서버가 `inbox_item.read`를 내고 웹은 이미 그 신호로 목록을 다시 읽는다.
  // 같은 규칙으로 다루지 않으니 이 길이 바뀌지 않았음을 고정한다.
  it("다른 기기가 항목 하나만 읽음으로 누른 신호(inbox_item.read)를 받으면 목록을 다시 읽는다 (원래 맞던 길)", async () => {
    let onEvent: (event: { type: string; itemId?: string }) => void = () => undefined;
    realtimeHandle = {
      subscribeInbox: (_memberId: string, handlers: { onEvent: typeof onEvent }) => {
        onEvent = handlers.onEvent;
        return () => undefined;
      },
    } as unknown as SessionContextValue["realtime"];
    snapshot = (nth) => ({
      items: [dm("only", 7, nth <= 1 ? null : "2026-10-11T04:09:00.000001Z")],
      unreadCount: nth <= 1 ? 1 : 0,
    });
    await render("all");
    expect(unreadOf()).toEqual({ only: true });
    await act(async () => { onEvent({ type: "inbox_item.read", itemId: "only" }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    await settle();
    expect(listCalls()).toHaveLength(2);
    expect(unreadOf()).toEqual({ only: false });
    expect(latest?.serverUnreadCount).toBe(0);
  });

  it("보안 대조(High 2): 비공개 채널을 떠난 뒤 받은함 재조회가 늦거나 실패(500)해 이전 자료가 남아도 신호를 즉시 숨기고 캐시에서도 뺀다", async () => {
    const PRIV = "00000000-0000-7000-8000-000000000299";
    const prevData = channelsValue.data;
    const prevChannels = channelsValue.groups.channels;
    const prevError = channelsValue.isError;
    const prevPending = channelsValue.isPending;

    const privChannel = { id: PRIV, kind: "private", name: "secret-ops" };
    const pubChannel = { id: CH, kind: "public", name: "agent-lab" };
    const stalePage = parseInboxPage({
      items: [],
      nextCursor: null,
      unreadCount: 2,
      signalItems: [
        {
          id: "row-priv",
          signalId: "sig-priv",
          installationId: "wh-priv",
          channelId: PRIV,
          channelName: "secret-ops",
          messageId: "msg-priv",
          messageSeq: 12,
          addressLabel: "비공개 경고",
          assignedHumanId: ME,
          status: "paused",
          severity: "urgent",
          automationStage: "pull_request",
          summary: "비공개 방 장애",
          createdAt: "2026-10-11T03:00:00Z",
          prUrl: "https://github.com/acme/oort/pull/901",
          automationPaused: true,
        },
        {
          id: "row-pub",
          signalId: "sig-pub",
          installationId: "wh-pub",
          channelId: CH,
          channelName: "agent-lab",
          messageId: "msg-pub",
          messageSeq: 15,
          addressLabel: "공개 경고",
          assignedHumanId: ME,
          status: "failed",
          severity: "normal",
          automationStage: "triage_and_work",
          summary: "공개 방 실패",
          createdAt: "2026-10-11T03:05:00Z",
        },
      ],
    });

    try {
      // 1) 양성 대조: 비공개 채널 멤버일 때는 두 신호가 모두 보인다.
      channelsValue.data = [privChannel, pubChannel];
      channelsValue.groups.channels = [privChannel, pubChannel];
      channelsValue.isPending = false;
      channelsValue.isError = false;

      let failList = false;
      api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number }) => {
        if (q.limit === 1) {
          return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 }));
        }
        if (failList) {
          return Promise.reject(new ApiError(500, "inbox refresh failed"));
        }
        return Promise.resolve(stalePage);
      });

      await render("all");
      await settle();
      expect(latest?.signalItems?.map((s) => s.signalId)).toEqual(["sig-priv", "sig-pub"]);

      // 2) 비공개 채널을 떠남(채널 목록에서 빠짐) + 받은함 재조회 실패(500)로 이전 query.data가 남는 상황.
      failList = true;
      channelsValue.data = [pubChannel];
      channelsValue.groups.channels = [pubChannel];
      await act(async () => {
        latest?.refetch();
      });
      await render("all");
      await settle();

      // 비공개 채널 신호는 즉시 빠지고, 남아 있는 공개 채널 신호만 유지된다.
      expect(latest?.signalItems?.map((s) => s.signalId)).toEqual(["sig-pub"]);
      // 캐시된 이전 받은함 자료에서도 비공개 채널 신호가 제거됐다.
      const cached = client.getQueryData<{ pages: Array<{ signalItems?: Array<{ signalId: string }> }> }>([
        "inbox",
        WS,
        "all",
      ]);
      expect(cached?.pages[0]?.signalItems?.map((s) => s.signalId)).toEqual(["sig-pub"]);
    } finally {
      channelsValue.data = prevData;
      channelsValue.groups.channels = prevChannels;
      channelsValue.isError = prevError;
      channelsValue.isPending = prevPending;
    }
  });
});

describe("useMailbox: 다시 알림 보안 격리 · 오프라인/권한 거절/접근 상실/복구 · 만료 · 읽음 재확인 (#7509)", () => {
  const CH_PRIV = "00000000-0000-7000-8000-000000000299";
  const MSG_PRIV = "00000000-0000-7000-8000-000000005001";
  const MSG_PRIV_OTHER = "00000000-0000-7000-8000-000000005002";
  const MSG_PUB = "00000000-0000-7000-8000-000000005003";
  const ITEM_PRIV = "00000000-0000-7000-8000-000000006001";
  const ITEM_PRIV_OTHER = "00000000-0000-7000-8000-000000006002";
  const ITEM_PUB = "00000000-0000-7000-8000-000000006003";

  function makeRenotifyPage(nowMs: number, options: { expiresInMs?: number; includeItems?: boolean } = {}) {
    const expiresAt = new Date(nowMs + (options.expiresInMs ?? 3_600_000)).toISOString();
    const requestedAt = new Date(nowMs - 60_000).toISOString();
    return parseInboxPage({
      items:
        options.includeItems === false
          ? []
          : [
              {
                id: ITEM_PRIV,
                kind: "mention",
                reasons: ["mention"],
                channel: { id: CH_PRIV, name: "private-room", kind: "private" },
                message: {
                  id: MSG_PRIV,
                  seq: 11,
                  authorMemberId: BOT,
                  preview: "비공개 채널 재알림 미리보기",
                  deleted: false,
                },
                actorMemberId: BOT,
                createdAt: requestedAt,
                readAt: null,
              },
              {
                id: ITEM_PRIV_OTHER,
                kind: "mention",
                reasons: ["mention"],
                channel: { id: CH_PRIV, name: "private-room", kind: "private" },
                message: {
                  id: MSG_PRIV_OTHER,
                  seq: 12,
                  authorMemberId: BOT,
                  preview: "비공개 채널 다른 미리보기",
                  deleted: false,
                },
                actorMemberId: BOT,
                createdAt: requestedAt,
                readAt: null,
              },
              {
                id: ITEM_PUB,
                kind: "mention",
                reasons: ["mention"],
                channel: { id: CH, name: "agent-lab", kind: "public" },
                message: {
                  id: MSG_PUB,
                  seq: 20,
                  authorMemberId: BOT,
                  preview: "공개 채널 일반 미리보기",
                  deleted: false,
                },
                actorMemberId: BOT,
                createdAt: requestedAt,
                readAt: null,
              },
            ],
      nextCursor: null,
      unreadCount: 3,
      mentionRenotify: {
        inboxItemId: ITEM_PRIV,
        messageId: MSG_PRIV,
        channelId: CH_PRIV,
        requesterMemberId: BOT,
        requestedAt,
        expiresAt,
      },
    });
  }

  it("같은 캐시에서 정상 표시 → 오프라인 → 재연결 미응답 → 403 권한 거절 → 채널 접근 상실 → 정상 복귀를 지킨다", async () => {
    const now = Date.now();
    let inboxMode: "ok" | "hold" | "forbid" = "ok";
    let releaseHeld!: () => void;
    let channelsHasPrivate = true;
    const syncChannels = () => {
      const list = channelsHasPrivate
        ? [{ id: CH, name: "agent-lab" }, { id: CH_PRIV, name: "private-room" }]
        : [{ id: CH, name: "agent-lab" }];
      channelsValue.groups = { channels: list, dms: [{ id: DM, name: null }] };
      channelsValue.data = [...list, { id: DM, name: null }];
      channelsValue.isPending = false;
      channelsValue.isError = false;
    };
    syncChannels();
    channelsValue.refetch = vi.fn(async () => {
      syncChannels();
      return { isError: false };
    });

    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number }) => {
      if (q.limit === 1) {
        return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 }));
      }
      if (inboxMode === "forbid") {
        return Promise.reject(new ApiError(403, "forbidden"));
      }
      if (inboxMode === "hold") {
        return new Promise((resolve) => {
          releaseHeld = () => resolve(makeRenotifyPage(now));
        });
      }
      return Promise.resolve(makeRenotifyPage(now));
    });

    // 1. 정상 표시: 상단 재알림 보이고, 일반 목록에서 중복 제거되며, 공개 줄·읽음 수 유지.
    await render("all");
    expect(latest?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    expect(latest?.mentionRenotify?.entry.preview).toBe("비공개 채널 재알림 미리보기");
    expect(latest?.entries.map((e) => e.itemId)).toEqual([ITEM_PRIV_OTHER, ITEM_PUB]);
    expect(latest?.serverUnreadCount).toBe(3);

    // 2. 오프라인: 상단 재알림 제거, 재알림 미리보기는 일반 줄로 돌아오지 않음, 일반 목록·읽음 수 보존.
    offlineState.value = true;
    await render("all");
    expect(latest?.mentionRenotify).toBeNull();
    expect(latest?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);
    expect(latest?.entries.some((e) => e.itemId === ITEM_PUB)).toBe(true);
    expect(latest?.serverUnreadCount).toBe(3);

    // 3. 재연결 직후 새 응답 도착 전: 이전 캐시만으로 복원되지 않음.
    inboxMode = "hold";
    offlineState.value = false;
    await render("all");
    expect(latest?.mentionRenotify).toBeNull();
    expect(latest?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);

    // 새 응답이 허용하면 복원.
    await act(async () => {
      releaseHeld();
    });
    await render("all");
    expect(latest?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 4. 권한 거절(403)로 재조회 실패: 공용 가드(#7636)가 받은편지함 캐시를 즉시 비워(fail-closed) 재알림·목록·읽음 수 모두 노출하지 않는다.
    inboxMode = "forbid";
    await act(async () => {
      latest?.refetch();
    });
    await render("all");
    expect(latest?.error).toBe(true);
    expect(latest?.mentionRenotify).toBeNull();
    expect(latest?.entries).toEqual([]);
    expect(latest?.serverUnreadCount).toBeNull();

    // 5. 채널 접근 상실(channels 목록에서 비공개 채널 제거): 비공개 채널의 모든 캐시 미리보기가 일반 줄로 돌아오지 않음.
    inboxMode = "ok";
    channelsHasPrivate = false;
    syncChannels();
    await act(async () => {
      latest?.refetch();
    });
    await render("all");
    expect(latest?.mentionRenotify).toBeNull();
    expect(latest?.entries.map((e) => e.itemId)).toEqual([ITEM_PUB]);
    expect(latest?.serverUnreadCount).toBe(3);

    // 5b. High 2: 접근 상실 상태에서 연결 끊김이 겹쳐도 비공개 채널의 두 줄은 계속 숨고 공개 줄·읽음 수는 유지.
    offlineState.value = true;
    await render("all");
    expect(latest?.mentionRenotify).toBeNull();
    expect(latest?.entries.map((e) => e.itemId)).toEqual([ITEM_PUB]);
    expect(latest?.serverUnreadCount).toBe(3);

    // 5c. High 2: 이어서 재연결 403 권한 거절·채널 조회 오류가 겹쳐도 공용 가드(#7636)가 fail-closed로 비워 비공개 채널 두 줄을 계속 숨긴다.
    inboxMode = "forbid";
    channelsValue.isError = true;
    channelsValue.refetch = vi.fn(async () => ({ isError: true }));
    offlineState.value = false;
    await render("all");
    expect(latest?.error).toBe(true);
    expect(latest?.mentionRenotify).toBeNull();
    expect(latest?.entries).toEqual([]);
    expect(latest?.serverUnreadCount).toBeNull();

    // 6. 정상 복귀: 채널 접근 복원 + 새 200 응답 → 재알림 복원.
    inboxMode = "ok";
    channelsHasPrivate = true;
    channelsValue.refetch = vi.fn(async () => {
      syncChannels();
      return { isError: false };
    });
    syncChannels();
    await act(async () => {
      latest?.refetch();
    });
    await render("all");
    expect(latest?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    expect(latest?.entries.map((e) => e.itemId)).toEqual([ITEM_PRIV_OTHER, ITEM_PUB]);
  });

  it("High 1: 같은 캐시로 받은편지함을 닫았다 15초 안에 다시 열거나 필터를 바꿔도 새 첫 쪽·채널 확인 전엔 재알림을 보이지 않는다", async () => {
    const now = Date.now();
    let inboxMode: "ok" | "hold" | "forbid" = "ok";
    let releaseHeld: (() => void) | null = null;
    let channelsMode: "ok" | "hold" | "error" = "ok";
    let releaseChannels: (() => void) | null = null;
    let firstPageCalls = 0;

    const syncChannels = () => {
      const list = [
        { id: CH, name: "agent-lab" },
        { id: CH_PRIV, name: "private-room" },
      ];
      channelsValue.groups = { channels: list, dms: [{ id: DM, name: null }] };
      channelsValue.data = [...list, { id: DM, name: null }];
      channelsValue.isPending = false;
      channelsValue.isError = channelsMode === "error";
    };
    syncChannels();
    channelsValue.refetch = vi.fn(async () => {
      if (channelsMode === "hold") {
        await new Promise<void>((resolve) => {
          releaseChannels = resolve;
        });
      }
      syncChannels();
      return { isError: channelsMode === "error" };
    });

    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number; cursor?: string }) => {
      if (q.limit === 1) {
        return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 }));
      }
      if (q.cursor === undefined) firstPageCalls += 1;
      if (inboxMode === "forbid") {
        return Promise.reject(new ApiError(403, "forbidden"));
      }
      if (inboxMode === "hold") {
        return new Promise((resolve) => {
          releaseHeld = () => resolve(makeRenotifyPage(now));
        });
      }
      return Promise.resolve(makeRenotifyPage(now));
    });

    const remount = async (filter: MailboxFilter) => {
      await act(async () => {
        root?.unmount();
      });
      root = createRoot(host!);
      latest = null;
      await render(filter);
    };
    const current = (): Mailbox | null => latest;

    // 1. 첫 진입: all · mention 두 필터 캐시를 15초 안에 채워 둔다.
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    await render("mention");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    const callsBeforeClose = firstPageCalls;

    // 2. 오프라인 상태에서 받은편지함을 닫고(unmount), 온라인으로 돌아온 뒤 같은 QueryClient 캐시로 다시 연다.
    offlineState.value = true;
    await render("all");
    expect(current()?.mentionRenotify).toBeNull();
    await act(async () => {
      root?.unmount();
    });

    // 온라인 복귀 후 새 첫 쪽 응답이 도착하기 전(hold): 15초 캐시가 남아 있어도 첫 쪽 재조회가 시작되고 재알림·미리보기는 숨는다.
    inboxMode = "hold";
    offlineState.value = false;
    await remount("all");
    expect(firstPageCalls).toBeGreaterThan(callsBeforeClose);
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);
    expect(current()?.entries.some((e) => e.itemId === ITEM_PUB)).toBe(true);
    expect(current()?.serverUnreadCount).toBe(3);

    // 새 첫 쪽 응답이 허용하면 all 필터만 복원된다.
    await act(async () => {
      releaseHeld?.();
      releaseHeld = null;
    });
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 3. 다른 필터(mention)에는 이전 마운트의 15초 캐시가 남아 있지만, all 성공으로 풀리지 않고 새 확인 응답 대기·거절 동안 숨는다.
    inboxMode = "hold";
    const callsBeforeMention = firstPageCalls;
    await render("mention");
    expect(firstPageCalls).toBeGreaterThan(callsBeforeMention);
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);

    // mention 새 응답 허용 뒤 복원.
    await act(async () => {
      releaseHeld?.();
      releaseHeld = null;
    });
    await render("mention");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 4. 다시 열었을 때 첫 쪽이 403 거절되면 공용 가드(#7636)가 이전 캐시를 비워 재알림·미리보기를 노출하지 않는다.
    inboxMode = "forbid";
    await remount("all");
    expect(current()?.error).toBe(true);
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries).toEqual([]);

    // 5. 다시 열었을 때 첫 쪽은 200이지만 채널 확인이 아직 대기 중이면 채널 확인 완료 전엔 재알림을 열지 않는다.
    inboxMode = "ok";
    channelsMode = "hold";
    await remount("all");
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);

    channelsMode = "ok";
    await act(async () => {
      releaseChannels?.();
      releaseChannels = null;
    });
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
  });

  it("만료 시각이 지나면 추가 조회 없이도 예약 타이머로 재알림을 숨긴다", async () => {
    const now = Date.now();
    channelsValue.groups = {
      channels: [{ id: CH, name: "agent-lab" }, { id: CH_PRIV, name: "private-room" }],
      dms: [{ id: DM, name: null }],
    };
    channelsValue.data = [
      { id: CH, name: "agent-lab" },
      { id: CH_PRIV, name: "private-room" },
      { id: DM, name: null },
    ];
    channelsValue.isPending = false;
    channelsValue.isError = false;

    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number }) =>
      Promise.resolve(
        q.limit === 1
          ? parseInboxPage({ items: [], nextCursor: null, unreadCount: 1 })
          : makeRenotifyPage(now, { expiresInMs: 80 })
      )
    );

    await render("all");
    expect(latest?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(latest?.mentionRenotify).toBeNull();
  });

  it("첫 쪽에 원문이 없어 순번을 모를 때 해당 채널 읽음 위치가 전진하면 서버에 다시 확인한다", async () => {
    const now = Date.now();
    channelsValue.groups = {
      channels: [{ id: CH, name: "agent-lab" }, { id: CH_PRIV, name: "private-room" }],
      dms: [{ id: DM, name: null }],
    };
    channelsValue.data = [
      { id: CH, name: "agent-lab" },
      { id: CH_PRIV, name: "private-room" },
      { id: DM, name: null },
    ];
    channelsValue.isPending = false;
    channelsValue.isError = false;
    readStatesValue.byChannel = new Map([[CH_PRIV.toLowerCase(), { lastReadSeq: 5 }]]);

    let listFetchCount = 0;
    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number }) => {
      if (q.limit === 1) {
        return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 1 }));
      }
      listFetchCount += 1;
      if (listFetchCount === 1) {
        return Promise.resolve(makeRenotifyPage(now, { includeItems: false }));
      }
      // 두 번째 조회에서는 서버가 읽음을 반영해 mentionRenotify를 비워 돌려준다.
      return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 }));
    });

    await render("all");
    expect(listFetchCount).toBe(1);
    expect(latest?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 같은 채널 읽음 위치가 5 → 15로 전진하면 서버에 다시 확인하고 재알림을 숨긴다.
    readStatesValue.byChannel = new Map([[CH_PRIV.toLowerCase(), { lastReadSeq: 15 }]]);
    await render("all");
    expect(listFetchCount).toBe(2);
    expect(latest?.mentionRenotify).toBeNull();
  });

  it("High 1 (r3): 두 쪽 이상 캐시된 상태에서 다시 열 때 둘째 쪽 대기·실패 동안 이전 재알림을 보이지 않고, 새 첫 쪽 반영 뒤에만 없애거나 허용한다", async () => {
    const now = Date.now();
    const MSG_PUB_P2 = "00000000-0000-7000-8000-000000005004";
    const ITEM_PUB_P2 = "00000000-0000-7000-8000-000000006004";
    const requestedAt = new Date(now - 60_000).toISOString();
    const expiresAt = new Date(now + 3_600_000).toISOString();

    const makePublicOnlyPage1 = (nextCursor: string | null) =>
      parseInboxPage({
        items: [
          {
            id: ITEM_PUB,
            kind: "mention",
            reasons: ["mention"],
            channel: { id: CH, name: "agent-lab", kind: "public" },
            message: {
              id: MSG_PUB,
              seq: 20,
              authorMemberId: BOT,
              preview: "공개 채널 일반 미리보기",
              deleted: false,
            },
            actorMemberId: BOT,
            createdAt: requestedAt,
            readAt: null,
          },
        ],
        nextCursor,
        unreadCount: 1,
      });

    const makeTwoPageHeadWithRenotify = (nextCursor: string) => {
      const base = makeRenotifyPage(now);
      return parseInboxPage({
        items: (base?.items ?? []).map((item) => ({
          id: item.id,
          kind: item.kind,
          reasons: item.reasons,
          channel: item.channel,
          message: item.message,
          actorMemberId: item.actorMemberId,
          createdAt: requestedAt,
          readAt: null,
        })),
        nextCursor,
        unreadCount: 3,
        mentionRenotify: {
          inboxItemId: ITEM_PRIV,
          messageId: MSG_PRIV,
          channelId: CH_PRIV,
          requesterMemberId: BOT,
          requestedAt,
          expiresAt,
        },
      });
    };

    const makePage2 = () =>
      parseInboxPage({
        items: [
          {
            id: ITEM_PUB_P2,
            kind: "mention",
            reasons: ["mention"],
            channel: { id: CH, name: "agent-lab", kind: "public" },
            message: {
              id: MSG_PUB_P2,
              seq: 19,
              authorMemberId: BOT,
              preview: "공개 채널 둘째 쪽 미리보기",
              deleted: false,
            },
            actorMemberId: BOT,
            createdAt: requestedAt,
            readAt: null,
          },
        ],
        nextCursor: null,
        unreadCount: 1,
      });

    const syncChannels = () => {
      const list = [
        { id: CH, name: "agent-lab" },
        { id: CH_PRIV, name: "private-room" },
      ];
      channelsValue.groups = { channels: list, dms: [{ id: DM, name: null }] };
      channelsValue.data = [...list, { id: DM, name: null }];
      channelsValue.isPending = false;
      channelsValue.isError = false;
    };
    syncChannels();
    channelsValue.refetch = vi.fn(async () => {
      syncChannels();
      return { isError: false };
    });

    let page1Mode: "renotify" | "public_only" = "renotify";
    let page2Mode: "ok" | "hold" | "fail" = "ok";
    let resolvePage2: (() => void) | null = null;
    let rejectPage2: ((err: Error) => void) | null = null;
    let page1Seq = 0;

    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number; cursor?: string }) => {
      if (q.limit === 1) {
        return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 }));
      }
      if (q.cursor === undefined) {
        page1Seq += 1;
        const cursor = `c-${page1Seq}`;
        return Promise.resolve(
          page1Mode === "renotify"
            ? makeTwoPageHeadWithRenotify(cursor)
            : makePublicOnlyPage1(cursor)
        );
      }
      if (page2Mode === "fail") {
        return Promise.reject(new ApiError(500, "page2 failed"));
      }
      if (page2Mode === "hold") {
        return new Promise((resolve, reject) => {
          resolvePage2 = () => resolve(makePage2());
          rejectPage2 = (err: Error) => reject(err);
        });
      }
      return Promise.resolve(makePage2());
    });

    const remount = async (filter: MailboxFilter) => {
      await act(async () => {
        root?.unmount();
      });
      root = createRoot(host!);
      latest = null;
      await render(filter);
    };
    const current = (): Mailbox | null => latest;

    // 1. 첫 마운트에서 두 쪽을 모두 읽어 캐시해 둔다(재알림 표시).
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    expect(current()?.hasMore).toBe(true);
    await act(async () => {
      current()?.fetchMore();
    });
    await render("all");
    expect(current()?.entries.map((e) => e.itemId)).toEqual([
      ITEM_PRIV_OTHER,
      ITEM_PUB,
      ITEM_PUB_P2,
    ]);
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 2. 다시 열기: 새 첫 쪽에는 재알림이 없고 공개 줄만 있으며 채널 확인도 즉시 성공, 둘째 쪽만 대기 중.
    // 옛 코드는 첫 쪽 queryFn 안에서 바로 verified를 올려 이전 query.data.pages[0]의 재알림을 되살렸다.
    page1Mode = "public_only";
    page2Mode = "hold";
    await remount("all");
    expect(resolvePage2).not.toBeNull();
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);

    // 둘째 쪽이 끝나면 새 첫 쪽·둘째 쪽이 반영되고 재알림 없이 공개 줄만 남는다.
    await act(async () => {
      resolvePage2?.();
      resolvePage2 = null;
      rejectPage2 = null;
    });
    await render("all");
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.map((e) => e.itemId)).toEqual([ITEM_PUB, ITEM_PUB_P2]);
    expect(current()?.serverUnreadCount).toBe(1);

    // 3. 대조(새로 허용된 재알림): 다시 두 쪽에 재알림을 채워 둔 뒤 재진입.
    page1Mode = "renotify";
    page2Mode = "ok";
    await remount("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 둘째 쪽이 대기 중일 때는 여전히 숨고, 둘째 쪽이 실패해도 이전 재알림이 보이지 않는다.
    page1Mode = "renotify";
    page2Mode = "hold";
    await remount("all");
    expect(resolvePage2).not.toBeNull();
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);

    await act(async () => {
      rejectPage2?.(new ApiError(500, "page2 boom"));
      resolvePage2 = null;
      rejectPage2 = null;
    });
    await render("all");
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);

    // 재시도에서 첫 쪽·둘째 쪽이 모두 완료되어 새 첫 쪽이 실제로 반영되면 그때 비로소 재알림이 열린다.
    page1Mode = "renotify";
    page2Mode = "ok";
    await act(async () => {
      current()?.refetch();
    });
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    expect(current()?.entries.map((e) => e.itemId)).toEqual([
      ITEM_PRIV_OTHER,
      ITEM_PUB,
      ITEM_PUB_P2,
    ]);

    // 4. 채널 확인 응답 역전: 먼저 보낸 성공 응답(C1)이 나중 실패 응답(C2)보다 늦게 와도 버려져야 한다.
    const pendingChannels: Array<(res: { isError: boolean }) => void> = [];
    channelsValue.refetch = vi.fn(
      () =>
        new Promise<{ isError: boolean }>((resolve) => {
          pendingChannels.push(resolve);
        })
    );
    await act(async () => {
      current()?.refetch();
    });
    await act(async () => {
      current()?.refetch();
    });
    expect(pendingChannels).toHaveLength(2);
    // 나중 요청(C2)이 먼저 실패.
    await act(async () => {
      pendingChannels[1]({ isError: true });
    });
    await render("all");
    expect(current()?.mentionRenotify).toBeNull();
    // 앞선 요청(C1)이 뒤늦게 성공으로 도착해도 세대가 지난 응답이라 버린다.
    await act(async () => {
      pendingChannels[0]({ isError: false });
    });
    await render("all");
    expect(current()?.mentionRenotify).toBeNull();
  });

  it("High 2 (r3): 받은편지함이 먼저 갱신되어 재알림과 비공개 줄이 빠진 뒤 채널 목록에서 빠져도 차단 채널과 접근 가능 집합이 이를 잡는다", async () => {
    const now = Date.now();
    const requestedAt = new Date(now - 60_000).toISOString();
    let inboxHasPrivate = true;
    let channelsHasPrivate = true;

    const syncChannels = () => {
      const list = channelsHasPrivate
        ? [
            { id: CH, name: "agent-lab" },
            { id: CH_PRIV, name: "private-room" },
          ]
        : [{ id: CH, name: "agent-lab" }];
      channelsValue.groups = { channels: list, dms: [{ id: DM, name: null }] };
      channelsValue.data = [...list, { id: DM, name: null }];
      channelsValue.isPending = false;
      channelsValue.isError = false;
    };
    syncChannels();
    channelsValue.refetch = vi.fn(async () => {
      syncChannels();
      return { isError: false };
    });

    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number }) => {
      if (q.limit === 1) {
        return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 }));
      }
      if (inboxHasPrivate) {
        return Promise.resolve(makeRenotifyPage(now));
      }
      return Promise.resolve(
        parseInboxPage({
          items: [
            {
              id: ITEM_PUB,
              kind: "mention",
              reasons: ["mention"],
              channel: { id: CH, name: "agent-lab", kind: "public" },
              message: {
                id: MSG_PUB,
                seq: 20,
                authorMemberId: BOT,
                preview: "공개 채널 일반 미리보기",
                deleted: false,
              },
              actorMemberId: BOT,
              createdAt: requestedAt,
              readAt: null,
            },
          ],
          nextCursor: null,
          unreadCount: 1,
        })
      );
    });

    await render("all");
    const selectedPrivateEntry = latest?.entries.find((e) => e.itemId === ITEM_PRIV_OTHER);
    const publicEntry = latest?.entries.find((e) => e.itemId === ITEM_PUB);
    expect(selectedPrivateEntry).toBeDefined();
    expect(publicEntry).toBeDefined();

    // 1. 받은편지함 목록이 먼저 갱신되어 비공개 채널 줄과 재알림이 모두 빠진다(채널 목록은 아직 비공개 채널 포함).
    inboxHasPrivate = false;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["inbox", WS] });
    });
    await render("all");
    expect(latest?.mentionRenotify).toBeNull();
    expect(latest?.entries.map((e) => e.itemId)).toEqual([ITEM_PUB]);

    // 2. 이어서 채널 목록에서 비공개 채널이 빠진다.
    channelsHasPrivate = false;
    syncChannels();
    await render("all");

    // 옛 코드는 재알림이 먼저 사라져 suppressedChannelIds가 비었고 isEntryExcludedByRenotify도 false였다.
    expect(latest?.suppressedChannelIds?.has(CH_PRIV.toLowerCase())).toBe(true);
    expect(latest?.accessibleChannelIds?.has(CH_PRIV.toLowerCase())).toBe(false);
    expect(latest?.accessibleChannelIds?.has(CH.toLowerCase())).toBe(true);
    expect(
      isEntryExcludedByRenotify(
        selectedPrivateEntry!,
        latest?.mentionRenotifyExclusion,
        latest?.suppressedChannelIds,
        latest?.accessibleChannelIds
      )
    ).toBe(true);
    expect(
      isEntryExcludedByRenotify(
        publicEntry!,
        latest?.mentionRenotifyExclusion,
        latest?.suppressedChannelIds,
        latest?.accessibleChannelIds
      )
    ).toBe(false);
  });

  it("High 1 (r4): 같은 화면에서 전체 조회가 403 거절되거나 재알림 없는 빈 첫 쪽을 받으면 15초 안 멘션 전환 시 이전 비공개 재알림과 미리보기를 숨기고 재확인 후에만 복원한다", async () => {
    const now = Date.now();
    type InboxMode = "ok" | "forbid" | "empty" | "hold_ok" | "hold_empty";
    let inboxMode: InboxMode = "ok";
    let releaseHeld: (() => void) | null = null;
    let firstPageCalls = 0;

    const emptyPage = () =>
      parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 });

    const syncChannels = () => {
      const list = [
        { id: CH, name: "agent-lab" },
        { id: CH_PRIV, name: "private-room" },
      ];
      channelsValue.groups = { channels: list, dms: [{ id: DM, name: null }] };
      channelsValue.data = [...list, { id: DM, name: null }];
      channelsValue.isPending = false;
      channelsValue.isError = false;
    };
    syncChannels();
    channelsValue.refetch = vi.fn(async () => {
      syncChannels();
      return { isError: false };
    });

    api.fetchInbox.mockImplementation((_ws: string, q: { limit?: number; cursor?: string }) => {
      if (q.limit === 1) {
        return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 }));
      }
      if (q.cursor === undefined) firstPageCalls += 1;
      if (inboxMode === "forbid") {
        return Promise.reject(new ApiError(403, "forbidden"));
      }
      if (inboxMode === "empty") {
        return Promise.resolve(emptyPage());
      }
      if (inboxMode === "hold_ok") {
        return new Promise((resolve) => {
          releaseHeld = () => resolve(makeRenotifyPage(now));
        });
      }
      if (inboxMode === "hold_empty") {
        return new Promise((resolve) => {
          releaseHeld = () => resolve(emptyPage());
        });
      }
      return Promise.resolve(makeRenotifyPage(now));
    });

    const current = (): Mailbox | null => latest;

    // 1. 같은 화면·온라인 상태에서 all · mention 캐시를 15초 안에 모두 채운다.
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    await render("mention");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 2. all 새로고침: 채널 확인은 성공하고 받은편지함은 403 거절(공용 가드 #7636이 범위 캐시를 fail-closed로 비운다).
    inboxMode = "forbid";
    await act(async () => {
      current()?.refetch();
    });
    await render("all");
    expect(current()?.error).toBe(true);
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries).toEqual([]);
    expect(current()?.serverUnreadCount).toBeNull();

    // 같은 화면에서 mention으로 전환(화면 닫기·연결 끊김 없음): 이전 재알림과 미리보기를 되살리지 않고 새로 확인한다.
    const callsAfterAll403 = firstPageCalls;
    await render("mention");
    expect(firstPageCalls).toBeGreaterThan(callsAfterAll403);
    expect(current()?.error).toBe(true);
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries).toEqual([]);
    expect(current()?.serverUnreadCount).toBeNull();

    // mention 새로 허용 응답 → 복원.
    inboxMode = "ok";
    await act(async () => {
      current()?.refetch();
    });
    await render("mention");
    expect(current()?.error).toBe(false);
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // all도 다시 허용 상태로 맞춘 뒤, all 403 후 mention 새 확인 응답이 대기 중일 때도 fail-closed로 숨김 유지 확인.
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    inboxMode = "forbid";
    await act(async () => {
      current()?.refetch();
    });
    await render("all");
    expect(current()?.mentionRenotify).toBeNull();

    const callsBeforeHold = firstPageCalls;
    inboxMode = "hold_ok";
    await render("mention");
    expect(firstPageCalls).toBeGreaterThan(callsBeforeHold);
    expect(releaseHeld).not.toBeNull();
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries).toEqual([]);
    expect(current()?.serverUnreadCount).toBeNull();

    await act(async () => {
      releaseHeld?.();
      releaseHeld = null;
    });
    await render("mention");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 3. 403 대신 all이 재알림 없는 빈 첫 쪽 + 안 읽은 수 0을 정상(200)으로 받은 경우.
    inboxMode = "ok";
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    inboxMode = "empty";
    await act(async () => {
      current()?.refetch();
    });
    await render("all");
    expect(current()?.error).toBe(false);
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries).toEqual([]);
    expect(current()?.serverUnreadCount).toBe(0);

    // 같은 화면에서 mention으로 전환: 새 확인 전에는 이전 비공개 재알림과 미리보기를 숨기고 일반 줄·읽음 수는 유지.
    const callsAfterAllEmpty = firstPageCalls;
    inboxMode = "hold_empty";
    await render("mention");
    expect(firstPageCalls).toBeGreaterThan(callsAfterAllEmpty);
    expect(releaseHeld).not.toBeNull();
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);
    expect(current()?.entries.some((e) => e.itemId === ITEM_PUB)).toBe(true);
    expect(current()?.serverUnreadCount).toBe(3);

    // mention 새 빈 응답 도착 후에도 계속 비노출.
    await act(async () => {
      releaseHeld?.();
      releaseHeld = null;
    });
    await render("mention");
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries).toEqual([]);
    expect(current()?.serverUnreadCount).toBe(0);

    // 새로 허용된 응답을 받으면 다시 보이고, all로 돌아가도 새 확인으로 복원된다.
    inboxMode = "ok";
    await act(async () => {
      current()?.refetch();
    });
    await render("mention");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    await render("all");
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
  });

  it("High 1 (r5): 첫 멘션 조회가 대기 중일 때 더 나중에 시작한 전체 조회가 빈 목록을 확정하면, 늦게 도착한 옛 멘션 응답이 비공개 재알림·미리보기를 되살리지 않고 새로 확인한다", async () => {
    const now = Date.now();
    let allReturnsEmpty = false;
    let mentionReverifyMode: "hold_empty" | "empty" | "ok" = "hold_empty";
    let firstPageCalls = 0;
    let mentionCalls = 0;
    let releaseFirstMention: (() => void) | null = null;
    let releaseReverifyMention: (() => void) | null = null;

    const emptyPage = () =>
      parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 });

    const syncChannels = () => {
      const list = [
        { id: CH, name: "agent-lab" },
        { id: CH_PRIV, name: "private-room" },
      ];
      channelsValue.groups = { channels: list, dms: [{ id: DM, name: null }] };
      channelsValue.data = [...list, { id: DM, name: null }];
      channelsValue.isPending = false;
      channelsValue.isError = false;
    };
    syncChannels();
    channelsValue.refetch = vi.fn(async () => {
      syncChannels();
      return { isError: false };
    });

    api.fetchInbox.mockImplementation(
      (_ws: string, q: { limit?: number; cursor?: string; filter?: string }) => {
        if (q.limit === 1) {
          return Promise.resolve(parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 }));
        }
        if (q.cursor === undefined) firstPageCalls += 1;
        if (q.filter === "mention") {
          mentionCalls += 1;
          if (mentionCalls === 1) {
            // 첫 멘션 조회: 더 나중에 시작한 전체 조회가 빈 목록을 확정한 뒤 늦게 옛 재알림으로 도착한다.
            return new Promise((resolve) => {
              releaseFirstMention = () => resolve(makeRenotifyPage(now));
            });
          }
          if (mentionReverifyMode === "hold_empty") {
            return new Promise((resolve) => {
              releaseReverifyMention = () => resolve(emptyPage());
            });
          }
          if (mentionReverifyMode === "empty") {
            return Promise.resolve(emptyPage());
          }
          return Promise.resolve(makeRenotifyPage(now));
        }
        if (allReturnsEmpty) {
          return Promise.resolve(emptyPage());
        }
        return Promise.resolve(makeRenotifyPage(now));
      }
    );

    const current = (): Mailbox | null => latest;

    // 1. 전체(all)에서 재알림과 비공개 미리보기 확인(요청 1회).
    await render("all");
    expect(firstPageCalls).toBe(1);
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);

    // 2. 멘션 첫 조회 시작(요청 2회, 아직 응답 미도착 · 캐시 없음).
    await render("mention");
    expect(firstPageCalls).toBe(2);
    expect(releaseFirstMention).not.toBeNull();
    expect(current()?.mentionRenotify).toBeNull();

    // 3. 멘션 응답을 기다리는 동안 전체로 돌아가 새로 고침(요청 3회) → 빈 목록 · 안 읽은 수 0 확정.
    allReturnsEmpty = true;
    await render("all");
    await act(async () => {
      current()?.refetch();
    });
    await render("all");
    expect(firstPageCalls).toBe(3);
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries).toEqual([]);
    expect(current()?.serverUnreadCount).toBe(0);

    // 4. 멘션으로 돌아가 먼저 요청했던 옛 멘션 응답(비공개 재알림·미리보기 포함)을 늦게 받는다.
    await render("mention");
    await act(async () => {
      releaseFirstMention?.();
      releaseFirstMention = null;
    });
    await render("mention");

    // 옛 코드는 3회에서 멈추고 옛 비공개 재알림·미리보기를 되살렸다.
    // 수리 후: 4번째 새 확인 요청을 보내고, 대기 중에도 비공개 재알림·미리보기는 숨긴다(일반 공개 줄·읽음 수는 유지).
    expect(firstPageCalls).toBe(4);
    expect(releaseReverifyMention).not.toBeNull();
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries.some((e) => e.messageId === MSG_PRIV)).toBe(false);
    expect(current()?.entries.some((e) => e.itemId === ITEM_PUB)).toBe(true);
    expect(current()?.serverUnreadCount).toBe(3);

    // 5. 4번째 확인 요청이 빈 목록으로 확정되면 계속 비노출.
    await act(async () => {
      releaseReverifyMention?.();
      releaseReverifyMention = null;
    });
    await render("mention");
    expect(current()?.mentionRenotify).toBeNull();
    expect(current()?.entries).toEqual([]);
    expect(current()?.serverUnreadCount).toBe(0);

    // 6. 새로 허용된 응답(요청 5회)을 받은 뒤에만 재알림과 미리보기를 복원한다.
    mentionReverifyMode = "ok";
    await act(async () => {
      current()?.refetch();
    });
    await render("mention");
    expect(firstPageCalls).toBe(5);
    expect(current()?.mentionRenotify?.renotify.messageId).toBe(MSG_PRIV);
    expect(current()?.mentionRenotify?.entry.preview).toContain("비공개 채널 재알림 미리보기");
  });
});
