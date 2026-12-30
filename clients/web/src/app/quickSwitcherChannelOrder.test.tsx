// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import type { LocalePreference, LocalePreferencePort } from "@momo/core/i18n";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { quickSwitcherPart } from "@/app/quickSwitcherPart";
import { QuickSwitcher } from "./QuickSwitcher";

// =============================================================================
// ⌘K(QuickSwitcher)의 채널 정렬·한글 조합 배선 잠금 (#5911 · ADR-0225 D12).
//
// `paletteFilter.test.ts` 는 필터 순수 함수만 잰다. 여기서는 실제 `<QuickSwitcher>`
// 안에서 `useChannelNameLocale` → `compareChannelNames` → `channelRows` 배선과
// `Command filter={paletteFilter}` 배선이 DOM 순서 그대로 서는지 잰다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";

const channelStore = vi.hoisted(() => ({ items: [] as Channel[], dms: [] as Channel[], members: [] as RosterMember[], hidden: [] as string[] }));

vi.mock("@/features/channels/useCreateChannel", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/channels/useCreateChannel")>();
  return { ...actual, useOpenCreateChannel: () => () => undefined };
});

vi.mock("@/features/routing/useAgentProfile", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/routing/useAgentProfile")>();
  return { ...actual, useOpenAgentProfile: () => () => undefined };
});

vi.mock("@/features/directory/useNewDm", () => ({
  useOpenNewDm: () => () => undefined,
  useNewDmOpen: () => false,
}));

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({
      isPending: false,
      isSuccess: true,
      isError: false,
      data: channelStore.items,
      groups: { channels: channelStore.items, dms: channelStore.dms },
      refetch: () => undefined,
    }),
    useDirectory: () => ({
      directory: actual.makeDirectory(channelStore.members),
      isPending: false,
      refetch: () => undefined,
    }),
    // 왼쪽 메뉴는 이 값으로 숨긴 대화를 뺀다. ⌘K는 빼지 않는다.
    useReadStates: () => ({ byChannel: new Map(channelStore.hidden.map((id) => [id, { channelId: id, latestSeq: 5, closedAtSeq: 5, unreadCount: 0, mentionCount: 0 }])) }),
  };
});

vi.mock("@/features/drafts/useDraftsPanel", () => ({
  useDraftsPanel: () => ({ showNav: false }),
}));

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

function channel(id: string, name: string): Channel {
  return { id, workspaceId: WS, kind: "public", name, muted: false };
}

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

