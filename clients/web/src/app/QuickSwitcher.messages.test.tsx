// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Channel,
  MessageSearchHit,
  MessageSearchPage,
  RosterMember,
} from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { quickSwitcherPart } from "@/app/quickSwitcherPart";
import { QuickSwitcher } from "./QuickSwitcher";

/** `useMessageSearch`의 디바운스와 같은 값. */
const CONVERSATION_FIND_DEBOUNCE_MS = 250;

const searchMessagesMock = vi.fn();

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    searchMessages: (...args: unknown[]) => searchMessagesMock(...args),
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const CH_GENERAL = "00000000-0000-7000-8000-000000000201";
const CH_DEPLOY = "00000000-0000-7000-8000-000000000202";

const channels: Channel[] = [
  {
    id: CH_GENERAL,
    workspaceId: WS,
    kind: "public",
    name: "general",
    muted: false,
  },
  {
    id: CH_DEPLOY,
    workspaceId: WS,
    kind: "public",
    name: "배포-안내",
    muted: false,
  },
];

const members: RosterMember[] = [
  {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role: "owner",
    displayName: "Sam",
    handle: "sam",
    channelCount: 1,
    channelIds: [CH_GENERAL],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
  {
    id: PEER,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role: "member",
    displayName: "Alex",
    handle: "alex",
    channelCount: 1,
    channelIds: [CH_GENERAL],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
];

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

vi.mock("@/features/directory/useNewDm", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/directory/useNewDm")>();
  return { ...actual, useOpenNewDm: () => () => undefined };
});

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({
      isPending: false,
      isSuccess: true,
      isError: false,
      data: channels,
      groups: { channels, dms: [] },
    }),
    useDirectory: () => ({
      isPending: false,
      directory: actual.makeDirectory(members),
    }),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let currentPath = "";

function LocationProbe() {
  const loc = useLocation();
  currentPath = loc.pathname + loc.search;
  return null;
}

function sessionValue(): SessionContextValue {
  return {
    workspaceId: WS,
    session: {
      accessToken: "test-token",
      member: {
        id: ME,
        workspaceId: WS,
        kind: "human",
        status: "active",
        role: "owner",
        displayName: "Sam",
        handle: "sam",
        createdAtMs: 0,
        updatedAtMs: 0,
      },
      workspace: { id: WS, name: "테스트", slug: "test" },
    },
    realtime: null,
    connStatus: "connected",
    signOut: vi.fn(),
  } as unknown as SessionContextValue;
}

function makeHit(
  id: string,
  seq: number,
  snippet: string,
  channelId = CH_GENERAL
): MessageSearchHit {
  return {
    channelId,
    messageId: id,
    seq,
    authorMemberId: PEER,
    createdAtMs: Date.now() - 60_000,
    snippet,
    matchOffset: snippet.indexOf("배포") >= 0 ? snippet.indexOf("배포") : 0,
  };
}

beforeAll(async () => {
  await quickSwitcherPart.preload();
  ko = await koreanLocale();
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = () => undefined;
  }
});

beforeEach(() => {
  vi.useFakeTimers();
  searchMessagesMock.mockReset();
  currentPath = "";
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  vi.useRealTimers();
});

function mountPalette(
  onOpenChange: (open: boolean) => void = vi.fn(),
  locale: AppLocale | null = ko
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const content = createElement(
    SessionProvider,
    { value: sessionValue() },
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        MemoryRouter,
        { initialEntries: [`/c/${CH_GENERAL}`] },
        createElement(
          Routes,
          null,
          createElement(Route, {
            path: "*",
            element: createElement(
              "div",
              null,
              createElement(QuickSwitcher, {
                open: true,
                onOpenChange,
                actionsResponse: null,
              }),
              createElement(LocationProbe)
            ),
          })
        )
      )
    )
  );
  act(() => {
    root!.render(
      locale === null
        ? content
        : createElement(LocaleProvider, { locale, children: content })
    );
  });
}

function typeQuery(value: string) {
  const input = document.querySelector<HTMLInputElement>(
    '[data-testid="quick-switcher-input"]'
  )!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function flush() {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(0);
    });
  }
}

