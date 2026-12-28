// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { holdGlobalShortcuts } from "@/app/globalShortcutHold";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, ReadState, RosterMember } from "@momo/core/lib/api";
import { emptySidebarPrefs } from "@momo/core/features/sidebar/sidebarSections";
import { noteDmAgentLead } from "@momo/core/features/agents/dmAgents";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { NetworkError } from "@momo/core/lib/http";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ShellNavProvider } from "@/app/shellNav";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { Sidebar } from "./Sidebar";
import { REVIVAL_RETRY_DELAY_MS } from "./dmRevival";
import { GONE_UNREAD_RETRY_DELAY_MS } from "./goneUnreadVerdicts";
import { DM_CLOSURE_CACHE_KEY, DM_CLOSURE_MIGRATED_KEY, resetDmClosureFoldForTest } from "./dmClosureModel";
import { resetDmMigrationForTest } from "./useDmVisibility";
import { isDmLeaveListHeld, resetDmLeaveStoreForTest, setOpenTimeline } from "./dmLeaveStore";
import { resetDmLeaveFoldForTest } from "@momo/core/features/channels/dmLeave";
import {
  closeDmOnDevice,
  closedAtSeqOf,
  closedDmsFor,
  reloadClosedDmsForTest,
} from "./sidebarDmClosure";

// 화면 문구는 사전에서 읽는다(#6045). 한국어를 단정하던 시험은 한국어 언어 객체로 감싸 같은 문장을 그대로 단정한다.
let koLocale: AppLocale;
beforeAll(async () => {
  koLocale = await koreanLocale();
});
const withKo = (element: ReactElement) => createElement(LocaleProvider, { locale: koLocale, children: element });

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const CH_GENERAL = "00000000-0000-7000-8000-000000000202";

vi.mock("@/features/workspace/useAddWorkspace", () => ({
  useOpenAddWorkspace: () => () => undefined,
}));

vi.mock("@/features/channels/useCreateChannel", () => ({
  useOpenCreateChannel: () => () => undefined,
  useCreateChannelOpen: () => false,
}));

const openNewDm = vi.fn();
vi.mock("@/features/directory/useNewDm", () => ({
  useOpenNewDm: () => openNewDm,
  useNewDmOpen: () => false,
}));

/** 터치(hover: none) 표면을 시험이 켠다. 기본은 포인터다. */
const touch = vi.hoisted(() => ({ hoverNone: false }));
vi.mock("@/features/emoji/useHoverNone", () => ({
  useHoverNone: () => touch.hoverNone,
}));

vi.mock("./ProfileCard", () => ({
  ProfileCard: () => null,
}));

vi.mock("./WorkspaceRail", () => ({
  WorkspaceRail: () => null,
}));

// 다이얼로그만 재운다. 같은 모듈의 `Keycaps`는 ⌘K 팔레트가 키캡 힌트를 그릴 때
// 쓰는 순수 컴포넌트라 진짜가 필요하다 (ADR-0186 D1).
vi.mock("@/app/ShortcutHelpDialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/ShortcutHelpDialog")>()),
  ShortcutHelpDialog: () => null,
}));

vi.mock("@/features/drafts/DraftsNavItem", () => ({
  DraftsNavItem: () => null,
}));

const PEER_PLAIN = "00000000-0000-7000-8000-000000000111";
const PEER_PHOTO = "00000000-0000-7000-8000-000000000112";
const PEER_AWAY = "00000000-0000-7000-8000-000000000113";
const PEER_AGENT = "00000000-0000-7000-8000-000000000114";
const GHOST = "00000000-0000-7000-8000-000000000199";

const NOW = 1_800_000_000_000;
function member(id: string, patch: Partial<RosterMember>): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "이름",
    handle: "handle",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: NOW,
    updatedAtMs: NOW,
    ...patch,
  };
}
const self = member(MEMBER_ID, { displayName: "한지후", handle: "jihu", role: "owner" });
const roster = [
  self,
  member(PEER_PLAIN, { displayName: "이도현", handle: "dohyun" }),
  member(PEER_PHOTO, { displayName: "박서연", handle: "seoyeon", avatarUrl: "/media/seoyeon.png" }),
  member(PEER_AWAY, { displayName: "최민수", handle: "minsu", presenceStatus: "away" }),
  member(PEER_AGENT, { displayName: "김인턴", handle: "intern", kind: "agent", hostOnline: true }),
];

/** 시험이 `online` 을 실은 행을 되돌리는 원본(#4692). 행 객체는 바꾸지 않고 자리에 새 객체를 넣는다. */
const ROSTER_FIXTURE = [...roster];
/** 명부의 사람 행에 접속 여부를 싣는다(서버가 읽어 싣는 `online`). `undefined` 는 「서버가 말하지 않았다」다. */
function setOnline(byId: Record<string, boolean | undefined>): void {
  roster.forEach((row, index) => {
    if (row.id in byId) roster[index] = { ...row, online: byId[row.id] };
  });
}

function dm(id: string, others: string[]): Channel {
  return {
    id,
    workspaceId: WS,
    kind: "dm",
    name: undefined,
    memberIds: [MEMBER_ID, ...others],
    muted: false,
  } as Channel;
}
const DM_ID = (n: number) => `00000000-0000-7000-8000-0000000003${String(n).padStart(2, "0")}`;
const dms: Channel[] = [
  dm(DM_ID(1), [PEER_PLAIN]),
  dm(DM_ID(2), [PEER_PHOTO]),
  dm(DM_ID(3), [PEER_AWAY]),
  dm(DM_ID(4), [PEER_AGENT]),
  dm(DM_ID(5), []),
  dm(DM_ID(6), [GHOST]),
];
const general: Channel = {
  id: CH_GENERAL,
  workspaceId: WS,
  kind: "public",
  name: "일반",
  muted: false,
};

const channelsQuery = {
  isLoading: false,
  isPending: false,
  error: null as Error | null,
  refetch: () => undefined,
  groups: { channels: [general], dms: [] as Channel[] },
  data: [general] as Channel[],
};

/** 서버 읽음 투영의 대역. 닫은 DM 이 돌아오는 조건(latestSeq)과 투영의 국면을 시험이 돌린다. */
const readStatesQuery = {
  byChannel: new Map<string, ReadState>(),
  isPending: false,
  isError: false,
  /** 읽음 투영이 실패했을 때의 그 오류 객체(원인 문장을 정한다, #5279 A). */
  error: null as unknown,
  data: [] as ReadState[] | undefined,
  refetch: (() => undefined) as () => unknown,
};

function readState(channelId: string, latestSeq: number, lastReadSeq = latestSeq): ReadState {
  return {
    channelId,
    lastReadSeq,
    latestSeq,
    unreadCount: Math.max(0, latestSeq - lastReadSeq),
    mentionCount: 0,
    markedUnreadBeforeSeq: null,
  };
}

function setReadStates(states: ReadState[]) {
  readStatesQuery.byChannel = new Map(states.map((state) => [state.channelId.toLowerCase(), state]));
  readStatesQuery.data = states;
}

/**
 * 에이전트 생존 판정의 대역(#3964): id → 상태. 적지 않은 에이전트는 404(= 「라벨 없음」, 호스티드가 아님)다.
 * `"pending"` 은 응답이 오지 않는다(아직 모름).
 */
const liveness = vi.hoisted(() => ({ byAgent: new Map<string, string>() }));

/**
 * 닫은 뒤의 메시지 쪽의 대역(#4142). 적지 않은 DM 은 사람이 쓴 글 한 건이 있다(= 되살아난다).
 * `"fail"` 은 읽기가 실패한다. 호출 기록으로 「한 번만 읽는다」를 잡는다.
 */
type RevivalPage = Array<{ type: string; props?: Record<string, unknown> }>;
const revival = vi.hoisted(() => ({
  /** 채널 id(소문자) -> 쪽. 함수면 요청의 `after` 로 쪽을 고른다(같은 DM 을 되살림과 안 읽음 판정이 다른 `after` 로 읽을 때). */
  pages: new Map<string, "fail" | "pending" | RevivalPage | ((after: number | undefined) => RevivalPage)>(),
  calls: [] as Array<{ channelId: string; after?: number; limit?: number }>,
  /**
   * 채널 id(소문자) -> 문(#4273). 문이 닫혀 있는 동안 그 DM 의 읽기는 요청은 나가도(`calls` 에 남는다) 응답이 오지 않고, 시험이
   * `holdRevivalRead` 가 돌려준 함수로 열면 그때 적어 둔 쪽으로 끝난다. `"pending"` 은 영영 오지 않지만 이 문은 시험이 연다.
   * 「읽는 중」을 시간이 아니라 시험이 정한다: 응답이 마이크로태스크로 끝나는 대역에서는 `await rerender()` 가 돌아온 시점에
   * 읽기가 끝났는지가 이벤트 루프의 사정(react-query 알림 타이머와 `act` 복귀의 앞뒤)에 달려 부하에서 뒤집힌다.
   */
  holds: new Map<string, Promise<void>>(),
}));
/** 「대화 나가기」 경로의 대역(ADR-0177 증보 2026-11-14 D16, #5825). `fail` 이 상태 코드면 그 코드로 거절한다. */
const leave = vi.hoisted(() => ({
  calls: [] as Array<{ channelId: string; seenSeq: number }>,
  fail: null as number | null,
  /** 거절의 `error.code`(409 `dm_leave_unavailable` 등). */
  code: undefined as string | undefined,
  /** 왕복을 붙든다(진행 중 낱말을 잰다). 시험이 연다. */
  gate: null as Promise<void> | null,
}));
/** 내 예약 목록의 대역(확인 창의 「예약해 둔 메시지 N개」). */
const scheduledRows = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; channelId: string; status: string; rev: number }>,
  /** 목록을 붙든다(「아직 모름」을 잰다). 시험이 연다. */
  gate: null as Promise<void> | null,
}));
vi.mock("@momo/core/features/scheduled/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/scheduled/api")>()),
  listAllScheduledMessages: async () => {
    if (scheduledRows.gate !== null) await scheduledRows.gate;
    return scheduledRows.rows;
  },
}));
/** 1:1 열기 경로의 대역(#8124). `fail`이면 거절한다. */
const opening = vi.hoisted(() => ({ calls: [] as string[], fail: false }));
/** DM 닫기 경로의 대역(ADR-0177 D7, #4228). `fail` 이 상태 코드면 그 코드로 거절하고, 네트워크 실패면 `"network"`. */
const closure = vi.hoisted(() => ({
  calls: [] as Array<{ kind: "PUT" | "DELETE"; channelId: string; seenSeq?: number }>,
  fail: null as number | "network" | null,
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  const answer = () => {
    if (closure.fail === "network") throw new Error("offline");
    if (closure.fail !== null) throw new actual.ApiError(closure.fail, "x");
  };
  return {
    ...actual,
    openDirectMessage: async (workspaceId: string, memberId: string) => {
      opening.calls.push(memberId);
      if (opening.fail) throw new actual.ApiError(500, "boom");
      const channel = { id: "00000000-0000-7000-8000-000000000340", workspaceId, kind: "dm", memberIds: [], muted: false };
      return { channel, created: true };
    },
    closeDm: async (_ws: string, channelId: string, seenSeq: number) => {
      closure.calls.push({ kind: "PUT", channelId: channelId.toLowerCase(), seenSeq });
      answer();
    },
    reopenDm: async (_ws: string, channelId: string) => {
      closure.calls.push({ kind: "DELETE", channelId: channelId.toLowerCase() });
      answer();
    },
    leaveDm: async (_ws: string, channelId: string, seenSeq: number) => {
      leave.calls.push({ channelId: channelId.toLowerCase(), seenSeq });
      if (leave.gate !== null) await leave.gate;
      if (leave.fail !== null) throw new actual.ApiError(leave.fail, "x", leave.code);
    },
    fetchMessages: async (_ws: string, channelId: string, query: { after?: number; limit?: number } = {}) => {
      revival.calls.push({ channelId: channelId.toLowerCase(), after: query.after, limit: query.limit });
      const hold = revival.holds.get(channelId.toLowerCase());
      if (hold !== undefined) await hold;
      const entry = revival.pages.get(channelId.toLowerCase()) ?? [{ type: "text" }];
      const page = typeof entry === "function" ? entry(query.after) : entry;
      if (page === "fail") throw new actual.ApiError(500, "boom");
      if (page === "pending") return new Promise<never>(() => undefined);
      return {
        messages: page.map((m, i) => ({
          id: `m${i}`,
          channelId,
          seq: (query.after ?? 0) + 1 + i,
          authorMemberId: "x",
          ...m,
        })),
      };
    },
    fetchAgentLiveness: async (_ws: string, agentId: string) => {
      const state = liveness.byAgent.get(agentId.toLowerCase());
      if (state === undefined) throw new actual.ApiError(404, "not found");
      if (state === "pending") return new Promise(() => undefined);
      return { agentMemberId: agentId, state };
    },
  };
});

/**
 * 명부(roster) 쿼리의 국면(#4252). `pending` 이면 명부가 비어 있고 아직 도착하지 않았다. `failed` 이면 한 번도 못 받은 채
 * 실패했다(`isError`, 데이터 없음). 둘 다 명부는 비어 있다.
 */
const rosterPhase = vi.hoisted(() => ({ pending: false, failed: false, error: null as unknown }));
/** 「다시 시도」가 다시 부르는 쿼리의 대역(#4252, design-review H2·M1). */
const refetchers = vi.hoisted(() => ({ roster: vi.fn(), read: vi.fn() }));

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => channelsQuery,
    useDirectory: () => ({
      directory: makeDirectory(rosterPhase.pending || rosterPhase.failed ? [] : roster),
      isPending: rosterPhase.pending,
      isLoading: rosterPhase.pending,
      isError: rosterPhase.failed,
      error: rosterPhase.failed ? rosterPhase.error : null,
      data: undefined,
      refetch: refetchers.roster,
    }),
    useReadStates: () => readStatesQuery,
  };
});
vi.mock("@momo/core/features/sidebar/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/sidebar/api")>();
  return {
    ...actual,
    fetchSidebarPrefs: async () => emptySidebarPrefs(),
    putSidebarPrefs: async (_ws: string, prefs: unknown) => prefs,
  };
});

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchWorkspace: async () => ({
      id: WS,
      slug: "dawn",
      name: "새벽",
      updatedAtMs: 1_800_000_000_000,
      roleLabels: {},
      welcomeAgentMemberId: null,
      welcomePrompt: "",
    }),
  };
});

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
        id: MEMBER_ID,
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

let queryClient: QueryClient | null = null;
let currentPath = "/";
/** 사전 문장을 한국어로 단정하는 시험만 켠다(공급자가 없으면 번들된 영어로 물러난다). */
let koreanLocaleForTest: AppLocale | null = null;

function buildTree(): ReactElement {
  const tree = buildBaseTree();
  return koreanLocaleForTest ? createElement(LocaleProvider, { locale: koreanLocaleForTest, children: tree }) : tree;
}

function buildBaseTree(): ReactElement {
  queryClient ??= new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(
      SessionProvider,
      { value: sessionValue() },
      createElement(
        ShellNavProvider,
        {
          value: {
            isMobile: false,
            drawerOpen: false,
            openDrawer: () => undefined,
            closeDrawer: () => undefined,
          },
        },
        createElement(
          MemoryRouter,
          { initialEntries: [currentPath] },
          createElement(Sidebar, {
            onOpenQuickSwitcher: () => undefined,
            channelPaneCollapsed: false,
            treeHidden: false,
          })
        )
      )
    )
  );
}

async function mount(initialPath = "/"): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  queryClient = null;
  currentPath = initialPath;
  await act(async () => {
    mountedRoot?.render(withKo(buildTree()));
    await Promise.resolve();
  });
  return host;
}

