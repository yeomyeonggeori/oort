// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "@momo/core/lib/api";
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

const channelStore = vi.hoisted(() => ({ items: [] as Channel[] }));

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
      groups: { channels: channelStore.items, dms: [] },
      refetch: () => undefined,
    }),
    useDirectory: () => ({
      directory: actual.makeDirectory([]),
      isPending: false,
      refetch: () => undefined,
    }),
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
