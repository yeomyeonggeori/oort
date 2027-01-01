// @vitest-environment jsdom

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
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { ChatShell } from "./ChatShell";
import {
  readHeaderRoomKindHint,
  writeHeaderHuddleHint,
  writeHeaderRoomKindHint,
} from "./headerReserveStore";
import { endDmLeaveRequest, openTimelineFor, resetDmLeaveStoreForTest, useDmLeaveStore } from "@/features/sidebar/dmLeaveStore";
import { resetDmLeaveFoldForTest } from "@momo/core/features/channels/dmLeave";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";

// #3653: 개인 에이전트 부르기는 QueryClient가 필요하다. 이 시험이 보는 것이 아니다.
// #4142: 닫은 DM 의 되살림 판정은 메시지 쪽을 읽는 쿼리라 QueryClient 가 필요하다. 이 시험이 보는 것이 아니다
// (판정은 dmRevival.test.ts · Sidebar.dm.test.tsx).
vi.mock("@/features/sidebar/dmRevival", () => ({
  useDmRevival: () => () => undefined,
}));

// #4252: 나간 멤버 DM 의 안 읽음 판정(`useGoneUnreadVerdicts`)은 메시지 쪽을 읽는 쿼리라 QueryClient 가 필요하다. 판정 자체는
// goneUnreadVerdicts.test.tsx · Sidebar.dm.test.tsx 가 잰다. 여기서는 인덱스 라우트가 그 판정으로 접힌 집합을 따르는지만 보므로
// 시험이 판정을 직접 정하는 대역을 둔다(소문자 id -> 판정).
const goneVerdicts = vi.hoisted(() => ({ byId: new Map<string, string>() }));
/** 읽음 투영의 대역(소문자 id -> 행). 기본은 비어 있다(안 읽음 없음). */
const readProjection = vi.hoisted(() => ({ byChannel: new Map<string, unknown>() }));
vi.mock("@/features/sidebar/goneUnreadVerdicts", () => ({
  useGoneUnreadVerdicts: () => goneVerdicts.byId,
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

const channelsState = {
  isLoading: false,
  error: null as Error | null,
  groups: { channels: [] as Channel[], dms: [] as Channel[] },
  refetch: () => undefined,
};

const GONE = "00000000-0000-7000-8000-0000000001ff";
const DM_ID = "00000000-0000-7000-8000-0000000002aa";
const self: RosterMember = {
  id: ME,
  workspaceId: WS,
  kind: "human",
  status: "active",
  displayName: "한지후",
  handle: "jihu",
  role: "owner",
  channelCount: 0,
  channelIds: [],
  capabilities: [],
  createdAtMs: 1,
  updatedAtMs: 1,
};

let rosterMembers: RosterMember[] = [];
/** 명부 조회가 한 번도 못 받은 채 실패했다(`isError`, 데이터 없음). 이때 명부는 비어 있다(#4252 M2). */
const rosterFailure = { failed: false };
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => channelsState,
    useDirectory: () => ({
      directory: makeDirectory(rosterFailure.failed ? [] : rosterMembers),
      isPending: false,
      isFetching: false,
      isError: rosterFailure.failed,
      data: undefined,
      error: null,
      refetch: () => undefined,
    }),
    useReadStates: () => ({
      byChannel: readProjection.byChannel,
      data: [...readProjection.byChannel.values()],
      isPending: false,
      error: null,
    }),
    useInvalidateReadStates: () => () => undefined,
  };
});

// 이력 훅의 대역: ChatShell 이 넘기는 선택 인자(`historyFloorOf`)를 잡고, 열린 이력이 아는 가장 큰 seq 를 시험이 정한다.
const timelineSpy = vi.hoisted(() => ({
  options: [] as Array<{ historyFloorOf?: (channelId: string) => number | null } | undefined>,
  newestSeq: null as number | null,
}));
vi.mock("@/features/timeline/useTimeline", async () => {
  const { idleTimelineMock } = await import("@/features/timeline/idleTimelineMock");
  const { emptyTimeline } = await import("@momo/core/features/timeline/model");
  return {
    useTimeline: (_rt: unknown, _ws: string, _ch: string | null, _me: string, options?: { historyFloorOf?: (channelId: string) => number | null }) => {
      timelineSpy.options.push(options);
      return idleTimelineMock({ state: { ...emptyTimeline(), newestSeq: timelineSpy.newestSeq } });
    },
  };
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

/** 머리 안에서 잡은 이동 손. 대화를 옮기는 시험이 쓴다. */
const nav = vi.hoisted(() => ({ go: (_path: string): void | Promise<void> => undefined }));
vi.mock("@/app/SidebarDrawerToggle", async () => {
  const { useNavigate } = await import("react-router-dom");
  return {
    SidebarDrawerToggle: () => {
      nav.go = useNavigate();
      return null;
    },
  };
});

/** 여럿이 하는 대화를 켠 서버인가. 기본은 꺼짐(`null`). */
const groups = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/features/directory/groupConversations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/directory/groupConversations")>()),
  useGroupConversations: () => groups.value,
}));

