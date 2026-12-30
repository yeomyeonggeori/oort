// @vitest-environment jsdom

import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dmMembersChangedChannelId } from "@momo/core/features/inbox/serverInbox";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import type { RealtimeHandle } from "@/lib/realtime";

const api = vi.hoisted(() => ({
  listChannels: vi.fn(),
  fetchMainAgent: vi.fn(),
}));
const settings = vi.hoisted(() => ({
  settingsRequest: vi.fn(),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  ...api,
}));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  ...settings,
}));

import { channelLabelParts, makeDirectory, useChannels } from "@/features/workspace/useWorkspace";
import { DmAgentTag, MainAgentProvider } from "@/features/common/DmAgentTag";
import { DmAgentsButton } from "@/features/chat/DmAgentsPanel";
import { HuddleChannelListSync } from "@/features/huddles/HuddleChannelListSync";
import { resetDmLeaveStoreForTest, setOpenTimeline } from "@/features/sidebar/dmLeaveStore";
import { DmMembersLiveSync } from "./DmMembersLiveSync";

// =============================================================================
// #8126 — 개인 채널의 `dm.members.changed` 신호가 오면 대화 목록을 250ms로 합쳐 다시 읽고,
// 새 목록에 맞춰 목록 줄과 대화 머리의 대표 에이전트 얼굴 + 수가 그 자리에서 바뀐다.
// 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 `subscribeDmMembers` 구독 · `invalidateQueries` ·
// `cancelWorkspaceChannelsRefresh` 정리를 빼면 아래 시험이 실패한다.
// =============================================================================

const IDS = vi.hoisted(() => ({
  ws: "00000000-0000-7000-8000-000000000001",
  self: "00000000-0000-7000-8000-000000000101",
  peer: "00000000-0000-7000-8000-000000000102",
  agentA: "00000000-0000-7000-8000-000000000301",
  agentB: "00000000-0000-7000-8000-000000000302",
  dm: "00000000-0000-7000-8000-000000000201",
  otherDm: "00000000-0000-7000-8000-000000000299",
}));

const person = (id: string, displayName: string, over: Partial<RosterMember> = {}): RosterMember =>
  ({
    id,
    workspaceId: IDS.ws,
    kind: "human",
    status: "active",
    displayName,
    handle: id.slice(-3),
    channelCount: 1,
    channelIds: [IDS.dm],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  }) as RosterMember;

const directory = makeDirectory([
  person(IDS.self, "정하윤"),
  person(IDS.peer, "윤서"),
  person(IDS.agentA, "A", { kind: "agent", defaultIdentity: true }),
  person(IDS.agentB, "B", { kind: "agent" }),
]);

const dmRow = (memberIds: string[]): Channel =>
  ({
    id: IDS.dm,
    workspaceId: IDS.ws,
    kind: "dm",
    muted: false,
    dmKey: "admitted:x",
    memberIds,
  }) as Channel;

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
let dmRail: { member: string; onSignal: (channelId: string) => void; onResync: () => void } | null = null;
let huddleRail: { member: string; onSignal: () => void; onResync: () => void } | null = null;
let stops = 0;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

beforeEach(() => {
  vi.useFakeTimers();
  dmRail = null;
  huddleRail = null;
  stops = 0;
  resetDmLeaveStoreForTest();
  api.fetchMainAgent.mockRejectedValue(new Error("404"));
  settings.settingsRequest.mockResolvedValue({ agents: [] });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  resetDmLeaveStoreForTest();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function sessionValue(): SessionContextValue {
  const realtime = {
    subscribeDmMembers: (
      member: string,
      handlers: { onSignal: (channelId: string) => void; onResync: () => void }
    ) => {
      dmRail = { member, ...handlers };
      return () => {
        stops += 1;
        dmRail = null;
      };
    },
    subscribeHuddleSignals: (
      member: string,
      handlers: { onSignal: () => void; onResync: () => void }
    ) => {
      huddleRail = { member, ...handlers };
      return () => {
        stops += 1;
        huddleRail = null;
      };
    },
  } as unknown as RealtimeHandle;
  return {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: IDS.self, workspaceId: IDS.ws, kind: "human", displayName: "정하윤", handle: "hayun" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: IDS.ws,
    realtime,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
}

function mount(client: QueryClient, children: ReactNode = createElement(DmMembersLiveSync)) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          MemoryRouter,
          null,
          createElement(
            QueryClientProvider,
            { client },
            createElement(SessionProvider, { value: sessionValue() }, children)
          )
        ),
      })
    );
  });
}

