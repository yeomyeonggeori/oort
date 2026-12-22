// @vitest-environment jsdom

import { act, createElement, forwardRef, useImperativeHandle, type ReactElement, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, Outlet } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, LoginResponse, Message, RosterMember } from "@momo/core/lib/api";
import type { ChannelPreview } from "@momo/core/features/channels/browse";
import { applyLogin, clearSession } from "@/lib/session";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { clearPhoneLinkCardForTests } from "@/features/welcome/phoneLinkCardStore";
import type { RealtimeHandle } from "@/lib/realtime";

// =============================================================================
// #6377 — 이미 떠 있는 채널을 다시 눌러도 대화판이 새로 서지 않고, 글 · 반응 · 고정 목록 읽기가 0번이다.
//
// 실제 `App` 라우트 표 → 실제 `ChannelRoute` → 실제 `ChatShell` → 실제 `useTimeline` 을 한 번에 세워 잰다:
//   1. 로그인 직후 주소 없이(`#/`) 첫 채널(`CH1`)이 스스로 열린다(글 · 반응 · 고정 · 구독 각 1회).
//   2. 같은 채널(`/c/${CH1}`)을 다시 눌러도 `ChatShell` 헤더 DOM 노드가 갈아끼워지지 않고,
//      글 · 반응 · 고정 · 구독 호출이 0번 는다. 주소가 붙은 뒤 한 번 더 눌러도 0번이다.
//   3. 대소문자만 다른 같은 채널 주소(`/c/${CH1.toUpperCase()}`)로 옮겨도 같은 상태 열쇠라 0번이다.
//      (`CH1` 에 16진 영문자 `a` 를 넣어 `CH1.toUpperCase() !== CH1` 을 강제한다.)
//   4. 양성 대조: 다른 채널(`CH2`)로 갔다가 `CH1` 로 돌아오는 길은 지금과 같다(`CH2` 각 1회, `CH1` 복귀 각 1회 → 합 2회).
//   5. 음성 대조(ADR-0224 D5): 참여하지 않은 공개 채널(`/c/${UNJOINED}`)로 가면 `ChatShell` 이 내려가고
//      미리 보기(`previewChannel`)만 1회 나가며, `UNJOINED` 의 글 · 반응 · 고정 · 구독은 0회다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
// 16진 영문자(`a`/`b`/`f`)를 넣어 대소문자 정규화 단정이 헛돌지 않게 한다.
const CH1 = "00000000-0000-7000-8000-0000000002a1";
const CH2 = "00000000-0000-7000-8000-0000000002b2";
const UNJOINED = "00000000-0000-7000-8000-0000000002af";
const MSG1 = "0199cccc-0000-7000-8000-000000000001";
const MSG2 = "0199cccc-0000-7000-8000-000000000002";
const AT = 1_785_238_400_000;

const channels: Channel[] = [
  { id: CH1, workspaceId: WS, kind: "public", name: "general", muted: false },
  { id: CH2, workspaceId: WS, kind: "public", name: "random", muted: false },
];

