// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseInboxPage } from "@momo/core/features/inbox/serverInbox";
import type { MailboxEntry } from "@momo/core/features/inbox/mailbox";
import { ApiError, type Channel, type Member, type ReadState } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { InboxRoute } from "./InboxRoute";

// =============================================================================
// High 2 (r3) 실제 훅(useMailbox + useChannels) ↔ 화면(InboxRoute) 통합 회귀 시험.
//
// 가짜 useMailbox로 suppressedChannelIds를 직접 채우지 않고, 실제 TanStack Query +
// 실제 useMailbox + 실제 useChannels + 실제 InboxRoute를 연결해
//   1) /inbox가 먼저 갱신(비공개 줄·재알림 제거) → /channels가 나중에 갱신(채널 제거)
//   2) /channels가 먼저 갱신(채널 제거) → /inbox가 나중에 갱신
// 두 순서 모두에서 선택된 비공개 줄이 목록·상세에서 지워지고,
//   3) 접근이 유지된 채널의 읽은 줄(안 읽음 탭에서 목록 밖으로 빠짐)은 선택·상세가 남는지
// 를 검증한다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";
const CH_PUB = "00000000-0000-7000-8000-000000000201";
const CH_PRIV = "00000000-0000-7000-8000-000000000299";
const MSG_PRIV_RENOTIFY = "00000000-0000-7000-8000-000000005001";
const MSG_PRIV_OTHER = "00000000-0000-7000-8000-000000005002";
const MSG_PUB = "00000000-0000-7000-8000-000000005003";
const ITEM_PRIV_RENOTIFY = "00000000-0000-7000-8000-000000006001";
const ITEM_PRIV_OTHER = "00000000-0000-7000-8000-000000006002";
const ITEM_PUB = "00000000-0000-7000-8000-000000006003";

const api = vi.hoisted(() => ({
  fetchInbox: vi.fn(),
  listChannels: vi.fn(),
  fetchReadStates: vi.fn(),
  fetchRoster: vi.fn(),
  fetchApprovals: vi.fn(),
  fetchMessages: vi.fn(),
  markInboxItemRead: vi.fn(),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchInbox: api.fetchInbox,
  listChannels: api.listChannels,
  fetchReadStates: api.fetchReadStates,
  fetchRoster: api.fetchRoster,
  fetchApprovals: api.fetchApprovals,
  fetchMessages: api.fetchMessages,
  markInboxItemRead: api.markInboxItemRead,
}));

const offlineState = vi.hoisted(() => ({ value: false }));
vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => offlineState.value,
}));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/app/shellNav", () => ({ useIsMobileShell: () => false }));
vi.mock("@/features/reminders/useReminders", () => ({
  useReminders: () => ({
    data: { reminders: [] },
    isLoading: false,
    isError: false,
    dataUpdatedAt: 0,
    refetch: () => undefined,
  }),
}));
vi.mock("@/features/reminders/RemindersPanel", () => ({ RemindersPanel: () => null }));
vi.mock("@/features/inbox/LocalPaneInbox", () => ({ LocalPaneInbox: () => null }));
vi.mock("@/features/inbox/useNeedsMe", () => ({
  useNeedsMe: () => ({ panes: [], pendingApprovals: 0 }),
}));
vi.mock("@/features/timeline/MessageRow", () => ({ Avatar: () => null }));
vi.mock("./InboxDetail", () => ({
  InboxDetail: ({ entry }: { entry: MailboxEntry }) =>
    createElement(
      "div",
      { "data-testid": "inbox-detail-stub", "data-entry-key": entry.key },
      entry.preview
    ),
}));

let ko: AppLocale;

const MEMBERS: Member[] = [
  { id: ME, workspaceId: WS, kind: "human", displayName: "나", handle: "me" },
  { id: OTHER, workspaceId: WS, kind: "human", displayName: "동료", handle: "peer" },
];

const CHANNEL_PUB: Channel = {
  id: CH_PUB,
  workspaceId: WS,
  kind: "public",
  name: "agent-lab",
  muted: false,
};

