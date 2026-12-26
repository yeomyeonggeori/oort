// @vitest-environment jsdom
// #5624 검수 1회차 L3: 웹 화면 배선(`ChatShell` → `Timeline` → `buildTimelineItems`)을 지킨다. 훅 시험(`useTimeline.echoSkew`)은 훅이
// 내놓는 장부·시계 차이로 코어를 **직접** 부르므로, `ChatShell`이 그것을 `Timeline`에 넘기지 않아도 통과했다(검수 사보타주 D, 훅 시험
// GREEN). 여기서는 진짜 `ChatShell`과 진짜 `Timeline`을 그리고, 목록(가상 목록 대역)이 받은 줄의 머리/이어짐을 읽는다.
//
// 장면: 내 글 둘(서버 10:47:30 · 10:48:00.1)과 날아가는 에코 하나(기기 10:46:50). 장부는 둘째 확정본이 에코 때 10:47:59.8이었다고
// 말하고, 서버 시계는 기기보다 90초 앞선다. 배선이 살아 있으면 둘째 글과 에코가 모두 이어진 줄이고, 장부·차이가 빠지면 둘 다 머리다.

import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  type ReactElement,
  type Ref,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, Message, RosterMember } from "@momo/core/lib/api";
import type { EchoPins, PendingMessage } from "@momo/core/features/timeline/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { updateAppearance } from "@/design/theme";
import { answerPath } from "@/features/inbox/anchor";
import { ChatShell } from "./ChatShell";

const WS = "00000000-0000-7000-8000-000000000001";
const CHANNEL = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";

const virtuoso = vi.hoisted(() => ({
  data: [] as { kind: string; key: string }[],
}));

/** 「답 보기」의 글 찾기와 글 착지 (#8126). */
const landing = vi.hoisted(() => ({ find: vi.fn(), watch: vi.fn((_id: string) => () => undefined) }));
vi.mock("@momo/core/features/timeline/findAnswer", () => ({ findAnswer: landing.find }));
vi.mock("@/features/inbox/anchor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/inbox/anchor")>()),
  watchForMessageId: landing.watch,
}));

/** 이 시험이 훅 대신 내놓는 값(메시지·에코·장부·시계 차이). */
const timelineOver = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

// 아래 대역들은 `ChatShell.intro.test.tsx`와 같다 — 이 시험이 보는 것이 아니다.
vi.mock("@/features/sidebar/dmRevival", () => ({
  useDmRevival: () => () => undefined,
}));
vi.mock("@/features/sidebar/goneUnreadVerdicts", () => ({
  useGoneUnreadVerdicts: () => new Map(),
}));
vi.mock("@/features/chat/usePersonalCall", () => ({
  usePersonalCall: () => ({
    planFor: () => null,
    notice: null,
    retry: () => undefined,
    dismiss: () => undefined,
    clear: () => undefined,
  }),
}));
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: {
      data: { kind: string; key: string }[];
      itemContent: (index: number, item: { kind: string; key: string }) => ReactElement;
    },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    virtuoso.data = props.data;
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return createElement(
      "div",
      { "data-testid": "timeline-virtuoso" },
      props.data.map((item, index) => createElement("div", { key: item.key }, props.itemContent(index, item)))
    );
  }),
}));

const engineChannel: Channel = {
  id: CHANNEL,
  workspaceId: WS,
  kind: "public",
  name: "엔진",
  muted: false,
};

