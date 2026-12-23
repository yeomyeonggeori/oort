// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ApiError, type Message } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import type { MessageNewEvent } from "@momo/core/lib/realtimeEvents";
import type { NotificationRules } from "@momo/core/features/settings/notificationRules";
import type { RealtimeHandle } from "@/lib/realtime";
import { DesktopNotifications } from "./DesktopNotifications";
import { forgetActiveRoomsForTest } from "./liveRooms";
import { osNotifier } from "./osNotifier";
import { reloadDesktopNotificationKindsForTest, setDesktopNotificationKind } from "./preference";
import { setServerPause } from "./serverPause";
import { noteFollowing, resetThreadFollowStoreForTest } from "./threadFollowStore";

// 구독의 상한 밖에 있는 방에서 온 DM과 멘션 (#8126, ADR-0206 D17 · ADR-0199 증보 4 N3). 소켓과 읽기만 가짜이고 거름 · 판정 · 묶음은 진짜다.
// 수(6 · 4 · 2분)는 그대로 적는다: 상수를 가져다 쓰면 상수를 바꿔도 시험이 따라 바뀐다.

const WS = "00000000-0000-7000-8000-000000000001";
const SELF = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-0000000005d1";
const DM = "00000000-0000-7000-8000-00000000d0ab";
const ROOM = "00000000-0000-7000-8000-00000000c0ab";
const MUTED = "00000000-0000-7000-8000-00000000c0ff";
const idOf = (seq: number) => `019f96a4-e717-7f82-9750-${String(seq).padStart(10, "0")}ab`;

const showNotification = vi.hoisted(() => vi.fn());
const fetchMessages = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri", () => ({
  isDesktop: () => true,
  showNotification: (...args: unknown[]) => showNotification(...args),
  notificationClickSupported: () => Promise.resolve(false),
  showClickableNotification: () => Promise.resolve("refused"),
  onNotificationClick: () => Promise.resolve(() => undefined),
}));
vi.mock("@momo/core/features/settings/notificationRules", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/notificationRules")>()),
  fetchNotificationRules: () =>
    Promise.resolve({ dnd: false, mentionOverridesMute: false } as NotificationRules),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchMessages: (...args: unknown[]) => fetchMessages(...args),
}));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  const room = (id: string, kind: string, muted = false) => ({ id, workspaceId: WS, kind, name: id, muted });
  return {
    ...actual,
    useChannels: () => ({
      groups: { channels: [room(ROOM, "public"), room(MUTED, "public", true)], dms: [room(DM, "dm")] },
    }),
    useDirectory: () => ({ directory: actual.makeDirectory([]) }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root;
let host: HTMLElement;
let hasFocus: boolean;
let rail: Map<string, (event: MessageNewEvent) => void>;
let personal: ((frame: unknown) => void) | null;
let client: QueryClient;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.useFakeTimers();
  forgetActiveRoomsForTest();
  resetThreadFollowStoreForTest();
  setServerPause(false);
  rail = new Map();
  personal = null;
  hasFocus = false;
  showNotification.mockReset();
  showNotification.mockResolvedValue(true);
  fetchMessages.mockReset();
  localStorage.clear();
  reloadDesktopNotificationKindsForTest(localStorage);
  vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
});
afterEach(() => {
  act(() => root.unmount());
  // 묶음은 앱에 하나다: 나가지 않은 것을 비우지 않으면 다음 시험의 배너가 거기 갇힌다.
  osNotifier().flush();
  host.remove();
  reloadDesktopNotificationKindsForTest(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mount(path = "/") {
  const realtime = {
    subscribeChannel: (_ws: string, id: string, on: { onMessage: (event: MessageNewEvent) => void }) => {
      rail.set(id, on.onMessage);
      return () => rail.delete(id);
    },
    subscribePersonal: (member: string, on: { onFrame: (frame: unknown) => void }) => {
      expect(member).toBe(SELF);
      personal = on.onFrame;
      return () => {
        personal = null;
      };
    },
  } as unknown as RealtimeHandle;
  const value = {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: SELF, workspaceId: WS, kind: "human", displayName: "나", handle: "me" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [path] },
        createElement(
          QueryClientProvider,
          { client },
          createElement(SessionProvider, { value }, createElement(DesktopNotifications))
        )
      )
    )
  );
}