const CHANNEL_PRIV: Channel = {
  id: CH_PRIV,
  workspaceId: WS,
  kind: "private",
  name: "private-room",
  muted: false,
};

const READ_STATES: ReadState[] = [
  {
    channelId: CH_PUB,
    lastReadSeq: 10,
    latestSeq: 20,
    unreadCount: 1,
    mentionCount: 1,
    markedUnreadBeforeSeq: null,
  },
  {
    channelId: CH_PRIV,
    lastReadSeq: 5,
    latestSeq: 12,
    unreadCount: 2,
    mentionCount: 2,
    markedUnreadBeforeSeq: null,
  },
];

function makeSession(): SessionContextValue {
  return {
    session: {
      accessToken: "token",
      refreshToken: "refresh",
      member: MEMBERS[0],
      realtimeWebSocketUrl: "wss://example.test/ws",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let client: QueryClient;
let host: HTMLElement | null = null;
let root: Root | null = null;

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function mountRoute(initialPath = "/inbox"): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(
            SessionProvider,
            { value: makeSession() },
            createElement(
              MemoryRouter,
              { initialEntries: [initialPath] },
              createElement(InboxRoute)
            )
          ),
        })
      )
    );
  });
  await settle();
  return host;
}

function makeInboxResponse(
  nowMs: number,
  options: {
    includePrivate?: boolean;
    publicReadAt?: string | null;
    unreadFilterOnly?: boolean;
  } = {}
) {
  const requestedAt = new Date(nowMs - 60_000).toISOString();
  const expiresAt = new Date(nowMs + 3_600_000).toISOString();
  const includePrivate = options.includePrivate !== false;
  const publicReadAt = options.publicReadAt ?? null;
  const items: Array<Record<string, unknown>> = [];
  if (includePrivate) {
    items.push(
      {
        id: ITEM_PRIV_RENOTIFY,
        kind: "mention",
        reasons: ["mention"],
        channel: { id: CH_PRIV, name: "private-room", kind: "private" },
        message: {
          id: MSG_PRIV_RENOTIFY,
          seq: 11,
          authorMemberId: OTHER,
          preview: "비공개 채널 재알림 미리보기",
          deleted: false,
        },
        actorMemberId: OTHER,
        createdAt: requestedAt,
        readAt: null,
      },
      {
        id: ITEM_PRIV_OTHER,
        kind: "mention",
        reasons: ["mention"],
        channel: { id: CH_PRIV, name: "private-room", kind: "private" },
        message: {
          id: MSG_PRIV_OTHER,
          seq: 12,
          authorMemberId: OTHER,
          preview: "비공개 채널 선택된 다른 미리보기",
          deleted: false,
        },
        actorMemberId: OTHER,
        createdAt: requestedAt,
        readAt: null,
      }
    );
  }
  if (!options.unreadFilterOnly || publicReadAt === null) {
    items.push({
      id: ITEM_PUB,
      kind: "mention",
      reasons: ["mention"],
      channel: { id: CH_PUB, name: "agent-lab", kind: "public" },
      message: {
        id: MSG_PUB,
        seq: 20,
        authorMemberId: OTHER,
        preview: "공개 채널 유지 미리보기",
        deleted: false,
      },
      actorMemberId: OTHER,
      createdAt: requestedAt,
      readAt: publicReadAt,
    });
  }
  return parseInboxPage({
    items,
    nextCursor: null,
    unreadCount: items.length,
    ...(includePrivate
      ? {
          mentionRenotify: {
            inboxItemId: ITEM_PRIV_RENOTIFY,
            messageId: MSG_PRIV_RENOTIFY,
            channelId: CH_PRIV,
            requesterMemberId: OTHER,
            requestedAt,
            expiresAt,
          },
        }
      : {}),
  });
}

