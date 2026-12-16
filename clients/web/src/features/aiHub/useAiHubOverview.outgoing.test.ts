import { describe, expect, it } from "vitest";
import type {
  EventSubscription,
  SelectableChannel,
} from "@momo/core/features/settings/eventSubscriptions";
import { toOutgoingSubscriptionsRead } from "./useAiHubOverview";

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

  it("holds loading while channel list is pending and fails closed on channel load error", () => {
    const okEvents = { isPending: false, isError: false, error: null, data: subs };

    expect(
      toOutgoingSubscriptionsRead(
        okEvents,
        { isPending: true, isError: false, error: null, data: undefined },
        ME
      )
    ).toEqual({ state: "loading" });

    expect(
      toOutgoingSubscriptionsRead(
        okEvents,
        { isPending: false, isError: true, error: new Error("boom"), data: undefined },
        ME
      )
    ).toEqual({ state: "error" });
  });

  it("counts only enabled subscriptions whose channels are confirmed accessible (including memberIds: [])", () => {
    const okEvents = { isPending: false, isError: false, error: null, data: subs };
    const okChannels = { isPending: false, isError: false, error: null, data: channels };

    // ws-enabled (1) + ch-priv-empty-roster (1) = 2; ws-disabled and ch-priv-out excluded.
    expect(toOutgoingSubscriptionsRead(okEvents, okChannels, ME)).toEqual({
      state: "ok",
      value: 2,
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
});