/** 같은 트리를 다시 그린다(라우터 상태는 남는다). 훅 대역의 값을 바꾼 뒤에 쓴다. */
async function rerender(): Promise<void> {
  await act(async () => {
    mountedRoot?.render(withKo(buildTree()));
    await Promise.resolve();
  });
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  rosterPhase.pending = false;
  rosterPhase.failed = false;
  rosterPhase.error = null;
  roster.splice(0, roster.length, ...ROSTER_FIXTURE);
  liveness.byAgent.clear();
  revival.pages.clear();
  revival.calls.length = 0;
  revival.holds.clear();
  closure.calls.length = 0;
  closure.fail = null;
  opening.calls.length = 0;
  opening.fail = false;
  leave.calls.length = 0;
  leave.fail = null;
  leave.code = undefined;
  leave.gate = null;
  scheduledRows.rows = [];
  scheduledRows.gate = null;
  resetDmLeaveFoldForTest();
  resetDmLeaveStoreForTest();
  resetDmClosureFoldForTest();
  resetDmMigrationForTest();
  touch.hoverNone = false;
  localStorage.clear();
  reloadClosedDmsForTest(null);
  readStatesQuery.isPending = false;
  readStatesQuery.isError = false;
  readStatesQuery.error = null;
  readStatesQuery.refetch = refetchers.read;
  refetchers.roster.mockClear();
  refetchers.read.mockClear();
  setReadStates([]);
  channelsQuery.isLoading = false;
  channelsQuery.groups = { channels: [general], dms };
  channelsQuery.data = [general, ...dms];
  openNewDm.mockClear();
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
  vi.unstubAllGlobals();
  localStorage.clear();
  reloadClosedDmsForTest(null);
});


const dmRow = (host: HTMLElement, channelId: string) =>
  host.querySelector<HTMLElement>(`[data-testid="channel-item"][data-channel-id="${channelId}"]`)!;
const dmHeader = (host: HTMLElement) =>
  host.querySelector<HTMLElement>('[data-testid="sidebar-section-dms-header"]')!;
const hover = (el: HTMLElement) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
  });
/**
 * 나간 멤버 DM 은 안 읽은 것이 없으면 목록에 없다(#4252, ADR-0177 D11). 그 행의 이름·아바타를 재려는 시험은 멘션을 하나 얹어 행이
 * 서게 한다(멘션은 사람이 직접 남긴 신호라 항상 보인다, 코어 5번).
 */
function showGhostRow(): void {
  setReadStates([{ ...readState(DM_ID(6), 1, 1), mentionCount: 1 }]);
}
const unmountForRemount = () => {
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
};
/**
 * DM 구역 머리 「⋯」 메뉴가 세는 「닫은 대화」 수(ADR-0177 D11, #4228). 「나간 멤버와의 대화 N개」 줄은 없어졌다: 나간 상대의 DM 은 안
 * 읽은 것이 없으면 목록에서 빠지고, 내가 닫은 대화와 함께 이 목록으로 간다. 닫은 대화가 없으면 메뉴 문이 서지 않는다(0).
 */
const closedCount = (host: HTMLElement) => {
  // 머리의 호버 클러스터는 쉴 때 DOM 에 없다(`data-section-action`): 호버해야 문이 선다.
  const header = dmHeader(host);
  if (header !== null) hover(header);
  return Number(
    host.querySelector<HTMLElement>('[data-testid="dm-section-menu"]')?.getAttribute("data-closed-count") ?? "0"
  );
};
/** 이 판에는 「나간 멤버와의 대화 N개」 줄이 어디에도 없다(수용기준 12). */
const foldLine = (host: HTMLElement) =>
  host.querySelector('[data-testid="gone-dm-toggle"]') ?? (host.textContent?.includes("나간 멤버와의 대화") ? host : null);

describe("사이드바 DM 구획 (#3662)", () => {
  it("「대화」 줄(nav-chat)은 없다 — 메뉴는 인박스부터다", async () => {
    const host = await mount();
    expect(host.querySelector('[data-testid="nav-chat"]')).toBeNull();
    expect(host.querySelector('[data-testid="nav-inbox"]')).not.toBeNull();
    const labels = [...host.querySelectorAll('[data-testid="sidebar-destinations"] nav a')].map(
      (a) => a.textContent?.trim()
    );
    expect(labels).not.toContain("대화");
  });

  it("+는 쉴 때 없고, 머리에 호버하면 서며, 누르면 눌린 버튼을 들고 새 DM 모달을 연다", async () => {
    const host = await mount();
    expect(host.querySelector('[data-testid="new-dm"]')).toBeNull();
    hover(dmHeader(host));
    const plus = host.querySelector<HTMLButtonElement>('[data-testid="new-dm"]');
    expect(plus).not.toBeNull();
    expect(plus!.tagName).toBe("BUTTON");
    expect(plus!.getAttribute("aria-label")).toBe("새 다이렉트 메시지 시작");
    act(() => plus!.click());
    expect(openNewDm).toHaveBeenCalledTimes(1);
    expect(openNewDm).toHaveBeenCalledWith(plus);
  });

  it("키보드로 머리 버튼에 닿으면(:focus-visible) 호버 없이도 +가 선다", async () => {
    const host = await mount();
    expect(host.querySelector('[data-testid="new-dm"]')).toBeNull();
    const real = HTMLElement.prototype.matches;
    const spy = vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (
      this: HTMLElement,
      selector: string
    ) {
      return selector === ":focus-visible" ? true : real.call(this, selector);
    });
    try {
      act(() => host.querySelector<HTMLElement>('[data-testid="section-collapse-dms"]')!.focus());
      expect(host.querySelector('[data-testid="new-dm"]')).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("DM이 하나도 없어도 구획과 +가 선다(문이 없는 빈 워크스페이스 방지)", async () => {
    channelsQuery.groups = { channels: [general], dms: [] };
    channelsQuery.data = [general];
    const host = await mount();
    expect(host.querySelector('[data-testid="sidebar-section-dms"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="dm-section-empty"]')).not.toBeNull();
    hover(dmHeader(host));
    expect(host.querySelector('[data-testid="new-dm"]')).not.toBeNull();
  });

  it("DM 행은 말풍선 아이콘이 아니라 상대의 아바타다: 사진 없으면 이니셜, 있으면 사진", async () => {
    const host = await mount();
    const plain = dmRow(host, DM_ID(1));
    expect(plain.textContent).toContain("이도현");
    expect(plain.querySelector("svg")).toBeNull();
    const plainAvatar = plain.querySelector('[data-testid="dm-avatar"]')!;
    expect(plainAvatar.getAttribute("data-avatar-kind")).toBe("human");
    expect(plainAvatar.textContent).toBe("이");
    expect(plainAvatar.querySelector("img")).toBeNull();

    const photo = dmRow(host, DM_ID(2)).querySelector('[data-testid="dm-avatar"]')!;
    expect(photo.querySelector("img")?.getAttribute("src")).toBe("/media/seoyeon.png");

    const agent = dmRow(host, DM_ID(4)).querySelector('[data-testid="dm-avatar"]')!;
    expect(agent.getAttribute("data-avatar-kind")).toBe("agent");
    expect(agent.textContent).toBe("김");
  });

  it("상태 점은 아는 것만: 자리 비움·연결된 에이전트는 점이 있고, 평범한 사람은 점이 없다", async () => {
    // 생존 판정이 없다(404)고 확정된 에이전트는 호스트 연결(`hostOnline`)만으로 점이 된다 (#3964).
    const host = await mount();
    await settle();
    const tone = (id: string) => dmRow(host, id).querySelector('[data-testid="dm-avatar"]')!.getAttribute("data-status-tone");
    expect(tone(DM_ID(1))).toBeNull();
    expect(tone(DM_ID(3))).toBe("warn");
    expect(tone(DM_ID(4))).toBe("ok");
    expect(dmRow(host, DM_ID(3)).textContent).toContain("자리 비움");
    expect(dmRow(host, DM_ID(3)).querySelector('[data-testid="dm-peer-dot"]')).not.toBeNull();
    expect(dmRow(host, DM_ID(4)).querySelector('[data-testid="dm-peer-dot"]')).not.toBeNull();
    expect(dmRow(host, DM_ID(1)).querySelector('[data-testid="dm-peer-dot"]')).toBeNull();
  });

  it("에이전트가 함께 있는 대화는 그 사람의 얼굴 · 이름 · 상태 점이고, 에이전트들은 이름표다. 같은 사람과의 대화 둘이 이름표와 낭독으로 갈린다 (#8126)", async () => {
    const [MARU, SAE] = ["00000000-0000-7000-8000-000000000115", "00000000-0000-7000-8000-000000000116"];
    roster.push(member(MARU!, { displayName: "마루", handle: "maru", kind: "agent" }), member(SAE!, { displayName: "새벽이", handle: "sae", kind: "agent" }));
    const rooms = [dm(DM_ID(3), [PEER_AWAY]), dm(DM_ID(7), [PEER_AWAY, PEER_AGENT]), dm(DM_ID(8), [PEER_AWAY, PEER_AGENT, MARU!, SAE!]), dm(DM_ID(9), [PEER_AWAY, PEER_PLAIN, MARU!])];
    channelsQuery.groups = { channels: [general], dms: rooms };
    channelsQuery.data = [general, ...rooms];
    const host = await mount();
    const read = (id: string) => {
      const row = dmRow(host, id);
      const heard = row.cloneNode(true) as HTMLElement;
      heard.querySelectorAll('[aria-hidden="true"], [data-row-icon]').forEach((node) => node.remove());
      const tag = row.querySelector<HTMLElement>('[data-testid="dm-agent-tag"]');
      return { heard: heard.textContent, tag: tag && [...tag.children].slice(1).map((part) => part.textContent), face: row.querySelector('[data-testid="dm-avatar"]')!.textContent, tone: row.querySelector('[data-testid="dm-avatar"]')!.getAttribute("data-status-tone") };
    };
    expect(read(DM_ID(3))).toEqual({ heard: "최민수, 자리 비움", tag: null, face: "최", tone: "warn" });
    expect(read(DM_ID(7))).toEqual({ heard: "최민수, 김인턴 함께, 자리 비움", tag: ["김인턴"], face: "최", tone: "warn" });
    // 넷이어도 이름표는 하나이고, 낭독은 모두를 말한다.
    expect(read(DM_ID(8))).toEqual({ heard: "최민수, 김인턴, 마루, 새벽이 함께, 자리 비움", tag: ["김인턴", "+2"], face: "최", tone: "warn" });
    // 사람이 여럿이면 이름과 수가 사람의 것이다. 얼굴 하나로 부르지 않는다.
    expect(read(DM_ID(9))).toMatchObject({ heard: "최민수, 이도현 · 3명, 마루 함께", tag: ["마루"], tone: null });
    // 대화가 마지막으로 말한 에이전트를 알게 되면 목록의 이름표도 따라간다.
    act(() => noteDmAgentLead(DM_ID(8), SAE!));
    expect(read(DM_ID(8)).tag).toEqual(["새벽이", "+2"]);
  });

  it("정체불명 「다이렉트 메시지」 행은 없다: 나 혼자의 DM은 「이름 (나)」, 명부에 없는 상대는 「나간 멤버」", async () => {
    const host = await mount();
    const labels = [...host.querySelectorAll('[data-testid="channel-item"]')].map((el) =>
      el.textContent?.trim()
    );
    expect(labels.filter((t) => t === "다이렉트 메시지")).toEqual([]);
    const selfRow = dmRow(host, DM_ID(5));
    expect(selfRow.textContent).toContain("한지후 (나)");
    expect(selfRow.querySelector('[data-testid="dm-avatar"]')?.textContent).toBe("한");
    // 명부에 없는 상대의 DM 은 안 읽음이 없으면 목록에 없다(#4252): 「닫은 대화」에 있다. 이름은 멘션이 행을 세운 판에서 잰다.
    expect(dmRow(host, DM_ID(6))).toBeNull();
    expect(closedCount(host)).toBe(1);
    unmountForRemount();
    showGhostRow();
    const withGhost = await mount();
    await settle();
    const ghostRow = dmRow(withGhost, DM_ID(6));
    expect(ghostRow.textContent).toContain("나간 멤버");
    expect(ghostRow.querySelector('[data-testid="dm-avatar"]')?.getAttribute("data-avatar-kind")).toBe("unknown");
  });
});

// =============================================================================
// DM 호버 X · 대화 닫기 (#3963)
// =============================================================================

/** 브라우저가 포인터가 행에 들어올 때 쏘는 것: 네이티브 mouseenter (SidebarRow 가 이것을 듣는다). */
const enterRow = (host: HTMLElement, channelId: string) =>
  act(() => {
    dmRow(host, channelId).closest("li")!.dispatchEvent(new MouseEvent("mouseenter"));
  });
const leaveRow = (host: HTMLElement, channelId: string) =>
  act(() => {
    dmRow(host, channelId).closest("li")!.dispatchEvent(new MouseEvent("mouseleave"));
  });
const closeButton = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>('[data-testid="dm-close"]');
const rowIds = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLElement>('[data-testid="channel-item"][data-channel-id]')].map(
    (el) => el.dataset.channelId
  );
/** 쿼리 응답(에이전트 생존 판정)이 도착해 다시 그려지도록 한 박자 기다린다. */
const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
/** requestAnimationFrame 한 번(캐럿 인계가 다음 프레임에 도착한다). */
const nextFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

describe("DM 호버 X (#3963)", () => {
  it("DM 행에만 선다: 호버하면 X, 채널 행은 호버해도 없다", async () => {
    const host = await mount();
    expect(closeButton(host)).toBeNull();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).not.toBeNull();
    leaveRow(host, DM_ID(1));
    expect(closeButton(host)).toBeNull();
    // 채널 행: 같은 호버에도 X 가 없다 — 채널을 치우는 문은 「나가기」(메뉴)다.
    act(() => {
      dmRow(host, CH_GENERAL).closest("li")!.dispatchEvent(new MouseEvent("mouseenter"));
    });
    expect(closeButton(host)).toBeNull();
  });

  it("X 는 상대의 이름을 말하고 탭 정거장이 아니다", async () => {
    const host = await mount();
    enterRow(host, DM_ID(1));
    const x = closeButton(host)!;
    expect(x.getAttribute("aria-label")).toBe("이도현, 목록에서 숨기기");
    expect(x.tabIndex).toBe(-1);
    // 링크 안의 버튼이 아니다: 앵커 안의 상호작용 콘텐츠는 클릭이 어느 쪽인지 브라우저마다 다르다.
    expect(dmRow(host, DM_ID(1)).contains(x)).toBe(false);
    // 같은 행 메뉴 트리거 상자 안에 선다: X 위의 우클릭도 행 메뉴를 연다.
    expect(x.closest("[data-row-menu-trigger]")).toBe(
      dmRow(host, DM_ID(1)).closest("[data-row-menu-trigger]")
    );
  });

  it("X 가 선 동안 링크가 알린다: 오른쪽 끝 덩어리를 내리고 그 자리를 비운다(tokens.css)", async () => {
    // 안 읽음이 있는 DM 에는 X 가 서지 않으므로(소유자 결정 2026-10-17) 알약과 X 는 한 행에 함께 서지 않는다.
    // 오른쪽 끝에는 그래도 점·알약·뒤따르는 슬롯(생존 라벨)이 설 수 있어 그 덩어리 하나가 내려간다.
    const host = await mount();
    const link = dmRow(host, DM_ID(3));
    expect(link.hasAttribute("data-row-close")).toBe(false);
    expect(link.querySelector("[data-row-trailing]")).not.toBeNull();
    enterRow(host, DM_ID(3));
    expect(link.hasAttribute("data-row-close")).toBe(true);
    leaveRow(host, DM_ID(3));
    expect(link.hasAttribute("data-row-close")).toBe(false);
  });

  it("DM 아바타는 글리프의 축에 앉는다고 행이 말한다", async () => {
    const host = await mount();
    const kinds = (id: string) =>
      dmRow(host, id).querySelector("[data-row-icon]")?.getAttribute("data-icon-kind");
    expect(kinds(DM_ID(1))).toBe("avatar");
    expect(kinds(CH_GENERAL)).toBeNull();
  });

  it("터치(hover: none)에는 X 가 서지 않는다", async () => {
    touch.hoverNone = true;
    const host = await mount();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).toBeNull();
  });
});