describe("InboxRoute + useMailbox + useChannels: High 2 (r3) 응답 순서 무관 접근 상실 선택 제거", () => {
  beforeAll(async () => {
    ko = await koreanLocale();
    env.IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    offlineState.value = false;
    api.fetchRoster.mockResolvedValue(MEMBERS);
    api.fetchReadStates.mockResolvedValue(READ_STATES);
    api.fetchApprovals.mockResolvedValue([]);
    api.fetchMessages.mockResolvedValue({ messages: [] });
    api.markInboxItemRead.mockImplementation(async (_ws: string, itemId: string) => ({
      id: itemId,
      readAtMs: Date.now(),
      unreadCount: 0,
    }));
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
    vi.clearAllMocks();
  });

  it("순서 A(/inbox 먼저 갱신 → /channels 나중 갱신): 비공개 줄·재알림이 먼저 사라져도 채널 접근 상실 시 선택과 상세를 비운다", async () => {
    const now = Date.now();
    let inboxHasPrivate = true;
    let channelsHasPrivate = true;
    let holdChannels = false;
    let releaseChannels: (() => void) | null = null;

    api.listChannels.mockImplementation(async () => {
      if (holdChannels) {
        await new Promise<void>((resolve) => {
          releaseChannels = resolve;
        });
      }
      return channelsHasPrivate ? [CHANNEL_PUB, CHANNEL_PRIV] : [CHANNEL_PUB];
    });
    api.fetchInbox.mockImplementation(async (_ws: string, q: { limit?: number }) => {
      if (q.limit === 1) {
        return parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 });
      }
      return makeInboxResponse(now, { includePrivate: inboxHasPrivate });
    });

    const el = await mountRoute("/inbox");
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();
    const privateRow = el.querySelector(
      `[data-entry-key="inbox:${ITEM_PRIV_OTHER}"]`
    ) as HTMLElement | null;
    expect(privateRow).not.toBeNull();

    // 비공개 채널의 다른 줄을 선택한다.
    await act(async () => {
      privateRow?.click();
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-detail-stub"]')?.textContent).toContain(
      "비공개 채널 선택된 다른 미리보기"
    );

    // 1) /inbox가 먼저 갱신(비공개 줄과 재알림 모두 제거)되고 /channels는 아직 대기 중.
    inboxHasPrivate = false;
    channelsHasPrivate = false;
    holdChannels = true;
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["inbox", WS] });
      void client.invalidateQueries({ queryKey: ["channels", WS] });
    });
    await settle();
    expect(releaseChannels).not.toBeNull();
    // 채널 접근 확인이 끝나기 전에도 사라진 줄의 미리보기를 상세·목록에 노출하지 않는다.
    expect(el.querySelector('[data-testid="inbox-detail-stub"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 선택된 다른 미리보기");

    // 2) 이어서 /channels가 비공개 채널 없이 도착 → 접근 상실 확정으로 선택·상세 비움 유지, 공개 줄 유지.
    holdChannels = false;
    await act(async () => {
      releaseChannels?.();
      releaseChannels = null;
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-detail-stub"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 선택된 다른 미리보기");
    expect(el.textContent).not.toContain("비공개 채널 재알림 미리보기");
    expect(el.textContent).toContain("공개 채널 유지 미리보기");
  });

  it("순서 A-2(/inbox 단독 먼저 완료 → 뒤이어 /channels 완료): 순차 갱신에서도 접근 상실이 확인되면 선택과 상세를 비운다", async () => {
    const now = Date.now();
    let inboxHasPrivate = true;
    let channelsHasPrivate = true;

    api.listChannels.mockImplementation(async () =>
      channelsHasPrivate ? [CHANNEL_PUB, CHANNEL_PRIV] : [CHANNEL_PUB]
    );
    api.fetchInbox.mockImplementation(async (_ws: string, q: { limit?: number }) => {
      if (q.limit === 1) {
        return parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 });
      }
      return makeInboxResponse(now, { includePrivate: inboxHasPrivate });
    });

    const el = await mountRoute("/inbox");
    const privateRow = el.querySelector(
      `[data-entry-key="inbox:${ITEM_PRIV_OTHER}"]`
    ) as HTMLElement | null;
    expect(privateRow).not.toBeNull();
    await act(async () => {
      privateRow?.click();
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-detail-stub"]')?.textContent).toContain(
      "비공개 채널 선택된 다른 미리보기"
    );

    // 먼저 /inbox만 갱신 완료되어 비공개 채널 줄·재알림이 모두 빠짐.
    inboxHasPrivate = false;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["inbox", WS] });
    });
    await settle();

    // 이어서 /channels가 갱신되어 비공개 채널이 빠짐(옛 코드는 재알림이 없어 차단 채널 0 → 미리보기가 남았음).
    channelsHasPrivate = false;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["channels", WS] });
    });
    await settle();

    expect(el.querySelector('[data-testid="inbox-detail-stub"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 선택된 다른 미리보기");
    expect(el.textContent).toContain("공개 채널 유지 미리보기");
  });

  it("순서 B(/channels 먼저 갱신 → /inbox 나중 갱신): 채널에서 빠지면 /inbox 응답 전에도 선택과 상세를 즉시 비운다", async () => {
    const now = Date.now();
    let inboxHasPrivate = true;
    let channelsHasPrivate = true;
    let holdInbox = false;
    let releaseInbox: (() => void) | null = null;

    api.listChannels.mockImplementation(async () =>
      channelsHasPrivate ? [CHANNEL_PUB, CHANNEL_PRIV] : [CHANNEL_PUB]
    );
    api.fetchInbox.mockImplementation(async (_ws: string, q: { limit?: number }) => {
      if (q.limit === 1) {
        return parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 });
      }
      if (holdInbox) {
        await new Promise<void>((resolve) => {
          releaseInbox = resolve;
        });
      }
      return makeInboxResponse(now, { includePrivate: inboxHasPrivate });
    });

    const el = await mountRoute("/inbox");
    const privateRow = el.querySelector(
      `[data-entry-key="inbox:${ITEM_PRIV_OTHER}"]`
    ) as HTMLElement | null;
    expect(privateRow).not.toBeNull();
    await act(async () => {
      privateRow?.click();
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-detail-stub"]')?.textContent).toContain(
      "비공개 채널 선택된 다른 미리보기"
    );

    // /channels가 먼저 비공개 채널 없이 도착하고, /inbox는 아직 대기 중.
    channelsHasPrivate = false;
    inboxHasPrivate = false;
    holdInbox = true;
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["channels", WS] });
      void client.invalidateQueries({ queryKey: ["inbox", WS] });
    });
    await settle();
    expect(releaseInbox).not.toBeNull();
    expect(el.querySelector('[data-testid="inbox-detail-stub"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 선택된 다른 미리보기");
    expect(el.textContent).toContain("공개 채널 유지 미리보기");

    // 이어서 /inbox가 도착해도 선택·상세는 비어 있고 공개 줄은 유지된다.
    holdInbox = false;
    await act(async () => {
      releaseInbox?.();
      releaseInbox = null;
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-detail-stub"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 선택된 다른 미리보기");
    expect(el.textContent).toContain("공개 채널 유지 미리보기");
  });

  it("대조(접근 유지): 안 읽음 탭에서 공개 줄을 눌러 읽음 처리로 목록에서 빠져도 채널 접근이 유지되면 선택과 상세가 남는다", async () => {
    const now = Date.now();
    let publicReadAt: string | null = null;

    api.listChannels.mockResolvedValue([CHANNEL_PUB]);
    api.markInboxItemRead.mockImplementation(async (_ws: string, itemId: string) => {
      publicReadAt = new Date(now + 1000).toISOString();
      return { id: itemId, readAtMs: now + 1000, unreadCount: 0 };
    });
    api.fetchInbox.mockImplementation(async (_ws: string, q: { limit?: number; filter?: string }) => {
      if (q.limit === 1) {
        return parseInboxPage({ items: [], nextCursor: null, unreadCount: 1 });
      }
      return makeInboxResponse(now, {
        includePrivate: false,
        publicReadAt,
        unreadFilterOnly: q.filter === "unread",
      });
    });

    const el = await mountRoute("/inbox?filter=unread");
    const pubRow = el.querySelector(`[data-entry-key="inbox:${ITEM_PUB}"]`) as HTMLElement | null;
    expect(pubRow).not.toBeNull();

    // 공개 줄 선택 → 읽음 처리로 /inbox?filter=unread 응답에서 빠지지만 채널 접근은 유지된다.
    await act(async () => {
      pubRow?.click();
    });
    await settle();

    expect(el.querySelector('[data-testid="inbox-detail-stub"]')?.textContent).toContain(
      "공개 채널 유지 미리보기"
    );
    expect(el.querySelector(`[data-entry-key="inbox:${ITEM_PUB}"]`)).not.toBeNull();
  });

  it("High 1 (r4): 같은 InboxRoute 화면에서 전체 조회가 403 거절되거나 재알림 없는 빈 첫 쪽을 받은 뒤 멘션 탭으로 옮겨도 이전 비공개 재알림·미리보기를 보이지 않고 재허용 시 복원한다", async () => {
    const now = Date.now();
    type Mode = "ok" | "forbid" | "empty";
    let mode: Mode = "ok";
    let firstPageCalls = 0;

    api.listChannels.mockResolvedValue([CHANNEL_PUB, CHANNEL_PRIV]);
    api.fetchInbox.mockImplementation(async (_ws: string, q: { limit?: number; cursor?: string }) => {
      if (q.limit === 1) {
        return parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 });
      }
      if (q.cursor === undefined) firstPageCalls += 1;
      if (mode === "forbid") {
        throw new ApiError(403, "forbidden");
      }
      if (mode === "empty") {
        return parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 });
      }
      return makeInboxResponse(now, { includePrivate: true });
    });

    const clickTab = async (el: HTMLElement, tabId: string) => {
      const btn = el.querySelector<HTMLElement>(`#${tabId}`);
      expect(btn).not.toBeNull();
      await act(async () => {
        btn?.click();
      });
      await settle();
    };

    // 1. 같은 화면에서 전체 · 멘션 탭 모두 정상으로 재알림 캐시를 채운 뒤 전체로 돌아온다.
    const el = await mountRoute("/inbox?filter=all");
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();
    expect(el.textContent).toContain("비공개 채널 재알림 미리보기");

    await clickTab(el, "inbox-tab-mention");
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();
    expect(el.textContent).toContain("비공개 채널 재알림 미리보기");

    await clickTab(el, "inbox-tab-all");
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();

    // 2. 전체 조회만 403 거절(채널 목록은 계속 성공). 공용 가드(#7636)가 범위 캐시를 비워(fail-closed) 오류 상태를 표시한다.
    mode = "forbid";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["inbox", WS, "all"], exact: true });
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).toBeNull();
    expect(el.querySelector('[data-testid="inbox-error"]')).not.toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 재알림 미리보기");
    expect(el.textContent).not.toContain("공개 채널 유지 미리보기");

    // 같은 화면에서 멘션 탭으로 옮겨도 이전 비공개 재알림·미리보기가 돌아오지 않고 새로 확인한다.
    const callsBeforeMention403 = firstPageCalls;
    await clickTab(el, "inbox-tab-mention");
    expect(firstPageCalls).toBeGreaterThan(callsBeforeMention403);
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).toBeNull();
    expect(el.querySelector('[data-testid="inbox-error"]')).not.toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 재알림 미리보기");
    expect(el.textContent).not.toContain("공개 채널 유지 미리보기");

    // 재허용 후 다시 읽으면 복원된다.
    mode = "ok";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["inbox", WS, "mention"], exact: true });
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();
    expect(el.textContent).toContain("비공개 채널 재알림 미리보기");

    // 3. 전체에서 재알림 없는 빈 첫 쪽 + 안 읽은 수 0을 200으로 받은 뒤 멘션 탭으로 전환.
    await clickTab(el, "inbox-tab-all");
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();

    mode = "empty";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["inbox", WS, "all"], exact: true });
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 재알림 미리보기");

    const callsBeforeMentionEmpty = firstPageCalls;
    await clickTab(el, "inbox-tab-mention");
    expect(firstPageCalls).toBeGreaterThan(callsBeforeMentionEmpty);
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 재알림 미리보기");

    // 재허용 후 다시 읽으면 복원된다.
    mode = "ok";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["inbox", WS, "mention"], exact: true });
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();
    expect(el.textContent).toContain("비공개 채널 재알림 미리보기");
  });

  it("High 1 (r5): InboxRoute에서 첫 멘션 조회가 대기 중일 때 전체가 빈 목록을 확정하면, 늦은 멘션 응답이 비공개 재알림·본문 미리보기를 되살리지 않고 새로 허용된 응답만 복원한다", async () => {
    const now = Date.now();
    let allEmpty = false;
    let mentionReverifyMode: "empty" | "ok" = "empty";
    let firstPageCalls = 0;
    let mentionCalls = 0;
    let releaseFirstMention: (() => void) | null = null;

    api.listChannels.mockResolvedValue([CHANNEL_PUB, CHANNEL_PRIV]);
    api.fetchInbox.mockImplementation(
      async (_ws: string, q: { limit?: number; cursor?: string; filter?: string }) => {
        if (q.limit === 1) {
          return parseInboxPage({ items: [], nextCursor: null, unreadCount: 3 });
        }
        if (q.cursor === undefined) firstPageCalls += 1;
        if (q.filter === "mention") {
          mentionCalls += 1;
          if (mentionCalls === 1) {
            return new Promise((resolve) => {
              releaseFirstMention = () => resolve(makeInboxResponse(now, { includePrivate: true }));
            });
          }
          if (mentionReverifyMode === "empty") {
            return parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 });
          }
          return makeInboxResponse(now, { includePrivate: true });
        }
        if (allEmpty) {
          return parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 });
        }
        return makeInboxResponse(now, { includePrivate: true });
      }
    );

    const clickTab = async (el: HTMLElement, tabId: string) => {
      const btn = el.querySelector<HTMLElement>(`#${tabId}`);
      expect(btn).not.toBeNull();
      await act(async () => {
        btn?.click();
      });
      await settle();
    };

    // 1. 전체에서 재알림 확인(요청 1회).
    const el = await mountRoute("/inbox?filter=all");
    expect(firstPageCalls).toBe(1);
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();
    expect(el.textContent).toContain("비공개 채널 재알림 미리보기");

    // 2. 멘션 첫 조회 시작(요청 2회, 대기 중).
    await clickTab(el, "inbox-tab-mention");
    expect(firstPageCalls).toBe(2);
    expect(releaseFirstMention).not.toBeNull();

    // 3. 멘션 응답을 기다리는 동안 전체로 돌아가 새로 고쳐 빈 목록 확정(요청 3회).
    allEmpty = true;
    await clickTab(el, "inbox-tab-all");
    await act(async () => {
      await client.refetchQueries({ queryKey: ["inbox", WS, "all"], exact: true });
    });
    await settle();
    expect(firstPageCalls).toBe(3);
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 재알림 미리보기");

    // 4. 멘션으로 돌아가 먼저 요청했던 늦은 멘션 응답이 도착해도 추가 확인(4회)을 거쳐 비노출을 유지한다.
    await clickTab(el, "inbox-tab-mention");
    await act(async () => {
      releaseFirstMention?.();
      releaseFirstMention = null;
    });
    await settle();
    expect(firstPageCalls).toBeGreaterThanOrEqual(4);
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 재알림 미리보기");

    // 5. 새로 허용된 응답을 받아야만 미리보기를 복원한다.
    mentionReverifyMode = "ok";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["inbox", WS, "mention"], exact: true });
    });
    await settle();
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).not.toBeNull();
    expect(el.textContent).toContain("비공개 채널 재알림 미리보기");
  });
});