async function makeSwitchableLocale(initial: LocalePreference): Promise<AppLocale> {
  let stored: LocalePreference = initial;
  const port: LocalePreferencePort = {
    readPreference: () => stored,
    writePreference: (next) => {
      stored = next;
    },
    readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
  };
  return createAppLocale(port, {
    loadCatalog: async () => koCatalog,
    applyLang: () => undefined,
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mountPalette(locale?: AppLocale): Promise<void> {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const inner: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(
      SessionProvider,
      { value: sessionValue() },
      createElement(
        MemoryRouter,
        null,
        createElement(QuickSwitcher, { open: true, onOpenChange: () => undefined })
      )
    )
  );
  const tree = locale ? createElement(LocaleProvider, { locale, children: inner }) : inner;
  await act(async () => {
    mountedRoot?.render(tree);
    await Promise.resolve();
  });
  await settle();
}

const INPUT_SETTER = Object.getOwnPropertyDescriptor(
  HTMLInputElement.prototype,
  "value"
)?.set;

async function typeQuery(text: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>("[data-testid='quick-switcher-input']");
  if (!input) throw new Error("quick-switcher-input 이 없다");
  await act(async () => {
    INPUT_SETTER?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

function visibleChannelRows(): string[] {
  const groups = Array.from(document.querySelectorAll<HTMLElement>("[cmdk-group]"));
  const channelGroup = groups.find(
    (group) => ["채널", "Channels"].includes(group.querySelector("[cmdk-group-heading]")?.textContent?.trim() ?? "")
  );
  if (!channelGroup || channelGroup.hidden) return [];
  return Array.from(channelGroup.querySelectorAll<HTMLElement>("[cmdk-item]"))
    .filter((item) => !item.hidden && item.getAttribute("data-testid") !== "switcher-browse-channels")
    .map((item) => (item.textContent ?? "").trim());
}

beforeAll(async () => {
  await quickSwitcherPart.preload();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    };
  }
});

beforeEach(() => {
  channelStore.items = [];
  channelStore.dms = [];
  channelStore.members = [];
  channelStore.hidden = [];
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
});

describe("QuickSwitcher 채널 정렬·한글 조합 배선 (#5911 · ADR-0225 D12)", () => {
  it("LocaleProvider 안에서 채널 묶음을 숫자 값 차례(sprint-1 → sprint-2 → sprint-10)로 그린다", async () => {
    channelStore.items = [
      channel("c10", "sprint-10"),
      channel("c2", "sprint-2"),
      channel("c1", "sprint-1"),
    ];
    const locale = await makeSwitchableLocale("ko-KR");
    await mountPalette(locale);

    expect(visibleChannelRows()).toEqual(["sprint-1", "sprint-2", "sprint-10"]);
  });

  it("화면 언어가 ko-KR 에서 en-US 로 바뀌면 채널 차례가 한글 앞 → 라틴 앞으로 다시 선다", async () => {
    channelStore.items = [channel("c-en", "abc"), channel("c-ko", "가나")];
    const locale = await makeSwitchableLocale("ko-KR");
    await mountPalette(locale);

    expect(visibleChannelRows()).toEqual(["가나", "abc"]);

    await act(async () => {
      await locale.setPreference("en-US");
    });
    await settle();

    expect(visibleChannelRows()).toEqual(["abc", "가나"]);
  });

  it("LocaleProvider 바깥(격리 화면)에서는 채널 배열의 원래 차례를 바꾸지 않는다", async () => {
    channelStore.items = [
      channel("c10", "sprint-10"),
      channel("c2", "sprint-2"),
      channel("c1", "sprint-1"),
    ];
    await mountPalette();

    expect(visibleChannelRows()).toEqual(["sprint-10", "sprint-2", "sprint-1"]);
  });

  it("팔레트 입력이 한글 조합 중(`디장`)에도 「디자인」을 남기고 「디저트」는 빠진다", async () => {
    channelStore.items = [
      channel("c3", "디자인"),
      channel("c4", "디저트"),
    ];
    const locale = await makeSwitchableLocale("ko-KR");
    await mountPalette(locale);

    await typeQuery("디장");
    expect(visibleChannelRows()).toEqual(["디자인"]);
  });

  it("에이전트가 함께 있는 대화는 사람의 이름이고, 같은 사람과의 대화가 둘이면 에이전트 이름이 옅게 붙고, 에이전트의 이름으로도 찾아진다 (#8126)", async () => {
    const one = (id: string, displayName: string, kind: "human" | "agent") => ({ id, workspaceId: WS, kind, status: "active", displayName, handle: id, channelIds: [], channelCount: 0, capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as RosterMember;
    channelStore.members = [one(MEMBER_ID, "한지후", "human"), one("yun", "윤서", "human"), one("com", "코메토", "agent"), one("dot", "닷츠", "agent")];
    const room = (id: string, ...ids: string[]) => ({ id, workspaceId: WS, kind: "dm", muted: false, memberIds: [MEMBER_ID, ...ids] }) as Channel;
    channelStore.dms = [room("plain", "yun"), room("duo", "yun", "com", "dot")];
    await mountPalette(await makeSwitchableLocale("ko-KR"));
    const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="switcher-dm"]')].filter((row) => !row.hidden).map((row) => row.dataset.channelId);
    expect(rows()).toEqual(["plain", "duo"]);
    const duo = document.querySelector<HTMLElement>('[data-testid="switcher-dm"][data-channel-id="duo"]')!;
    expect(duo.querySelector(".sr-only")?.textContent).toBe("윤서, 코메토, 닷츠 함께");
    expect(duo.querySelector('[data-testid="dm-agent-tag"]')).toBeNull();
    const seen = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="switcher-dm"][data-channel-id="${id}"] span:not(.sr-only)`)].map((part) => part.textContent);
    expect(seen("duo")).toEqual(["윤서", "코메토 외 1"]);
    expect(seen("plain")).toEqual(["윤서"]);
    await typeQuery("닷츠");
    expect(rows()).toEqual(["duo"]);
    await typeQuery("윤서");
    expect(rows()).toEqual(["plain", "duo"]);
  });

  it("목록에서 숨긴 그룹 대화도 그 안의 사람 이름으로 찾아진다 (#8126)", async () => {
    const one = (id: string, displayName: string, kind: "human" | "agent") => ({ id, workspaceId: WS, kind, status: "active", displayName, handle: id, channelIds: [], channelCount: 0, capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as RosterMember;
    channelStore.members = [one(MEMBER_ID, "정하윤", "human"), one("yun", "윤서", "human"), one("han", "한지후", "human"), one("com", "코메토", "agent")];
    const room = (id: string, ...ids: string[]) => ({ id, workspaceId: WS, kind: "dm", muted: false, memberIds: [MEMBER_ID, ...ids] }) as Channel;
    channelStore.dms = [room("plain", "yun"), room("group", "yun", "han", "com")];
    channelStore.hidden = ["group"];
    await mountPalette(await makeSwitchableLocale("ko-KR"));
    await typeQuery("한지후");
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="switcher-dm"]')].filter((row) => !row.hidden);
    expect(rows.map((row) => row.dataset.channelId)).toEqual(["group"]);
    expect(rows[0]!.querySelector(".sr-only")?.textContent).toBe("윤서, 한지후 · 3명, 코메토 함께");
  });

  it("팔레트에 `복` 을 치면 글자 그대로 맞은 「복지」가 느슨한 「보고」보다 위에 선다", async () => {
    channelStore.items = [
      channel("c1", "보고"),
      channel("c2", "복지"),
    ];
    const locale = await makeSwitchableLocale("ko-KR");
    await mountPalette(locale);

    await typeQuery("복");
    expect(visibleChannelRows()).toEqual(["복지", "보고"]);
  });
});
