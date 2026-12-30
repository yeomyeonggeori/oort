// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
import type { RenotifyListExclusion } from "@momo/core/features/timeline/mentionRenotify";
import type { MentionRenotifyMailboxView } from "@/features/inbox/useMailbox";
import { useTimeline, type UseTimelineResult } from "./useTimeline";

vi.mock("@/i18n/useFormatMessage", async () => {
  const { koreanFormatMessage } = await import("@/testing/koLocale");
  return { useFormatMessage: () => koreanFormatMessage };
});

const requestMentionRenotifyMock = vi.fn();
const fetchMessagesMock = vi.fn();
vi.mock("@momo/core/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@momo/core/lib/api")>("@momo/core/lib/api");
  return {
    ...actual,
    requestMentionRenotify: (...args: unknown[]) => requestMentionRenotifyMock(...args),
    fetchMessages: (...args: unknown[]) => fetchMessagesMock(...args),
    fetchChannelPins: () => Promise.resolve({ pins: [] }),
    fetchReactionSnapshot: () => Promise.resolve({ reactions: [] }),
    fetchMessageUnfurls: () => Promise.resolve({ unfurls: [] }),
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
  mentionRenotifyExclusion: null as RenotifyListExclusion | null,
  suppressedChannelIds: new Set<string>() as ReadonlySet<string>,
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
    mentionRenotifyExclusion: mailboxMock.mentionRenotifyExclusion,
    suppressedChannelIds: mailboxMock.suppressedChannelIds,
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
    labelFor: (id: string) => (id === CH ? "일반" : id),
    actorFor: () => ({ name: "작성자", isAgent: false }),
    isLoading: false,
  }),
  useMentionCount: () => 2,
  useUnreadMentionChannels: () => [],
  useMarkRead: () => () => undefined,
  useInvalidateApprovals: () => () => undefined,
}));

// 들어온 에이전트의 알림(#8079)은 `InboxRoute.arrival.test.tsx`가 진짜 읽기로 잰다.
vi.mock("@/features/hostedAgents/useInviteNotices", () => ({
  useAgentArrivals: () => [],
  useReadInviteNotices: () => async () => undefined,
}));

// 내 확인을 기다리는 업무(#8202)는 `InboxRoute.confirm.test.tsx`가 진짜 읽기로 잰다.
vi.mock("@/features/inbox/useWorkConfirmations", () => ({
  useWorkConfirmations: () => ({ rows: [], arrivals: [], signals: [], notices: [], isPending: false, isError: false, refetch: () => undefined }),
}));

vi.mock("@/features/inbox/workConfirmMoves", () => ({ useWorkConfirmMoves: () => ({}) }));

// 신고 칸(#8175)은 `InboxRoute.skel.test.tsx`와 `ReportsDesk.test.tsx`가 잰다.
vi.mock("@/features/moderation/useOpenReports", () => ({ useOpenReports: () => ({ desk: "none", count: 0 }) }));

vi.mock("@/features/timeline/MessageRow", () => ({
  Avatar: () => null,
}));

