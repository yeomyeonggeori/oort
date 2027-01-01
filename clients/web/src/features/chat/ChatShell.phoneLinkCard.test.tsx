// @vitest-environment jsdom

import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  type ReactElement,
  type Ref,
} from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { StartCards } from "@/features/timeline/lazyRowCards";
import { ChatShell } from "./ChatShell";
import { clearFreshSignup, markFreshSignup } from "@/features/welcome/freshSignup";
import {
  holdKickoffForFreshSignup,
  resetKickoffHoldForTests,
  settleKickoffHold,
} from "@/features/welcome/firstRunGate";
import {
  clearPhoneLinkCardForTests,
  markPhoneLinkCardPending,
} from "@/features/welcome/phoneLinkCardStore";

const WS = "00000000-0000-7000-8000-000000000001";
const CHANNEL = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";

const virtuoso = vi.hoisted(() => ({
  data: [] as { kind: string; key: string }[],
}));

// #3653: 개인 에이전트 부르기는 QueryClient가 필요하다. 이 시험이 보는 것이 아니다.
// #4142: 닫은 DM 의 되살림 판정은 메시지 쪽을 읽는 쿼리라 QueryClient 가 필요하다. 이 시험이 보는 것이 아니다
// (판정은 dmRevival.test.ts · Sidebar.dm.test.tsx).
vi.mock("@/features/sidebar/dmRevival", () => ({
  useDmRevival: () => () => undefined,
}));

// #4252: 나간 멤버 DM 의 안 읽음 판정(`useGoneUnreadVerdicts`)도 메시지 쪽을 읽는 쿼리라 QueryClient 가 필요하다. 이 시험이 보는
// 것이 아니다(판정은 goneUnreadVerdicts.test.tsx · Sidebar.dm.test.tsx).
vi.mock("@/features/sidebar/goneUnreadVerdicts", () => ({
  useGoneUnreadVerdicts: () => new Map(),
}));

// 대화 안 찾기(#6676)는 QueryClient가 필요하다. 이 시험이 보는 것이 아니다.
vi.mock("@/features/search/useConversationFind", () => ({
  useConversationFind: () => ({ isOpen: false, highlight: null }),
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
      itemContent: (
        index: number,
        item: { kind: string; key: string }
      ) => ReactElement;
    },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    virtuoso.data = props.data;
    useImperativeHandle(ref, () => ({
      scrollToIndex: () => undefined,
    }));
    return createElement(
      "div",
      { "data-testid": "timeline-virtuoso" },
      props.data.map((item, index) =>
        createElement("div", { key: item.key }, props.itemContent(index, item))
      )
    );
  }),
}));

const directoryState = {
  isPending: true,
  isFetching: true,
  error: null as Error | null,
  directory: makeDirectory([]),
  refetch: () => undefined,
};

const shownChannel: Channel = {
  id: CHANNEL,
  workspaceId: WS,
  kind: "public",
  name: "general",
  muted: false,
};

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({
      groups: { channels: [shownChannel], dms: [] },
      isLoading: false,
      error: null,
      refetch: () => undefined,
    }),
    useDirectory: () => directoryState,
    useReadStates: () => ({
      byChannel: new Map(),
      isPending: false,
      error: null,
    }),
    useInvalidateReadStates: () => () => undefined,
  };
});

vi.mock("@/features/timeline/useTimeline", async () => {
  const { idleTimelineMock } = await import("@/features/timeline/idleTimelineMock");
  return { useTimeline: () => idleTimelineMock() };
});

vi.mock("@/features/chat/useTyping", () => ({
  useTypingReceive: () => undefined,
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

vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => false,
}));

vi.mock("@/features/agents/workLogStore", () => ({
  useWorkPanelTarget: () => null,
}));

vi.mock("@/app/SidebarDrawerToggle", () => ({
  SidebarDrawerToggle: () => null,
}));

vi.mock("@/features/agents/useChannelAsks", () => ({
  useChannelAsks: () => [],
}));