interface Sent {
  room?: string;
  reasons?: string[];
  over?: Record<string, unknown>;
  ageMs?: number;
}
/** 서버의 신호: id는 대문자이고 본문은 없다. */
function signal(seq: number, { room = ROOM, reasons = ["mention"], over = {}, ageMs = 0 }: Sent = {}): void {
  act(() =>
    personal?.({
      type: "inbox_item.created",
      v: 1,
      ts: Date.now() - ageMs,
      payload: {
        workspace_id: WS,
        member_id: SELF,
        item_id: idOf(seq + 500_000).toUpperCase(),
        kind: reasons[0],
        reasons,
        channel_id: room.toUpperCase(),
        message_id: idOf(seq).toUpperCase(),
        seq,
        root_id: null,
        created_at: "2026-12-23T00:00:00.000000Z",
        ...over,
      },
    })
  );
}
/** 대화 읽기의 답: id는 소문자다. */
const message = (seq: number, room = ROOM, over: Partial<Message> = {}): Message => ({
  id: idOf(seq),
  channelId: room,
  seq,
  hlcTs: Date.now(),
  hlcCount: 0,
  authorMemberId: OTHER,
  type: "text",
  body: `글 ${seq}`,
  state: "sent",
  props: room === DM ? {} : { mention_member_ids: [SELF.toUpperCase()] },
  createdAtMs: Date.now(),
  ...over,
});
const answers = (over: Partial<Message> = {}) =>
  fetchMessages.mockImplementation((_ws: string, room: string, query: { after: number }) =>
    Promise.resolve({ messages: [message(query.after + 1, room, over)] })
  );