describe("DM 닫기는 안 읽음이 없을 때만 — 안 읽음이 있으면 X를 숨긴다 (#3963)", () => {
  const menuOpen = () => document.querySelector('[data-testid="channel-row-menu"]') !== null;
  const menuCloseItem = () => document.querySelector('[data-testid="channel-row-close-dm"]');
  const rightClickRow = (host: HTMLElement, channelId: string) =>
    act(() => {
      dmRow(host, channelId).dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 12, clientY: 40 })
      );
    });
  const flush = () =>
    act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  const escapeMenu = async () => {
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
  };

  beforeAll(() => {
    // Radix 메뉴가 jsdom 에서 열리도록(`SidebarRowContextMenu.test.tsx` 와 같은 대역).
    HTMLElement.prototype.scrollIntoView = () => undefined;
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.setPointerCapture = () => undefined;
    HTMLElement.prototype.releasePointerCapture = () => undefined;
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() { return undefined; }
        unobserve() { return undefined; }
        disconnect() { return undefined; }
      };
    }
  });

  it("안 읽은 메시지가 있는 DM 은 호버해도 X 가 서지 않는다 — 알약은 그대로다", async () => {
    setReadStates([readState(DM_ID(1), 12, 10)]);
    const host = await mount();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).toBeNull();
    expect(dmRow(host, DM_ID(1)).querySelector('[data-testid="unread-count"]')?.textContent).toBe("2");
    // 같은 목록의 읽은 DM 에는 선다: 규칙은 행마다다.
    leaveRow(host, DM_ID(1));
    enterRow(host, DM_ID(2));
    expect(closeButton(host)).not.toBeNull();
  });

  it("멘션이 있으면 X 가 서지 않는다(멘션 포함) — 안 읽음 수가 0 이어도", async () => {
    // 안 읽음 + 멘션
    setReadStates([{ ...readState(DM_ID(1), 12, 10), mentionCount: 1 }]);
    const host = await mount();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).toBeNull();
    leaveRow(host, DM_ID(1));
    // 멘션만(수가 0 인 투영도 멘션 알약은 선다)
    setReadStates([{ ...readState(DM_ID(1), 12), mentionCount: 1 }]);
    await rerender();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).toBeNull();
  });

  it("읽고 나면(투영의 안 읽음이 0 이 되면) X 가 다시 선다", async () => {
    setReadStates([readState(DM_ID(1), 12, 10)]);
    const host = await mount();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).toBeNull();
    leaveRow(host, DM_ID(1));
    // 다 읽었다.
    setReadStates([readState(DM_ID(1), 12, 12)]);
    await rerender();
    expect(dmRow(host, DM_ID(1)).querySelector('[data-testid="unread-count"]')).toBeNull();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).not.toBeNull();
    // 다시 안 읽음이 생기면 사라진다(호버 중이어도).
    setReadStates([readState(DM_ID(1), 13, 12)]);
    await rerender();
    expect(closeButton(host)).toBeNull();
  });

  it("「안 읽음으로」로 안 읽음이 되면(합성 안 읽음) X 는 사라진다", async () => {
    // 서버 unread_count 는 0 인데 마크가 있어 합성 안 읽음이 선다(ADR-0178).
    setReadStates([{ ...readState(DM_ID(1), 12), markedUnreadBeforeSeq: 12 }]);
    const host = await mount();
    enterRow(host, DM_ID(1));
    expect(dmRow(host, DM_ID(1)).querySelector('[data-testid="unread-count"]')).not.toBeNull();
    expect(closeButton(host)).toBeNull();
  });

  it("우클릭 메뉴의 「목록에서 숨기기」도 같은 규칙이다 — 안 읽음이 있으면 항목이 없고 읽은 DM 에는 있다", async () => {
    setReadStates([readState(DM_ID(1), 12, 10), readState(DM_ID(2), 9)]);
    const host = await mount();
    rightClickRow(host, DM_ID(1));
    await flush();
    expect(menuOpen()).toBe(true);
    expect(menuCloseItem()).toBeNull();
    await escapeMenu();
    rightClickRow(host, DM_ID(2));
    await flush();
    expect(menuOpen()).toBe(true);
    expect(menuCloseItem()?.textContent).toContain("목록에서 숨기기");
  });

  it("지금 열려 있는 DM 은 읽고 있는 것이라 안 읽음이 있던 DM 이어도 닫을 수 있다", async () => {
    setReadStates([readState(DM_ID(1), 12, 10)]);
    const host = await mount(`/c/${DM_ID(1)}`);
    expect(dmRow(host, DM_ID(1)).querySelector('[data-testid="unread-count"]')).toBeNull();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).not.toBeNull();
  });

  it("읽음 투영이 오는 중이거나 못 읽었으면 안 읽음이 없어도 X 가 없다(기준 seq 가 없다)", async () => {
    readStatesQuery.isPending = true;
    readStatesQuery.data = undefined;
    // 마지막 투영의 사본이 있어야 행이 선다(사본도 원장도 없으면 판정을 미룬다, D8).
    localStorage.setItem(DM_CLOSURE_CACHE_KEY, JSON.stringify({ [WS]: { [DM_ID(2)]: [null, 0, 0, 0] } }));
    const host = await mount();
    enterRow(host, DM_ID(2));
    expect(closeButton(host)).toBeNull();
  });

  it("닫기는 읽음 커서를 건드리지 않는다: 닫을 때 서버에 쓰는 요청(PUT·POST·DELETE)이 나가지 않는다", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      setReadStates([readState(DM_ID(2), 9)]);
      const host = await mount();
      await flush();
      const writes = () =>
        fetchSpy.mock.calls.filter(([, init]) => {
          const method = (init as RequestInit | undefined)?.method?.toUpperCase();
          return method !== undefined && method !== "GET";
        });
      const before = writes().length;
      enterRow(host, DM_ID(2));
      act(() => closeButton(host)!.click());
      await flush();
      expect(rowIds(host)).not.toContain(DM_ID(2));
      expect(writes().length).toBe(before);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("DM 닫기: 사라지고, 돌아온다 (#3963)", () => {
  it("X 를 누르면 그 DM 만 사라진다. 원장에는 닫을 때의 최신 seq 가 남는다", async () => {
    setReadStates([readState(DM_ID(1), 4), readState(DM_ID(2), 9)]);
    const host = await mount();
    expect(rowIds(host)).toContain(DM_ID(2));
    enterRow(host, DM_ID(2));
    act(() => closeButton(host)!.click());
    expect(rowIds(host)).not.toContain(DM_ID(2));
    expect(rowIds(host)).toEqual(expect.arrayContaining([DM_ID(1), DM_ID(3), DM_ID(4)]));
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(2))).toBe(9);
    // 기기 로컬이다: 새로고침(저장소에서 다시 읽기)해도 닫힌 채다.
    act(() => reloadClosedDmsForTest(localStorage));
    await rerender();
    expect(rowIds(host)).not.toContain(DM_ID(2));
  });

  it("새 메시지가 오면(latestSeq 증가) 다시 나타난다", async () => {
    setReadStates([readState(DM_ID(2), 9)]);
    const host = await mount();
    enterRow(host, DM_ID(2));
    act(() => closeButton(host)!.click());
    expect(rowIds(host)).not.toContain(DM_ID(2));
    // 같은 투영을 다시 받아도(재조회) 숨은 채다.
    setReadStates([readState(DM_ID(2), 9)]);
    await rerender();
    expect(rowIds(host)).not.toContain(DM_ID(2));
    // 새 메시지 한 건.
    setReadStates([readState(DM_ID(2), 10, 9)]);
    await rerender();
    await flush();
    expect(rowIds(host)).toContain(DM_ID(2));
    // 다시 나타날 때는 안 읽음 알약과 함께다.
    expect(
      dmRow(host, DM_ID(2)).querySelector('[data-testid="unread-count"]')?.textContent
    ).toBe("1");
  });

  it("투영이 오는 중이면 닫은 DM 은 숨은 채이고, 못 읽었으면 보인다", async () => {
    closeDmOnDevice(WS, DM_ID(2), 9);
    readStatesQuery.isPending = true;
    readStatesQuery.data = undefined;
    const host = await mount();
    expect(rowIds(host)).not.toContain(DM_ID(2));
    // 한 번도 못 읽었다: 새 메시지가 왔는지 모르는 채 숨기는 쪽이 최악이다.
    readStatesQuery.isPending = false;
    readStatesQuery.isError = true;
    await rerender();
    expect(rowIds(host)).toContain(DM_ID(2));
  });

  it("지금 열려 있는 DM 은 닫아 둔 것이어도 보이고, 그 주소로 들어가면 다시 열린다", async () => {
    closeDmOnDevice(WS, DM_ID(3), 7);
    setReadStates([readState(DM_ID(3), 7)]);
    const host = await mount(`/c/${DM_ID(3)}`);
    expect(rowIds(host)).toContain(DM_ID(3));
    // 열린 순간 원장에서 지운다: 다른 곳으로 옮겨 가도 도로 사라지지 않는다.
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(3))).toBeUndefined();
  });

  it("열려 있는 DM 을 X 로 닫으면 `/` 로 착지하고 그 DM 은 사라진다", async () => {
    setReadStates([readState(DM_ID(2), 9)]);
    const host = await mount(`/c/${DM_ID(2)}`);
    expect(rowIds(host)).toContain(DM_ID(2));
    enterRow(host, DM_ID(2));
    act(() => closeButton(host)!.click());
    await nextFrame();
    // 보고 있던 대화가 사라진 자리에 머물지 않는다. 같은 렌더에서 원장 정리가 닫기를 되돌리지도 않는다.
    expect(rowIds(host)).not.toContain(DM_ID(2));
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(2))).toBe(9);
  });

  it("닫은 뒤 캐럿은 이웃 행으로 간다: 다음 행, 마지막이면 이전 행", async () => {
    const host = await mount();
    enterRow(host, DM_ID(2));
    act(() => closeButton(host)!.click());
    await nextFrame();
    expect(document.activeElement).toBe(dmRow(host, DM_ID(3)));

    // 목록의 마지막 DM 을 닫으면 이전 행으로.
    const last = rowIds(host).filter((id) => id !== undefined).slice(-1)[0]!;
    enterRow(host, last);
    act(() => closeButton(host)!.click());
    await nextFrame();
    const remaining = rowIds(host).filter((id) => id !== undefined);
    expect(document.activeElement).toBe(dmRow(host, remaining[remaining.length - 1]!));
  });

  it("모든 DM 을 닫으면 빈 구획은 「대화가 없다」가 아니라 닫은 대화를 말한다", async () => {
    channelsQuery.groups = { channels: [general], dms: [dms[0]] };
    channelsQuery.data = [general, dms[0]];
    const host = await mount();
    expect(host.querySelector('[data-testid="dm-section-empty"]')).toBeNull();
    enterRow(host, DM_ID(1));
    act(() => closeButton(host)!.click());
    const empty = host.querySelector('[data-testid="dm-section-empty"]');
    if (empty === null) console.log("DBG", host.querySelector('[data-testid="sidebar-section-dms"]')?.outerHTML.slice(0, 1500));
    expect(empty).not.toBeNull();
    expect(empty!.textContent).toContain("숨긴 대화는 새 메시지가 오면 다시 나타나요");
    expect(empty!.textContent).not.toContain("아직 대화가 없어요");
    // 빈 상태는 한 줄 카피와 액션 하나다: 옛 문장의 행동(⌘⇧K로 시작하세요)이 남아 있다.
    expect(empty!.textContent).toContain("⌘⇧K로 시작하세요");
  });

  it("DM 이 원래 하나도 없으면 예전 문장 그대로다", async () => {
    channelsQuery.groups = { channels: [general], dms: [] };
    channelsQuery.data = [general];
    const host = await mount();
    expect(host.querySelector('[data-testid="dm-section-empty"]')?.textContent).toContain(
      "아직 대화가 없어요"
    );
  });

  it("닫는다고 대화가 목록에서 지워지지는 않는다: 닫은 DM 도 채널 목록 쿼리에는 그대로다", async () => {
    const host = await mount();
    enterRow(host, DM_ID(2));
    act(() => closeButton(host)!.click());
    // 에이전트 구독·⌘K 목록이 읽는 원본(`channelsQuery.groups.dms`)은 건드리지 않는다.
    expect(channelsQuery.groups.dms.map((c) => c.id)).toContain(DM_ID(2));
  });
});

describe("닫기는 준비된 기준 위에서만 내민다 (design-review R1 M1)", () => {
  it("읽음 투영이 오는 중이면 호버해도 X 가 없고, 준비되면 선다", async () => {
    // 닫을 때 서버의 최신 seq 를 워터마크로 적는다. 투영이 오기 전에 0 으로 적으면 도착하는 순간
    // 「최신 > 0」이 되어 방금 닫은 대화가 되살아났다(실측 4.37초). 기준이 없으면 문을 열지 않는다.
    readStatesQuery.isPending = true;
    readStatesQuery.data = undefined;
    localStorage.setItem(DM_CLOSURE_CACHE_KEY, JSON.stringify({ [WS]: { [DM_ID(1)]: [null, 0, 0, 0] } }));
    const host = await mount();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).toBeNull();
    leaveRow(host, DM_ID(1));
    readStatesQuery.isPending = false;
    setReadStates([readState(DM_ID(1), 5)]);
    await rerender();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).not.toBeNull();
  });

  it("읽음 투영을 한 번도 못 읽었으면 X 가 없다 — 닫기가 영영 붙지 않는 문을 내밀지 않는다", async () => {
    readStatesQuery.isError = true;
    readStatesQuery.data = undefined;
    const host = await mount();
    enterRow(host, DM_ID(1));
    expect(closeButton(host)).toBeNull();
  });
});

describe("채널이 없는 멤버의 첫 DM (design-review R1 H1)", () => {
  beforeEach(() => {
    channelsQuery.groups = { channels: [], dms };
    channelsQuery.data = [...dms];
  });

  it("`/` 가 첫 DM 을 열어 주는 상태에서 그 DM 을 X 로 닫으면 정말 사라진다", async () => {
    // 첫 판은 `channels[0] ?? dms[0]` 폴백 때문에 닫은 DM 이 「열려 있음」으로 남아, 누른 결과가 화면에
    // 보이지 않았다(보이는 컨트롤의 무반응).
    setReadStates([readState(DM_ID(1), 12)]);
    const host = await mount("/");
    expect(rowIds(host)).toContain(DM_ID(1));
    enterRow(host, DM_ID(1));
    act(() => closeButton(host)!.click());
    expect(rowIds(host)).not.toContain(DM_ID(1));
    expect(rowIds(host)).toContain(DM_ID(2));
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(1))).toBe(12);
  });

  it("새 메시지가 오면 그 DM 은 다시 나타난다", async () => {
    setReadStates([readState(DM_ID(1), 12)]);
    const host = await mount("/");
    enterRow(host, DM_ID(1));
    act(() => closeButton(host)!.click());
    expect(rowIds(host)).not.toContain(DM_ID(1));
    setReadStates([readState(DM_ID(1), 13, 12)]);
    await rerender();
    await flush();
    expect(rowIds(host)).toContain(DM_ID(1));
  });

  it("DM 이 하나뿐이어도 닫으면 사라지고, 구획은 닫은 대화를 말한다", async () => {
    channelsQuery.groups = { channels: [], dms: [dms[0]] };
    channelsQuery.data = [dms[0]];
    setReadStates([readState(DM_ID(1), 3)]);
    const host = await mount("/");
    expect(rowIds(host)).toEqual([DM_ID(1)]);
    enterRow(host, DM_ID(1));
    act(() => closeButton(host)!.click());
    expect(rowIds(host)).toEqual([]);
    expect(host.querySelector('[data-testid="dm-section-empty"]')?.textContent).toContain(
      "숨긴 대화는 새 메시지가 오면 다시 나타나요"
    );
  });
});