const roster: RosterMember[] = [
  {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role: "owner",
    displayName: "한지후",
    handle: "jihu",
    channelCount: channels.length,
    channelIds: channels.map((c) => c.id),
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
];

const session: LoginResponse = {
  accessToken: "fixture",
  refreshToken: "fixture",
  member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
  realtimeWebSocketUrl: "wss://fixture.invalid/connection/websocket",
};

function messageRow(channelId: string, id: string, seq: number, body: string): Message {
  return {
    id,
    channelId,
    seq,
    hlcTs: AT + seq * 1_000,
    hlcCount: 0,
    authorMemberId: ME,
    type: "text",
    body,
    state: "sent",
    createdAtMs: AT + seq * 1_000,
  };
}

const PREVIEW: ChannelPreview = {
  channel: { id: UNJOINED, name: "open-preview", topic: "미리 보기", memberCount: 3, isMember: false },
  messages: [
    {
      id: "preview-1",
      body: "미리 보기 글이에요.",
      author: { displayName: "한지후", kind: "human" },
      createdAtMs: AT,
      edited: false,
      deleted: false,
      replyCount: 0,
      attachmentNames: [],
    },
  ],
};

interface Traffic {
  messages: string[];
  reactions: string[];
  pins: string[];
  previews: string[];
  subscribes: string[];
}

const traffic: Traffic = {
  messages: [],
  reactions: [],
  pins: [],
  previews: [],
  subscribes: [],
};

const apiMocks = vi.hoisted(() => ({
  restoreSession: vi.fn(),
  listChannels: vi.fn(),
  fetchRoster: vi.fn(),
  fetchReadStates: vi.fn(),
  fetchMessages: vi.fn(),
  fetchReactionSnapshot: vi.fn(),
  fetchChannelPins: vi.fn(),
  fetchMessageUnfurls: vi.fn(),
  previewChannel: vi.fn(),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    restoreSession: (...args: unknown[]) => apiMocks.restoreSession(...args),
    listChannels: (...args: unknown[]) => apiMocks.listChannels(...args),
    fetchRoster: (...args: unknown[]) => apiMocks.fetchRoster(...args),
    fetchReadStates: (...args: unknown[]) => apiMocks.fetchReadStates(...args),
    fetchMessages: (...args: unknown[]) => apiMocks.fetchMessages(...args),
    fetchReactionSnapshot: (...args: unknown[]) => apiMocks.fetchReactionSnapshot(...args),
    fetchChannelPins: (...args: unknown[]) => apiMocks.fetchChannelPins(...args),
    fetchMessageUnfurls: (...args: unknown[]) => apiMocks.fetchMessageUnfurls(...args),
  };
});

vi.mock("@momo/core/features/channels/browse", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/channels/browse")>();
  return {
    ...actual,
    previewChannel: (...args: unknown[]) => apiMocks.previewChannel(...args),
  };
});

function createFakeRealtime(): RealtimeHandle {
  const subscribeChannel: RealtimeHandle["subscribeChannel"] = (_ws, channelId, handlers) => {
    traffic.subscribes.push(channelId.toLowerCase());
    queueMicrotask(() => {
      handlers.onSubscribed({ recovered: true });
    });
    return () => undefined;
  };
  return {
    subscribeChannel,
    subscribeAgent: () => () => undefined,
    subscribeTyping: () => () => undefined,
    subscribeWorkSession: () => () => undefined,
    subscribeCascade: () => () => undefined,
    subscribeHuddle: () => () => undefined,
    subscribePresence: () => () => undefined,
    subscribeReadState: () => () => undefined,
    subscribeApprovals: () => () => undefined,
    reconnect: () => undefined,
    dispose: () => undefined,
  } as unknown as RealtimeHandle;
}

let fakeRealtime: RealtimeHandle;

// 실제 AppShell 대신 얇은 셸: SessionProvider + 사이드바 대용 링크 + `<Outlet />` 만 세운다.
// App 의 실제 `<Route index>` · `<Route path="c/:channelId">` 배선과 실제 `ChannelRoute` · `ChatShell` · `useTimeline` 이 그대로 돈다.
vi.mock("@/app/AppShell", () => ({
  AppShell: ({ session: activeSession }: { session: LoginResponse }) => {
    const value: SessionContextValue = {
      session: activeSession,
      workspaceId: activeSession.member.workspaceId,
      realtime: fakeRealtime,
      connStatus: "connected",
      logout: () => undefined,
      replaceSessionMember: () => undefined,
    };
    return (
      <SessionProvider value={value}>
        <div data-testid="app-shell-stub">
          <nav>
            <Link to={`/c/${CH1}`} data-testid="nav-ch1">general</Link>
            <Link to={`/c/${CH1.toUpperCase()}`} data-testid="nav-ch1-upper">general-upper</Link>
            <Link to={`/c/${CH2}`} data-testid="nav-ch2">random</Link>
            <Link to={`/c/${UNJOINED}`} data-testid="nav-unjoined">open-preview</Link>
          </nav>
          <Outlet />
        </div>
      </SessionProvider>
    );
  },
}));

