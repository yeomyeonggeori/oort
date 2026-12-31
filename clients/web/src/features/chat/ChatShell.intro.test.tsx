// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  type ReactElement,
  type Ref,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { EMPTY_ADD_MEMBER_ACTION_KEY } from "@momo/core/features/timeline/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { canAddChannelMemberNow, ChatShell } from "./ChatShell";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { createMessageCopy } from "@momo/core/testkit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
let koLocale: AppLocale;
const withKo = (node: ReturnType<typeof createElement>) => createElement(LocaleProvider, { locale: koLocale, children: node });
beforeAll(async () => { koLocale = await koreanLocale(); });

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const EMPTY_ADD_MEMBER_ACTION_LABEL = ko(EMPTY_ADD_MEMBER_ACTION_KEY);

const WS = "00000000-0000-7000-8000-000000000001";
const CHANNEL = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";

const virtuoso = vi.hoisted(() => ({
  data: [] as { kind: string; key: string }[],
}));

// 기본은 공개 채널 「엔진」이다. 셋 이상 DM 시험(#4912)만 이 칸에 DM 하나를 넣는다.
const dmState = vi.hoisted(() => ({ channel: null as Channel | null }));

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

const engineChannel: Channel = {
  id: CHANNEL,
  workspaceId: WS,
  kind: "public",
  name: "엔진",
  muted: false,
};

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({
      groups: dmState.channel
        ? { channels: [], dms: [dmState.channel] }
        : { channels: [engineChannel], dms: [] },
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

const openProfile = vi.hoisted(() => vi.fn());
vi.mock("@/features/directory/memberProfileContext", () => ({
  useOpenMemberProfile: () => openProfile,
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
  Composer: ({ channelLabel, recipient, answersInTalk, dmAgent }: { channelLabel: string; recipient: string; answersInTalk: boolean; dmAgent: RosterMember | null }) =>
    createElement("textarea", {
      "data-answers": `${answersInTalk ? "대화에" : "스레드에"} · ${dmAgent === null ? "부르면" : "모든 글에"}`,
      id: "composer-input",
      "data-testid": "composer-input",
      "aria-label": channelLabel,
      "data-recipient": recipient,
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

const SHELL_SRC = readFileSync(
  resolve("src/features/chat/ChatShell.tsx"),
  "utf8"
);

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

function member(over: Partial<RosterMember> = {}): RosterMember {
  return {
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
    ...over,
  };
}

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

const client = new QueryClient();

function mountShell(): HTMLElement {
  if (host === null) {
    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
  }
  act(() => {
    mountedRoot?.render(
      withKo(createElement(
        SessionProvider,
        { value: sessionValue() },
        // 머리의 얼굴은 목록의 줄과 같은 훅(사진 · 에이전트 생존 판정)을 읽어 QueryClient가 필요하다(#8126).
        createElement(QueryClientProvider, { client }, createElement(
          MemoryRouter,
          { initialEntries: [`/c/${CHANNEL}`] },
          createElement(
            Routes,
            null,
            createElement(Route, {
              path: "/c/:channelId",
              element: createElement(ChatShell),
            })
          )
        ))
      ))
    );
  });
  return host;
}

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
  virtuoso.data = [];
  dmState.channel = null;
  directoryState.isPending = true;
  directoryState.isFetching = true;
  directoryState.error = null;
  directoryState.directory = makeDirectory([]);
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  host?.remove();
  host = null;
});

describe("canAddChannelMemberNow", () => {
  it("says nothing while the roster is in flight, even for an owner", () => {
    expect(canAddChannelMemberNow(false, undefined, "public")).toBe(false);
    expect(canAddChannelMemberNow(false, "owner", "public")).toBe(false);
    expect(canAddChannelMemberNow(false, "member", "public")).toBe(false);
  });

  it("hides the card once the roster settles as a member", () => {
    expect(canAddChannelMemberNow(true, "member", "public")).toBe(false);
    expect(canAddChannelMemberNow(true, "guest", "public")).toBe(false);
  });

  it("offers the card once the roster settles as owner or admin", () => {
    expect(canAddChannelMemberNow(true, "owner", "public")).toBe(true);
    expect(canAddChannelMemberNow(true, "admin", "private")).toBe(true);
  });

  it("never offers add-member on a DM", () => {
    expect(canAddChannelMemberNow(true, "owner", "dm")).toBe(false);
  });
});

describe("ChatShell add-member offer follows the roster", () => {
  it("wires canAddMember through canAddChannelMemberNow and the in-flight roster", () => {
    expect(SHELL_SRC).toContain("canAddChannelMemberNow");
    expect(SHELL_SRC).toMatch(
      /canAddChannelMemberNow\(\s*!directoryQuery\.isPending/
    );
    expect(SHELL_SRC).not.toMatch(
      /canAddMember=\{\s*[\s\S]{0,200}canCreateChannel\(/
    );
  });

  it("does not flash the add-member card from roster pending to settled member", () => {
    const root = mountShell();
    expect(root.querySelector("[data-testid='timeline-empty']")).not.toBeNull();
    expect(
      root.querySelector("[data-testid='timeline-empty-secondary']")
    ).toBeNull();
    expect(root.textContent).not.toContain(EMPTY_ADD_MEMBER_ACTION_LABEL);

    directoryState.isPending = false;
    directoryState.isFetching = false;
    directoryState.directory = makeDirectory([member({ role: "member" })]);
    mountShell();

    expect(root.querySelector("[data-testid='timeline-empty']")).not.toBeNull();
    expect(
      root.querySelector("[data-testid='timeline-empty-secondary']")
    ).toBeNull();
    expect(root.textContent).not.toContain(EMPTY_ADD_MEMBER_ACTION_LABEL);
    expect(
      root.querySelector("[data-testid='timeline-empty-primary']")
    ).not.toBeNull();
  });

  it("shows the add-member card only after the roster settles as owner", () => {
    directoryState.isPending = true;
    directoryState.directory = makeDirectory([]);
    const root = mountShell();
    expect(
      root.querySelector("[data-testid='timeline-empty-secondary']")
    ).toBeNull();

    directoryState.isPending = false;
    directoryState.isFetching = false;
    directoryState.directory = makeDirectory([member({ role: "owner" })]);
    mountShell();

    const add = root.querySelector(
      "[data-testid='timeline-empty-secondary']"
    );
    expect(add).not.toBeNull();
    expect(add?.textContent).toContain(EMPTY_ADD_MEMBER_ACTION_LABEL);
  });
});

describe("빈 채널의 「에이전트 연결」 (#3697)", () => {
  const connect = (root: HTMLElement) =>
    root.querySelector("[data-testid='timeline-empty-connect-agent']");

  it("에이전트가 한 명도 없는 워크스페이스의 소유자에게만 선다", () => {
    directoryState.isPending = false;
    directoryState.isFetching = false;
    directoryState.directory = makeDirectory([member({ role: "owner" })]);
    const root = mountShell();
    expect(connect(root)?.textContent).toContain("에이전트 연결");
  });

  it("로스터가 정착하기 전에는 세우지 않는다", () => {
    directoryState.isPending = true;
    directoryState.directory = makeDirectory([member({ role: "owner" })]);
    expect(connect(mountShell())).toBeNull();
  });

  it("관리자가 아니면 세우지 않는다", () => {
    directoryState.isPending = false;
    directoryState.isFetching = false;
    directoryState.directory = makeDirectory([member({ role: "member" })]);
    expect(connect(mountShell())).toBeNull();
  });

  it("활성 에이전트가 있으면 세우지 않는다", () => {
    directoryState.isPending = false;
    directoryState.isFetching = false;
    directoryState.directory = makeDirectory([
      member({ role: "owner" }),
      member({ id: "agent-1", kind: "agent", handle: "kim-intern", displayName: "김인턴" }),
    ]);
    expect(connect(mountShell())).toBeNull();
  });
});

// #4912 (S3 묶음 검증 R3). 머리가 「… · 3명」인 DM의 소개가 「둘만 봅니다」라고 말하던 자리를, 화면 전체(ChatShell이 `dmGroupFacts`로
// 판정해 Timeline에 넘기는 길)로 잰다. 단위 시험은 `dmGroup`을 손으로 건네므로 이 연결이 끊겨도 빨개지지 않는다.
describe("그룹 DM의 소개 문구 (#4912)", () => {
  const OTHER = "00000000-0000-7000-8000-000000000102";
  const AGENT = "00000000-0000-7000-8000-000000000103";
  const SECOND = "00000000-0000-7000-8000-000000000104";
  const THIRD = "00000000-0000-7000-8000-000000000105";
  const roster = [
    member(),
    member({ id: OTHER, displayName: "정하윤", handle: "hayun" }),
    member({ id: AGENT, kind: "agent", displayName: "코메토", handle: "cometo" }),
    member({ id: SECOND, kind: "agent", displayName: "닷츠", handle: "dots" }),
    member({ id: THIRD, displayName: "문태경", handle: "taekyung" }),
  ];
  const dm = (memberIds: string[]): Channel => ({
    id: CHANNEL,
    workspaceId: WS,
    kind: "dm",
    muted: false,
    memberIds,
  });
  const settle = (channel: Channel) => {
    dmState.channel = channel;
    directoryState.isPending = false;
    directoryState.isFetching = false;
    directoryState.directory = makeDirectory(roster);
  };

  it("에이전트가 함께 있으면 그 사람의 이름과 얼굴이고, 둘만 본다고 말하지 않으며, 사람의 수를 말한다 (#8126)", () => {
    settle(dm([ME, OTHER, AGENT]));
    const intro = mountShell().querySelector("[data-testid='timeline-empty']");
    expect(intro?.querySelector("h2")?.textContent).toBe("정하윤");
    expect(intro?.querySelector("[data-testid='row-avatar']")?.textContent).toBe("정");
    expect(intro?.textContent).toContain("이 대화에 있는 2명이 함께 봐요.");
    expect(intro?.textContent).toContain("에이전트는 이 대화에 들어온 뒤에 쓴 글만 봐요.");
    expect(intro?.textContent).not.toContain("둘만 봅니다");
    expect(intro?.textContent).not.toContain("이 둘로 고정");
  });

  it("보는 중에 에이전트가 들어오고 나가면 머리와 입력칸이 그 자리에서 따라간다. 이름은 내내 그 사람이다 (#8126)", () => {
    const read = () => {
      const shell = mountShell(), q = (id: string) => shell.querySelector<HTMLElement>(`[data-testid="${id}"]`), tag = q("dm-agent-tag");
      return {
        opens: q("dm-profile-trigger")?.dataset.testid, spoken: q("dm-profile-trigger")?.getAttribute("aria-label"),
        tag: tag && [...tag.children].slice(1).map((part) => part.textContent), face: shell.querySelectorAll(".channel-head-main [data-testid='dm-avatar-face']").length, faceOpensProfile: q("dm-face-profile") !== null,
        composer: [q("composer-input")?.getAttribute("aria-label"), q("composer-input")?.dataset.recipient], note: q("channel-head-note")?.textContent ?? null,
      };
    };
    const alone = { opens: "dm-profile-trigger", spoken: "정하윤 프로필 열기", tag: null, face: 1, faceOpensProfile: false, composer: ["정하윤", "person"], note: null };
    settle(dm([ME, OTHER]));
    expect(read()).toEqual(alone);
    settle(dm([ME, OTHER, AGENT]));
    expect(read()).toEqual({ ...alone, tag: ["1"] });
    const button = document.querySelector<HTMLButtonElement>('[data-testid="dm-profile-trigger"]')!;
    button.click();
    expect(openProfile).toHaveBeenCalledWith(OTHER, button);
    expect(document.querySelector('[data-testid="dm-agents-panel"]')).toBeNull();
    settle(dm([ME, OTHER, AGENT, SECOND]));
    expect(read()).toEqual({ ...alone, tag: ["2"] });
    settle(dm([ME, OTHER]));
    expect(read()).toEqual(alone);
  });

  it.each(["dm", "public"] as const)("여럿이 쓰는 %s의 이름은 정보를 열고 에이전트 판은 열지 않는다", (kind) => {
    settle({ ...dm([ME, OTHER, THIRD, AGENT]), kind, name: "project" });
    const title = mountShell().querySelector<HTMLButtonElement>('[data-testid="head-info-trigger"]')!;
    // 제목의 낭독은 이름으로 시작한다. 좁은 폭에서 이름이 줄임표로 잘려도 전문이 여기에 남는다.
    expect(title.closest("h1")).not.toBeNull();
    expect(title.getAttribute("aria-label")).toBe(kind === "dm" ? "정하윤, 문태경, 대화 정보 열기" : "project, 채널 정보 열기");
    act(() => title.click());
    const info = document.querySelector('[data-testid="head-info"]');
    expect(info?.getAttribute("aria-label")).toBe(kind === "dm" ? "대화 정보" : "채널 정보");
    expect(info?.textContent).toContain(kind === "dm" ? "@hayun" : "project");
    expect(document.querySelector('[data-testid="dm-agents-panel"]')).toBeNull();
  });

  it("사람이 셋이면 이름과 수가 사람의 것이고, 사람이 나뿐이면 나와 에이전트 수다 (#8126)", () => {
    const head = () => { const shell = mountShell(); return [shell.querySelector(".channel-head-title span")?.textContent, shell.querySelector('[data-testid="channel-head-note"]')?.textContent, shell.querySelector('[data-testid="composer-input"]')?.getAttribute("aria-label"), shell.querySelector('[data-testid="composer-input"]')?.getAttribute("data-recipient")]; };
    settle(dm([ME, OTHER, THIRD, AGENT]));
    // 「N명」은 머리에만 선다. 입력칸은 이름만 부르고, 붙인 이름이 없으면 사람에게 보내는 말이다.
    expect(head()).toEqual(["정하윤, 문태경", "3명", "정하윤, 문태경", "person"]);
    settle(dm([ME, AGENT, SECOND]));
    expect(head()).toEqual(["나", undefined, "나", "person"]);
    const shell = mountShell();
    expect(shell.querySelector(".channel-head-main [data-testid='dm-avatar-face']")).toBeNull();
    expect(shell.querySelector("[data-testid='timeline-empty']")?.textContent).toContain("사람은 나뿐이에요. 에이전트는 이 대화에 들어온 뒤에 쓴 글만 봐요.");
  });

  it("답이 대화에 서는 곳을 목록과 입력칸 위 줄에 같은 값으로 알리고, 모든 글에 답하는 곳은 넓히지 않는다 (#8097)", () => {
    const answers = (...seats: string[]) => {
      settle(dm([ME, ...seats]));
      return mountShell().querySelector<HTMLElement>('[data-testid="composer-input"]')?.dataset.answers;
    };
    expect(answers(AGENT)).toBe("대화에 · 모든 글에");
    expect(answers(OTHER, AGENT)).toBe("대화에 · 부르면");
    expect(answers(OTHER, AGENT, SECOND)).toBe("대화에 · 부르면");
    expect(answers(OTHER, THIRD, AGENT)).toBe("스레드에 · 부르면");
    expect(answers(OTHER)).toBe("스레드에 · 부르면");
    // 한쪽만 알면 부른 글 아래도 입력칸 위도 말하지 않는 일이 생긴다.
    const shell = readFileSync(resolve(__dirname, "ChatShell.tsx"), "utf8");
    expect(shell.match(/<(Timeline|Composer)\b(?:(?!\n {12}\/>|\n {10}\/>)[\s\S])*?answersInTalk=\{answersInTalk\}/g)).toHaveLength(2);
    expect(readFileSync(resolve(__dirname, "Composer.tsx"), "utf8")).toContain("alone={answersInTalk && !agentCompanion}");
  });

  it("두 사람 DM은 지금까지의 문장 그대로다", () => {
    settle(dm([ME, OTHER]));
    const intro = mountShell().querySelector("[data-testid='timeline-empty']");
    expect(intro?.textContent).not.toContain("둘만 보는 대화예요.");
  });
});