function onRail(seq: number, room = ROOM, over: Partial<MessageNewEvent["payload"]> = {}): void {
  const { body, props } = message(seq, room);
  act(() =>
    rail.get(room)?.({
      type: "message.new",
      v: 1,
      ts: Date.now(),
      seq,
      payload: {
        id: idOf(seq).toUpperCase(),
        channel_id: room,
        seq,
        type: "text",
        body,
        author_member_id: OTHER,
        hlc_ts: Date.now(),
        hlc_count: 0,
        props,
        ...over,
      },
    })
  );
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** 늦춤이 지나고 묶음이 나가기까지. */
const settle = () => pass(2_000);

describe("개인 통로의 신호로 뜨는 배너 (#8126)", () => {
  it("나를 부른 글을 한 번 읽어 지금과 같은 배너 하나로 띄운다", async () => {
    mount();
    answers();
    signal(7);
    expect(fetchMessages).not.toHaveBeenCalled();
    await settle();
    expect(fetchMessages.mock.calls).toEqual([[WS, ROOM, { after: 6, limit: 1 }]]);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0]).toContain("글 7");
  });

  it("첫 읽기는 0.3초 안에서 무작위로 늦는다", async () => {
    mount();
    answers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    signal(1);
    await pass(149);
    expect(fetchMessages).not.toHaveBeenCalled();
    await pass(1);
    expect(fetchMessages).toHaveBeenCalledTimes(1);
  });

  it("멘션 없는 DM은 DM을 켠 사람만 읽고, DM에서 나를 부른 글은 켜지 않아도 뜬다", async () => {
    mount();
    answers();
    signal(1, { room: DM, reasons: ["dm"] });
    await settle();
    expect(fetchMessages).not.toHaveBeenCalled();

    answers({ props: { mention_member_ids: [SELF] } });
    signal(2, { room: DM, reasons: ["mention", "dm"] });
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(1);

    setDesktopNotificationKind("dm", true, localStorage);
    answers();
    signal(3, { room: DM, reasons: ["dm"] });
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(2);
  });

  it("방 구독과 겹쳐도 한 번만 뜬다: 먼저 온 쪽이 어느 쪽이든", async () => {
    mount();
    answers();
    onRail(1);
    signal(1);
    await settle();
    expect(fetchMessages, "방에서 받은 글은 읽지 않는다").not.toHaveBeenCalled();
    expect(showNotification).toHaveBeenCalledTimes(1);
    // 띄우지 않기로 끝난 글도 다시 읽지 않는다(에이전트가 내 글에 답한 것).
    onRail(9, ROOM, { props: {} });
    signal(9, { reasons: ["reply_to_me"] });
    await settle();
    expect(fetchMessages).not.toHaveBeenCalled();

    signal(2);
    onRail(2); // 늦춤 사이에 방의 글이 온다
    await settle();
    expect(fetchMessages).not.toHaveBeenCalled();
    expect(showNotification).toHaveBeenCalledTimes(2);

    signal(3);
    await settle();
    onRail(3); // 읽은 글이 먼저 떴다
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledTimes(3);

    // 읽는 중에 방의 글이 온다.
    let answer: (page: { messages: Message[] }) => void = () => undefined;
    fetchMessages.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    signal(4);
    await pass(300);
    onRail(4);
    answer({ messages: [message(4)] });
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(4);
  });

  it("지운 글과 다른 글이 오면 띄우지 않는다", async () => {
    mount();
    fetchMessages.mockResolvedValueOnce({ messages: [message(1, ROOM, { state: "deleted", body: undefined })] });
    signal(1);
    await settle();
    fetchMessages.mockResolvedValueOnce({ messages: [message(3)] });
    signal(2);
    await settle();
    fetchMessages.mockResolvedValueOnce({ messages: [] });
    signal(4);
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(3);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("나갔던 1:1의 하한 아래 신호는 읽지 않고, 그 위는 읽는다", async () => {
    mount();
    setDesktopNotificationKind("dm", true, localStorage);
    client.setQueryData(["read-state", WS], [
      { channelId: DM, lastReadSeq: 4, latestSeq: 5, unreadCount: 0, mentionCount: 0, markedUnreadBeforeSeq: null, historyFromSeq: 5 },
    ]);
    answers();
    signal(4, { room: DM, reasons: ["dm"] });
    await settle();
    expect(fetchMessages).not.toHaveBeenCalled();
    signal(5, { room: DM, reasons: ["dm"] });
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(1);
  });

  it("무엇을 띄울지는 읽은 글이 정한다: 에이전트가 내 글에 답한 것과 스레드 답글은 뜨지 않는다", async () => {
    mount();
    answers({ props: {} });
    signal(1, { reasons: ["reply_to_me"] });
    await settle();
    // 따라가는 스레드라도: 그 배너는 방 구독의 몫이다.
    noteFollowing(WS, idOf(900), true);
    answers({ props: {}, rootId: idOf(900) });
    signal(2, { reasons: ["reply_to_me", "thread_reply"], over: { root_id: idOf(900).toUpperCase() } });
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(2);
    signal(3, { reasons: ["thread_reply"] });
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(2);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("음소거 · 일시 중지 · 보고 있는 방 · 2분 넘은 신호 · 남의 공간 · 옛 서버는 읽지 않는다", async () => {
    mount(`/c/${ROOM}`);
    answers();
    signal(1, { room: MUTED });
    hasFocus = true;
    act(() => void window.dispatchEvent(new Event("focus")));
    signal(2);
    act(() => void window.dispatchEvent(new Event("blur")));
    setServerPause(true);
    signal(3);
    setServerPause(false);
    signal(4, { ageMs: 120_001 });
    signal(5, { over: { workspace_id: "00000000-0000-7000-8000-0000000000ff" } });
    signal(6, { over: { message_id: undefined, seq: undefined, reasons: undefined } });
    await settle();
    expect(fetchMessages).not.toHaveBeenCalled();
    // 짝: 같은 방이 창 뒤에 있으면 읽는다. 옛 서버에서도 방 구독의 배너는 그대로다.
    signal(7);
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(1);
    onRail(6);
    await settle();
    expect(showNotification).toHaveBeenCalledTimes(2);
  });

  it("한 방에서 60초에 여섯까지만 읽고, 다른 방은 제 몫이 있고, 창이 지나면 다시 읽는다", async () => {
    mount();
    setDesktopNotificationKind("dm", true, localStorage);
    answers();
    for (let seq = 1; seq <= 30; seq += 1) signal(seq);
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(6);
    signal(31, { room: DM, reasons: ["dm"] });
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(7);
    await pass(60_000);
    signal(32);
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(8);
  });

  it("동시에 넷까지만 읽고, 하나가 끝나면 다음을 읽는다", async () => {
    mount();
    const done: (() => void)[] = [];
    fetchMessages.mockImplementation(
      () => new Promise((resolve) => done.push(() => resolve({ messages: [] })))
    );
    for (let seq = 1; seq <= 6; seq += 1) signal(seq);
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(4);
    done[0]?.();
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(5);
  });

  it("거절이면 버리고, 닿지 못하면 한 번만 더 읽고, 읽지 못했으면 배너도 없다", async () => {
    mount();
    for (const [seq, status] of [[1, 403], [2, 404], [3, 429]] as const) {
      fetchMessages.mockRejectedValueOnce(new ApiError(status, "refused"));
      signal(seq);
      await pass(10_000);
    }
    expect(fetchMessages).toHaveBeenCalledTimes(3);
    fetchMessages.mockRejectedValue(new ApiError(503, "busy"));
    signal(4);
    await pass(30_000);
    expect(fetchMessages).toHaveBeenCalledTimes(5);
    expect(showNotification).not.toHaveBeenCalled();
    fetchMessages.mockReset();
    fetchMessages.mockRejectedValueOnce(new NetworkError("timeout", 15_000));
    fetchMessages.mockResolvedValueOnce({ messages: [message(5)] });
    signal(5);
    await pass(10_000);
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it("화면이 내려가면 기다리던 읽기도, 읽던 글의 배너도 없다", async () => {
    mount();
    let answer: (page: { messages: Message[] }) => void = () => undefined;
    fetchMessages.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    signal(1);
    await pass(300);
    signal(2);
    act(() => root.unmount());
    answer({ messages: [message(1)] });
    await settle();
    expect(fetchMessages).toHaveBeenCalledTimes(1);
    expect(showNotification).not.toHaveBeenCalled();
    root = createRoot(host);
  });
});