vi.mock("@/features/chat/Composer", () => ({
  Composer: () =>
    createElement("textarea", {
      id: "composer-input",
      "data-testid": "composer-input",
    }),
}));

vi.mock("@/features/hostedAgents/FirstMentionOnboarding", () => ({
  FirstMentionOnboarding: () => null,
}));

vi.mock("@/features/huddles/HuddleHeaderControl", () => ({
  HuddleHeaderState: ({
    children,
  }: {
    children: (huddle: null) => ReactElement;
  }) => children(null),
  HuddleHeaderControl: () => null,
  HuddleHeaderBanner: () => null,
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

// #2780: 헤더 도크 판정은 호스트 목록(React Query)을 읽는다. 이 파일은 도크를
// 재지 않으므로 호스트 없음(셀프호스트 기본)으로 고정한다.
vi.mock("@/features/capabilities/useSurfaceProvided", () => ({
  useSurfaceProvided: () => false,
  useSurfaceProvidedWhileOpen: () => false,
  useSurfaceProvidedPredicate: () => () => false,
  useWorkHostPresence: () => "absent",
}));

vi.mock("@/features/work/TerminalDock", () => ({
  TerminalDock: () => null,
}));

vi.mock("@/features/timeline/ThreadPanel", () => ({
  ThreadPanel: () => null,
}));


const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let queryClient: QueryClient;
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: ME,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function mountShell(): HTMLElement {
  if (host === null) {
    host = document.createElement("div");
    document.body.append(host);
    queryClient = new QueryClient();
    mountedRoot = createRoot(host);
  }
  act(() => {
    mountedRoot?.render(
      createElement(
        SessionProvider,
        { value: sessionValue() },
        createElement(
          MemoryRouter,
          { initialEntries: [`/c/${CHANNEL}`] },
          createElement(
            Routes,
            null,
            createElement(Route, {
              path: "/c/:channelId",
              element: createElement(QueryClientProvider, { client: queryClient }, createElement(ChatShell)),
            })
          )
        )
      )
    );
  });
  return host;
}

beforeAll(() => StartCards.preload());
beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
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
  shownChannel.name = "general";
  clearPhoneLinkCardForTests(WS);
  clearFreshSignup();
  resetKickoffHoldForTests();
  virtuoso.data = [];
  directoryState.isPending = true;
  directoryState.isFetching = true;
  directoryState.error = null;
  directoryState.directory = makeDirectory([]);
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    queryClient.clear();
  }
  host?.remove();
  host = null;
  clearPhoneLinkCardForTests(WS);
  clearFreshSignup();
  resetKickoffHoldForTests();
});


// =============================================================================
// #2818 (ADR-0193 D7) → #6840 (ADR-0193 D26): ChatShell 이 「폰에서도」 카드를 어디에, 언제 세우는가.
// 첫 대화 채널(general)에서만. 이제 카드는 글 목록 **위**의 「시작 카드」 묶음 안에 서고(차례: 카드 묶음 →
// 글 → 킥오프 띠 → 입력창), 킥오프 띠와 함께 설 수 있다. 명부를 읽는 중이면 묶음 자리는 비어 있다.
// =============================================================================

function order(root: HTMLElement, ids: string[]): number[] {
  const all = [...root.querySelectorAll("[data-testid]")].map((node) =>
    node.getAttribute("data-testid")
  );
  return ids.map((id) => all.indexOf(id));
}

function rosterLoaded() {
  directoryState.isPending = false;
  directoryState.isFetching = false;
}