// =============================================================================
// 닫은 DM 은 「사람이 읽을 새 메시지」가 올 때만 돌아온다 (#4142)
// =============================================================================

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** 그 DM 의 「닫은 뒤 메시지 읽기」 응답을 붙든다(#4273). 돌려준 함수를 부르면 붙든 읽기가 끝난다. */
function holdRevivalRead(channelId: string): () => void {
  let open: () => void = () => undefined;
  revival.holds.set(
    channelId.toLowerCase(),
    new Promise<void>((resolve) => {
      open = resolve;
    })
  );
  return open;
}

describe("닫은 DM 은 사람이 읽을 새 메시지가 올 때만 돌아온다 (#4142)", () => {
  const WORK_CARD = { type: "text", props: { kind: "work_session" } };

  async function closeDm2(): Promise<HTMLElement> {
    setReadStates([readState(DM_ID(2), 9)]);
    const host = await mount();
    enterRow(host, DM_ID(2));
    act(() => closeButton(host)!.click());
    expect(rowIds(host)).not.toContain(DM_ID(2));
    return host;
  }

  it("seq 가 올랐어도 새 메시지가 기계 메시지(system·work_session·tool_*)뿐이면 숨은 채다", async () => {
    revival.pages.set(DM_ID(2), [{ type: "system" }, WORK_CARD, { type: "tool_result" }]);
    const host = await closeDm2();
    setReadStates([readState(DM_ID(2), 12, 9)]);
    await rerender();
    await flush();
    expect(rowIds(host)).not.toContain(DM_ID(2));
    // 닫은 뒤(9)부터를 읽었다(되살림의 크기 50).
    expect(revival.calls).toContainEqual({ channelId: DM_ID(2), after: 9, limit: 50 });
  });

  it("읽는 동안에는 깜빡이며 나타나지 않는다(숨은 채 기다린다)", async () => {
    const host = await closeDm2();
    // 읽기를 시험이 붙든다. 예전에는 응답이 마이크로태스크로 곧장 끝나서, `await rerender()` 가 돌아온 시점에 「아직 읽는 중」인지가
    // react-query 알림 타이머(setTimeout 0)와 `act` 복귀 중 누가 먼저 도는지에 달려 있었다(#4273): 부하에서 타이머가 먼저면 행이 이미 돌아와 있었다.
    const finishRead = holdRevivalRead(DM_ID(2));
    setReadStates([readState(DM_ID(2), 10, 9)]);
    await rerender();
    await flush();
    // 읽기는 나갔고(닫은 뒤 9부터) 끝나지 않았다. 이벤트 루프가 몇 바퀴를 돌았든 숨은 채다.
    // 요청이 나갔다는 단정이 「읽는 중이라서 숨었다」를 「읽기 후보가 아니라서 숨었다」와 가른다.
    expect(revival.calls).toContainEqual({ channelId: DM_ID(2), after: 9, limit: 50 });
    expect(rowIds(host)).not.toContain(DM_ID(2));
    finishRead();
    await flush();
    // 기본 대역은 사람이 쓴 글 한 건: 이제 돌아온다.
    expect(rowIds(host)).toContain(DM_ID(2));
  });

  it("기계 메시지 뒤에 사람이 쓴 글이 오면 돌아온다", async () => {
    revival.pages.set(DM_ID(2), [WORK_CARD]);
    const host = await closeDm2();
    setReadStates([readState(DM_ID(2), 10, 9)]);
    await rerender();
    await flush();
    expect(rowIds(host)).not.toContain(DM_ID(2));
    revival.pages.set(DM_ID(2), [WORK_CARD, { type: "text" }]);
    setReadStates([readState(DM_ID(2), 11, 9)]);
    await rerender();
    await flush();
    expect(rowIds(host)).toContain(DM_ID(2));
  });

  it("같은 seq 를 다시 받아도(30초 재조회) 다시 읽지 않는다", async () => {
    revival.pages.set(DM_ID(2), [WORK_CARD]);
    const host = await closeDm2();
    setReadStates([readState(DM_ID(2), 10, 9)]);
    await rerender();
    await flush();
    const first = revival.calls.length;
    setReadStates([readState(DM_ID(2), 10, 9)]);
    await rerender();
    await flush();
    expect(revival.calls.length).toBe(first);
    expect(rowIds(host)).not.toContain(DM_ID(2));
  });

  it("읽기가 실패하면 돌아온다 — 새 메시지가 왔는지 모를 때 숨기는 쪽이 최악이다", async () => {
    revival.pages.set(DM_ID(2), "fail");
    const host = await closeDm2();
    setReadStates([readState(DM_ID(2), 10, 9)]);
    await rerender();
    await flush();
    // 한 번 더 읽어 보는 동안은 숨은 채다.
    expect(rowIds(host)).not.toContain(DM_ID(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, REVIVAL_RETRY_DELAY_MS + 100));
    });
    await flush();
    expect(rowIds(host)).toContain(DM_ID(2));
  });

});

describe("투영을 못 읽은 동안 `/` 폴백이 닫은 DM 의 원장을 지우지 않는다 (#4142)", () => {
  beforeEach(() => {
    channelsQuery.groups = { channels: [], dms };
    channelsQuery.data = [...dms];
  });

  it("일시 오류로 닫은 DM 이 폴백이 열어도 원장 항목은 남고, 오류가 풀리면 다시 숨는다", async () => {
    closeDmOnDevice(WS, DM_ID(1), 12);
    readStatesQuery.isError = true;
    readStatesQuery.data = undefined;
    readStatesQuery.byChannel = new Map();
    const host = await mount("/");
    // 못 읽었으니 보인다(원장 규칙).
    expect(rowIds(host)).toContain(DM_ID(1));
    // 사람이 연 것이 아니므로 원장은 그대로다. 예전에는 여기서 지워졌다.
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(1))).toBe(12);
    readStatesQuery.isError = false;
    setReadStates([readState(DM_ID(1), 12)]);
    await rerender();
    expect(rowIds(host)).not.toContain(DM_ID(1));
  });
});

// =============================================================================
// DM 행의 상태 점 (#3964): 글자 라벨 대신 아바타 모서리의 점
// =============================================================================