const composerProps: { channelLabel: string; recipient: string }[] = [];
vi.mock("@/features/agents/useChannelAsks", () => ({
  useChannelAsks: () => [],
}));

vi.mock("@/features/chat/Composer", () => ({
  Composer: (props: { channelLabel: string; recipient: string }) => {
    composerProps.push({ channelLabel: props.channelLabel, recipient: props.recipient });
    return createElement("textarea", {
      id: "composer-input",
      "data-testid": "composer-input",
    });
  },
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

// 머리 ⋮ 의 대역: 무엇을 받았는지(내밀기 손 `onLeaveDm` · `pins` · `terminal`)만 잡고 DOM 자리를 표시한다.
// 메뉴 자체의 동작은 ChannelHeaderMenu.handoff.test.tsx 가 잰다.
const headerMenu = vi.hoisted(() => ({
  props: [] as Array<{
    channel: { id: string };
    onLeaveDm?: (opener: HTMLElement | null) => void;
    pins?: unknown;
    terminal?: unknown;
  }>,
}));
vi.mock("@/features/chat/ChannelHeaderMenu", () => ({
  ChannelHeaderMenu: (props: {
    channel: { id: string };
    onLeaveDm?: (opener: HTMLElement | null) => void;
    pins?: unknown;
    terminal?: unknown;
  }) => {
    headerMenu.props.push(props);
    return createElement("button", {
      type: "button",
      "data-testid": "channel-title-menu",
    });
  },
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
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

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

let ko: AppLocale;
let en: AppLocale;

function LocationEcho() {
  const loc = useLocation();
  return createElement("div", { "data-testid": "route-echo" }, `${loc.pathname}${loc.search}`);
}

const queryClient = new QueryClient();
const withQueries = (tree: ReactElement) => createElement(QueryClientProvider, { client: queryClient }, tree);

async function mount(path = `/c/${DM_ID}`, locale?: AppLocale): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(LocaleProvider, {
    locale: locale ?? ko,
    children: createElement(
      SessionProvider,
      { value: sessionValue() },
      createElement(
        MemoryRouter,
        { initialEntries: [path] },
        createElement(
          Routes,
          null,
          createElement(Route, {
            path: "/c/:channelId",
            element: createElement(ChatShell),
          }),
          // 인덱스 라우트(#4252): 채널이 없을 때 어떤 대화를 열어 주는가.
          createElement(Route, { path: "/", element: createElement(ChatShell) }),
          createElement(Route, { path: "/search", element: createElement(LocationEcho) })
        )
      )
    ),
  });
  await act(async () => {
    mountedRoot?.render(withQueries(tree));
    await Promise.resolve();
  });
  return host;
}

function unmount(): void {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
}

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

beforeEach(() => {
  localStorage.clear();
  goneVerdicts.byId.clear();
  readProjection.byChannel = new Map();
  rosterFailure.failed = false;
  groups.value = null;
  rosterMembers = [self];
  composerProps.length = 0;
  channelsState.isLoading = false;
  channelsState.error = null;
  channelsState.groups = {
    channels: [],
    dms: [
      {
        id: DM_ID,
        workspaceId: WS,
        kind: "dm",
        muted: false,
        memberIds: [ME, GONE],
      } as Channel,
    ],
  };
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
  unmount();
  vi.unstubAllGlobals();
});


// =============================================================================
// #5825 수리 1회차(검수 r1 M6 V1·V2·V11): 1:1 머리 ⋮ 의 「대화 나가기」 내밀기와 넘김, 열린 이력이 아는 seq, 하한 손.
// 실제 ChatShell 을 세우고 머리 메뉴·이력 훅만 대역으로 둔다 - 판정(`dmLeaveOffered`)과 넘김(`requestDmLeave`)은 실제 코드가 한다.
// =============================================================================

const PEER = "00000000-0000-7000-8000-000000000111";
const AGENT = "00000000-0000-7000-8000-000000000112";
const DM_HUMAN = "00000000-0000-7000-8000-0000000002b1";
const DM_AGENT = "00000000-0000-7000-8000-0000000002b2";
const OTHER = "00000000-0000-7000-8000-0000000002b3";

function member(id: string, displayName: string, handle: string, kind: "human" | "agent" = "human"): RosterMember {
  return { ...self, id, displayName, handle, kind, role: "member" };
}
function dm(id: string, other: string): Channel {
  return { id, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, other] } as Channel;
}
/** 새 서버의 읽음 투영 행(`historyFromSeq` 칸이 있다). */
function projectionRow(channelId: string, historyFromSeq: number | null, withKey = true) {
  const row: Record<string, unknown> = {
    channelId, lastReadSeq: 3, latestSeq: 3, unreadCount: 0, mentionCount: 0,
    markedUnreadBeforeSeq: null, latestReadableSeq: 3, closedAtSeq: null,
  };
  if (withKey) row.historyFromSeq = historyFromSeq;
  return row;
}
function setProjection(rows: Array<ReturnType<typeof projectionRow>>) {
  readProjection.byChannel = new Map(rows.map((row) => [String(row.channelId).toLowerCase(), row]));
}

/** 마지막 렌더의 머리 메뉴가 받은 `onLeaveDm`. */
const lastLeaveHand = () => headerMenu.props.at(-1)?.onLeaveDm;

describe("ChatShell · 1:1 머리 ⋮ 의 「대화 나가기」 (#5825)", () => {
  let observed: ReturnType<typeof useDmLeaveStore> | null = null;
  beforeEach(() => {
    headerMenu.props.length = 0;
    timelineSpy.options.length = 0;
    timelineSpy.newestSeq = null;
    resetDmLeaveStoreForTest();
    resetDmLeaveFoldForTest();
    rosterMembers = [self, member(PEER, "이서연", "seoyeon"), member(AGENT, "정리봇", "tidy", "agent")];
    channelsState.groups = { channels: [], dms: [dm(DM_HUMAN, PEER), dm(DM_AGENT, AGENT)] };
    observed = null;
  });
  afterEach(() => {
    endDmLeaveRequest();
    resetDmLeaveStoreForTest();
    resetDmLeaveFoldForTest();
  });

  it("새 서버의 사람끼리 1:1 머리에는 내미는 손이 있고, 고르면 머리에서 온 요청이 이름·열린 이력 없이 저장소에 적힌다 (V2)", async () => {
    setProjection([projectionRow(DM_HUMAN, null)]);
    await mount(`/c/${DM_HUMAN}`);
    const hand = lastLeaveHand();
    expect(hand).toBeTypeOf("function");
    const opener = document.createElement("button");
    function Probe() {
      observed = useDmLeaveStore();
      return null;
    }
    const probeHost = document.createElement("div");
    const probeRoot = createRoot(probeHost);
    await act(async () => probeRoot.render(createElement(Probe)));
    await act(async () => hand!(opener));
    expect(observed!.request).toMatchObject({
      workspaceId: WS,
      channelId: DM_HUMAN,
      name: "이서연",
      via: "header",
      opener,
      observedSeq: null,
      rootIds: [],
    });
    await act(async () => probeRoot.unmount());
  });

  it("에이전트와의 1:1 · 옛 서버(투영에 하한 칸 없음) · 투영이 아직 없을 때는 내미는 손이 없다 (V1)", async () => {
    setProjection([projectionRow(DM_AGENT, null)]);
    await mount(`/c/${DM_AGENT}`);
    expect(headerMenu.props.length).toBeGreaterThan(0);
    expect(lastLeaveHand()).toBeUndefined();

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    headerMenu.props.length = 0;
    setProjection([projectionRow(DM_HUMAN, null, false)]);
    await mount(`/c/${DM_HUMAN}`);
    expect(headerMenu.props.length).toBeGreaterThan(0);
    expect(lastLeaveHand()).toBeUndefined();

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    headerMenu.props.length = 0;
    setProjection([]);
    await mount(`/c/${DM_HUMAN}`);
    expect(lastLeaveHand()).toBeUndefined();
  });

  it("이 워크스페이스의 나가기가 접히면(405·501) 머리에서도 손이 걷힌다", async () => {
    setProjection([projectionRow(DM_HUMAN, null)]);
    await mount(`/c/${DM_HUMAN}`);
    expect(lastLeaveHand()).toBeTypeOf("function");
    const { foldDmLeaveAbsent } = await import("@momo/core/features/channels/dmLeave");
    const { noteDmLeaveFolded } = await import("@/features/sidebar/dmLeaveStore");
    foldDmLeaveAbsent(WS);
    await act(async () => noteDmLeaveFolded());
    expect(lastLeaveHand()).toBeUndefined();
  });

  it("열려 있는 이력이 아는 가장 큰 seq 를 「대화 나가기」가 읽는 자리에 적는다 (V11)", async () => {
    setProjection([projectionRow(DM_HUMAN, null)]);
    timelineSpy.newestSeq = 25;
    await mount(`/c/${DM_HUMAN}`);
    expect(openTimelineFor(WS, DM_HUMAN)?.newestSeq).toBe(25);
    expect(openTimelineFor(WS, OTHER)).toBeNull();
  });

  it("이력 훅에 하한 손을 넘기고, 그 손은 읽음 투영의 하한을 대화마다 읽는다", async () => {
    setProjection([projectionRow(DM_HUMAN, 11), projectionRow(DM_AGENT, null)]);
    await mount(`/c/${DM_HUMAN}`);
    const floorOf = timelineSpy.options.at(-1)?.historyFloorOf;
    expect(floorOf).toBeTypeOf("function");
    expect(floorOf!(DM_HUMAN)).toBe(11);
    expect(floorOf!(DM_HUMAN.toUpperCase())).toBe(11);
    expect(floorOf!(DM_AGENT)).toBeNull();
    expect(floorOf!(OTHER)).toBeNull();
  });

  it("`/` 첫 진입에서 채널 목록이 오는 동안(channelId=null, isLoading=true) 머리 오른쪽 단추 자리를 미리 잡고, 목록이 오면 실제 단추로 바뀐다 (#5913 · #6680)", async () => {
    const publicChannel: Channel = {
      id: OTHER,
      workspaceId: WS,
      kind: "public",
      name: "general",
      muted: false,
    };
    channelsState.isLoading = true;
    channelsState.groups = { channels: [], dms: [] };
    await mount("/");
    const vessel = document.querySelector('[data-testid="channel-header-action-group"]');
    const searchSlot = vessel?.querySelector('[data-testid="channel-search-slot"]');
    const memberSlot = vessel?.querySelector('[data-testid="channel-member-count-slot"]');
    const huddleSlot = vessel?.querySelector('[data-testid="huddle-control-slot"]');
    const menuSlot = document.querySelector('[data-testid="channel-title-menu-slot"]');
    expect(searchSlot?.getAttribute("aria-hidden")).toBe("true");
    expect(searchSlot?.className).toContain("size-control");
    expect(memberSlot?.getAttribute("aria-hidden")).toBe("true");
    expect(memberSlot?.className).toContain("h-control");
    expect(memberSlot?.className).toContain("channel-head-count-button");
    expect(huddleSlot?.getAttribute("aria-hidden")).toBe("true");
    expect(huddleSlot?.className).toContain("size-control");
    expect(menuSlot?.getAttribute("aria-hidden")).toBe("true");
    expect(menuSlot?.className).toContain("size-icon-button");
    // ⋮ 슬롯은 그릇 밖 오른쪽에 선다.
    expect(vessel?.contains(menuSlot ?? null)).toBe(false);
    expect(headerMenu.props).toHaveLength(0);

    // 목록이 도착하면 자리 예약은 모두 걷히고 실제 머리 단추가 선다.
    channelsState.isLoading = false;
    channelsState.groups = { channels: [publicChannel], dms: [] };
    await act(async () => {
      mountedRoot?.render(withQueries(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(
            SessionProvider,
            { value: sessionValue() },
            createElement(
              MemoryRouter,
              { initialEntries: ["/"] },
              createElement(
                Routes,
                null,
                createElement(Route, { path: "/c/:channelId", element: createElement(ChatShell) }),
                createElement(Route, { path: "/", element: createElement(ChatShell) })
              )
            )
          ),
        })
      ));
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="channel-search-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-member-count-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="huddle-control-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-title-menu-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-search"]')).not.toBeNull();
    expect(headerMenu.props).toHaveLength(1);
    expect(headerMenu.props[0]?.channel.id).toBe(OTHER);
  });

  it("목록 읽기가 끝났는데(isLoading=false) 열린 방이 없으면 머리 자리 예약을 남기지 않는다 (#5913)", async () => {
    channelsState.isLoading = false;
    channelsState.groups = { channels: [], dms: [] };
    await mount("/");
    expect(document.querySelector('[data-testid="channel-header-action-group"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-search-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-member-count-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="huddle-control-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-title-menu-slot"]')).toBeNull();
    expect(headerMenu.props).toHaveLength(0);
    expect(readHeaderRoomKindHint(WS)).toBe("empty");
  });

  it("`/` 첫 진입 예약은 기기가 기억한 첫 방 종류(1:1 DM · 그룹 DM · 빈 방)와 허들 꺼짐에 딱 맞춰 자리를 잡는다 (#6644 · #6680)", async () => {
    channelsState.isLoading = true;
    channelsState.groups = { channels: [], dms: [] };

    // 1) 1:1 DM 기억: 멤버 수 슬롯은 잡지 않고 돋보기 · 허들(그릇 안) · ⋮(그릇 밖)만 예약한다.
    writeHeaderRoomKindHint(WS, "dm");
    await mount("/");
    expect(document.querySelector('[data-testid="channel-search-slot"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="channel-member-count-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="huddle-control-slot"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="channel-title-menu-slot"]')).not.toBeNull();
    unmount();

    // 2) 그룹 DM 기억: 멤버 수 슬롯 없이 돋보기 · 허들(그릇 안) · ⋮(그릇 밖)를 예약한다(#6680).
    writeHeaderRoomKindHint(WS, "group-dm");
    await mount("/");
    expect(document.querySelector('[data-testid="channel-search-slot"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="channel-member-count-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="huddle-control-slot"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="channel-title-menu-slot"]')).not.toBeNull();
    unmount();

    // 3) 빈 방 기억: 어떤 머리 슬롯도 예약하지 않는다.
    writeHeaderRoomKindHint(WS, "empty");
    await mount("/");
    expect(document.querySelector('[data-testid="channel-header-action-group"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-search-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-member-count-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="huddle-control-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-title-menu-slot"]')).toBeNull();
    unmount();

    // 4) 허들 꺼짐 기억: 채널 예약에서도 허들 슬롯을 처음부터 잡지 않는다.
    writeHeaderRoomKindHint(WS, "channel");
    writeHeaderHuddleHint(WS, "unconfigured");
    await mount("/");
    expect(document.querySelector('[data-testid="channel-search-slot"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="channel-member-count-slot"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="huddle-control-slot"]')).toBeNull();
    expect(document.querySelector('[data-testid="channel-title-menu-slot"]')).not.toBeNull();
  });

  it("목록이 정착하면 첫 방의 종류(1:1 DM · 그룹 DM)를 기기에 기억한다 (#6644)", async () => {
    const groupDm: Channel = {
      id: OTHER,
      workspaceId: WS,
      kind: "dm",
      dmKey: "group:team",
      muted: false,
      memberIds: [ME, GONE, "00000000-0000-7000-8000-000000000109"],
    };
    channelsState.isLoading = false;
    channelsState.groups = { channels: [], dms: [groupDm] };
    await mount("/");
    expect(readHeaderRoomKindHint(WS)).toBe("group-dm");
  });

  it("대화 머리 그릇 안에 돋보기가 서고 누르면 머리 아래 찾기 줄이 열리며, ⋮는 그릇 밖 오른쪽에 선다 (#6680 · #6676)", async () => {
    const publicChannel: Channel = {
      id: OTHER,
      workspaceId: WS,
      kind: "public",
      name: "general",
      muted: false,
    };
    channelsState.groups = { channels: [publicChannel], dms: [] };
    await mount(`/c/${OTHER}`);

    const vessel = document.querySelector<HTMLElement>('[data-testid="channel-header-action-group"]');
    const searchBtn = vessel?.querySelector<HTMLButtonElement>('[data-testid="channel-search"]');
    const menuBtn = document.querySelector<HTMLElement>('[data-testid="channel-title-menu"]');
    expect(vessel).not.toBeNull();
    expect(searchBtn).not.toBeNull();
    expect(menuBtn).not.toBeNull();
    expect(vessel?.contains(menuBtn ?? null)).toBe(false);
    expect(searchBtn?.hasAttribute("title")).toBe(false);
    expect(searchBtn?.getAttribute("aria-label")).toBe("대화 안에서 찾기");
    // 툴팁 확인 (focus-visible)
    const origMatches = searchBtn!.matches.bind(searchBtn!);
    vi.spyOn(searchBtn!, "matches").mockImplementation((sel: string) =>
      sel === ":focus-visible" ? true : origMatches(sel)
    );
    act(() => searchBtn!.focus());
    const tip = searchBtn?.parentElement?.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(tip?.textContent).toMatch(/^대화 안에서 찾기(⌘|Ctrl)F$/);
    expect(tip?.getAttribute("data-side")).toBe("bottom");

    // 누르면 화면을 떠나지 않고 찾기 줄이 서고 캐럿이 거기 있다. 다시 누르면 닫힌다.
    const input = () => document.querySelector<HTMLInputElement>('[data-testid="find-input"]');
    act(() => searchBtn?.click());
    expect(document.activeElement).toBe(input());
    expect(input()?.placeholder).toBe("이 채널에서 찾기");
    expect(searchBtn?.getAttribute("aria-pressed")).toBe("true");
    act(() => searchBtn?.click());
    expect(input()).toBeNull();

    // ⌘F(그 밖은 Ctrl+F)도 같은 줄을 연다. 한글 두벌식의 「ㄹ」이어도 물리 키로 듣는다.
    const mac = /mac/i.test(navigator.platform || navigator.userAgent);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ㄹ", code: "KeyF", metaKey: mac, ctrlKey: !mac, cancelable: true })
      );
    });
    expect(input()).not.toBeNull();
  });

  it("그룹 DM에서도 그릇에 멤버 수 없이 돋보기만 담고, 그릇 밖 ⋮에 고정 목록을 넘긴다 (#6680)", async () => {
    const groupDm: Channel = {
      id: OTHER,
      workspaceId: WS,
      kind: "dm",
      dmKey: "group:team",
      muted: false,
      memberIds: [ME, PEER, "00000000-0000-7000-8000-000000000109"],
    };
    channelsState.groups = { channels: [], dms: [groupDm] };
    await mount(`/c/${OTHER}`);
    const vessel = document.querySelector('[data-testid="channel-header-action-group"]');
    const searchBtn = vessel?.querySelector<HTMLButtonElement>('[data-testid="channel-search"]');
    expect(vessel?.querySelector('[data-testid="channel-member-count"]')).toBeNull();
    // 1:1과 그룹은 말을 할 수 있는지의 답이 오면 한 번 더 그린다(ADR-0241 D6). 마지막에 그린 것을 본다.
    expect(headerMenu.props.at(-1)?.channel.id).toBe(OTHER);
    expect(headerMenu.props.at(-1)?.pins).toBeDefined();
    expect(headerMenu.props.at(-1)?.onLeaveDm).toBeUndefined();
    act(() => searchBtn?.click());
    expect(document.querySelector<HTMLInputElement>('[data-testid="find-input"]')?.placeholder).toBe("이 대화에서 찾기");
  });

  it("영어 로케일에서 돋보기 이름은 한글 없이 영어로 나온다 (#6680)", async () => {
    const publicChannel: Channel = {
      id: OTHER,
      workspaceId: WS,
      kind: "public",
      name: "general",
      muted: false,
    };
    channelsState.groups = { channels: [publicChannel], dms: [] };
    await mount(`/c/${OTHER}`, en);
    const searchBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-search"]');
    expect(searchBtn?.getAttribute("aria-label")).toBe("Find in conversation");
    expect(searchBtn?.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
  });
});

describe("ChatShell · 대화를 옮긴 뒤의 머리 (#5394)", () => {
  it.each([["켠", {}], ["끈", null]])("여럿이 하는 대화를 %s 서버에서 앞 대화의 이름이 남지 않는다", async (_word, open) => {
    groups.value = open;
    rosterMembers = [self, member(PEER, "윤서", "yunseo"), member(GONE, "서아", "seoa")];
    channelsState.groups = { channels: [], dms: [dm(DM_HUMAN, PEER), dm(OTHER, GONE)] };
    const twins: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...said) => { twins.push(said.join(" ")); });
    const host = await mount(`/c/${DM_HUMAN}`);
    for (const id of [OTHER, DM_HUMAN, OTHER]) {
      await act(async () => { await nav.go(`/c/${id}`); });
    }
    const titles = [...host.querySelectorAll(".channel-head-title")].map((head) => head.textContent);
    expect(titles).toHaveLength(1);
    expect(titles[0]).toContain("서아");
    expect(twins.filter((line) => line.includes("same key"))).toEqual([]);
    spy.mockRestore();
  });
});
