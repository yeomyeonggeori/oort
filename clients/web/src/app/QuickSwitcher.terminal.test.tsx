// @vitest-environment jsdom

import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { quickSwitcherPart } from "@/app/quickSwitcherPart";
import { dockSnapshot, resetDockStateForTest } from "@/features/workbench/local/dockState";
import { QuickSwitcher } from "./QuickSwitcher";

// 「찾거나 시키기」의 터미널 두 줄(#8091): 이 기기에서 셸을 띄울 수 있는 데스크탑에서만 서고, 누르면 대화 옆 터미널이 열린다.

const world = { desktop: true, at: "/c/1" };
let path = "";
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  isDesktop: () => world.desktop,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const CH = "00000000-0000-7000-8000-000000000201";

const channels: Channel[] = [
  { id: CH, workspaceId: WS, kind: "public", name: "abc-엔진", muted: false },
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

function Host() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  path = location.pathname + location.search;
  return createElement(
    "div",
    null,
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "open-palette",
        onClick: () => setOpen(true),
      },
      "팔레트 열기"
    ),
    createElement(QuickSwitcher, { open, onOpenChange: setOpen })
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const tree: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(
      SessionProvider,
      { value: sessionValue() },
      createElement(MemoryRouter, { initialEntries: [world.at] }, createElement(Host))
    )
  );
  await act(async () => {
    mountedRoot?.render(tree);
    await Promise.resolve();
  });
  await settle();
  return host;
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
  Object.assign(world, { desktop: true, at: "/c/1" });
  resetDockStateForTest();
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

const command = (id: string) => document.querySelector<HTMLElement>(`[cmdk-item][data-command-id="${id}"]`);

async function openPalette(): Promise<HTMLElement> {
  const host = await mount();
  const opener = host.querySelector<HTMLElement>("[data-testid='open-palette']")!;
  opener.focus();
  await act(async () => opener.click());
  await settle();
  await vi.waitFor(() => expect(command("nav.inbox")).not.toBeNull());
  return opener;
}

describe("「찾거나 시키기」의 터미널", () => {
  it("「터미널 열기」를 고르면 팔레트가 닫히고 터미널이 열린다. 키캡은 ⌃`다", async () => {
    await openPalette();
    const row = command("terminal.open")!;
    expect(row.textContent).toContain("Open terminal");
    expect([...row.querySelectorAll("kbd")].map((k) => k.textContent).join("")).toBe("⌃`");
    await act(async () => row.click());
    await vi.waitFor(() => expect(dockSnapshot().open).toBe(true));
    expect(document.querySelector("[data-testid='quick-switcher']")).toBeNull();
  });

  it("「터미널 설정」은 터미널 색과 키가 있는 자리로 간다", async () => {
    await openPalette();
    await act(async () => command("nav.settings.terminal")!.click());
    await settle();
    expect(path).toBe("/settings?section=terminal");
    expect(dockSnapshot().open).toBe(false);
  });

  it("브라우저와, 모든 세션이 이미 보이는 「작업」의 터미널 화면에서는 서지 않는다", async () => {
    world.desktop = false;
    await openPalette();
    expect([command("terminal.open"), command("nav.settings.terminal")]).toEqual([null, null]);
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    Object.assign(world, { desktop: true, at: "/work?view=terminals" });
    await openPalette();
    expect(command("terminal.open")).toBeNull();
  });
});

// #3662: 새 DM 모달의 문은 셸(NewDmProvider)이 내리는 동사다. 이 시험은 셸 없이 그리므로
// 문만 막아 둔다(모달 자체는 NewDmDialog.test가 잰다).
vi.mock("@/features/directory/useNewDm", () => ({
  useOpenNewDm: () => () => undefined,
  useNewDmOpen: () => false,
}));
