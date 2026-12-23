// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import type { MessageNewEvent } from "@momo/core/lib/realtimeEvents";
import type { NotificationRules } from "@momo/core/features/settings/notificationRules";
import type { RealtimeHandle } from "@/lib/realtime";
import { MAX_AGENT_SUBSCRIPTIONS } from "@momo/core/features/agents/agentRail";
import { MAX_WORK_CHANNEL_SUBSCRIPTIONS } from "@momo/core/features/work/workSessionModel";
import { MAX_TEAM_BOARD_CHANNELS } from "@/features/workTab/teamBoard/useTeamBoard";
import { ApprovalsLiveSync } from "@/features/inbox/ApprovalsLiveSync";
import { DesktopNotifications } from "./DesktopNotifications";
import { forgetActiveRoomsForTest, LIVE_ROOM_CAP } from "./liveRooms";
import { osNotifier } from "./osNotifier";
import { reloadDesktopNotificationKindsForTest, setDesktopNotificationKind } from "./preference";

// 채널이 많은 사람의 배너 (#8126). 전에는 [채널들, DM들]의 앞 30개만 들어서 채널이 30개를 넘으면 DM 배너가 하나도 안 떴다.

const WS = "00000000-0000-7000-8000-000000000001";
const SELF = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-0000000005d1";
const room = (kind: "c" | "d", index: number) => `00000000-0000-7000-8000-${kind}${String(index).padStart(11, "0")}`;

const team = vi.hoisted(() => ({ channels: [] as unknown[], dms: [] as unknown[] }));
const showNotification = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri", () => ({
  isDesktop: () => true,
  showNotification: (...args: unknown[]) => showNotification(...args),
  notificationClickSupported: () => Promise.resolve(false),
  showClickableNotification: () => Promise.resolve("refused"),
  onNotificationClick: () => Promise.resolve(() => undefined),
}));
vi.mock("@momo/core/features/settings/notificationRules", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/notificationRules")>()),
  fetchNotificationRules: () =>
    Promise.resolve({ dnd: false, mentionOverridesMute: false } as NotificationRules),
}));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({ groups: team }),
    useDirectory: () => ({ directory: actual.makeDirectory([]) }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root;
let host: HTMLElement;
let client: QueryClient;
/** 방마다 지금 살아 있는 손. 승인 레일과 알림이 같은 방을 나눠 듣는다. */
let heard: Map<string, Set<(event: MessageNewEvent) => void>>;
let detached: string[];

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  forgetActiveRoomsForTest();
  heard = new Map();
  detached = [];
  showNotification.mockReset();
  showNotification.mockResolvedValue(true);
  localStorage.clear();
  reloadDesktopNotificationKindsForTest(localStorage);
  setDesktopNotificationKind("dm", true, localStorage);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  reloadDesktopNotificationKindsForTest(null);
  vi.restoreAllMocks();
});

const rooms = (kind: "c" | "d", count: number, muted = false) =>
  Array.from({ length: count }, (_, index) => ({
    id: room(kind, index),
    workspaceId: WS,
    kind: kind === "c" ? "public" : "dm",
    name: `${kind}${index}`,
    muted,
  }));

function mount(channels: number, dms: number) {
  team.channels = rooms("c", channels);
  team.dms = rooms("d", dms);
  const realtime = {
    subscribeChannel: (_ws: string, id: string, on: { onMessage: (event: MessageNewEvent) => void }) => {
      const listeners = heard.get(id) ?? new Set();
      heard.set(id, listeners.add(on.onMessage));
      return () => {
        listeners.delete(on.onMessage);
        detached.push(id);
        if (listeners.size === 0) heard.delete(id);
      };
    },
  } as unknown as RealtimeHandle;
  const value = {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: SELF, workspaceId: WS, kind: "human", displayName: "나", handle: "me" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(SessionProvider, { value }, createElement(DesktopNotifications), createElement(ApprovalsLiveSync))
        )
      )
    )
  );
}

/** 그 방에 남의 새 글이 하나 온다. 듣는 손이 없으면 아무 일도 없다(실제와 같다). */
async function banner(id: string, mentioned = false): Promise<boolean> {
  const before = showNotification.mock.calls.length;
  const now = Date.now();
  await act(async () => {
    for (const listener of heard.get(id) ?? []) {
      listener({
        type: "message.new",
        v: 1,
        ts: now,
        seq: 9,
        payload: {
          id: id.replace("00000000", "019f0000"),
          channel_id: id,
          seq: 9,
          type: "text",
          body: "확인 부탁드려요",
          author_member_id: OTHER,
          hlc_ts: now,
          hlc_count: 0,
          props: mentioned ? { mention_member_ids: [SELF] } : {},
        },
      });
    }
    osNotifier().flush();
    await Promise.resolve();
  });
  return showNotification.mock.calls.length > before;
}

describe("채널이 많아도 배너가 뜬다 (#8126)", () => {
  it.each([40, 140])("채널 %i개에서 DM 배너가 뜬다", async (channels) => {
    mount(channels, 3);
    expect(await banner(room("d", 0))).toBe(true);
    expect(await banner(room("d", 2))).toBe(true);
    expect(heard.size).toBeLessThanOrEqual(LIVE_ROOM_CAP);
  });

  it("DM이 상한보다 많아도 채널에서 나를 부른 글은 배너가 된다", async () => {
    mount(3, 140);
    expect(await banner(room("c", 2), true)).toBe(true);
  });

  it("상한 밖의 방도 안 읽은 글이 생기면 앞으로 오고, 남은 방은 끊기지 않는다", async () => {
    mount(140, 3);
    const outside = room("c", 139);
    expect(await banner(outside, true)).toBe(false);
    detached = [];
    await act(async () => {
      // 다른 채널은 글이 훨씬 많다: 앞으로 오는 까닭은 안 읽은 글뿐이다.
      client.setQueryData(["read-state", WS], Array.from({ length: 140 }, (_, index) => {
        const id = room("c", index);
        const unread = id === outside ? 1 : 0;
        return { channelId: id, lastReadSeq: 0, latestSeq: unread ? 9 : 900, unreadCount: unread, mentionCount: 0, markedUnreadBeforeSeq: null };
      }));
      // 질의의 알림은 다음 매크로태스크에 나간다.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await banner(outside, true)).toBe(true);
    // 자리를 내준 방 하나만 나간다(알림과 승인, 두 손).
    expect(new Set(detached).size).toBe(1);
    expect(heard.size).toBe(LIVE_ROOM_CAP);
  });

  it("늘 듣는 방과 다른 구독의 상한을 더해도 한 연결의 128을 넘지 않는다", () => {
    mount(1, 1);
    const personal = 4; // 개인 · 작업 호스트 · 출석부 · 이모티콘
    const screen = MAX_TEAM_BOARD_CHANNELS + MAX_WORK_CHANNEL_SUBSCRIPTIONS + 2 + 1 + 1; // 바로 시키기 · 허들 · 부른 에이전트
    expect(LIVE_ROOM_CAP + MAX_AGENT_SUBSCRIPTIONS + personal + screen).toBeLessThanOrEqual(128);
  });
});
