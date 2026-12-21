// @vitest-environment jsdom
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listChannels, type Channel } from "@momo/core/lib/api";
import type {
  EventSubscription,
  SelectableChannel,
} from "@momo/core/features/settings/eventSubscriptions";
import { useSubscriptionChannels } from "@/features/settings/useSubscriptionChannels";
import { toOutgoingSubscriptionsRead } from "./useAiHubOverview";

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, listChannels: vi.fn() };
});

afterEach(() => {
  vi.clearAllMocks();
});

const WS = "019f94e3-0000-7000-8000-000000000001";
const ME = "019f94e3-aaaa-7000-8000-000000000001";
const OTHER = "019f94e3-bbbb-7000-8000-000000000002";

function sub(overrides: Partial<EventSubscription> = {}): EventSubscription {
  return {
    id: "sub-1",
    workspaceId: WS,
    format: "oort",
    url: "https://hooks.example.com/oort",
    eventKinds: ["mention"],
    scope: "workspace",
    enabled: true,
    deliveryFailureCount: 0,
    createdAtMs: 1_770_000_000_000,
    updatedAtMs: 1_770_000_000_000,
    ...overrides,
  };
}

describe("toOutgoingSubscriptionsRead (#7470 High 2)", () => {
  const subs: EventSubscription[] = [
    sub({ id: "ws-enabled", scope: "workspace", enabled: true }),
    sub({ id: "ws-disabled", scope: "workspace", enabled: false }),
    // Channel-scoped with omitted channelKind (could be private)
    sub({ id: "ch-priv-empty-roster", scope: "channels", channelIds: ["c-priv-empty"], enabled: true }),
    sub({ id: "ch-priv-out", scope: "channels", channelIds: ["c-priv-out"], enabled: true }),
  ];

  const channels: SelectableChannel[] = [
    { id: "c-priv-empty", workspaceId: WS, kind: "private", name: "sec-ops", memberIds: [] },
    { id: "c-priv-out", workspaceId: WS, kind: "private", name: "hidden", memberIds: [OTHER] },
  ];

  it("holds loading while channel list is pending or refetching and fails closed on channel load error", () => {
    const okEvents = { isPending: false, isError: false, error: null, data: subs };

    expect(
      toOutgoingSubscriptionsRead(
        okEvents,
        { isPending: true, isFetching: true, isError: false, error: null, data: undefined },
        ME
      )
    ).toEqual({ state: "loading" });

    // High 2: during a channel refetch (isPending=false, stale data still present, isFetching=true),
    // never count stale private channel subscriptions.
    expect(
      toOutgoingSubscriptionsRead(
        okEvents,
        { isPending: false, isFetching: true, isError: false, error: null, data: channels },
        ME
      )
    ).toEqual({ state: "loading" });

    expect(
      toOutgoingSubscriptionsRead(
        okEvents,
        { isPending: false, isFetching: false, isError: true, error: new Error("boom"), data: channels },
        ME
      )
    ).toEqual({ state: "error" });
  });

  it("does not count cached private rows during a paused channel check", () => {
    const paused = { isPending: false, isFetching: false, isPaused: true, isError: false, error: null, data: channels };
    expect(toOutgoingSubscriptionsRead(
      { isPending: false, isError: false, error: null, data: subs }, paused, ME
    )).toEqual({ state: "loading" });
  });

  it("counts only enabled subscriptions whose channels are confirmed accessible (including memberIds: []) and reflects retained vs left membership", () => {
    const okEvents = { isPending: false, isError: false, error: null, data: subs };
    const okChannels = {
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      data: channels,
    };

    // ws-enabled (1) + ch-priv-empty-roster (1) = 2; ws-disabled and ch-priv-out excluded.
    expect(toOutgoingSubscriptionsRead(okEvents, okChannels, ME)).toEqual({
      state: "ok",
      value: 2,
    });

    // After refetch reflects leaving c-priv-empty -> only ws-enabled (1) remains.
    const leftChannels = {
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      data: channels.filter((c) => c.id !== "c-priv-empty"),
    };
    expect(toOutgoingSubscriptionsRead(okEvents, leftChannels, ME)).toEqual({
      state: "ok",
      value: 1,
    });
  });

  it("counts workspace-only subscriptions immediately without waiting on channels", () => {
    const wsOnly = {
      isPending: false,
      isError: false,
      error: null,
      data: [sub({ id: "ws-1", scope: "workspace", enabled: true })],
    };
    expect(
      toOutgoingSubscriptionsRead(
        wsOnly,
        { isPending: true, isError: false, error: null, data: undefined },
        ME
      )
    ).toEqual({ state: "ok", value: 1 });
  });

  it("defers /channels reads when disabled and forces a fresh check even over fresh cache when enabled flips on", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    const staleChannel: Channel = {
      id: "c-priv-empty",
      workspaceId: WS,
      kind: "private",
      name: "sec-ops",
      memberIds: [],
      muted: false,
    };
    client.setQueryData(["channels", WS], [staleChannel]);

    let latestPaused: boolean | undefined;
    let resolveFresh!: (rows: Channel[]) => void;
    vi.mocked(listChannels).mockImplementationOnce(
      () => new Promise<Channel[]>((resolve) => { resolveFresh = resolve; })
    );

    function Probe({ enabled }: { enabled: boolean }) {
      const state = useSubscriptionChannels(WS, false, enabled);
      latestPaused = state.isPaused;
      return null;
    }

    const view = render(
      createElement(QueryClientProvider, { client }, createElement(Probe, { enabled: false }))
    );
    expect(listChannels).toHaveBeenCalledTimes(0);

    view.rerender(
      createElement(QueryClientProvider, { client }, createElement(Probe, { enabled: true }))
    );
    expect(latestPaused).toBe(true);
    await waitFor(() => expect(listChannels).toHaveBeenCalledTimes(1));
    expect(latestPaused).toBe(true);

    await act(async () => { resolveFresh([]); });
    await waitFor(() => expect(latestPaused).toBe(false));
    expect(listChannels).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});