describe("ChatShell 폰 연결 카드 (#2818 → 시작 카드 #6840)", () => {
  // 옛: 「타임라인 아래 · 컴포저 위」. 새: 카드 묶음 안, 묶음은 글 목록 위(가상 목록 밖) · 컴포저보다 앞.
  it("general 에서 pending 이면 글 목록 위의 시작 카드 묶음 안에 선다", () => {
    rosterLoaded();
    markPhoneLinkCardPending(WS);
    const root = mountShell();
    expect(root.querySelector("[data-testid='phone-link-card']")).not.toBeNull();
    const [cards, card, timeline, composer] = order(root, [
      "start-cards",
      "phone-link-card",
      "timeline-virtuoso",
      "composer-input",
    ]);
    expect(cards).toBeGreaterThanOrEqual(0);
    expect(card).toBeGreaterThan(cards!);
    expect(timeline).toBeGreaterThan(card!);
    expect(composer).toBeGreaterThan(timeline!);
    expect(
      root.querySelector("[data-testid='start-cards'] [data-testid='phone-link-card']")
    ).not.toBeNull();
    // 카드는 타임라인 안(가상 목록의 행)이 아니다: 오프너 행을 밀거나 덮지 않는다.
    const list = root.querySelector("[data-testid='timeline-virtuoso']");
    expect(list?.querySelector("[data-testid='phone-link-card']")).toBeNull();
  });

  it("다른 채널에는 서지 않는다", () => {
    rosterLoaded();
    shownChannel.name = "엔진";
    markPhoneLinkCardPending(WS);
    const root = mountShell();
    expect(root.querySelector("[data-testid='phone-link-card']")).toBeNull();
    expect(root.querySelector("[data-testid='start-cards']")).toBeNull();
  });

  it("pending 이 없으면 서지 않고, 카드가 0장이면 묶음 머리도 없다", () => {
    rosterLoaded();
    const root = mountShell();
    expect(root.querySelector("[data-testid='phone-link-card']")).toBeNull();
    expect(
      root.querySelector("[data-testid='phone-link-card-collapsed']")
    ).toBeNull();
    expect(root.querySelector("[data-testid='start-cards']")).toBeNull();
  });

  // 옛: 「킥오프 홀드 동안은 서지 않고, 홀드가 풀리면 선다」(오프너 뒤). ADR-0193 D26이 차례를 바꿨다: 묶음은 글 목록
  // 위라 띠와 겹치지 않고 함께 선다. 같은 두 순간(홀드 중 · 홀드 뒤)에 카드가 서 있는지를 잰다.
  it("새 가입의 킥오프 홀드 동안에도 서고(띠와 함께), 홀드가 풀린 뒤에도 그대로다", () => {
    rosterLoaded();
    markPhoneLinkCardPending(WS);
    markFreshSignup({ workspaceId: WS, memberId: ME });
    holdKickoffForFreshSignup();
    const root = mountShell();
    expect(root.querySelector("[data-testid='phone-link-card']")).not.toBeNull();
    const [cards, timeline, composer] = order(root, [
      "start-cards",
      "timeline-virtuoso",
      "composer-input",
    ]);
    expect(timeline).toBeGreaterThan(cards!);
    expect(composer).toBeGreaterThan(timeline!);
    act(() => {
      clearFreshSignup();
      settleKickoffHold();
    });
    expect(root.querySelector("[data-testid='phone-link-card']")).not.toBeNull();
  });

  it("명부를 읽는 중이면 묶음 자리가 비고(골격 없음), 읽으면 선다", () => {
    markPhoneLinkCardPending(WS);
    const root = mountShell();
    expect(root.querySelector("[data-testid='start-cards']")).toBeNull();
    expect(root.querySelector("[data-testid='phone-link-card']")).toBeNull();
    act(() => {
      rosterLoaded();
    });
    mountShell();
    expect(root.querySelector("[data-testid='phone-link-card']")).not.toBeNull();
  });

  it("명부를 못 읽으면 카드를 세우지 않고 오류 띠도 두지 않는다", () => {
    markPhoneLinkCardPending(WS);
    directoryState.isPending = false;
    directoryState.isFetching = false;
    directoryState.error = new Error("roster down");
    const root = mountShell();
    expect(root.querySelector("[data-testid='start-cards']")).toBeNull();
    expect(root.querySelector("[data-testid='phone-link-card']")).toBeNull();
    expect(root.querySelector("[data-testid='start-cards'] [role='alert']")).toBeNull();
  });
});