describe("DM 행의 상태 점 (#3964)", () => {
  const dotOf = (host: HTMLElement, id: string) =>
    dmRow(host, id).querySelector<HTMLElement>('[data-testid="dm-peer-dot"]');
  const AGENT_DM = DM_ID(4);

  it("사이드바 행에는 생존 글자 라벨이 없다 — 「꺼짐」은 점이 대신 말한다", async () => {
    liveness.byAgent.set(PEER_AGENT, "inactive");
    const host = await mount();
    await settle();
    expect(host.querySelector('[data-testid="agent-liveness"]')).toBeNull();
    // 눈에 보이는 글자에 「꺼짐」이 없다(숨은 글 `sr-only` 는 접근 가능한 이름의 몫이다).
    const visible = [...dmRow(host, AGENT_DM).querySelectorAll("*")]
      .filter((el) => !el.closest(".sr-only"))
      .map((el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(""))
      .join("");
    expect(visible).not.toContain("꺼짐");
    expect(visible).not.toContain("연결이 꺼져");
  });

  it("에이전트: 생존 판정이 점이 된다 — 응답함·살아 있음은 채운 초록, 꺼짐은 속이 빈 회색 고리 (Buzz식, 소유자 결정 2026-10-17)", async () => {
    // 모양이 말한다(낱말이 없는 자리): 채운 초록 = 살아 있음, 속 빈 고리 = 꺼짐. 「살아 있지만 일이 없는」 에이전트와
    // 「꺼진」 에이전트가 한 점이면 점이 질문에 답하지 못한다 (#3964 H1). 응답함과 살아 있음·대기는 낱말이 가른다.
    // 모양·색은 `data-tone` 을 읽는 CSS 한 곳(`avatar-status`, #5786)이 그린다: ok = 채운 원, muted = 속 빈 고리.
    const cases: Array<[string, string]> = [
      ["responsive", "ok"],
      ["alive_idle", "ok"],
      ["inactive", "muted"],
      ["quiet", "muted"],
    ];
    for (const [state, tone] of cases) {
      liveness.byAgent.set(PEER_AGENT, state);
      const host = await mount();
      await settle();
      const dot = dotOf(host, AGENT_DM)!;
      expect(dot.getAttribute("data-tone"), state).toBe(tone);
      expect(dot.dataset.shape, state).toBe(tone === "muted" ? "ring" : "fill");
      // 점이 있으면 아바타가 도려내진다(24 칸).
      const avatar = dmRow(host, AGENT_DM).querySelector('[data-testid="dm-avatar"]')!;
      expect(avatar.hasAttribute("data-status-cut"), state).toBe(true);
      expect(avatar.getAttribute("data-status-face"), state).toBe("24");
      // 에이전트 꺼짐은 사람 오프라인처럼 줄지 않는다: 24 얼굴의 기본 지름 8(#6084).
      expect(avatar.getAttribute("data-status-dot-size"), state).toBe("8");
      act(() => mountedRoot?.unmount());
      mountedHost?.remove();
    }
  });

  it("툴팁(title)과 행의 숨은 글에 낱말이 있다: 「이름, 연결이 꺼져 있어요」", async () => {
    liveness.byAgent.set(PEER_AGENT, "inactive");
    const host = await mount();
    await settle();
    const avatar = dmRow(host, AGENT_DM).querySelector('[data-testid="dm-avatar"]')!;
    expect(avatar.getAttribute("title")).toContain("연결이 꺼져 있어요");
    // 뜻까지: 이 에이전트의 연결이 꺼져 있다는 서버의 한 문장.
    expect(avatar.getAttribute("title")).toContain("이 에이전트의 연결이 꺼져 있어요");
    const hidden = dmRow(host, AGENT_DM).querySelector(".sr-only");
    expect(hidden?.textContent).toBe(", 연결이 꺼져 있어요");
    expect(dmRow(host, AGENT_DM).textContent).toMatch(/김인턴, 연결이 꺼져 있어요/);
  });

  it("사람: 자리 비움은 주황 초승달 점이고, 낱말은 숨은 글에 있다", async () => {
    const host = await mount();
    await settle();
    const dot = dotOf(host, DM_ID(3))!;
    expect(dot.getAttribute("data-tone")).toBe("warn");
    expect(dmRow(host, DM_ID(3)).querySelector(".sr-only")?.textContent).toBe(", 자리 비움");
  });

  it("사람: 접속 중은 채운 초록, 접속 없음은 작은 회색 원 — 낱말은 숨은 글과 툴팁에 있다 (#4692)", async () => {
    setOnline({ [PEER_PLAIN]: true, [PEER_PHOTO]: false });
    const host = await mount();
    await settle();

    const on = dotOf(host, DM_ID(1))!;
    expect(on.getAttribute("data-tone")).toBe("ok");
    expect(dmRow(host, DM_ID(1)).querySelector(".sr-only")?.textContent).toBe(", 온라인");
    expect(
      dmRow(host, DM_ID(1)).querySelector('[data-testid="dm-avatar"]')?.getAttribute("title")
    ).toBe("온라인");

    const off = dotOf(host, DM_ID(2))!;
    // 점과 도려낸 원의 지름은 아바타 틀의 `data-status-dot-size`가 CSS에 넘긴다: 24 얼굴에서 온라인 8 · 오프라인 6(#6084).
    const dotSize = (dm: string) =>
      dmRow(host, dm).querySelector('[data-testid="dm-avatar"]')?.getAttribute("data-status-dot-size");
    expect([dotSize(DM_ID(1)), dotSize(DM_ID(2))]).toEqual(["8", "6"]);
    expect(off.dataset.shape).toBe("fill");
    expect(off.getAttribute("data-tone")).toBe("muted");
    expect(dmRow(host, DM_ID(2)).querySelector(".sr-only")?.textContent).toBe(", 오프라인");
  });

  it("사람: 스스로 정한 자리 비움은 접속 여부보다 먼저다, 서버가 말하지 않은 사람은 그대로 점이 없다 (#4692)", async () => {
    setOnline({ [PEER_AWAY]: true });
    const host = await mount();
    await settle();
    expect(dotOf(host, DM_ID(3))!.getAttribute("data-tone")).toBe("warn");
    expect(dmRow(host, DM_ID(3)).querySelector(".sr-only")?.textContent).toBe(", 자리 비움");
    // PEER_PLAIN 의 `online` 은 비어 있다: 모름은 오프라인이 아니다.
    expect(dotOf(host, DM_ID(1))).toBeNull();
  });

  it("**근거 없는 회색은 없다** — 접속 여부를 모르는 사람·나간 멤버에는 점이 없고, 이 명부의 회색은 에이전트 행뿐이다", async () => {
    liveness.byAgent.set(PEER_AGENT, "inactive");
    showGhostRow();
    const host = await mount();
    await settle();
    for (const id of [DM_ID(1), DM_ID(2), DM_ID(6)]) {
      expect(dotOf(host, id)).toBeNull();
    }
    // 그리고 회색(muted: 속 빈 고리)이 어디 있든 그것은 에이전트 행이다.
    const gray = [...host.querySelectorAll('[data-testid="dm-peer-dot"][data-tone="muted"]')];
    expect(gray).toHaveLength(1);
    expect(gray[0].closest('[data-testid="channel-item"]')?.getAttribute("data-channel-id")).toBe(AGENT_DM);
  });

  it("판정을 아직 모르는 동안은 점이 없다 — 호스트 폴백을 먼저 그려 거짓을 한 번 그리지 않는다", async () => {
    liveness.byAgent.set(PEER_AGENT, "pending");
    const host = await mount();
    await settle();
    expect(dotOf(host, AGENT_DM)).toBeNull();
  });

  it("경고색은 다시 깨울 수 있는 사람(owner/admin)에게만 경고다", async () => {
    liveness.byAgent.set(PEER_AGENT, "woken_not_collected");
    const host = await mount();
    await settle();
    expect(dotOf(host, AGENT_DM)!.getAttribute("data-tone")).toBe("warn");
    act(() => mountedRoot?.unmount());
    mountedHost?.remove();
    const owner = roster[0];
    roster[0] = { ...owner, role: "member" };
    try {
      const again = await mount();
      await settle();
      // 같은 사실이 보는 사람에게는 중립(회색 고리)이다.
      expect(dotOf(again, AGENT_DM)!.getAttribute("data-tone")).toBe("muted");
    } finally {
      roster[0] = owner;
    }
  });

  it("아바타를 알아볼 수 없는 행(나간 멤버)은 점 하나가 아니라 기본 아바타다", async () => {
    showGhostRow();
    const host = await mount();
    await settle();
    const ghost = dmRow(host, DM_ID(6));
    expect(ghost.querySelector('[data-testid="dm-avatar"]')?.getAttribute("data-avatar-kind")).toBe("unknown");
    expect(ghost.querySelector('[data-testid="dm-avatar-default"]')).not.toBeNull();
    // 모를 때 이니셜을 지어내지 않는다(코어 `avatar.ts`).
    expect(ghost.querySelector('[data-testid="dm-avatar"]')?.textContent).toBe("");
  });

  it("채널 행에는 점도 숨은 상태 글도 없다", async () => {
    const host = await mount();
    await settle();
    const row = dmRow(host, CH_GENERAL);
    expect(row.querySelector('[data-testid="dm-peer-dot"]')).toBeNull();
    expect(row.querySelector(".sr-only")).toBeNull();
  });
});

// =============================================================================
// 나간 멤버와의 대화는 안 읽음이 없으면 기본으로 접힌다 (#4252)
// 나간 멤버나 끈 에이전트와의 DM을 닫아도 목록에 반복 재노출되는 현상을 막는다.
// 규칙은 코어 `dmHiddenAsGone` 이 갖고(시험: `goneDm.test.ts`), 여기서는 사이드바가 그것을 제대로 배선했는지 잰다.
// =============================================================================

describe("나간 멤버와의 대화 (#4252)", () => {
  const GONE_DM = DM_ID(6);
  const GHOST_B = "00000000-0000-7000-8000-000000000198";
  const GONE_DM_B = DM_ID(7);
  const ghostB = dm(GONE_DM_B, [GHOST_B]);

  it("나간 멤버 DM 은 안 읽음이 없으면 목록에서 빠지고 「⋯ › 닫은 대화」로 간다 - 「나간 멤버와의 대화 N개」 줄은 어디에도 없다 (ADR-0177 D11, AC 12)", async () => {
    const host = await mount();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
    expect(foldLine(host)).toBeNull();
    // 명부에 있는 상대 · 나 혼자 · 에이전트의 DM 은 그대로 있다.
    for (const n of [1, 2, 3, 4, 5]) expect(rowIds(host)).toContain(DM_ID(n));
  });

  it("접힌 나간 멤버가 여럿이면 수를 센다", async () => {
    channelsQuery.groups = { channels: [general], dms: [...dms, ghostB] };
    channelsQuery.data = [general, ...dms, ghostB];
    const host = await mount();
    expect(closedCount(host)).toBe(2);
  });

  it("안 읽은 메시지가 있으면 접히지 않고, 줄도 없다", async () => {
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
    expect(dmRow(host, GONE_DM).querySelector('[data-testid="unread-count"]')).not.toBeNull();
  });

  it("멘션이 있으면 접히지 않는다", async () => {
    setReadStates([{ ...readState(GONE_DM, 5, 5), mentionCount: 1 }]);
    const host = await mount();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
  });

  it("읽으면 다시 접히고, 새 메시지가 오면 다시 보인다", async () => {
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    setReadStates([readState(GONE_DM, 8, 8)]);
    await rerender();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
    setReadStates([readState(GONE_DM, 9, 8)]);
    await rerender();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
  });

  it("지금 열려 있는 나간 멤버 DM 은 접히지 않고, 다른 곳으로 옮겨 가면 접힌다", async () => {
    const host = await mount(`/c/${GONE_DM}`);
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
    act(() => dmRow(host, DM_ID(1)).click());
    await settle();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
  });

  it("명부를 아직 못 받았으면 접지 않는다 — 「불러오는 중」은 나간 멤버가 아니다", async () => {
    rosterPhase.pending = true;
    const host = await mount();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(dmRow(host, GONE_DM).textContent).toContain("불러오는 중");
    expect(closedCount(host)).toBe(0);
    rosterPhase.pending = false;
    await rerender();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
  });

  it("명부 조회가 실패했으면 접지 않고, 이름도 「나간 멤버」라고 거짓말하지 않는다 (「불러오는 중」, 명부를 믿을 수 있는지는 한 함수가 답한다)", async () => {
    rosterPhase.failed = true;
    const host = await mount();
    for (const n of [1, 2, 3, 4, 5, 6]) expect(rowIds(host)).toContain(DM_ID(n));
    expect(closedCount(host)).toBe(0);
    // 이도현·박서연까지 「나간 멤버」로 읽히던 거짓(design-review M2): 명부를 못 받았으면 이름은 아직 모른다.
    expect(host.textContent).not.toContain("나간 멤버");
    expect(dmRow(host, DM_ID(1)).textContent).toContain("불러오는 중");
  });

  it("읽음 투영을 한 번도 못 읽었으면 접지 않는다 — 안 읽은 것이 있는지 모를 때 숨기는 쪽이 최악이다", async () => {
    readStatesQuery.isError = true;
    readStatesQuery.data = undefined;
    const host = await mount();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
  });

  it("읽음 투영이 오는 중이면 접힌 채 기다린다 (도착하는 순간 나타났다 사라지지 않는다)", async () => {
    readStatesQuery.isPending = true;
    readStatesQuery.data = undefined;
    const host = await mount();
    expect(rowIds(host)).not.toContain(GONE_DM);
    // 투영이 오는 동안은 판정을 미룬 채 숨어 있을 뿐이다: 목록(닫은 대화)에는 아직 없다.
    expect(closedCount(host)).toBe(0);
    expect(foldLine(host)).toBeNull();
  });

  it("닫기 원장과 겹쳐도 한 번만 센다: X 로 닫은 나간 멤버 DM 은 「닫은 대화」에 하나로 든다", async () => {
    closeDmOnDevice(WS, GONE_DM, 0);
    const host = await mount();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
    expect(closedAtSeqOf(closedDmsFor(WS), GONE_DM)).toBe(0);
  });

  it("원장에 닫혀 있던 나간 멤버 DM 에 새 안 읽은 메시지가 오면 되살아난다 (접히지도 않는다)", async () => {
    closeDmOnDevice(WS, GONE_DM, 3);
    setReadStates([readState(GONE_DM, 5, 3)]);
    const host = await mount();
    await flush();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
  });

  it("나간 멤버뿐인 구역: 「아직 대화가 없습니다」는 서지 않고 닫은 대화를 말한다 (한 화면이 「없다」와 「있다」를 같이 말하지 않는다)", async () => {
    channelsQuery.groups = { channels: [], dms: [dms[5]] };
    channelsQuery.data = [dms[5]];
    const host = await mount("/c/none");
    expect(host.querySelector('[data-testid="dm-section-empty"]')?.textContent).toContain(
      "숨긴 대화는 새 메시지가 오면 다시 나타나요"
    );
    expect(host.textContent).not.toContain("아직 대화가 없어요");
    expect(closedCount(host)).toBe(1);
  });

  it("DM 이 하나도 없으면 빈 안내는 예전 그대로다 (접힌 줄이 없으니 모순이 없다)", async () => {
    channelsQuery.groups = { channels: [], dms: [] };
    channelsQuery.data = [];
    const host = await mount("/c/none");
    expect(host.querySelector('[data-testid="dm-section-empty"]')?.textContent).toContain(
      "아직 대화가 없어요"
    );
    expect(closedCount(host)).toBe(0);
  });

  it("닫은 DM 과 나간 멤버가 함께 있으면 둘 다 「닫은 대화」에 들고 힌트가 한 번 선다", async () => {
    channelsQuery.groups = { channels: [], dms: [dms[0], dms[5]] };
    channelsQuery.data = [dms[0], dms[5]];
    closeDmOnDevice(WS, DM_ID(1), 3);
    setReadStates([readState(DM_ID(1), 3)]);
    const host = await mount("/c/none");
    expect(host.querySelector('[data-testid="dm-section-empty"]')?.textContent).toContain(
      "숨긴 대화는 새 메시지가 오면 다시 나타나요"
    );
    expect(closedCount(host)).toBe(2);
  });

  it("채널이 없을 때 `/` 는 접힌 나간 멤버 DM 을 열지 않고 다음 DM 을 연다", async () => {
    // 열려 있다고 보는 DM 은 안 읽음 알약이 0 으로 접힌다: 접힌 DM 이 폴백이면 이도현 DM 의 알약이 남는다.
    channelsQuery.groups = { channels: [], dms: [dms[5], dms[0]] };
    channelsQuery.data = [dms[5], dms[0]];
    setReadStates([readState(DM_ID(1), 12, 10)]);
    const host = await mount("/");
    expect(rowIds(host)).toEqual([DM_ID(1)]);
    expect(dmRow(host, DM_ID(1)).querySelector('[data-testid="unread-count"]')).toBeNull();
    expect(closedCount(host)).toBe(1);
  });

});

// =============================================================================
// 나간 멤버 DM 의 안 읽음은 **사람이 읽을 것**이어야 보인다 (#4252, 이슈 AC 「안 읽은 사람 메시지가 있으면 보인다」).
// 읽음 투영의 안 읽은 수는 기계 메시지(작업 상태·영수증)도 센다. 안 읽음이 있는 후보만 안 읽은 쪽을 한 번 읽어 가른다
// (`goneUnreadVerdicts.ts`). 판정 자체는 코어 `goneDm.test.ts`, 여기서는 사이드바가 그 판정을 읽는 배선을 잰다.
// =============================================================================

describe("나간 멤버 DM 의 안 읽음은 사람이 읽을 것이어야 보인다 (#4252)", () => {
  const GONE_DM = DM_ID(6);
  const GHOST_B = "00000000-0000-7000-8000-000000000198";
  const GONE_DM_B = DM_ID(7);
  const ghostB = dm(GONE_DM_B, [GHOST_B]);
  /** 기계 메시지뿐인 쪽: 시스템 줄과 작업 세션 상태 카드. */
  const AMBIENT = [{ type: "system" }, { type: "text", props: { kind: "work_session" } }];
  const callsFor = (channelId: string) => revival.calls.filter((call) => call.channelId === channelId);
  const waitRetry = () =>
    act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, GONE_UNREAD_RETRY_DELAY_MS + 120));
    });

  it("안 읽음이 기계 메시지뿐이면 접힌다: 끈 에이전트의 DM 이 작업 상태 줄 때문에 남지 않는다", async () => {
    revival.pages.set(GONE_DM, AMBIENT);
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
    // 마지막으로 읽은 seq 뒤를 한 번만 읽는다.
    expect(callsFor(GONE_DM)).toEqual([{ channelId: GONE_DM, after: 5, limit: 200 }]);
  });

  it("사람이 읽을 메시지가 섞여 있으면 보인다", async () => {
    revival.pages.set(GONE_DM, [{ type: "system" }, { type: "text" }]);
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
  });

  it("안 읽은 기계 메시지가 50~199건이어도 접힌다: 서버가 한 쪽에 줄 수 있는 최대(200건)까지 읽는다 (design-review M-A)", async () => {
    for (const n of [50, 120, 199]) {
      revival.pages.set(GONE_DM, Array.from({ length: n }, () => ({ type: "system" })));
      revival.calls.length = 0;
      setReadStates([readState(GONE_DM, 5 + n, 5)]);
      const host = await mount();
      await settle();
      expect({ n, shown: rowIds(host).includes(GONE_DM) }).toEqual({ n, shown: false });
      expect(closedCount(host)).toBe(1);
      expect(callsFor(GONE_DM)).toEqual([{ channelId: GONE_DM, after: 5, limit: 200 }]);
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      mountedHost?.remove();
      mountedHost = null;
    }
  });

  it("쪽이 가득 차면(200건이 다 기계 메시지) 뒤를 모르므로 보인다", async () => {
    revival.pages.set(GONE_DM, Array.from({ length: 200 }, () => ({ type: "system" })));
    setReadStates([readState(GONE_DM, 250, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
  });

  it("판정이 오는 중이면 접힌 채다 (읽는 중에 깜빡이며 나타나지 않는다)", async () => {
    revival.pages.set(GONE_DM, "pending");
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
  });

  it("닫은 뒤 사람 글로 되살아나 읽은 DM 에 기계 메시지만 새로 오면 접힌다: 원장 항목이 남아 있어도 후보에서 빼지 않는다 (design-review 3차 재확인 High)", async () => {
    // 이 기기에서 seq 3 에 닫았다. 사람 글(seq 5)이 와서 되살아났고, 다른 기기에서 읽었다(5/5). 그 뒤 기계 메시지가 새로 온다(6~8).
    // 되살림 판정은 닫을 때(3) 뒤를 읽어 사람 글(5)을 계속 보므로 원장 항목이 남아 있는 동안은 읽은 뒤에도 되살림이 유지된다.
    const HUMAN = { type: "text" };
    revival.pages.set(GONE_DM, (after) => ((after ?? 0) >= 5 ? AMBIENT : [{ type: "system" }, HUMAN]));
    closeDmOnDevice(WS, GONE_DM, 3);
    setReadStates([readState(GONE_DM, 5, 3)]);
    const host = await mount();
    await settle();
    await flush();
    // (b1) 사람 글이 와서 되살아났다: 안 읽은 사람 글이라 보인다.
    expect(rowIds(host)).toContain(GONE_DM);
    // (b2) 읽었다: 되살림은 유지되고(원장 항목이 남아 있다) 안 읽음이 없는 나간 멤버 DM 이라 접힌다.
    setReadStates([readState(GONE_DM, 5, 5)]);
    await rerender();
    await settle();
    await flush();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
    // (c) 기계 메시지 세 건이 새로 온다(6~8): 안 읽은 사람 글이 없으니 접힌 채여야 한다.
    revival.calls.length = 0;
    setReadStates([readState(GONE_DM, 8, 5)]);
    await rerender();
    await settle();
    await flush();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
    // 마지막으로 읽은 seq(5) 뒤를 이 훅이 읽었다(되살림은 닫을 때 3 뒤를 읽는다).
    expect(callsFor(GONE_DM)).toContainEqual({ channelId: GONE_DM, after: 5, limit: 200 });
    // 새 쪽에 사람 글이 오면 도로 보인다.
    revival.pages.set(GONE_DM, (after) => ((after ?? 0) >= 5 ? [{ type: "system" }, HUMAN] : [{ type: "system" }, HUMAN]));
    setReadStates([readState(GONE_DM, 9, 5)]);
    await rerender();
    await settle();
    await flush();
    expect(rowIds(host)).toContain(GONE_DM);
  });

  it("X 로 닫아 지금 숨은 나간 멤버 DM 은 후보가 아니다: 되살림 판정이 읽은 같은 쪽을 한 번 더 읽지 않는다 (design-review Low)", async () => {
    // 닫을 때의 seq(3) 뒤로 기계 메시지만 쌓였다: 되살림은 닫은 뒤(3)부터를 한 번 읽어 숨은 채로 둔다.
    revival.pages.set(GONE_DM, AMBIENT);
    closeDmOnDevice(WS, GONE_DM, 3);
    setReadStates([readState(GONE_DM, 8, 3)]);
    const host = await mount();
    await settle();
    await flush();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
    // 같은 URL(after=3)이 두 번 나가지 않는다: 되살림의 한 번(limit 50)뿐이다.
    expect(callsFor(GONE_DM)).toEqual([{ channelId: GONE_DM, after: 3, limit: 50 }]);
  });

  it("메시지를 못 읽었으면 보인다 (안 읽은 것이 사람이 읽을 것인지 모를 때 숨기는 쪽이 최악이다)", async () => {
    revival.pages.set(GONE_DM, "fail");
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await waitRetry();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
  });

  it("메시지를 읽지 않는 DM: 멘션 · 사람이 직접 한 「여기부터 안 읽음」 · 안 읽음이 없는 DM (멘션과 표시는 항상 보인다)", async () => {
    channelsQuery.groups = { channels: [general], dms: [...dms, ghostB] };
    channelsQuery.data = [general, ...dms, ghostB];
    revival.pages.set(GONE_DM, AMBIENT);
    revival.pages.set(GONE_DM_B, AMBIENT);
    setReadStates([
      { ...readState(GONE_DM, 5, 5), mentionCount: 1 },
      { ...readState(GONE_DM_B, 7, 7), markedUnreadBeforeSeq: 4 },
    ]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(rowIds(host)).toContain(GONE_DM_B);
    expect(closedCount(host)).toBe(0);
    expect(callsFor(GONE_DM)).toEqual([]);
    expect(callsFor(GONE_DM_B)).toEqual([]);
  });

  it("안 읽음이 없는 나간 멤버 DM 이나 상대가 있는 DM 은 메시지를 읽지 않는다", async () => {
    setReadStates([readState(GONE_DM, 5, 5), readState(DM_ID(1), 9, 4)]);
    const host = await mount();
    await settle();
    expect(closedCount(host)).toBe(1);
    expect(revival.calls).toEqual([]);
  });

  it("새 메시지가 오는 동안 이전 판정을 유지한다: 사람이 읽을 안 읽음으로 보이던 DM 이 잠깐 접혔다 돌아오지 않는다", async () => {
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    // 새 메시지: 안 읽음 범위가 바뀌어 새 쪽을 읽는다(아직 안 온다).
    revival.pages.set(GONE_DM, "pending");
    setReadStates([readState(GONE_DM, 9, 5)]);
    await rerender();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    expect(closedCount(host)).toBe(0);
    expect(callsFor(GONE_DM).map((call) => call.after)).toEqual([5, 5]);
  });

  it("기계 메시지뿐이라 접힌 DM 에 새 메시지가 오면 새 쪽이 올 때까지 접힌 채고, 사람이 읽을 글이 오면 보인다", async () => {
    revival.pages.set(GONE_DM, AMBIENT);
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).not.toContain(GONE_DM);
    revival.pages.set(GONE_DM, "pending");
    setReadStates([readState(GONE_DM, 9, 5)]);
    await rerender();
    await settle();
    expect(rowIds(host)).not.toContain(GONE_DM);
    revival.pages.set(GONE_DM, [{ type: "system" }, { type: "text" }]);
    setReadStates([readState(GONE_DM, 10, 5)]);
    await rerender();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
  });

  it("다 읽어 후보에서 빠지면 판정을 잊는다: 나중에 온 새 안 읽음은 새로 가른다", async () => {
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    setReadStates([readState(GONE_DM, 8, 8)]);
    await rerender();
    expect(rowIds(host)).not.toContain(GONE_DM);
    // 새 안 읽음이 왔는데 새 쪽이 안 온다: 옛 「사람이 읽을 것」 판정이 아니라 오는 중으로 접힌 채다.
    revival.pages.set(GONE_DM, "pending");
    setReadStates([readState(GONE_DM, 9, 8)]);
    await rerender();
    await settle();
    expect(rowIds(host)).not.toContain(GONE_DM);
  });

  it("보이게 된 DM 을 읽으면 다시 접힌다", async () => {
    setReadStates([readState(GONE_DM, 8, 5)]);
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(GONE_DM);
    setReadStates([readState(GONE_DM, 8, 8)]);
    await rerender();
    expect(rowIds(host)).not.toContain(GONE_DM);
    expect(closedCount(host)).toBe(1);
  });
});

// =============================================================================
// 줄이 눌린 채 사라질 때의 캐럿 (#4252, design-review H1) · 명부·읽음 투영 실패의 이유 (H2·M1)
// =============================================================================

describe("나간 멤버와의 대화 줄: 캐럿과 실패의 이유 (#4252)", () => {
  const GONE_DM = DM_ID(6);

  // 실패의 문장은 사전에서 온다(결과 문장이 제목, 원인이 뒤, #5279 A): 한국어로 단정한다.
  beforeAll(async () => {
    koreanLocaleForTest = await koreanLocale();
  });
  afterAll(() => {
    koreanLocaleForTest = null;
  });

  it("명부 조회가 실패하면 DM 구역이 이유와 다시 시도를 말한다 (design-review H2)", async () => {
    rosterPhase.failed = true;
    const host = await mount();
    const banner = host.querySelector<HTMLElement>('[data-testid="roster-error"]');
    // 결과 문장이 제목이고 원인 이유가 뒤에 붙는다. 오류 객체를 모르는 훅 대역이라 원인은 기기가 아는 사실뿐이다(온라인이면 「문제가 생겼어요」). 다음 행동은 단추가 말한다.
    expect(banner?.textContent).toContain("멤버 목록을 불러오지 못해 대화 이름을 알 수 없어요. 문제가 생겼어요.");
    expect(banner?.textContent).not.toContain("다시 시도해 주세요");
    const retry = banner!.querySelector<HTMLButtonElement>("button")!;
    expect(retry.textContent).toBe("다시 시도");
    act(() => retry.click());
    expect(refetchers.roster).toHaveBeenCalledTimes(1);
    // 명부가 오면 사라진다.
    rosterPhase.failed = false;
    await rerender();
    expect(host.querySelector('[data-testid="roster-error"]')).toBeNull();
  });

  // 원인은 그 쿼리의 오류 객체가 정한다(#5279 A): 응답이 없으면 기기가 켜져 있을 때 서버에 닿지 못함, 꺼져 있을 때 오프라인. 서버가 직접 답한 오류는 원인 없음.
  it("DM 이름 줄의 원인은 명부 조회의 오류 객체가 정한다 (서버에 닿지 못함 · 오프라인)", async () => {
    for (const [online, reason] of [
      [true, "서버에 닿지 못했어요."],
      [false, "오프라인이에요. 연결되면 다시 불러올 수 있어요."],
    ] as const) {
      vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(online);
      rosterPhase.failed = true;
      rosterPhase.error = new NetworkError("unreachable", 15_000);
      const host = await mount();
      expect(host.querySelector('[data-testid="roster-error"]')?.textContent, reason).toContain(`멤버 목록을 불러오지 못해 대화 이름을 알 수 없어요. ${reason}`);
      act(() => mountedRoot?.unmount());
      mountedHost?.remove();
      mountedRoot = null;
      mountedHost = null;
      vi.restoreAllMocks();
    }
  });

  it("안 읽음 줄의 원인은 읽음 투영의 오류 객체가 정한다 (서버에 닿지 못함)", async () => {
    vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(true);
    readStatesQuery.isError = true;
    readStatesQuery.data = undefined;
    readStatesQuery.error = new NetworkError("unreachable", 15_000);
    const host = await mount();
    expect(host.querySelector('[data-testid="read-state-error"]')?.textContent).toContain("안 읽음 표시를 불러오지 못해 나간 멤버와의 대화를 숨기지 못했어요. 서버에 닿지 못했어요.");
    vi.restoreAllMocks();
  });

  it("명부가 오는 중일 때는 실패했다고 말하지 않는다 (아직 실패가 아니다)", async () => {
    rosterPhase.pending = true;
    const host = await mount();
    expect(host.querySelector('[data-testid="roster-error"]')).toBeNull();
  });

  it("명부 실패라도 이름을 모르는 DM 이 하나도 없으면(나 혼자의 DM 뿐) 말하지 않는다", async () => {
    rosterPhase.failed = true;
    channelsQuery.groups = { channels: [general], dms: [dms[4]] };
    channelsQuery.data = [general, dms[4]];
    const host = await mount();
    expect(host.querySelector('[data-testid="roster-error"]')).toBeNull();
  });

  it("읽음 투영을 한 번도 못 읽은 채 실패하면 나간 멤버와의 대화를 접지 못했다는 이유와 다시 시도를 말한다 (design-review M1)", async () => {
    readStatesQuery.isError = true;
    readStatesQuery.data = undefined;
    const host = await mount();
    const notice = host.querySelector<HTMLElement>('[data-testid="read-state-error"]');
    expect(notice?.textContent).toContain("안 읽음 표시를 불러오지 못해 나간 멤버와의 대화를 숨기지 못했어요. 문제가 생겼어요.");
    expect(notice?.textContent).not.toContain("다시 시도해 주세요");
    // 목록은 그대로 보이므로 조용한 상태 알림(`status`)이다.
    expect(notice?.getAttribute("role")).toBe("status");
    expect(rowIds(host)).toContain(GONE_DM);
    act(() => notice!.querySelector<HTMLButtonElement>("button")!.click());
    expect(refetchers.read).toHaveBeenCalledTimes(1);
  });

  it("읽음 투영 실패라도 나간 멤버 DM 이 없으면 말하지 않는다", async () => {
    readStatesQuery.isError = true;
    readStatesQuery.data = undefined;
    channelsQuery.groups = { channels: [general], dms: dms.slice(0, 5) };
    channelsQuery.data = [general, ...dms.slice(0, 5)];
    const host = await mount();
    expect(host.querySelector('[data-testid="read-state-error"]')).toBeNull();
  });

  it("명부 실패와 읽음 실패가 겹치면 이름 문장 하나만 말한다 (한 번에 하나)", async () => {
    rosterPhase.failed = true;
    readStatesQuery.isError = true;
    readStatesQuery.data = undefined;
    const host = await mount();
    expect(host.querySelector('[data-testid="roster-error"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="read-state-error"]')).toBeNull();
  });
});


// =============================================================================
// DM 닫기를 서버 상태로 (ADR-0177 증보 D6~D12, #4228). 서버가 읽음 투영에 `latestReadableSeq`·`closedAtSeq` 를 실으면 이 갈래다.
// =============================================================================

/** 새 서버의 읽음 투영 행: 두 필드를 싣는다. `closedAt` 이 `null` 이면 「안 닫았다」, 숫자면 그 seq 에서 닫았다. */
function serverRow(
  channelId: string,
  patch: {
    latestSeq?: number;
    lastReadSeq?: number;
    readable?: number;
    closedAt?: number | null;
    mentionCount?: number;
  } = {}
): ReadState {
  const latestSeq = patch.latestSeq ?? 10;
  const lastReadSeq = patch.lastReadSeq ?? latestSeq;
  return {
    ...readState(channelId, latestSeq, lastReadSeq),
    mentionCount: patch.mentionCount ?? 0,
    latestReadableSeq: patch.readable ?? latestSeq,
    closedAtSeq: patch.closedAt === undefined ? null : patch.closedAt,
  };
}

/** DM 1~5 는 안 닫은 행, 6(나간 상대)도 한 행으로 둔다. 시험이 한 칸씩 바꾼다. */
function serverRows(patch: Partial<Record<number, Parameters<typeof serverRow>[1]>> = {}): ReadState[] {
  return [1, 2, 3, 4, 5, 6].map((n) => serverRow(DM_ID(n), patch[n]));
}

describe("DM 닫기 · 서버 갈래 (#4228)", () => {
  it("서버가 닫았다고 말한 DM 은 목록에서 빠지고 「닫은 대화」에 든다 - 메시지를 다시 읽지 않는다", async () => {
    // seq 만 25 로 올랐고(기계 메시지) 읽을 seq 는 닫을 때 그대로다: 되살림 판정이 메시지를 읽지 않아도 숨은 채다.
    setReadStates(serverRows({ 2: { latestSeq: 25, readable: 10, closedAt: 10, lastReadSeq: 4 } }));
    const host = await mount();
    await settle();
    expect(rowIds(host)).not.toContain(DM_ID(2));
    for (const n of [1, 3, 4, 5]) expect(rowIds(host)).toContain(DM_ID(n));
    expect(closedCount(host)).toBe(2); // 내가 닫은 DM 2 + 나간 상대 DM 6
    expect(revival.calls).toEqual([]);
  });

  it("닫은 뒤 읽을 메시지가 오면 돌아온다(8번)", async () => {
    setReadStates(serverRows({ 2: { latestSeq: 12, readable: 12, closedAt: 10, lastReadSeq: 10 } }));
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(DM_ID(2));
  });

  it("나간 상대의 DM 은 안 읽은 것이 없으면 빠지고, 안 읽은 읽을 메시지가 있으면 보인다 - 메시지를 읽어 가르지 않는다", async () => {
    setReadStates(serverRows({ 6: { latestSeq: 14, readable: 12, lastReadSeq: 10 } }));
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(DM_ID(6));
    expect(closedCount(host)).toBe(0);
    expect(revival.calls).toEqual([]);
  });

  it("호버 X 는 서버에 PUT 으로 쓴다: seenSeq 는 화면이 본 투영의 latestSeq 다", async () => {
    setReadStates(serverRows({ 2: { latestSeq: 17, readable: 15, lastReadSeq: 17 } }));
    const host = await mount();
    enterRow(host, DM_ID(2));
    await act(async () => {
      closeButton(host)!.click();
      await Promise.resolve();
    });
    expect(closure.calls).toEqual([{ kind: "PUT", channelId: DM_ID(2), seenSeq: 17 }]);
    // 서버 갈래는 이 기기의 원장에 쓰지 않는다.
    expect(closedDmsFor(WS)).toEqual({});
  });

  it("서버가 거절하면 말한다: 되돌려진 대화가 다시 서 있는 이유", async () => {
    closure.fail = 500;
    setReadStates(serverRows());
    const host = await mount();
    enterRow(host, DM_ID(2));
    await act(async () => {
      closeButton(host)!.click();
      await Promise.resolve();
    });
    await settle();
    expect(host.querySelector('[data-testid="dm-close-error"]')?.textContent).toContain("목록에서 숨기지 못했어요");
    expect(closedDmsFor(WS)).toEqual({});
  });

  it("경로가 없다고 답하면(405) 이 워크스페이스를 접고 이 닫기를 원장에 쓴다 - 사람이 한 닫기가 사라지지 않는다", async () => {
    closure.fail = 405;
    setReadStates(serverRows({ 2: { latestSeq: 9 } }));
    const host = await mount();
    enterRow(host, DM_ID(2));
    await act(async () => {
      closeButton(host)!.click();
      await Promise.resolve();
    });
    await settle();
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(2))).toBe(9);
    expect(host.querySelector('[data-testid="dm-close-error"]')).toBeNull();
  });

  it("닫은 DM 을 주소로 열면 DELETE 를 한 번 보낸다. 닫은 적 없는 DM 과 나간 상대의 DM 은 아무것도 쓰지 않는다 (D8)", async () => {
    setReadStates(serverRows({ 2: { closedAt: 10 } }));
    await mount(`/c/${DM_ID(2)}`);
    await settle();
    expect(closure.calls).toEqual([{ kind: "DELETE", channelId: DM_ID(2) }]);

    unmountForRemount();
    closure.calls.length = 0;
    resetDmMigrationForTest();
    setReadStates(serverRows());
    await mount(`/c/${DM_ID(1)}`);
    await settle();
    expect(closure.calls).toEqual([]);

    unmountForRemount();
    // 나간 상대의 DM(6번)을 열어도 아무것도 쓰지 않는다: 열려 있는 동안만 보인다.
    setReadStates(serverRows());
    await mount(`/c/${DM_ID(6)}`);
    await settle();
    expect(closure.calls).toEqual([]);
  });

  it("투영이 준비되기 전에는 DELETE 를 보내지 않고, 준비된 뒤 열림 하나당 한 번만 보낸다", async () => {
    readStatesQuery.isPending = true;
    readStatesQuery.data = undefined;
    localStorage.setItem(
      DM_CLOSURE_CACHE_KEY,
      JSON.stringify({ [WS]: { [DM_ID(2)]: [10, 10, 10, 0] } })
    );
    await mount(`/c/${DM_ID(2)}`);
    await settle();
    expect(closure.calls).toEqual([]);
    readStatesQuery.isPending = false;
    setReadStates(serverRows({ 2: { closedAt: 10 } }));
    await rerender();
    await settle();
    await rerender();
    await settle();
    expect(closure.calls).toEqual([{ kind: "DELETE", channelId: DM_ID(2) }]);
  });

  it("콜드 스타트: 사본이 있으면 닫은 DM 이 투영보다 먼저 숨어 있다 (깜빡이지 않는다)", async () => {
    readStatesQuery.isPending = true;
    readStatesQuery.data = undefined;
    localStorage.setItem(
      DM_CLOSURE_CACHE_KEY,
      JSON.stringify({ [WS]: { [DM_ID(2)]: [10, 10, 10, 0], [DM_ID(1)]: [null, 4, 4, 0] } })
    );
    const host = await mount();
    expect(rowIds(host)).not.toContain(DM_ID(2));
    expect(rowIds(host)).toContain(DM_ID(1));
  });

  it("저장소를 지운 뒤(재설치)에는 판정을 미룬다: 골격이 서고, 투영이 오면 닫혀 있다", async () => {
    readStatesQuery.isPending = true;
    readStatesQuery.data = undefined;
    const host = await mount();
    expect(rowIds(host).filter((id) => id !== CH_GENERAL)).toEqual([]);
    expect(host.querySelector('[data-testid="dm-section-pending"]')).not.toBeNull();
    readStatesQuery.isPending = false;
    setReadStates(serverRows({ 2: { closedAt: 10 } }));
    await rerender();
    await settle();
    expect(host.querySelector('[data-testid="dm-section-pending"]')).toBeNull();
    expect(rowIds(host)).not.toContain(DM_ID(2));
    expect(rowIds(host)).toContain(DM_ID(1));
    // 판정이 선 뒤에는 서버 사실의 사본이 저장소에 남는다(다음 콜드 스타트용).
    expect(localStorage.getItem(DM_CLOSURE_CACHE_KEY)).toContain(DM_ID(2));
  });

  it("옛 서버(행이 두 필드를 싣지 않음)는 지금 동작 그대로다: 원장에 쓰고 서버에는 아무것도 보내지 않는다", async () => {
    setReadStates([readState(DM_ID(2), 9)]);
    const host = await mount();
    enterRow(host, DM_ID(2));
    await act(async () => {
      closeButton(host)!.click();
      await Promise.resolve();
    });
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(2))).toBe(9);
    expect(closure.calls).toEqual([]);
  });

  it("원장 이전: 서버가 닫기를 싣는 순간, 숨은 항목만 올리고 올린 항목만 원장에서 지운다", async () => {
    // DM 2 는 숨어 있고(원장 10, 읽을 seq 10), DM 3 은 닫은 뒤 새 메시지로 되살아났다(원장 4, 읽을 seq 9).
    closeDmOnDevice(WS, DM_ID(2), 10);
    closeDmOnDevice(WS, DM_ID(3), 4);
    setReadStates(serverRows({ 2: { latestSeq: 10, readable: 10 }, 3: { latestSeq: 9, readable: 9 } }));
    await mount();
    await settle();
    await settle();
    expect(closure.calls).toEqual([{ kind: "PUT", channelId: DM_ID(2), seenSeq: 10 }]);
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(2))).toBeUndefined();
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(3))).toBe(4);
    expect(JSON.parse(localStorage.getItem(DM_CLOSURE_MIGRATED_KEY) ?? "[]")).toEqual([WS]);
    // 남은 원장 항목(DM 3, 닫은 뒤 사람 글이 와 되살아남)이 있어도 서버 갈래는 그 닫은 뒤의 메시지를 다시 읽지 않는다(#4142 의 경로 제거).
    expect(revival.calls).toEqual([]);
  });

  it("원장 이전은 (기기, 워크스페이스)마다 한 번이다: 표식이 있으면 다시 보내지 않는다", async () => {
    localStorage.setItem(DM_CLOSURE_MIGRATED_KEY, JSON.stringify([WS]));
    closeDmOnDevice(WS, DM_ID(2), 10);
    setReadStates(serverRows({ 2: { latestSeq: 10, readable: 10 } }));
    await mount();
    await settle();
    await settle();
    expect(closure.calls).toEqual([]);
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(2))).toBe(10);
  });

  it("원장 이전에서 한 항목이 실패하면 그 항목만 남는다", async () => {
    closeDmOnDevice(WS, DM_ID(2), 10);
    closeDmOnDevice(WS, DM_ID(3), 10);
    closure.fail = 500;
    setReadStates(serverRows({ 2: { latestSeq: 10 }, 3: { latestSeq: 10 } }));
    await mount();
    await settle();
    await settle();
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(2))).toBe(10);
    expect(closedAtSeqOf(closedDmsFor(WS), DM_ID(3))).toBe(10);
    expect(localStorage.getItem(DM_CLOSURE_MIGRATED_KEY)).toBeNull();
  });

  it("「나간 멤버와의 대화 N개」 줄은 서버 갈래에도 어디에도 없다 (AC 12)", async () => {
    setReadStates(serverRows());
    const host = await mount();
    await settle();
    expect(foldLine(host)).toBeNull();
    expect(closedCount(host)).toBe(1);
  });
});

