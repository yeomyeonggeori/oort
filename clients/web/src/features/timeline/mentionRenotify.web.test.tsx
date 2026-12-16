// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageActionAvailability } from "@momo/core/features/timeline/model";
import type { MailboxEntry } from "@momo/core/features/inbox/mailbox";
import { NetworkError } from "@momo/core/lib/http";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import {
  messageActionItemsForSurface,
  messageToolbarItems,
  type MessageActionCopyState,
} from "./messageActionModel";
import {
  resetWebMentionRenotifyStore,
  useClearRenotifyNoticesForChannel,
  useMentionRenotifyForMessage,
} from "./useMentionRenotify";
import { renotifyAnchorPath, takeUrlAnchor } from "@/features/inbox/anchor";
import { InboxRoute } from "@/features/inbox/InboxRoute";
import type { MentionRenotifyMailboxView } from "@/features/inbox/useMailbox";

vi.mock("@/i18n/useFormatMessage", async () => {
  const { koreanFormatMessage } = await import("@/testing/koLocale");
  return { useFormatMessage: () => koreanFormatMessage };
});

const requestMentionRenotifyMock = vi.fn();
vi.mock("@momo/core/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@momo/core/lib/api")>("@momo/core/lib/api");
  return {
    ...actual,
    requestMentionRenotify: (...args: unknown[]) => requestMentionRenotifyMock(...args),
  };
});

vi.mock("@/app/SidebarDrawerToggle", () => ({
  SidebarDrawerToggle: () => null,
}));

const offlineState = { value: false };
vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => offlineState.value,
}));

vi.mock("@/features/reminders/useReminders", () => ({
  useReminders: () => ({
    isLoading: false,
    isError: false,
    data: { reminders: [] },
    dataUpdatedAt: NOW,
    refetch: () => undefined,
  }),
}));

const WS = "00000000-0000-7000-8000-000000000001";
const SELF = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";
const CH = "00000000-0000-7000-8000-000000000201";
const CH2 = "00000000-0000-7000-8000-000000000202";
const MSG1 = "00000000-0000-7000-8000-000000001001";
const MSG2 = "00000000-0000-7000-8000-000000001002";
const ITEM1 = "00000000-0000-7000-8000-000000002001";
const ITEM2 = "00000000-0000-7000-8000-000000002002";
const NOW = Date.UTC(2026, 11, 16, 10, 0, 0);

const mailboxMock = {
  entries: [] as MailboxEntry[],
  mentionRenotify: null as MentionRenotifyMailboxView | null,
  serverUnreadCount: 2 as number | null,
};
const markReadMock = vi.fn((_entry: MailboxEntry) => Promise.resolve());
const markUnreadMock = vi.fn((_entry: MailboxEntry) => Promise.resolve());
const markAllReadMock = vi.fn(() => Promise.resolve({ marked: 0, unreadCount: 0 }));

vi.mock("@/features/inbox/useMailbox", () => ({
  useMailbox: () => ({
    source: "server" as const,
    serverUnreadCount: mailboxMock.serverUnreadCount,
    hasMore: false,
    isFetchingMore: false,
    moreError: false,
    failure: null,
    fetchMore: () => undefined,
    entries: mailboxMock.entries,
    mentionRenotify: mailboxMock.mentionRenotify,
    isLoading: false,
    error: false,
    tasksAbsent: false,
    ledgerAnswered: true,
    capped: false,
    updatedAtMs: NOW,
    refetch: () => undefined,
  }),
  useMailboxReadActions: () => ({
    markRead: markReadMock,
    markUnread: markUnreadMock,
    markAllRead: markAllReadMock,
  }),
}));

vi.mock("@/features/inbox/useInbox", () => ({
  useNeedsAction: () => ({
    items: [],
    isLoading: false,
    error: false,
    absent: false,
    updatedAtMs: NOW,
    refetch: () => undefined,
  }),
  useFeedContext: () => ({
    directory: { members: [], byId: new Map() },
    labelFor: (id: string) => (id === CH ? "출시" : id),
    actorFor: () => ({ name: "다온", isAgent: false }),
    isLoading: false,
  }),
  useMentionCount: () => 2,
  useUnreadMentionChannels: () => [],
  useMarkRead: () => () => undefined,
  useInvalidateApprovals: () => () => undefined,
}));

vi.mock("@/features/timeline/MessageRow", () => ({
  Avatar: () => null,
}));

vi.mock("@/features/inbox/InboxDetail", () => ({
  InboxDetail: () => null,
}));

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

function sessionFor(memberId: string): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: memberId,
        workspaceId: WS,
        kind: "human",
        displayName: memberId === SELF ? "다온" : "하루",
        handle: memberId === SELF ? "daon" : "haru",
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