vi.mock("@/features/updates/store", () => ({
  startUpdateWatch: () => () => undefined,
}));

// 아래 대역들은 `ChatShell` 의 무거운 잎 부품만 줄인다(`useTimeline` 과 `ChannelRoute` 는 실제 코드다).
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: {
      data: { kind: string; key: string }[];
      itemContent: (index: number, item: { kind: string; key: string }) => ReactElement;
    },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return createElement(
      "div",
      { "data-testid": "timeline-virtuoso" },
      props.data.map((item, index) => createElement("div", { key: item.key }, props.itemContent(index, item)))
    );
  }),
}));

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
vi.mock("@/features/chat/useTyping", () => ({
  useTypingReceive: () => undefined,
}));
vi.mock("@/features/chat/useChannelViewingBeat", () => ({
  useChannelViewingBeat: () => undefined,
  useDocumentForeground: () => true,
}));
vi.mock("@/features/chat/advertiseReadState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/chat/advertiseReadState")>()),
  advertiseReadState: () => Promise.resolve(),
}));
vi.mock("@/features/channels/useCreateChannel", () => ({
  useOpenCreateChannel: () => () => undefined,
}));
vi.mock("@/features/channels/useAddChannelMember", () => ({
  useOpenAddChannelMember: () => () => undefined,
}));
vi.mock("@/features/directory/memberProfileContext", () => ({
  useOpenMemberProfile: () => () => undefined,
}));
vi.mock("@/features/common/useOffline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/common/useOffline")>()),
  useOffline: () => false,
}));
vi.mock("@/features/agents/workLogStore", () => ({
  useWorkPanelTarget: () => null,
  closeWorkPanel: () => undefined,
}));
vi.mock("@/app/SidebarDrawerToggle", () => ({
  SidebarDrawerToggle: () => null,
}));
vi.mock("@/features/chat/Composer", () => ({
  Composer: () => createElement("textarea", { id: "composer-input", "data-testid": "composer-input" }),
}));
vi.mock("@/features/hostedAgents/FirstMentionOnboarding", () => ({
  FirstMentionOnboarding: () => null,
}));
vi.mock("@/features/huddles/HuddleHeaderControl", () => ({
  HuddleHeaderState: ({ children }: { children: (huddle: null) => ReactElement }) => children(null),
  HuddleHeaderControl: () => null,
  HuddleHeaderBanner: () => null,
  HuddleHeaderNames: () => null,
}));
vi.mock("@/features/timeline/PinListMenu", () => ({
  PinListMenu: () => null,
}));
vi.mock("@/features/chat/ChannelHeaderMenu", () => ({
  ChannelHeaderMenu: () => null,
}));
vi.mock("@/features/timeline/LongPressHint", () => ({
  LongPressHint: () => null,
}));
vi.mock("@/features/work/WorkPanel", () => ({
  WorkPanel: () => null,
}));
vi.mock("@/features/work/WorkPlanDock", () => ({
  WorkPlanDock: () => null,
}));
vi.mock("@/features/work/TerminalDock", () => ({
  TerminalDock: () => null,
}));
vi.mock("@/features/timeline/ThreadPanel", () => ({
  ThreadPanel: () => null,
}));
vi.mock("@/features/capabilities/useSurfaceProvided", () => ({
  useSurfaceProvided: () => false,
  useSurfaceProvidedWhileOpen: () => false,
  useSurfaceProvidedPredicate: () => () => false,
  useWorkHostPresence: () => "absent",
}));
vi.mock("@/features/welcome/useWelcomeKickoff", () => ({
  useWelcomeKickoff: () => ({
    phase: "hidden",
    reducedMotion: true,
    speaker: null,
    holdWriteAction: false,
    onExitComplete: () => undefined,
  }),
}));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
let queryClient: QueryClient;

function countFor(list: string[], channelId: string): number {
  const needle = channelId.toLowerCase();
  return list.filter((id) => id === needle).length;
}