describe("⌘K 「메시지」 묶음 (장면 ②, #6676)", () => {
  it("2자 미만과 디바운스 대기 중에는 요청하지 않고, 멈춘 뒤 이름 결과 아래에 결과 몇 줄과 「전체 결과 보기」를 세운다", async () => {
    const hit1 = makeHit("00000000-0000-7000-8000-000000000051", 51, "오늘 배포 일정 확인해 주세요");
    // 명부에 없는 작성자(나간 멤버 등)도 안전하게 폴백 라벨로 그린다.
    const hit2: MessageSearchHit = {
      ...makeHit("00000000-0000-7000-8000-000000000050", 50, "어제 배포는 끝났어요"),
      authorMemberId: "00000000-0000-7000-8000-000000000999",
    };
    searchMessagesMock.mockResolvedValue({ hits: [hit1, hit2] } satisfies MessageSearchPage);

    const onOpenChange = vi.fn();
    mountPalette(onOpenChange);

    // 1글자: 250ms가 지나도 요청 0건, 묶음 미노출.
    typeQuery("배");
    act(() => void vi.advanceTimersByTime(CONVERSATION_FIND_DEBOUNCE_MS + 100));
    await flush();
    expect(searchMessagesMock).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="switcher-messages"]')).toBeNull();

    // 2글자: 디바운스 직전까지 요청 0건.
    typeQuery("배포");
    act(() => void vi.advanceTimersByTime(CONVERSATION_FIND_DEBOUNCE_MS - 1));
    expect(searchMessagesMock).not.toHaveBeenCalled();

    // 디바운스 만료: 1회 요청.
    act(() => void vi.advanceTimersByTime(1));
    await flush();
    expect(searchMessagesMock).toHaveBeenCalledTimes(1);
    expect(searchMessagesMock.mock.calls[0]?.[0]).toBe(WS);
    expect(searchMessagesMock.mock.calls[0]?.[1]).toBe("배포");

    // 이름 결과(「배포-안내」 채널)가 반드시 서 있고, 「메시지」 묶음은 그 아래에 선다.
    const list = document.querySelector('[cmdk-list]')!;
    const msgGroup = document.querySelector('[data-testid="switcher-messages"]')!;
    const channelItems = Array.from(
      document.querySelectorAll('[cmdk-item]')
    ).filter((el) => el.textContent?.includes("배포-안내"));
    expect(channelItems).toHaveLength(1);
    expect(msgGroup).not.toBeNull();
    expect(msgGroup.getAttribute("hidden")).toBeNull();
    expect(msgGroup.textContent).toContain("메시지");
    expect(
      channelItems[0]!.compareDocumentPosition(msgGroup) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(list.contains(msgGroup)).toBe(true);

    // 결과 2줄(최신순 유지) → 「전체 결과 보기」(반드시 결과 줄 아래) 순서를 보장한다.
    const rows = document.querySelectorAll('[data-testid="switcher-message-hit"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.getAttribute("data-message-id")).toBe(hit1.messageId);
    expect(rows[1]?.getAttribute("data-message-id")).toBe(hit2.messageId);
    expect(
      document.querySelectorAll('[data-testid="switcher-message-match"]').length
    ).toBeGreaterThanOrEqual(2);
    const viewAll = document.querySelector<HTMLElement>(
      '[data-testid="switcher-messages-all"]'
    )!;
    expect(viewAll.textContent).toContain("전체 결과 보기");
    expect(
      rows[1]!.compareDocumentPosition(viewAll) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // 결과 줄 선택 -> 원문 주소(`/c/:ch?msg=&seq=`)로 이동한다.
    act(() => (rows[0] as HTMLElement).click());
    expect(currentPath).toBe(
      `/c/${CH_GENERAL}?msg=${hit1.messageId}&seq=${hit1.seq}`
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("「전체 결과 보기」를 누르면 검색어를 들고 /search 로 이동한다", async () => {
    searchMessagesMock.mockResolvedValue({
      hits: [makeHit("00000000-0000-7000-8000-000000000051", 51, "배포 점검")],
    });
    mountPalette();
    typeQuery("배포");
    act(() => void vi.advanceTimersByTime(CONVERSATION_FIND_DEBOUNCE_MS));
    await flush();

    const viewAll = document.querySelector<HTMLElement>(
      '[data-testid="switcher-messages-all"]'
    )!;
    act(() => viewAll.click());
    expect(currentPath).toBe(`/search?q=${encodeURIComponent("배포")}`);
  });

  it("불러오는 중 · 빈 결과 · 오류(+다시 시도) 세 상태가 서고 영어 화면에서는 한글이 0자다", async () => {
    // 1) 불러오는 중 -> 빈 결과 (영어 화면)
    let resolvePending!: (page: MessageSearchPage) => void;
    searchMessagesMock.mockImplementationOnce(
      () =>
        new Promise<MessageSearchPage>((resolve) => {
          resolvePending = resolve;
        })
    );

    mountPalette(vi.fn(), null);
    typeQuery("release");
    act(() => void vi.advanceTimersByTime(CONVERSATION_FIND_DEBOUNCE_MS));
    await flush();

    const loadingGroup = document.querySelector(
      '[data-testid="switcher-messages"]'
    )!;
    expect(
      document.querySelector('[data-testid="switcher-messages-loading"]')
    ).not.toBeNull();
    expect(loadingGroup.textContent ?? "").not.toMatch(/[가-힣]/);

    // 빈 결과로 전환 (읽을 수 없는 대화의 글은 서버가 돌려주지 않아 0건).
    await act(async () => {
      resolvePending({ hits: [] });
      await Promise.resolve();
    });
    await flush();

    expect(
      document.querySelector('[data-testid="switcher-messages-empty"]')
    ).not.toBeNull();
    expect(loadingGroup.textContent ?? "").not.toMatch(/[가-힣]/);

    // 2) 오류 -> 다시 시도
    act(() => root?.unmount());
    host?.remove();
    searchMessagesMock.mockReset();

    searchMessagesMock
      .mockRejectedValueOnce(new Error("search unavailable"))
      .mockResolvedValueOnce({
        hits: [
          makeHit("00000000-0000-7000-8000-000000000061", 61, "release ready"),
        ],
      });

    mountPalette(vi.fn(), null);
    typeQuery("release");
    act(() => void vi.advanceTimersByTime(CONVERSATION_FIND_DEBOUNCE_MS));
    await flush();

    const errorGroup = document.querySelector(
      '[data-testid="switcher-messages"]'
    )!;
    expect(
      document.querySelector('[data-testid="switcher-messages-error"]')
    ).not.toBeNull();
    expect(errorGroup.textContent ?? "").not.toMatch(/[가-힣]/);

    const retryBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="switcher-messages-retry"]'
    )!;
    act(() => retryBtn.click());
    await flush();

    expect(searchMessagesMock).toHaveBeenCalledTimes(2);
    expect(
      document.querySelectorAll('[data-testid="switcher-message-hit"]')
    ).toHaveLength(1);
    expect(
      document.querySelector('[data-testid="switcher-messages"]')
        ?.textContent ?? ""
    ).not.toMatch(/[가-힣]/);
  });
});