function emitRawPersonalFrame(data: unknown): void {
  const channelId = dmMembersChangedChannelId(data);
  if (channelId !== null) dmRail?.onSignal(channelId);
}

const keyCalls = (spy: { mock: { calls: unknown[][] } }, key: readonly unknown[]) =>
  spy.mock.calls.filter(
    ([filters]) =>
      JSON.stringify((filters as { queryKey?: unknown } | undefined)?.queryKey) === JSON.stringify(key)
  ).length;

function ListAndHeaderPreview() {
  const channels = useChannels(IDS.ws);
  const channel = channels.groups.dms.find((row) => row.id === IDS.dm) ?? null;
  if (channel === null) return null;
  const parts = channelLabelParts(koreanFormatMessage, channel, directory, IDS.self);
  const agents = parts.agents ?? [];
  return createElement(
    "div",
    null,
    createElement(
      "div",
      { "data-testid": "preview-list-row" },
      parts.agents ? createElement(DmAgentTag, { agents: parts.agents }) : null
    ),
    createElement(
      "div",
      { "data-testid": "preview-conv-head" },
      createElement(DmAgentsButton, {
        workspaceId: IDS.ws,
        channel,
        directory,
        selfId: IDS.self,
        messages: [],
        membershipRevision: "",
        agents,
        onChanged: async () => undefined,
        onSeedMention: () => undefined,
        focusComposer: () => undefined,
        focusMenu: () => undefined,
      })
    )
  );
}