async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((done) => setTimeout(done, 0));
    });
  }
}

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  await import("./App");
  // 화면은 따로 받는 묶음이다(#8029). 같은 까닭으로 여기서 먼저 받는다.
  const { AppShell } = await import("./screens");
  await Promise.all([AppShell.preload()]);
}, 60_000);

beforeEach(() => {
  traffic.messages.length = 0;
  traffic.reactions.length = 0;
  traffic.pins.length = 0;
  traffic.previews.length = 0;
  traffic.subscribes.length = 0;
  fakeRealtime = createFakeRealtime();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });

  sessionStorage.clear();
  localStorage.clear();
  clearPhoneLinkCardForTests(WS);
  clearSession();
  applyLogin(session);
  window.history.replaceState(null, "", "/");

  apiMocks.restoreSession.mockReset().mockResolvedValue(session);
  apiMocks.listChannels.mockReset().mockResolvedValue(channels);
  apiMocks.fetchRoster.mockReset().mockResolvedValue(roster);
  apiMocks.fetchReadStates.mockReset().mockResolvedValue([]);
  apiMocks.fetchMessageUnfurls.mockReset().mockResolvedValue([]);
  apiMocks.fetchMessages.mockReset().mockImplementation(async (_ws: string, ch: string) => {
    const folded = ch.toLowerCase();
    traffic.messages.push(folded);
    if (folded === CH1) return { messages: [messageRow(CH1, MSG1, 1, "첫 채널 글")] };
    if (folded === CH2) return { messages: [messageRow(CH2, MSG2, 1, "둘째 채널 글")] };
    return { messages: [] };
  });
  apiMocks.fetchReactionSnapshot.mockReset().mockImplementation(async (_ws: string, ch: string) => {
    traffic.reactions.push(ch.toLowerCase());
    return {};
  });
  apiMocks.fetchChannelPins.mockReset().mockImplementation(async (_ws: string, ch: string) => {
    traffic.pins.push(ch.toLowerCase());
    return [];
  });
  apiMocks.previewChannel.mockReset().mockImplementation(async (_ws: string, ch: string) => {
    traffic.previews.push(ch.toLowerCase());
    return PREVIEW;
  });

  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  queryClient.clear();
  sessionStorage.clear();
  localStorage.clear();
  clearPhoneLinkCardForTests(WS);
  clearSession();
  vi.unstubAllGlobals();
});

async function mountApp(): Promise<HTMLElement> {
  const { App } = await import("./App");
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  await act(async () => {
    mountedRoot?.render(createElement(QueryClientProvider, { client: queryClient }, createElement(App)));
    await Promise.resolve();
  });
  await flush(6);
  return host;
}