vi.mock("@/features/inbox/InboxDetail", () => ({
  InboxDetail: ({ entry }: { entry: MailboxEntry }) =>
    createElement("div", { "data-testid": "inbox-detail-stub" }, entry.preview),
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
        displayName: memberId === SELF ? "작성자" : "수신자",
        handle: memberId === SELF ? "sender" : "recipient",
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
    channelLabel: "일반",
    typeLabel: "멘션 · #일반",
    source: { kind: "place", place: { kind: "channel", name: "일반" } },
    actor: "작성자",
    actorIsAgent: false,
    preview: "@recipient 테스트 멘션 본문 확인 요청",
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
  fetchMessagesMock.mockReset();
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
              createElement(QueryClientProvider, { client: new QueryClient() }, createElement(InboxRoute))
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
    expect(section?.textContent).toContain("작성자 님이 한 번 더 알렸어요");
    expect(section?.textContent).toContain("테스트 멘션 본문 확인 요청");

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

  it("hides top renotify section and preview while offline even if mailbox holds stale data, preserving regular list", async () => {
    const entry1 = makeEntry({ preview: "비공개 채널 재알림 본문" });
    const entry2 = makeEntry({
      key: `srv:${ITEM2}`,
      itemId: ITEM2,
      messageId: MSG2,
      preview: "일반 채널 멘션 본문",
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
    offlineState.value = true;

    const { host: el } = await mountInbox("/inbox");
    expect(el.querySelector('[data-testid="inbox-renotify-section"]')).toBeNull();
    expect(el.querySelector('[data-testid="inbox-renotify-row"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 재알림 본문");
    expect(el.textContent).toContain("일반 채널 멘션 본문");
  });

  it("drops a previously selected private-channel row from both list and detail pane when channel access is lost (High 2)", async () => {
    const privateOtherEntry = makeEntry({
      key: `srv:${ITEM2}`,
      itemId: ITEM2,
      messageId: MSG2,
      channelId: CH2,
      channelLabel: "#비공개",
      preview: "비공개 채널 선택된 다른 미리보기",
      seq: 12,
    });
    const publicEntry = makeEntry({
      key: "srv:00000000-0000-7000-8000-000000002009",
      itemId: "00000000-0000-7000-8000-000000002009",
      messageId: "00000000-0000-7000-8000-000000001009",
      channelId: CH,
      channelLabel: "#일반",
      preview: "공개 채널 유지 미리보기",
      seq: 20,
    });
    mailboxMock.entries = [privateOtherEntry, publicEntry];
    mailboxMock.mentionRenotify = null;
    mailboxMock.mentionRenotifyExclusion = null;
    mailboxMock.suppressedChannelIds = new Set();

    const { host: el } = await mountInbox("/inbox");
    const privateRow = el.querySelector(
      `[data-entry-key="${privateOtherEntry.key}"]`
    ) as HTMLElement | null;
    expect(privateRow).not.toBeNull();
    await act(async () => {
      privateRow?.click();
      await Promise.resolve();
    });
    expect(el.querySelector('[data-testid="inbox-detail-stub"]')?.textContent).toContain(
      "비공개 채널 선택된 다른 미리보기"
    );

    // 접근 상실: 일반 목록에서 비공개 채널이 제외되고 suppressedChannelIds/exclusion이 설정됨.
    mailboxMock.entries = [publicEntry];
    mailboxMock.mentionRenotify = null;
    mailboxMock.mentionRenotifyExclusion = {
      renotify: {
        inboxItemId: ITEM1,
        messageId: MSG1,
        channelId: CH2,
        requesterMemberId: SELF,
        requestedAtMs: NOW - 60_000,
        expiresAtMs: NOW + 86_400_000,
      },
      suppressChannel: true,
    };
    mailboxMock.suppressedChannelIds = new Set([CH2.toLowerCase()]);

    await act(async () => {
      root?.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(
            SessionProvider,
            { value: sessionFor(OTHER) },
            createElement(
              MemoryRouter,
              { initialEntries: ["/inbox"] },
              createElement(QueryClientProvider, { client: new QueryClient() }, createElement(InboxRoute))
            )
          ),
        })
      );
      await Promise.resolve();
    });

    expect(el.querySelector('[data-testid="inbox-detail-stub"]')).toBeNull();
    expect(el.textContent).not.toContain("비공개 채널 선택된 다른 미리보기");
    expect(el.textContent).toContain("공개 채널 유지 미리보기");

    mailboxMock.mentionRenotifyExclusion = null;
    mailboxMock.suppressedChannelIds = new Set();
  });
});

describe("web mentionRenotify R4 older original message lookup (useTimeline.loadUntilMessage)", () => {
  it("loads older page to find a valid renotified message beyond first page and distinguishes deleted/missing", async () => {
    const MSG_HEAD = "00000000-0000-7000-8000-000000009001";
    const MSG_OLDER = "00000000-0000-7000-8000-000000009002";
    const MSG_DEL = "00000000-0000-7000-8000-000000009003";
    const MSG_GONE = "00000000-0000-7000-8000-000000009004";

    fetchMessagesMock.mockImplementation(
      async (_ws: string, _ch: string, q?: { before?: number; limit?: number }) => {
        if (q?.before === undefined) {
          return {
            messages: [
              {
                id: MSG_HEAD,
                channelId: CH,
                seq: 100,
                hlcTs: 100,
                hlcCount: 0,
                authorMemberId: SELF,
                type: "text",
                body: "최신 글",
                state: "sent",
                createdAtMs: NOW,
              },
            ],
            nextBefore: 100,
          };
        }
        return {
          messages: [
            {
              id: MSG_OLDER,
              channelId: CH,
              seq: 20,
              hlcTs: 20,
              hlcCount: 0,
              authorMemberId: SELF,
              type: "text",
              body: "첫 쪽 밖의 정상 멘션 원문",
              state: "sent",
              createdAtMs: NOW - 86_400_000,
            },
            {
              id: MSG_DEL,
              channelId: CH,
              seq: 19,
              hlcTs: 19,
              hlcCount: 0,
              authorMemberId: SELF,
              type: "text",
              body: "",
              state: "deleted",
              createdAtMs: NOW - 86_400_000,
            },
          ],
          nextBefore: undefined,
        };
      }
    );

    let timeline!: UseTimelineResult;
    function TimelineProbe() {
      timeline = useTimeline(null, WS, CH, OTHER);
      return null;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(TimelineProbe));
      await Promise.resolve();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    }
    expect(timeline.status).toBe("ready");
    expect(timeline.state.messages.map((m) => m.id)).toEqual([MSG_HEAD]);

    let outcome!: string;
    await act(async () => {
      outcome = (await timeline.loadUntilMessage?.(MSG_OLDER, 20)) ?? "missing";
    });
    expect(outcome).toBe("found");
    expect(timeline.state.messages.some((m) => m.id === MSG_OLDER)).toBe(true);

    let deletedOutcome!: string;
    await act(async () => {
      deletedOutcome = (await timeline.loadUntilMessage?.(MSG_DEL, 19)) ?? "missing";
    });
    expect(deletedOutcome).toBe("deleted");

    let missingOutcome!: string;
    await act(async () => {
      missingOutcome = (await timeline.loadUntilMessage?.(MSG_GONE, 5)) ?? "found";
    });
    expect(missingOutcome).toBe("missing");
  });

  it("distinguishes page-limit hit ('older') from end-of-history ('missing') and deleted when targetSeq is absent (Medium)", async () => {
    const MSG_DEEP = "00000000-0000-7000-8000-000000009101";
    const MSG_DEL_NO_SEQ = "00000000-0000-7000-8000-000000009102";
    const MSG_NEVER = "00000000-0000-7000-8000-000000009103";

    // 1. 순번 없이 20쪽 한도에 닿았고 다음 쪽(nextBefore)이 여전히 남아 있으면 유실("missing")이 아니라 "older"다.
    fetchMessagesMock.mockImplementation(
      async (_ws: string, _ch: string, q?: { before?: number; limit?: number }) => {
        const cursor = q?.before ?? 5000;
        const seq = cursor - 1;
        return {
          messages: [
            {
              id: `00000000-0000-7000-8000-${String(seq).padStart(12, "0")}`,
              channelId: CH,
              seq,
              hlcTs: seq,
              hlcCount: 0,
              authorMemberId: SELF,
              type: "text",
              body: `msg-${seq}`,
              state: "sent",
              createdAtMs: NOW - seq * 1000,
            },
          ],
          nextBefore: seq,
        };
      }
    );

    let timeline!: UseTimelineResult;
    function TimelineProbe() {
      timeline = useTimeline(null, WS, CH, OTHER);
      return null;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(TimelineProbe));
      await Promise.resolve();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    }
    expect(timeline.status).toBe("ready");

    let limitOutcome!: string;
    await act(async () => {
      limitOutcome = (await timeline.loadUntilMessage?.(MSG_DEEP, null)) ?? "missing";
    });
    expect(limitOutcome).toBe("older");

    // 2. 순번 없이 실제 삭제된 원문을 찾으면 "deleted", 끝까지(nextBefore 없음) 못 찾으면 "missing"이다.
    fetchMessagesMock.mockImplementation(
      async (_ws: string, _ch: string, q?: { before?: number; limit?: number }) => {
        if (q?.before === undefined) {
          return {
            messages: [
              {
                id: "00000000-0000-7000-8000-000000009200",
                channelId: CH2,
                seq: 30,
                hlcTs: 30,
                hlcCount: 0,
                authorMemberId: SELF,
                type: "text",
                body: "최신",
                state: "sent",
                createdAtMs: NOW,
              },
            ],
            nextBefore: 30,
          };
        }
        return {
          messages: [
            {
              id: MSG_DEL_NO_SEQ,
              channelId: CH2,
              seq: 10,
              hlcTs: 10,
              hlcCount: 0,
              authorMemberId: SELF,
              type: "text",
              body: "",
              state: "deleted",
              createdAtMs: NOW - 86_400_000,
            },
          ],
          nextBefore: undefined,
        };
      }
    );

    function TimelineProbe2() {
      timeline = useTimeline(null, WS, CH2, OTHER);
      return null;
    }
    await act(async () => {
      root?.render(createElement(TimelineProbe2));
      await Promise.resolve();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    }

    let delOutcome!: string;
    await act(async () => {
      delOutcome = (await timeline.loadUntilMessage?.(MSG_DEL_NO_SEQ, null)) ?? "missing";
    });
    expect(delOutcome).toBe("deleted");

    let endMissingOutcome!: string;
    await act(async () => {
      endMissingOutcome = (await timeline.loadUntilMessage?.(MSG_NEVER, null)) ?? "older";
    });
    expect(endMissingOutcome).toBe("missing");
  });
});