describe("DmMembersLiveSync (#8126)", () => {
  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 `scheduleWorkspaceChannelsRefresh` 타이머 합치기(`clearTimeout`)를 빼면 실패한다.
  it("신호 셋이 몰려와도 대화 목록 다시 읽기는 한 번이다", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    mount(client);
    expect(dmRail?.member).toBe(IDS.self);
    act(() => {
      dmRail?.onSignal(IDS.dm.toUpperCase());
      dmRail?.onSignal(IDS.dm.toUpperCase());
      dmRail?.onSignal(IDS.otherDm.toUpperCase());
      vi.advanceTimersByTime(400);
    });
    expect(keyCalls(invalidate, ["channels", IDS.ws])).toBe(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  // 되돌리면 빨개지는 줄: `serverInbox.ts`의 `dmMembersChangedChannelId`에서 다른 종류나 payload 없음을 거르지 않으면 실패한다.
  it("다른 종류나 모양이 틀린 신호에는 목록을 다시 읽지 않는다", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    mount(client);
    act(() => {
      emitRawPersonalFrame({ type: "inbox_item.created", payload: { item_id: "x1" } });
      emitRawPersonalFrame({ type: "followed_unread.updated", payload: { channel_id: IDS.dm } });
      emitRawPersonalFrame({ type: "dm.members.changed" });
      emitRawPersonalFrame("dm.members.changed");
      emitRawPersonalFrame(null);
      vi.advanceTimersByTime(400);
    });
    expect(keyCalls(invalidate, ["channels", IDS.ws])).toBe(0);
    expect(invalidate).not.toHaveBeenCalled();
  });

  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 정리 함수에서 `off()` 또는 `cancelWorkspaceChannelsRefresh`를 빼면 실패한다.
  it("부품을 떼면 구독을 풀고 남은 타이머도 거둬 더 읽지 않는다", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    mount(client);
    act(() => dmRail?.onSignal(IDS.dm.toUpperCase()));
    act(() => root?.unmount());
    root = null;
    act(() => void vi.advanceTimersByTime(500));
    expect(stops).toBe(1);
    expect(keyCalls(invalidate, ["channels", IDS.ws])).toBe(0);
  });

  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 `["channels", workspaceId]` 무효화를 빼면 목록 줄과 대화 머리가 옛 값에 머문다.
  it("신호 뒤 새 목록으로 대화 머리와 목록 줄의 대표 에이전트 얼굴 + 수가 다시 열지 않고 바뀐다", async () => {
    let currentMembers = [IDS.self, IDS.peer, IDS.agentB];
    api.listChannels.mockImplementation(async () => [dmRow(currentMembers)]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount(
      client,
      createElement(MainAgentProvider, {
        workspaceId: IDS.ws,
        selfId: IDS.self,
        enabled: true,
        children: [
          createElement(DmMembersLiveSync, { key: "sync" }),
          createElement(ListAndHeaderPreview, { key: "preview" }),
        ],
      })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    const tagSummary = (containerId: string) => {
      const box = document.querySelector<HTMLElement>(`[data-testid="${containerId}"]`);
      const tag = box?.querySelector<HTMLElement>('[data-testid="dm-agent-tag"]') ?? null;
      if (tag === null) return null;
      const avatar = tag.querySelector<HTMLElement>('[data-testid="member-avatar"]');
      const count = tag.querySelector<HTMLElement>("[data-numeric]")?.textContent ?? null;
      return { face: avatar?.dataset.brandFace ?? avatar?.textContent ?? null, count };
    };

    expect(tagSummary("preview-list-row")).toEqual({ face: "B", count: "1" });
    expect(tagSummary("preview-conv-head")).toEqual({ face: "B", count: "1" });
    expect(
      document
        .querySelector('[data-testid="preview-conv-head"] [data-testid="dm-agents-trigger"]')
        ?.getAttribute("aria-label")
    ).toBe("에이전트 1");

    // 에이전트 A(팀 기본 신원)가 들어왔다: 화면을 다시 열지 않고 신호만으로 얼굴과 수가 바뀐다.
    currentMembers = [IDS.self, IDS.peer, IDS.agentB, IDS.agentA];
    await act(async () => {
      dmRail?.onSignal(IDS.dm.toUpperCase());
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(tagSummary("preview-list-row")).toEqual({ face: "mark", count: "2" });
    expect(tagSummary("preview-conv-head")).toEqual({ face: "mark", count: "2" });
    expect(
      document
        .querySelector('[data-testid="preview-conv-head"] [data-testid="dm-agents-trigger"]')
        ?.getAttribute("aria-label")
    ).toBe("에이전트 2");

    // 모든 에이전트가 나가면 목록 줄과 대화 머리 모두 얼굴 + 수가 사라진다.
    currentMembers = [IDS.self, IDS.peer];
    await act(async () => {
      dmRail?.onSignal(IDS.dm.toUpperCase());
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(tagSummary("preview-list-row")).toBeNull();
    expect(tagSummary("preview-conv-head")).toBeNull();
  });

  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 `openTimelineFor` 분기를 빼면 열어 둔 대화의 명부 · 에이전트 자리가 다시 읽히지 않는다.
  it("열어 둔 대화의 신호면 명부와 에이전트 자리도 함께 한 번 다시 읽고, 처음 보는 번호는 목록만 다시 읽는다", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    setOpenTimeline({ workspaceId: IDS.ws, channelId: IDS.dm, newestSeq: 3, messageIds: [] });
    mount(client);

    act(() => {
      dmRail?.onSignal(IDS.dm.toUpperCase());
      vi.advanceTimersByTime(400);
    });
    expect(keyCalls(invalidate, ["channels", IDS.ws])).toBe(1);
    expect(keyCalls(invalidate, ["roster", IDS.ws])).toBe(1);
    expect(keyCalls(invalidate, ["dm-agent-seats", IDS.ws, IDS.dm])).toBe(1);

    invalidate.mockClear();
    act(() => {
      dmRail?.onSignal(IDS.otherDm.toUpperCase());
      vi.advanceTimersByTime(400);
    });
    expect(keyCalls(invalidate, ["channels", IDS.ws])).toBe(1);
    expect(keyCalls(invalidate, ["roster", IDS.ws])).toBe(0);
    expect(keyCalls(invalidate, ["dm-agent-seats", IDS.ws, IDS.dm])).toBe(0);
  });

  // 되돌리면 빨개지는 줄: `DmMembersLiveSync.tsx`의 `firstResync` 건너뛰기나 공용 합치기를 빼면 첫 연결에 읽거나 다시 붙을 때 두 번 읽는다.
  it("처음 붙을 때는 목록을 두 번 읽지 않고, 다시 붙으면 허들 동기화와 겹쳐도 한 번만 읽는다", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    mount(
      client,
      createElement("div", null, createElement(HuddleChannelListSync), createElement(DmMembersLiveSync))
    );

    act(() => {
      huddleRail?.onResync();
      dmRail?.onResync();
      vi.advanceTimersByTime(400);
    });
    expect(keyCalls(invalidate, ["channels", IDS.ws])).toBe(0);

    act(() => {
      huddleRail?.onResync();
      dmRail?.onResync();
      vi.advanceTimersByTime(400);
    });
    expect(keyCalls(invalidate, ["channels", IDS.ws])).toBe(1);
  });
});