describe("이미 떠 있는 채널 재클릭 시 추가 읽기 0회 (#6377)", { timeout: 20_000 }, () => {
  it("`/` 에서 스스로 열린 첫 채널을 다시 눌러도 대화판이 새로 서지 않고 글 · 반응 · 고정 · 구독이 0번 늘며, 대소문자 차이도 같고, 다른 채널 왕복 · 미참여 미리 보기는 그대로다", async () => {
    expect(CH1.toUpperCase()).not.toBe(CH1);

    const host = await mountApp();

    // 1) 로그인 직후 콜드 로드: 주소 없이(`#/`) 첫 채널(`CH1`)을 1번씩 읽었다.
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="channel-header"]')?.textContent).toContain("general");
      expect(countFor(traffic.messages, CH1)).toBe(1);
      expect(countFor(traffic.reactions, CH1)).toBe(1);
      expect(countFor(traffic.pins, CH1)).toBe(1);
    });
    expect(countFor(traffic.subscribes, CH1)).toBe(1);

    // 헤더 DOM 노드 정체성을 잡아 언마운트 · 재마운트 여부를 직접 잰다.
    const initialHeader = host.querySelector('[data-testid="channel-header"]');
    expect(initialHeader).not.toBeNull();

    // 2) 이미 떠 있는 첫 채널을 다시 누른다(`/` → `/c/${CH1}`).
    await act(async () => {
      host.querySelector<HTMLAnchorElement>('[data-testid="nav-ch1"]')?.click();
    });
    await flush();

    expect(window.location.hash).toBe(`#/c/${CH1}`);
    expect(host.querySelector('[data-testid="channel-header"]')).toBe(initialHeader);
    expect(countFor(traffic.messages, CH1)).toBe(1);
    expect(countFor(traffic.reactions, CH1)).toBe(1);
    expect(countFor(traffic.pins, CH1)).toBe(1);
    expect(countFor(traffic.subscribes, CH1)).toBe(1);

    // 3) 주소가 붙은 뒤 같은 채널을 한 번 더 눌러도 0번이다.
    await act(async () => {
      host.querySelector<HTMLAnchorElement>('[data-testid="nav-ch1"]')?.click();
    });
    await flush();

    expect(host.querySelector('[data-testid="channel-header"]')).toBe(initialHeader);
    expect(countFor(traffic.messages, CH1)).toBe(1);
    expect(countFor(traffic.reactions, CH1)).toBe(1);
    expect(countFor(traffic.pins, CH1)).toBe(1);
    expect(countFor(traffic.subscribes, CH1)).toBe(1);

    // 4) 대소문자만 다른 같은 채널 주소(`/c/${CH1.toUpperCase()}`)도 같은 상태 열쇠라 0번이다.
    await act(async () => {
      host.querySelector<HTMLAnchorElement>('[data-testid="nav-ch1-upper"]')?.click();
    });
    await flush();

    expect(window.location.hash).toBe(`#/c/${CH1.toUpperCase()}`);
    expect(host.querySelector('[data-testid="channel-header"]')).toBe(initialHeader);
    expect(countFor(traffic.messages, CH1)).toBe(1);
    expect(countFor(traffic.reactions, CH1)).toBe(1);
    expect(countFor(traffic.pins, CH1)).toBe(1);
    expect(countFor(traffic.subscribes, CH1)).toBe(1);

    // 5) 양성 대조: 다른 채널(`CH2`)로 갔다가 `CH1` 로 돌아오는 길은 각 1회씩 읽는다.
    await act(async () => {
      host.querySelector<HTMLAnchorElement>('[data-testid="nav-ch2"]')?.click();
    });
    await flush();

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="channel-header"]')?.textContent).toContain("random");
      expect(countFor(traffic.messages, CH2)).toBe(1);
      expect(countFor(traffic.reactions, CH2)).toBe(1);
      expect(countFor(traffic.pins, CH2)).toBe(1);
    });
    expect(countFor(traffic.subscribes, CH2)).toBe(1);

    await act(async () => {
      host.querySelector<HTMLAnchorElement>('[data-testid="nav-ch1"]')?.click();
    });
    await flush();

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="channel-header"]')?.textContent).toContain("general");
      expect(countFor(traffic.messages, CH1)).toBe(2);
      expect(countFor(traffic.reactions, CH1)).toBe(2);
      expect(countFor(traffic.pins, CH1)).toBe(2);
    });
    expect(countFor(traffic.subscribes, CH1)).toBe(2);

    // 6) 음성 대조(ADR-0224 D5): 참여하지 않은 공개 채널로 가면 미리 보기만 서고 글 · 반응 · 고정 · 구독은 0번이다.
    await act(async () => {
      host.querySelector<HTMLAnchorElement>('[data-testid="nav-unjoined"]')?.click();
    });
    await flush();

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="channel-preview"][data-state="list"]')).not.toBeNull();
    });
    expect(countFor(traffic.previews, UNJOINED)).toBe(1);
    expect(countFor(traffic.messages, UNJOINED)).toBe(0);
    expect(countFor(traffic.reactions, UNJOINED)).toBe(0);
    expect(countFor(traffic.pins, UNJOINED)).toBe(0);
    expect(countFor(traffic.subscribes, UNJOINED)).toBe(0);
  });
});