// ⌥↑·⌥↓는 안 읽은 채널로 간다. 한 번만 보이는 값(연결 값)이 떠 있는 동안은 가지 않는다(#4663):
// 가면 값을 쥔 설정 화면이 내려가 다시 볼 수 없는 값이 사라진다. 걸이는 `@/app/globalShortcutHold`.
describe("안 읽은 채널로 가는 전역 단축키 (⌥↑·⌥↓)", () => {
  const unreadBadge = (host: HTMLElement) =>
    dmRow(host, DM_ID(2)).querySelector('[data-testid="unread-count"]');

  async function pressAltArrow(key: "ArrowUp" | "ArrowDown"): Promise<void> {
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
  }

  it("안 읽은 DM 으로 가고, 걸린 동안은 가지 않는다", async () => {
    setReadStates([readState(DM_ID(2), 9, 3)]);
    const host = await mount("/c/none");
    // 장면이 섰는가: 안 읽은 DM 의 줄에 안 읽음 수가 있다.
    expect(unreadBadge(host)).not.toBeNull();

    const release = holdGlobalShortcuts();
    try {
      await pressAltArrow("ArrowDown");
      expect(unreadBadge(host)).not.toBeNull();
    } finally {
      release();
    }

    await pressAltArrow("ArrowDown");
    // 갔다: 지금 열려 있는 DM 은 읽고 있는 것이라 안 읽음 수가 없다.
    expect(unreadBadge(host)).toBeNull();
  });
});

