// @vitest-environment jsdom

import { act } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { QuickSwitcher } from "./QuickSwitcher";

// ⌘K 칸의 속을 따로 받는 동안 (#8125): 친 글자 · 캐럿 · 조합 중인 한글을 잃지 않고, 그 사이의 ↵가 아무것도 하지 않는다.

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";

const gate = vi.hoisted(() => ({ arrive: null as null | (() => void), refuse: null as null | (() => void) }));
vi.mock("./quickSwitcherPart", async () => {
  const { createLazyPart } = await import("@/lib/lazyPart");
  const real = await import("./QuickSwitcherPalette");
  const make = () =>
    createLazyPart(
      () =>
        new Promise<typeof real.QuickSwitcherPalette>((resolve, reject) => {
          gate.arrive = () => resolve(real.QuickSwitcherPalette);
          gate.refuse = () => reject(new Error("no chunk"));
        }),
      async () => false
    );
  let part = make();
  return {
    quickSwitcherPart: {
      getState: () => part.getState(), subscribe: (listener: () => void) => part.subscribe(listener),
      need: () => part.need(), preload: () => part.preload(), retry: () => part.retry(),
    },
    renew: () => { part = make(); },
  };
});

const agent = (id: string, extra: Partial<RosterMember>) =>
  ({
    id, workspaceId: WS, kind: "agent", status: "active", displayName: id, handle: id, classification: "team",
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
  }) as RosterMember;
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  const directory = () =>
    actual.makeDirectory([
      agent("cometto", { displayName: "코메토", defaultIdentity: true, asleep: false, paused: false }),
      agent("hermes", { displayName: "Hermes" }),
    ]);
  return {
    ...actual,
    useChannels: () => ({ isPending: false, isSuccess: true, isError: false, data: [], groups: { channels: [], dms: [] }, refetch: () => undefined }),
    useDirectory: () => ({ directory: directory(), isPending: false, refetch: () => undefined }),
  };
});
vi.mock("@/features/channels/useCreateChannel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/channels/useCreateChannel")>()),
  useOpenCreateChannel: () => () => undefined,
}));
vi.mock("@/features/routing/useAgentProfile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/routing/useAgentProfile")>()),
  useOpenAgentProfile: () => () => undefined,
}));
vi.mock("@/features/directory/useNewDm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/directory/useNewDm")>()),
  useOpenNewDm: () => () => undefined,
}));
vi.mock("@/features/drafts/useDraftsPanel", () => ({ useDraftsPanel: () => ({ showNav: false }) }));

const session: SessionContextValue = {
  session: {
    accessToken: "access", refreshToken: "refresh",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

let ko: AppLocale;
const onOpenChange = vi.fn();
function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <SessionProvider value={session}>
          <MemoryRouter><QuickSwitcher open onOpenChange={onOpenChange} actionsResponse={null} /></MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
}
type View = ReturnType<typeof open>;
const input = (view: View) => view.getByTestId("quick-switcher-input") as HTMLInputElement;
const arrive = () => act(async () => { gate.arrive?.(); });

beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
beforeEach(async () => {
  const { renew } = (await import("./quickSwitcherPart")) as unknown as { renew: () => void };
  renew();
  onOpenChange.mockReset();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline in tests")));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("⌘K 칸의 속을 받는 동안", () => {
  it("입력칸이 먼저 서고, 속이 오면 친 글자와 캐럿을 이어받는다. 그 사이의 ↵는 아무 일도 하지 않는다", async () => {
    const view = open();
    expect(document.activeElement).toBe(input(view));
    fireEvent.change(input(view), { target: { value: "디자인 채널" } });
    input(view).setSelectionRange(3, 3);
    fireEvent.select(input(view));
    expect(fireEvent.keyDown(input(view), { key: "Enter" })).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalled();
    await arrive();
    await waitFor(() => expect(view.queryByTestId("quick-switcher-waiting")).toBeNull());
    expect(input(view).value).toBe("디자인 채널");
    expect(document.activeElement).toBe(input(view));
    expect(input(view).selectionStart).toBe(3);
    expect(view.getByTestId("switcher-ask")).toBeTruthy();
  });

  it("한글을 조합하는 중에 속이 와도 조합이 끝날 때까지 입력칸을 바꾸지 않는다", async () => {
    const view = open();
    const first = input(view);
    fireEvent.compositionStart(first);
    fireEvent.change(first, { target: { value: "디잔" } });
    await arrive();
    expect(input(view)).toBe(first);
    fireEvent.change(first, { target: { value: "디자인" } });
    fireEvent.compositionEnd(first);
    expect(input(view)).toBe(first); // 확정한 Enter가 뒤따라올 수 있는 짧은 동안
    await waitFor(() => expect(input(view)).not.toBe(first));
    expect(input(view).value).toBe("디자인");
  });

  it("이미 받아 두었으면 바로 서고, 시킬 상대가 둘이어도 캐럿은 입력칸이다", async () => {
    const { quickSwitcherPart } = await import("./quickSwitcherPart");
    const ready = quickSwitcherPart.preload();
    gate.arrive?.();
    await ready;
    const view = open();
    expect(view.queryByTestId("quick-switcher-waiting")).toBeNull();
    expect(view.getByTestId("quick-ask-agent").tagName).toBe("BUTTON");
    expect(document.activeElement).toBe(input(view));
  });

  it("받지 못하면 다시 시도할 수 있고 친 글자는 남는다", async () => {
    const view = open();
    fireEvent.change(input(view), { target: { value: "디자인" } });
    await act(async () => { gate.refuse?.(); });
    const failed = await view.findByTestId("quick-switcher-load-failed");
    expect(input(view).value).toBe("디자인");
    fireEvent.click(failed.querySelector("button")!);
    await arrive();
    await waitFor(() => expect(view.queryByTestId("quick-switcher-waiting")).toBeNull());
    expect(input(view).value).toBe("디자인");
  });
});