function makeEntry(overrides: Partial<MailboxEntry>): MailboxEntry {
  return {
    key: `srv:${ITEM1}`,
    itemId: ITEM1,
    kind: "mention",
    channelId: CH,
    channelLabel: "출시",
    typeLabel: "멘션 · #출시",
    source: { kind: "place", place: { kind: "channel", name: "출시" } },
    actor: "다온",
    actorIsAgent: false,
    preview: "@haru 배포 체크리스트 3번 항목 확인 부탁해요",
    atMs: NOW - 86_400_000,
    timeLabel: "어제",
    unread: true,
    unreadCount: 1,
    messageId: MSG1,
    seq: 42,
    reason: "mention",
    ...overrides,
  };
}

beforeAll(async () => {
  ko = await koreanLocale();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  resetWebMentionRenotifyStore();
  requestMentionRenotifyMock.mockReset();
  markReadMock.mockClear();
  offlineState.value = false;
  mailboxMock.entries = [];
  mailboxMock.mentionRenotify = null;
  mailboxMock.serverUnreadCount = 2;
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
});

describe("web mentionRenotify R1 menu placement & anchor path", () => {
  const available: MessageActionAvailability = {
    reply: true,
    quote: true,
    react: true,
    pin: true,
    remind: true,
    markUnread: true,
    edit: true,
    delete: true,
  };
  const copyBase: MessageActionCopyState = {
    canCopy: true,
    copied: false,
    canCopyLink: true,
    copiedLink: false,
    pinned: false,
    renotify: {
      title: "다시 알리기",
      detail: "한 번만 보낼 수 있어요",
      disabled: false,
      warnDetail: false,
      alreadyRequested: false,
    },
  };

  it("places renotify right below remind in menu/context/sheet and excludes it from hover toolbar", () => {
    for (const surface of ["menu", "context", "sheet"] as const) {
      const items = messageActionItemsForSurface(surface, available, copyBase);
      const keys = items.map((item) => item.key);
      const remindIdx = keys.indexOf("remind");
      const renotifyIdx = keys.indexOf("renotify");
      expect(remindIdx).toBeGreaterThan(-1);
      expect(renotifyIdx).toBe(remindIdx + 1);
      expect(items[renotifyIdx]).toMatchObject({
        label: "다시 알리기",
        detail: "한 번만 보낼 수 있어요",
        disabled: false,
      });
    }

    const toolbarKeys = messageToolbarItems(available, copyBase).map((item) => item.key);
    expect(toolbarKeys).not.toContain("renotify");

    const hiddenKeys = messageActionItemsForSurface("menu", available, {
      ...copyBase,
      renotify: null,
    }).map((item) => item.key);
    expect(hiddenKeys).not.toContain("renotify");
  });

  it("builds and records renotify anchor path for R4 missing-message handling", () => {
    const path = renotifyAnchorPath(CH, MSG1);
    expect(path).toBe(`/c/${CH}?msg=${MSG1}&renotify=1`);
    expect(
      takeUrlAnchor(null, { channelId: CH, msg: MSG1, seq: null, renotify: true })
    ).toEqual({
      channelId: CH,
      msg: MSG1,
      seq: null,
      renotify: true,
      token: 1,
    });
    expect(
      takeUrlAnchor(null, { channelId: CH, msg: MSG1, seq: null, renotify: false })
    ).toEqual({
      channelId: CH,
      msg: MSG1,
      seq: null,
      token: 1,
    });
  });
});