describe("읽은 채널·DM 줄은 한 단계 연하다 (#5775, 폰 #4953 과 같은 규칙)", () => {
  // 주소가 `/` 이면 셸이 첫 채널(일반)을 열려 있는 줄로 친다. 이 시험들은 열려 있지 않은 줄을 재므로 다른 DM 을 연다.
  const OPEN = `/c/${DM_ID(3)}`;
  const dimmed = (host: HTMLElement, channelId: string) =>
    dmRow(host, channelId).hasAttribute("data-dim");

  it("새 글이 없는 줄만 연하다: 읽은 채널·읽은 DM 은 연하고, 안 읽은 DM 은 또렷하다", async () => {
    setReadStates([readState(CH_GENERAL, 5), readState(DM_ID(1), 12, 10), readState(DM_ID(2), 3)]);
    const host = await mount(OPEN);
    expect(dimmed(host, CH_GENERAL)).toBe(true);
    expect(dimmed(host, DM_ID(1))).toBe(false);
    expect(dimmed(host, DM_ID(2))).toBe(true);
  });

  it("목적지 줄(인박스·멤버 등)과 프로필 줄은 읽음을 말하지 않아 표지가 없다 — 표지는 채널·DM 줄에만 선다", async () => {
    setReadStates([readState(CH_GENERAL, 5), readState(DM_ID(2), 3)]);
    const host = await mount(OPEN);
    const marked = [...host.querySelectorAll("[data-dim]")];
    expect(marked.length).toBeGreaterThan(0);
    expect(marked.every((el) => el.getAttribute("data-testid") === "channel-item")).toBe(true);
  });

  it("알림을 끈 줄은 새 글이 있어도 연하다", async () => {
    const muted = { ...general, muted: true };
    channelsQuery.groups = { channels: [muted], dms };
    channelsQuery.data = [muted, ...dms];
    setReadStates([readState(CH_GENERAL, 9, 5)]);
    const host = await mount(OPEN);
    expect(dimmed(host, CH_GENERAL)).toBe(true);
  });

  it("지금 열려 있는 줄은 읽었어도 연하지 않다", async () => {
    setReadStates([readState(CH_GENERAL, 5)]);
    const host = await mount(`/c/${CH_GENERAL}`);
    expect(dimmed(host, CH_GENERAL)).toBe(false);
  });

  it("읽음 정보를 못 받았으면 연하게 칠하지 않는다 — 다 읽었다는 거짓을 만들지 않는다", async () => {
    readStatesQuery.isError = true;
    readStatesQuery.data = undefined;
    const host = await mount(OPEN);
    expect(dimmed(host, CH_GENERAL)).toBe(false);
  });
});

// =============================================================================
// 1:1 「대화 나가기」 (ADR-0177 증보 2026-11-14 D18·D21, #5825)
// =============================================================================

describe("대화 나가기 · 보임 판정이 실제 사이드바에 닿는다 (#5824 검수 r1 M1)", () => {
  /** 나간 직후 서버 값: 하한 11 · 숨김 10 · 읽을 seq 10. 나머지 행은 하한 칸이 `null`(새 서버, 나가지 않음). */
  const leftRows = () =>
    serverRows({ 2: { closedAt: 10, readable: 10, latestSeq: 10 } }).map((row) => ({
      ...row,
      historyFromSeq: row.channelId === DM_ID(2) ? 11 : null,
    }));

  it("GET 행이 하한을 실으면 나간 대화는 목록에도 「숨긴 대화」에도 없다 - 서버가 같이 올린 숨김 행(7)으로 새지 않는다", async () => {
    setReadStates(leftRows());
    const host = await mount();
    await settle();
    expect(rowIds(host)).not.toContain(DM_ID(2));
    // 「숨긴 대화」는 나간 상대의 DM 6 하나뿐이다. 하한을 판정에 잇는 줄(`serverCarriesLeave`)이 빠지면 7번으로 2 가 된다.
    expect(closedCount(host)).toBe(1);
  });

  it("하한 위에 새 글이 오면 원래 자리에 다시 선다", async () => {
    setReadStates(leftRows().map((row) => (row.channelId === DM_ID(2) ? { ...row, latestSeq: 11, latestReadableSeq: 11 } : row)));
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(DM_ID(2));
  });
});

/**
 * 확인 창의 확정을 누른다. 공용 확인 단계의 「선 뒤 500ms 눌림 무시」 가드(#5813)가 있는 판이면 `data-armed="true"` 를 기다리고, 그 속성이
 * 없는 판(가드 전)이면 바로 누른다 - 두 판에서 같은 시험이 돈다.
 */
async function pressLeaveConfirm(): Promise<void> {
  const button = () => document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm-confirm"]')!;
  for (let waited = 0; button().getAttribute("data-armed") === "false" && waited < 2_000; waited += 50) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    });
  }
  await act(async () => {
    button().click();
    await Promise.resolve();
  });
}