const self: RosterMember = {
  id: ME,
  workspaceId: WS,
  kind: "human",
  status: "active",
  displayName: "한지후",
  handle: "jihu",
  role: "member",
  channelCount: 1,
  channelIds: [CHANNEL],
  capabilities: [],
  createdAtMs: 1,
  updatedAtMs: 1,
};

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({
      groups: { channels: [engineChannel], dms: [] },
      isLoading: false,
      error: null,
      refetch: () => undefined,
    }),
    useDirectory: () => ({
      isPending: false,
      isFetching: false,
      error: null,
      directory: makeDirectory([self]),
      refetch: () => undefined,
    }),
    useReadStates: () => ({ byChannel: new Map(), isPending: false, error: null }),
    useInvalidateReadStates: () => () => undefined,
  };
});
vi.mock("@/features/timeline/useTimeline", async () => {
  const { idleTimelineMock } = await import("@/features/timeline/idleTimelineMock");
  return { useTimeline: () => ({ ...idleTimelineMock(), ...timelineOver.value }) };
});
vi.mock("@/features/chat/useTyping", () => ({ useTypingReceive: () => undefined }));
vi.mock("@/features/channels/useCreateChannel", () => ({ useOpenCreateChannel: () => () => undefined }));
vi.mock("@/features/channels/useAddChannelMember", () => ({ useOpenAddChannelMember: () => () => undefined }));
vi.mock("@/features/directory/memberProfileContext", () => ({ useOpenMemberProfile: () => () => undefined }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/agents/workLogStore", () => ({ useWorkPanelTarget: () => null }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/chat/Composer", () => ({
  Composer: () => createElement("textarea", { id: "composer-input", "data-testid": "composer-input" }),
}));
vi.mock("@/features/hostedAgents/FirstMentionOnboarding", () => ({ FirstMentionOnboarding: () => null }));
vi.mock("@/features/huddles/HuddleHeaderControl", () => ({
  HuddleHeaderState: ({ children }: { children: (huddle: null) => ReactElement }) => children(null),
  HuddleHeaderControl: () => null,
  HuddleHeaderBanner: () => null,
}));
vi.mock("@/features/timeline/PinListMenu", () => ({ PinListMenu: () => null }));
vi.mock("@/features/chat/ChannelHeaderMenu", () => ({ ChannelHeaderMenu: () => null }));
vi.mock("@/features/timeline/LongPressHint", () => ({ LongPressHint: () => null }));
vi.mock("@/features/work/WorkPanel", () => ({ WorkPanel: () => null }));
vi.mock("@/features/capabilities/useSurfaceProvided", () => ({
  useSurfaceProvided: () => false,
  useSurfaceProvidedWhileOpen: () => false,
  useSurfaceProvidedPredicate: () => () => false,
  useWorkHostPresence: () => "absent",
}));
vi.mock("@/features/work/TerminalDock", () => ({ TerminalDock: () => null }));
vi.mock("@/features/timeline/ThreadPanel", () => ({ ThreadPanel: () => null }));

const at = (m: number, s: number, ms = 0) => new Date(2026, 10, 9, 10, m, s, ms).getTime();

function mine(seq: number, body: string, createdAtMs: number): Message {
  return {
    id: `00000000-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    channelId: CHANNEL,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: ME,
    type: "text",
    body,
    state: "sent",
    createdAtMs,
  } as Message;
}

const FIRST = mine(1, "47분의 글", at(47, 30));
const BOUNDARY = mine(2, "경계의 글", at(48, 0, 100));
const ECHO: PendingMessage = {
  clientMsgId: "client-echo",
  channelId: CHANNEL,
  authorMemberId: ME,
  body: "날아가는 글",
  createdAtMs: at(46, 50),
  sinceSeq: 2,
  status: "sending",
};

/** 훅이 내놓는 값: 메시지 둘·에코 하나, 그리고 장부와 시계 차이(주지 않으면 비운 값). */
function hookGives(echoPins: EchoPins, serverOffsetMs: number): void {
  timelineOver.value = {
    state: { messages: [FIRST, BOUNDARY], oldestSeq: 1, newestSeq: 2 },
    pending: [ECHO],
    echoPins,
    serverOffsetMs,
  };
}

/** 목록이 받은 줄들의 머리/이어짐(본문 → 머리인가). */
function listedHeads(): Record<string, boolean> {
  const heads: Record<string, boolean> = {};
  for (const raw of virtuoso.data) {
    const item = raw as unknown as {
      kind: string;
      startsGroup?: boolean;
      message?: Message;
      pending?: PendingMessage;
    };
    if (item.kind === "message" && item.message) heads[item.message.body ?? ""] = item.startsGroup === true;
    if (item.kind === "pending" && item.pending) heads[item.pending.body] = item.startsGroup === true;
  }
  return heads;
}

let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function mountShell(path = `/c/${CHANNEL}`): void {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  // 메시지 행이 서면 행 부품이 쿼리 하나를 읽는다(이 시험이 보는 것이 아니다). 재시도 없이 조용히 비게 둔다.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  act(() => {
    mountedRoot?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          SessionProvider,
          { value: sessionValue() },
          createElement(
            MemoryRouter,
            { initialEntries: [path] },
            createElement(
              Routes,
              null,
              createElement(Route, { path: "/c/:channelId", element: createElement(ChatShell) })
            )
          )
        )
      )
    );
  });
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }),
  });
});

beforeEach(() => {
  virtuoso.data = [];
  timelineOver.value = {};
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  host?.remove();
  host = null;
});

describe("#5624 L3 — ChatShell은 훅의 장부와 시계 차이를 목록까지 넘긴다", () => {
  it("장부가 이어진 줄이라 말한 확정본과, 차이를 더하면 같은 분인 에코가 모두 이어진 줄로 그려진다", () => {
    hookGives(new Map([[BOUNDARY.id, { atMs: at(47, 59, 800), clientMsgId: "client-boundary" }]]), 90_000);
    mountShell();
    expect(listedHeads()).toEqual({ "47분의 글": true, "경계의 글": false, "날아가는 글": false });
  });

  it("대조: 장부가 비고 차이가 0이면 같은 메시지가 서버·기기 시각으로 묶여 둘 다 머리다(장면이 배선을 가른다)", () => {
    hookGives(new Map(), 0);
    mountShell();
    expect(listedHeads()).toEqual({ "47분의 글": true, "경계의 글": true, "날아가는 글": true });
  });
});

// #5662 검수 1회차 M3: 같은 대역으로 옛 쪽 실패 줄의 배선(`ChatShell` → `Timeline`)을 지킨다. 훅 시험 · 브라우저 시험대는 이 두 줄을
// 지나지 않아, 줄을 지워도 타입 오류도 실패도 없었다.
describe("#5662 M3 — ChatShell은 옛 쪽 실패와 「다시 시도」를 목록까지 넘긴다", () => {
  it("훅이 옛 쪽 실패를 말하면 목록 위에 줄이 서고, 그 단추가 훅의 다시 읽기를 부른다", () => {
    const retryOlder = vi.fn();
    timelineOver.value = {
      state: { messages: [FIRST, BOUNDARY], oldestSeq: 1, newestSeq: 2 },
      reachedStart: false,
      olderFailed: true,
      retryOlder,
    };
    mountShell();
    const line = document.querySelector("[data-testid='timeline-older-error']");
    expect(line).not.toBeNull();
    const button = line?.querySelector("button");
    expect(button).not.toBeNull();
    act(() => button?.click());
    expect(retryOlder).toHaveBeenCalledTimes(1);
  });

  it("대조: 훅이 실패를 말하지 않으면 줄이 없다", () => {
    timelineOver.value = {
      state: { messages: [FIRST, BOUNDARY], oldestSeq: 1, newestSeq: 2 },
      reachedStart: false,
      olderFailed: false,
    };
    mountShell();
    expect(document.querySelector("[data-testid='timeline-older-error']")).toBeNull();
  });
});

// #6930: 「모두 지우기」가 지울 수(다른 창이 보내는 중인 글을 뺀 수)는 훅 → `ChatShell` → `Timeline` → 대기 줄로 간다. 셸의 넘기는 줄
// (`discardablePendingCount={timeline.discardableCount}`)이 빠지면 대기 줄은 실패한 수로 떨어진다(타입 오류도 다른 시험의 실패도 없다).
describe("#6930 — ChatShell은 훅의 「지울 수」를 대기 줄까지 넘긴다", () => {
  const failedRow = (clientMsgId: string, createdAtMs: number): PendingMessage => ({
    clientMsgId,
    channelId: CHANNEL,
    authorMemberId: ME,
    body: `보내지 못한 글 ${clientMsgId}`,
    createdAtMs,
    sinceSeq: 2,
    status: "failed",
  });
  function hookFails(discardableCount: number): void {
    timelineOver.value = {
      state: { messages: [FIRST, BOUNDARY], oldestSeq: 1, newestSeq: 2 },
      pending: [failedRow("failed-a", at(49, 0)), failedRow("failed-b", at(49, 10))],
      discardableCount,
    };
  }
  const discardAll = () => document.querySelector<HTMLButtonElement>("[data-testid='pending-discard-all']");

  it("훅이 지울 글이 0이라 말하면(둘 다 다른 창이 보내는 중) 「모두 지우기」가 꺼진다", () => {
    hookFails(0);
    mountShell();
    expect(discardAll()).not.toBeNull();
    expect(discardAll()?.disabled).toBe(true);
  });

  it("대조: 훅이 지울 글이 2라 말하면 「모두 지우기」가 켜진다", () => {
    hookFails(2);
    mountShell();
    expect(discardAll()).not.toBeNull();
    expect(discardAll()?.disabled).toBe(false);
  });
});

// #6986 (#6966 검수 L-1): 개인 설정의 배치 값(외양 `bubble.layout`)은 셸이 읽어 `Timeline`에 넘긴다(`messageLayout={messageLayoutOf(bubbleChoice)}`).
// 말풍선이 기본이라 그 줄이 빠져도 기본 화면은 그대로다 — 줄 보기를 고른 사람의 화면에서만 드러나므로 줄 보기로 잰다.
describe("#6986 — ChatShell은 개인 설정의 배치 값(줄 보기)을 목록까지 넘긴다", () => {
  afterEach(() => act(() => updateAppearance({ bubble: undefined })));

  it("외양 기록이 줄 보기면 행이 줄 꼴이다(말풍선 행 0)", () => {
    updateAppearance({ bubble: { layout: "row" } });
    timelineOver.value = { state: { messages: [FIRST, BOUNDARY], oldestSeq: 1, newestSeq: 2 } };
    mountShell();
    expect(document.querySelectorAll("[data-testid='timeline-message']").length).toBe(2);
    expect(document.querySelectorAll(".bubble-row")).toHaveLength(0);
  });

  it("대조: 배치 값이 없으면 같은 글이 말풍선 행이다", () => {
    timelineOver.value = { state: { messages: [FIRST, BOUNDARY], oldestSeq: 1, newestSeq: 2 } };
    mountShell();
    expect(document.querySelectorAll(".bubble-row")).toHaveLength(2);
  });
});

// #8126: 업무 줄의 「답 보기」는 답이 스레드에 있는지 채널에 있는지 모른 채 온다. 채널에 선 답이면 보통의 `?msg=` 착지로 넘겨야 한다. 훅 시험은 넘기는
// 데까지만 본다.
describe("#8126 — ChatShell은 채널에 선 답을 찾으면 그 글로 착지한다", () => {
  it("찾은 답이 스레드 답글이 아니면 그 글을 찾아 간다", async () => {
    hookGives(new Map(), 0);
    landing.find.mockResolvedValue({ message: FIRST, root: null });
    mountShell(answerPath(CHANNEL, FIRST.id));
    await vi.waitFor(() => expect(landing.watch).toHaveBeenCalledWith(FIRST.id, expect.anything()));
    expect(landing.find).toHaveBeenCalledWith(WS, CHANNEL, FIRST.id);
  });
});