describe("web mentionRenotify R2 hook (idempotency, channel clear, account isolation)", () => {
  function mountHarness(memberId: string, channelId: string) {
    let latest!: ReturnType<typeof useMentionRenotifyForMessage>;
    function Probe({ ch }: { ch: string }) {
      useClearRenotifyNoticesForChannel(ch);
      latest = useMentionRenotifyForMessage(ch, MSG1);
      return createElement("div", { "data-notice": latest.notice?.phase ?? "none" });
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const renderWith = async (m: string, ch: string) => {
      await act(async () => {
        root?.render(
          createElement(
            SessionProvider,
            { value: sessionFor(m) },
            createElement(Probe, { ch })
          )
        );
        await Promise.resolve();
      });
    };
    return {
      renderWith,
      getLatest: () => latest,
      init: () => renderWith(memberId, channelId),
    };
  }

  it("reuses the same clientRequestId on network error retry and clears inline notice on channel change", async () => {
    const sentIds: string[] = [];
    requestMentionRenotifyMock.mockImplementationOnce(async (_ws: string, _msg: string, key: string) => {
      sentIds.push(key);
      throw new NetworkError("unreachable", 15_000);
    });
    requestMentionRenotifyMock.mockImplementationOnce(async (_ws: string, _msg: string, key: string) => {
      sentIds.push(key);
      return {
        status: "accepted",
        messageId: MSG1,
        requestedAt: "2026-12-16T10:00:00Z",
        expiresAt: "2026-12-17T10:00:00Z",
      };
    });

    const h = mountHarness(SELF, CH);
    await h.init();

    await act(async () => {
      await h.getLatest().submit();
    });
    expect(h.getLatest().notice?.phase).toBe("network_error");
    expect(h.getLatest().alreadyRequested).toBe(false);

    await act(async () => {
      await h.getLatest().submit();
    });
    expect(sentIds).toHaveLength(2);
    expect(sentIds[0]).toBe(sentIds[1]);
    expect(h.getLatest().notice?.phase).toBe("accepted");
    expect(h.getLatest().alreadyRequested).toBe(true);

    // Leaving and returning to channel clears inline notice but preserves alreadyRequested.
    await h.renderWith(SELF, CH2);
    await h.renderWith(SELF, CH);
    expect(h.getLatest().notice).toBeNull();
    expect(h.getLatest().alreadyRequested).toBe(true);
  });

  it("isolates state across account switches without leaking previous member notice", async () => {
    requestMentionRenotifyMock.mockResolvedValueOnce({
      status: "accepted",
      messageId: MSG1,
      requestedAt: "2026-12-16T10:00:00Z",
      expiresAt: "2026-12-17T10:00:00Z",
    });

    const h = mountHarness(SELF, CH);
    await h.init();
    await act(async () => {
      await h.getLatest().submit();
    });
    expect(h.getLatest().alreadyRequested).toBe(true);

    await h.renderWith(OTHER, CH);
    expect(h.getLatest().notice).toBeNull();
    expect(h.getLatest().alreadyRequested).toBe(false);
  });
});

describe("web mentionRenotify R3 InboxRoute section & jump", () => {
  async function mountInbox(initialPath = "/inbox") {
    let currentLocation = initialPath;
    function LocationSpy() {
      const loc = useLocation();
      currentLocation = `${loc.pathname}${loc.search}`;
      return null;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(
            SessionProvider,
            { value: sessionFor(OTHER) },
            createElement(
              MemoryRouter,
              { initialEntries: [initialPath] },
              createElement(LocationSpy),
              createElement(InboxRoute)
            )
          ),
        })
      );
      await Promise.resolve();
    });
    return {
      host,
      getLocation: () => currentLocation,
    };
  }

  it("renders top section without count, preserves unread count, deduplicates row, and navigates with renotify=1", async () => {
    const entry1 = makeEntry({});
    const entry2 = makeEntry({
      key: `srv:${ITEM2}`,
      itemId: ITEM2,
      messageId: MSG2,
      preview: "다른 멘션 내용",
      seq: 43,
    });
    mailboxMock.entries = [entry2];
    mailboxMock.mentionRenotify = {
      renotify: {
        inboxItemId: ITEM1,
        messageId: MSG1,
        channelId: CH,
        requesterMemberId: SELF,
        requestedAtMs: NOW - 60_000,
        expiresAtMs: NOW + 86_400_000,
      },
      entry: entry1,
    };

    const { host: el, getLocation } = await mountInbox("/inbox");
    const section = el.querySelector('[data-testid="inbox-renotify-section"]');
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("다시 알림");
    // No count badge next to the section title.
    expect(section?.textContent).not.toContain("다시 알림 1");
    expect(section?.textContent).toContain("다온 님이 한 번 더 알렸어요");
    expect(section?.textContent).toContain("배포 체크리스트 3번 항목 확인 부탁해요");

    // Existing row for entry2 remains visible below.
    expect(el.textContent).toContain("다른 멘션 내용");

    // Clicking the renotify row marks read and navigates to original message with renotify=1.
    const rowBtn = el.querySelector('[data-testid="inbox-renotify-row"]') as HTMLButtonElement;
    expect(rowBtn).not.toBeNull();
    await act(async () => {
      rowBtn.click();
      await Promise.resolve();
    });
    expect(markReadMock).toHaveBeenCalledWith(entry1);
    expect(getLocation()).toBe(`/c/${CH}?msg=${MSG1}&seq=42&renotify=1`);
  });

  it("hides top section when mailbox.mentionRenotify is null (dm/task/expired/legacy)", async () => {
    mailboxMock.entries = [makeEntry({})];
    mailboxMock.mentionRenotify = null;
    const { host: el } = await mountInbox("/inbox?filter=dm");
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).toBeNull();
  });
});