describe("대화 나가기 · 줄 메뉴 (D21)", () => {
  beforeAll(() => {
    HTMLElement.prototype.scrollIntoView = () => undefined;
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.setPointerCapture = () => undefined;
    HTMLElement.prototype.releasePointerCapture = () => undefined;
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() { return undefined; }
        unobserve() { return undefined; }
        disconnect() { return undefined; }
      };
    }
  });
  const rightClick = (host: HTMLElement, channelId: string) =>
    act(() => {
      dmRow(host, channelId).dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 12, clientY: 40 })
      );
    });
  const items = () =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="channel-row-menu"] [role="menuitem"]')].map(
      (el) => el.dataset.testid
    );
  const newServer = () => serverRows().map((row) => ({ ...row, historyFromSeq: null }));

  it("새 서버의 사람끼리 1:1 에는 맨 아래 위험 줄로 선다 - 「목록에서 숨기기」 아래, 구분선 아래", async () => {
    koreanLocaleForTest = await koreanLocale();
    setReadStates(newServer());
    const host = await mount();
    await settle();
    rightClick(host, DM_ID(1));
    await settle();
    const rows = items();
    expect(rows.at(-1)).toBe("channel-row-leave-dm");
    expect(rows.at(-2)).toBe("channel-row-close-dm");
    const leaveItem = document.querySelector<HTMLElement>('[data-testid="channel-row-leave-dm"]')!;
    expect(leaveItem.textContent).toContain("대화 나가기");
    expect(leaveItem.querySelector("svg[data-menu-icon]")?.getAttribute("data-menu-icon")).toBe("leave");
    expect(leaveItem.previousElementSibling?.getAttribute("role")).toBe("separator");
    koreanLocaleForTest = null;
  });

  it("에이전트 DM · 옛 서버(하한 칸 없음)에는 서지 않는다", async () => {
    setReadStates(newServer());
    const host = await mount();
    await settle();
    rightClick(host, DM_ID(4));
    await settle();
    expect(items()).not.toContain("channel-row-leave-dm");
    expect(items()).toContain("channel-row-close-dm");

    unmountForRemount();
    setReadStates(serverRows());
    const again = await mount();
    await settle();
    rightClick(again, DM_ID(1));
    await settle();
    expect(items()).not.toContain("channel-row-leave-dm");
  });

  it("고르면 확인 창이 서고 초점은 「취소」, 확정하면 연 순간의 seq 로 PUT 하고 그 자리에 영수증이 선다", async () => {
    koreanLocaleForTest = await koreanLocale();
    try {
      scheduledRows.rows = [
        { id: "s1", channelId: DM_ID(1), status: "pending", rev: 1 },
        { id: "s2", channelId: DM_ID(1), status: "failed", rev: 1 },
        { id: "s3", channelId: DM_ID(2), status: "pending", rev: 1 },
      ];
      setReadStates(newServer().map((row) => (row.channelId === DM_ID(1) ? { ...row, latestSeq: 17, lastReadSeq: 17 } : row)));
      const host = await mount();
      await settle();
      await settle();
      rightClick(host, DM_ID(1));
      await settle();
      act(() => document.querySelector<HTMLElement>('[data-testid="channel-row-leave-dm"]')!.click());
      await settle();
      await settle();
      const dialog = document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm"]')!;
      expect(dialog.getAttribute("role")).toBe("alertdialog");
      expect(dialog.textContent).toContain("이도현 님과의 대화에서 나갈까요?");
      expect(dialog.textContent).toContain("나간 뒤에는 되돌릴 수 없어요.");
      expect(dialog.textContent).toContain("예약해 둔 메시지 2개도 취소돼요.");
      expect(document.activeElement?.getAttribute("data-testid")).toBe("dm-leave-confirm-cancel");
      // 확인 창을 보는 사이에 투영이 새 글(18)을 실어 와도 연 순간의 seq 로 보낸다(D16).
      setReadStates(newServer().map((row) => (row.channelId === DM_ID(1) ? { ...row, latestSeq: 18, lastReadSeq: 17 } : row)));
      await rerender();
      await pressLeaveConfirm();
      await settle();
      expect(leave.calls).toEqual([{ channelId: DM_ID(1), seenSeq: 17 }]);
      expect(document.querySelector('[data-testid="dm-leave-confirm"]')).toBeNull();
      const receipt = host.querySelector<HTMLElement>('[data-testid="dm-leave-receipt"]')!;
      expect(receipt.textContent).toContain("대화에서 나갔어요.");
      expect(receipt.dataset.channelId).toBe(DM_ID(1));
      expect(rowIds(host)).not.toContain(DM_ID(1));
      // 캐럿은 <body> 로 떨어지지 않고 이웃 줄(다음 DM)로 간다.
      await nextFrame();
      await nextFrame();
      expect(document.activeElement).toBe(dmRow(host, DM_ID(2)));
    } finally {
      koreanLocaleForTest = null;
    }
  });

  /** 줄 메뉴로 확인 창을 연다(예약 목록이 오기를 기다리지 않는다). */
  const openLeave = async (host: HTMLElement, channelId: string) => {
    // 앞 시험이 남긴 되돌림(캐럿·닫힘)이 끝나기 전에 우클릭이 떨어지면 메뉴가 안 설 수 있어, 서 있는 항목을 기다린다(없으면 한 번 더 눌러 본다).
    for (let attempt = 0; attempt < 4; attempt += 1) {
      rightClick(host, channelId);
      await settle();
      if (document.querySelector('[data-testid="channel-row-leave-dm"]') !== null) break;
      await nextFrame();
    }
    act(() => document.querySelector<HTMLElement>('[data-testid="channel-row-leave-dm"]')!.click());
    await settle();
    await settle();
  };
  const dialogText = () => document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm"]')?.textContent ?? "";
  const confirmButton = () => document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm-confirm"]')!;
  const tryLeave = async (host: HTMLElement, channelId: string) => {
    await openLeave(host, channelId);
    await pressLeaveConfirm();
    await settle();
  };

  it("다시 눌러 달라질 수 있는 실패(500)는 창 안 한 줄 + 살아 있는 확정이다 - 줄은 그대로, 다시 누르면 PUT 이 한 번 더 나간다", async () => {
    koreanLocaleForTest = await koreanLocale();
    try {
      setReadStates(newServer());
      const host = await mount();
      await settle();
      await settle();
      leave.fail = 500;
      await tryLeave(host, DM_ID(1));
      const error = document.querySelector('[data-testid="dm-leave-confirm-error"]')!;
      expect(error.getAttribute("role")).toBe("alert");
      expect(error.textContent).toBe("나가지 못했어요. 다시 시도해 주세요.");
      expect(confirmButton().getAttribute("aria-disabled")).toBeNull();
      expect(rowIds(host)).toContain(DM_ID(1));
      expect(host.querySelector('[data-testid="dm-leave-receipt"]')).toBeNull();
      await pressLeaveConfirm();
      await settle();
      expect(leave.calls).toHaveLength(2);
    } finally {
      koreanLocaleForTest = null;
    }
  });

  it("404(이미 나갔거나 없는 대화)는 문장 없이 창을 닫고 줄을 걷는다 - 영수증도 다시 시도 줄도 없고, 다른 DM 메뉴는 그대로다 (M5)", async () => {
    setReadStates(newServer());
    const host = await mount();
    await settle();
    await settle();
    leave.fail = 404;
    const client = queryClient!;
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await tryLeave(host, DM_ID(1));
    expect(document.querySelector('[data-testid="dm-leave-confirm"]')).toBeNull();
    expect(document.querySelector('[data-testid="dm-leave-confirm-error"]')).toBeNull();
    expect(host.querySelector('[data-testid="dm-leave-receipt"]')).toBeNull();
    expect(leave.calls).toHaveLength(1);
    // 채널 목록을 다시 받아 그 대화가 서버의 생각과 맞춰진다.
    expect(invalidate.mock.calls.map(([filters]) => JSON.stringify((filters as { queryKey: unknown }).queryKey))).toContain(
      JSON.stringify(["channels", WS])
    );
    // 그 대화 하나의 일이다: 다른 DM 의 메뉴는 그대로.
    await nextFrame();
    await nextFrame();
    await settle();
    rightClick(host, DM_ID(2));
    await settle();
    expect(items()).toContain("channel-row-leave-dm");
  });

  it("409 dm_leave_unavailable 은 「이 대화에서는 나갈 수 없어요.」 + 확정 잠금이다 - 다시 시도 줄이 없고 잠긴 확정은 PUT 을 더 보내지 않는다 (M5)", async () => {
    koreanLocaleForTest = await koreanLocale();
    try {
      setReadStates(newServer());
      const host = await mount();
      await settle();
      await settle();
      leave.fail = 409;
      leave.code = "dm_leave_unavailable";
      await tryLeave(host, DM_ID(1));
      expect(dialogText()).toContain("이 대화에서는 나갈 수 없어요.");
      expect(dialogText()).not.toContain("다시 시도");
      expect(document.querySelector('[data-testid="dm-leave-confirm-error"]')).toBeNull();
      expect(confirmButton().getAttribute("aria-disabled")).toBe("true");
      expect(document.querySelector('[role="alert"]')?.textContent).toBe("이 대화에서는 나갈 수 없어요.");
      expect(rowIds(host)).toContain(DM_ID(1));
      await pressLeaveConfirm();
      await settle();
      expect(leave.calls).toHaveLength(1);
      // 「취소」는 그대로 살아 있다: 닫을 수 있다.
      act(() => document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm-cancel"]')!.click());
      await settle();
      expect(document.querySelector('[data-testid="dm-leave-confirm"]')).toBeNull();
    } finally {
      koreanLocaleForTest = null;
    }
  });

  it("405 는 같은 한 줄 + 확정 잠금이고 이 워크스페이스의 메뉴를 접는다 (M5)", async () => {
    koreanLocaleForTest = await koreanLocale();
    try {
      setReadStates(newServer());
      const host = await mount();
      await settle();
      await settle();
      leave.fail = 405;
      await tryLeave(host, DM_ID(2));
      expect(dialogText()).toContain("이 대화에서는 나갈 수 없어요.");
      expect(confirmButton().getAttribute("aria-disabled")).toBe("true");
      expect(document.querySelector('[data-testid="dm-leave-confirm-error"]')).toBeNull();
      act(() => document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm-cancel"]')!.click());
      await settle();
      rightClick(host, DM_ID(3));
      await settle();
      expect(items()).not.toContain("channel-row-leave-dm");
    } finally {
      koreanLocaleForTest = null;
    }
  });

  it("확인 창의 접근 가능한 이름 = 제목이다 - 창이 가리키는 이름표 요소가 실제로 있다 (H1)", async () => {
    koreanLocaleForTest = await koreanLocale();
    try {
      setReadStates(newServer());
      const host = await mount();
      await settle();
      await settle();
      await openLeave(host, DM_ID(1));
      const dialog = document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm"]')!;
      const labelledBy = dialog.getAttribute("aria-labelledby");
      expect(labelledBy).not.toBeNull();
      const label = document.getElementById(labelledBy!);
      expect(label?.textContent).toBe("이도현 님과의 대화에서 나갈까요?");
      // 설명도 같은 방식으로 실제 요소를 가리킨다.
      expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toContain("그 글부터 새 대화로");
    } finally {
      koreanLocaleForTest = null;
    }
  });

  it("진행 중에는 확정이 「나가는 중…」을 말하고 aria-busy 이며 취소는 눌러도 창이 그대로다 (M1)", async () => {
    koreanLocaleForTest = await koreanLocale();
    try {
      setReadStates(newServer());
      const host = await mount();
      await settle();
      await settle();
      let open!: () => void;
      leave.gate = new Promise<void>((resolve) => { open = resolve; });
      await openLeave(host, DM_ID(1));
      expect(confirmButton().textContent).toBe("나가기");
      await pressLeaveConfirm();
      expect(confirmButton().textContent).toBe("나가는 중…");
      expect(confirmButton().getAttribute("aria-busy")).toBe("true");
      act(() => document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm-cancel"]')!.click());
      await settle();
      expect(document.querySelector('[data-testid="dm-leave-confirm"]')).not.toBeNull();
      await act(async () => {
        open();
        await Promise.resolve();
      });
      await settle();
      expect(document.querySelector('[data-testid="dm-leave-confirm"]')).toBeNull();
    } finally {
      koreanLocaleForTest = null;
    }
  });

  it("예약 목록을 아직 모르면 창은 바로 서고 확정만 잠긴 채 「확인 중…」을 말한다 - 알게 되면 그 자리의 문장만 바뀌고 확정이 살아난다 (M2)", async () => {
    koreanLocaleForTest = await koreanLocale();
    try {
      scheduledRows.rows = [{ id: "s1", channelId: DM_ID(1), status: "pending", rev: 1 }];
      setReadStates(newServer());
      let open!: () => void;
      scheduledRows.gate = new Promise<void>((resolve) => { open = resolve; });
      const host = await mount();
      await settle();
      await settle();
      await openLeave(host, DM_ID(1));
      // 예약 목록이 아직 안 왔다: 창은 서 있다.
      expect(document.querySelector('[data-testid="dm-leave-confirm"]')).not.toBeNull();
      expect(dialogText()).toContain("확인 중…");
      expect(dialogText()).not.toContain("예약해 둔");
      expect(confirmButton().getAttribute("aria-disabled")).toBe("true");
      // 낭독: 잠긴 확정이 가리키는 설명 글이 「확인 중…」이다(눈에 보이는 줄은 aria-hidden 이라 이 글이 낭독을 맡는다).
      const lockId = confirmButton().getAttribute("aria-describedby");
      expect(lockId).not.toBeNull();
      expect(document.getElementById(lockId!)?.textContent).toBe("확인 중…");
      expect(document.querySelector('[data-testid="dm-leave-confirm-slot"]')?.getAttribute("data-state")).toBe("checking");
      // 잠긴 확정을 눌러도 아무것도 나가지 않는다.
      await pressLeaveConfirm();
      await settle();
      expect(leave.calls).toEqual([]);
      // 목록이 온다: 같은 칸에서 문장이 바뀌고 확정이 산다.
      await act(async () => {
        open();
        await Promise.resolve();
      });
      await settle();
      await settle();
      expect(document.querySelector('[data-testid="dm-leave-confirm-slot"]')?.getAttribute("data-state")).toBe("known");
      expect(dialogText()).toContain("예약해 둔 메시지 1개도 취소돼요.");
      expect(dialogText()).not.toContain("확인 중…");
      expect(confirmButton().getAttribute("aria-disabled")).toBeNull();
      await pressLeaveConfirm();
      await settle();
      expect(leave.calls).toHaveLength(1);
    } finally {
      koreanLocaleForTest = null;
    }
  });

  it("확인 중에 취소하면 목록이 뒤늦게 와도 창이 다시 뜨지 않는다 (M2)", async () => {
    scheduledRows.rows = [];
    setReadStates(newServer());
    let open!: () => void;
    scheduledRows.gate = new Promise<void>((resolve) => { open = resolve; });
    const host = await mount();
    await settle();
    await settle();
    await openLeave(host, DM_ID(1));
    expect(document.querySelector('[data-testid="dm-leave-confirm"]')).not.toBeNull();
    act(() => document.querySelector<HTMLElement>('[data-testid="dm-leave-confirm-cancel"]')!.click());
    await settle();
    expect(document.querySelector('[data-testid="dm-leave-confirm"]')).toBeNull();
    await act(async () => {
      open();
      await Promise.resolve();
    });
    await settle();
    await settle();
    expect(document.querySelector('[data-testid="dm-leave-confirm"]')).toBeNull();
    expect(leave.calls).toEqual([]);
  });

  it("영수증은 그 대화 줄의 자리에 서고 다른 줄의 순서는 그대로다 - 나가면 아래 줄이 올라오지 않는다 (V9)", async () => {
    setReadStates(newServer());
    const host = await mount();
    await settle();
    await settle();
    const order = () =>
      [...host.querySelectorAll<HTMLElement>('[data-testid="channel-item"], [data-testid="dm-leave-receipt"]')].map(
        (el) => (el.dataset.testid === "dm-leave-receipt" ? `receipt:${el.dataset.channelId}` : `row:${el.dataset.channelId}`)
      );
    const before = order();
    const at = before.indexOf(`row:${DM_ID(1)}`);
    expect(at).toBeGreaterThanOrEqual(0);
    await tryLeave(host, DM_ID(1));
    // 서버의 투영이 하한을 실어 오면(다시 읽기) 그 대화는 보임 판정에서 내려간다 - 영수증이 서 있는 동안은 그래도 자리를 지킨다.
    setReadStates(
      serverRows({ 1: { closedAt: 10, readable: 10, latestSeq: 10 } }).map((row) => ({
        ...row,
        historyFromSeq: row.channelId === DM_ID(1) ? 11 : null,
      }))
    );
    await rerender();
    await settle();
    const after = order();
    expect(after).toHaveLength(before.length);
    expect(after[at]).toBe(`receipt:${DM_ID(1)}`);
    expect(after.filter((_, i) => i !== at)).toEqual(before.filter((_, i) => i !== at));
  });

  it("성공하면 정리 뒤 읽음 투영을 다시 읽는다 - 나가는 중이던 옛 읽기가 하한 없는 행으로 덮지 못하게 (V10)", async () => {
    setReadStates(newServer());
    const host = await mount();
    await settle();
    await settle();
    const invalidate = vi.spyOn(queryClient!, "invalidateQueries");
    await openLeave(host, DM_ID(1));
    expect(invalidate).not.toHaveBeenCalled();
    await pressLeaveConfirm();
    await settle();
    const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify((filters as { queryKey: unknown }).queryKey));
    expect(keys).toContain(JSON.stringify(["read-state", WS]));
  });

  it("목록의 줄 메뉴가 열려 있는 동안 영수증 걷기가 붙들리고, 메뉴가 닫히면 풀린다 (M4)", async () => {
    setReadStates(newServer());
    const host = await mount();
    await settle();
    await settle();
    expect(isDmLeaveListHeld()).toBe(false);
    rightClick(host, DM_ID(2));
    // 메뉴가 뜨는 박자(부하에 따라 달라진다)를 세지 않고 뜰 때까지 조건으로 기다린다.
    await vi.waitFor(() => expect(document.querySelector('[data-testid="channel-row-menu"]')).not.toBeNull(), { timeout: 5000 });
    expect(isDmLeaveListHeld()).toBe(true);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="channel-row-menu"]')).toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(isDmLeaveListHeld()).toBe(false), { timeout: 5000 });
  });

  it("seenSeq 는 투영의 최신 seq 와 열려 있는 이력이 아는 가장 큰 seq 중 큰 쪽이다 (D16, V11)", async () => {
    setReadStates(newServer().map((row) => (row.channelId === DM_ID(1) ? { ...row, latestSeq: 17, lastReadSeq: 17 } : row)));
    const host = await mount();
    await settle();
    await settle();
    // 이 대화가 열려 있고 이력이 실시간으로 25 까지 봤다(투영은 아직 17).
    setOpenTimeline({ workspaceId: WS, channelId: DM_ID(1), newestSeq: 25, messageIds: [] });
    await tryLeave(host, DM_ID(1));
    expect(leave.calls).toEqual([{ channelId: DM_ID(1), seenSeq: 25 }]);
    // 짝: 열려 있는 이력이 더 작으면 투영의 값이다.
    unmountForRemount();
    leave.calls.length = 0;
    resetDmLeaveStoreForTest();
    setReadStates(newServer().map((row) => (row.channelId === DM_ID(2) ? { ...row, latestSeq: 9, lastReadSeq: 9 } : row)));
    const again = await mount();
    await settle();
    await settle();
    setOpenTimeline({ workspaceId: WS, channelId: DM_ID(2), newestSeq: 4, messageIds: [] });
    await tryLeave(again, DM_ID(2));
    expect(leave.calls).toEqual([{ channelId: DM_ID(2), seenSeq: 9 }]);
  });
});

// =============================================================================
// 내 개인 에이전트는 다이렉트 메시지의 보통 줄이다 (#8124, 시안 1-1 owner 확정 2026-12-22). 「에이전트」 묶음과 「나만」은 없다.
// =============================================================================

describe("내 개인 에이전트 줄 (#8124)", () => {
  const MY_AGENT = "00000000-0000-7000-8000-000000000121";
  const personalAgent = (id: string, ownerId: string, displayName: string) =>
    member(id, {
      kind: "agent",
      displayName,
      handle: `agent-${id.slice(-3)}`,
      personalAgent: { ownerId, harness: "claude_code", enabled: true, mentionable: true, label: displayName },
    } as Partial<RosterMember>);
  const agentRows = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[data-testid="agent-dm-row"]')];

  it("대화가 없으면 DM 구역 끝에 이름만 서고, 「에이전트」 묶음 · 「나만」 · 「에이전트 연결」은 없다", async () => {
    roster.push(
      personalAgent(MY_AGENT, MEMBER_ID, "지후의 에이전트"),
      personalAgent("00000000-0000-7000-8000-000000000122", PEER_PLAIN, "남의 에이전트")
    );
    const host = await mount();
    const rows = agentRows(host);
    expect(rows.map((row) => row.textContent)).toEqual(["지후의 에이전트"]);
    expect(rows[0]!.closest("ul")!.contains(dmRow(host, DM_ID(1)))).toBe(true);
    expect(host.textContent).not.toMatch(/나만|에이전트 연결/);
    expect(host.querySelector('[data-testid="sidebar-my-agent"]')).toBeNull();
  });

  it.each(["guest", undefined] as const)("역할이 %s이면 줄을 세우지 않는다", async (role) => {
    roster[0] = { ...self, role };
    roster.push(personalAgent(MY_AGENT, MEMBER_ID, "지후의 에이전트"));
    expect(agentRows(await mount())).toEqual([]);
  });

  it("누르면 그 에이전트와의 1:1을 연다. 여는 데 실패하면 그 구역에서 말하고 다시 할 수 있다", async () => {
    roster.push(personalAgent(MY_AGENT, MEMBER_ID, "지후의 에이전트"));
    opening.fail = true;
    const host = await mount();
    await act(async () => agentRows(host)[0]!.click());
    expect(opening.calls).toEqual([MY_AGENT]);
    const failure = host.querySelector('[data-testid="agent-dm-error"]')!;
    expect(failure.textContent).toBe("대화를 열지 못했어요.다시 시도");
    // 까닭은 구역 끝이 아니라 누른 줄에 붙어 있다.
    expect(agentRows(host)[0]!.parentElement!.contains(failure)).toBe(true);
    opening.fail = false;
    await act(async () => failure.querySelector("button")!.click());
    expect(opening.calls).toEqual([MY_AGENT, MY_AGENT]);
    expect(host.querySelector('[data-testid="agent-dm-error"]')).toBeNull();
  });

  it("대화가 있으면 보통의 DM 줄 하나뿐이고, 그 대화를 숨겨도 되살아나지 않는다", async () => {
    const at = roster.findIndex((row) => row.id === PEER_AGENT);
    roster[at] = personalAgent(PEER_AGENT, MEMBER_ID, "지후의 에이전트");
    setReadStates(serverRows());
    const host = await mount();
    await settle();
    expect(rowIds(host)).toContain(DM_ID(4));
    expect(agentRows(host)).toEqual([]);
    unmountForRemount();
    setReadStates(serverRows({ 4: { latestSeq: 10, readable: 10, closedAt: 10 } }));
    const again = await mount();
    await settle();
    expect(rowIds(again)).not.toContain(DM_ID(4));
    expect(agentRows(again)).toEqual([]);
  });
});
