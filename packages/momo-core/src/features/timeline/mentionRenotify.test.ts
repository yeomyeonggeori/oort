import { describe, expect, it, vi } from "vitest";
import {
  createLocaleService,
  loadMessageCatalog,
  resolveLocaleContext,
  supportedLocales,
} from "../../i18n";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { ApiError, type Message, type RosterMember } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { parseInboxPage, type ServerInboxItem } from "../inbox/serverInbox";
import { makeDirectory } from "../workspace/directory";
import {
  RENOTIFY_MAX_AGE_MS,
  RENOTIFY_MIN_AGE_MS,
  MentionRenotifyClientStore,
  bodyHasOnlySingleTargetMention,
  buildMentionRenotifyInlineCopy,
  buildMentionRenotifyMenuItem,
  classifyMentionRenotifyError,
  evaluateMentionRenotify,
  evaluateMentionRenotifyVisibility,
  excludeRenotifiedEntry,
  isEntryExcludedByRenotify,
  isMentionRenotifyUnsupportedError,
  isRenotifyAgeEligible,
  mentionRenotifyScopeKey,
  parseMentionRenotifyResponse,
  resolveVisibleMentionRenotify,
} from "./mentionRenotify";

const WS = "01950000-0000-7000-8000-000000000001";
const CH = "01950000-0000-7000-8000-000000000010";
const SELF = "01950000-0000-7000-8000-000000000101";
const PEER = "01950000-0000-7000-8000-000000000102";
const OTHER = "01950000-0000-7000-8000-000000000103";
const AGENT = "01950000-0000-7000-8000-000000000104";
const MSG1 = "01950000-0000-7000-8000-000000001001";
const MSG2 = "01950000-0000-7000-8000-000000001002";
const ITEM1 = "01950000-0000-7000-8000-000000002001";

const NOW = Date.UTC(2026, 11, 16, 10, 0, 0);

function member(
  id: string,
  displayName: string,
  handle: string,
  kind: RosterMember["kind"] = "human"
): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind,
    displayName,
    handle,
    status: "active",
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

const DIR = makeDirectory([
  member(SELF, "작성자", "sender", "human"),
  member(PEER, "수신자", "recipient", "human"),
  member(OTHER, "참여자", "member3", "human"),
  member(AGENT, "에이전트", "agent1", "agent"),
]);

function msg(overrides: Partial<Message> = {}): Message {
  return {
    id: MSG1,
    channelId: CH,
    seq: 42,
    hlcTs: 42,
    hlcCount: 0,
    authorMemberId: SELF,
    type: "text",
    state: "sent",
    body: "@recipient 테스트 멘션 본문 확인 요청",
    props: { mention_member_ids: [PEER] },
    createdAtMs: NOW - RENOTIFY_MIN_AGE_MS - 60_000,
    ...overrides,
  };
}

function koLocale() {
  return createLocaleService({
    ...resolveLocaleContext("ko-KR", {
      languages: ["ko-KR"],
      timeZone: "Asia/Seoul",
      hourCycle: "h23",
    }),
    catalog: koCatalog,
  });
}

describe("mentionRenotify R1 eligibility (positive & negative controls)", () => {
  it("allows own public/private root text message mentioning one human within [24h, 7d)", () => {
    const at24h = evaluateMentionRenotify({
      message: msg({ createdAtMs: NOW - RENOTIFY_MIN_AGE_MS }),
      selfMemberId: SELF,
      channelKind: "public",
      directory: DIR,
      nowMs: NOW,
    });
    expect(at24h).toEqual({
      status: "available",
      targetMemberId: PEER,
      targetLabel: "recipient",
    });

    const justBefore7d = evaluateMentionRenotify({
      message: msg({ createdAtMs: NOW - RENOTIFY_MAX_AGE_MS + 1 }),
      selfMemberId: SELF,
      channelKind: "private",
      directory: DIR,
      nowMs: NOW,
    });
    expect(justBefore7d.status).toBe("available");
  });

  it("enforces exact 24h and 7d age boundaries", () => {
    expect(isRenotifyAgeEligible(NOW - RENOTIFY_MIN_AGE_MS + 1, NOW)).toBe("too_early");
    expect(isRenotifyAgeEligible(NOW - RENOTIFY_MIN_AGE_MS, NOW)).toBe("ok");
    expect(isRenotifyAgeEligible(NOW - RENOTIFY_MAX_AGE_MS + 1, NOW)).toBe("ok");
    expect(isRenotifyAgeEligible(NOW - RENOTIFY_MAX_AGE_MS, NOW)).toBe("too_old");
  });

  it("hides ineligible message kinds (other author, DM, archived, reply, quote, multi, agent, self, group)", () => {
    const hiddenCases: Array<[string, Parameters<typeof evaluateMentionRenotify>[0]]> = [
      ["other author", { message: msg({ authorMemberId: PEER }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["dm channel", { message: msg(), selfMemberId: SELF, channelKind: "dm", directory: DIR, nowMs: NOW }],
      ["archived channel", { message: msg(), selfMemberId: SELF, channelKind: "public", channelArchived: true, directory: DIR, nowMs: NOW }],
      ["unknown channelKind", { message: msg(), selfMemberId: SELF, channelKind: undefined, directory: DIR, nowMs: NOW }],
      ["thread reply", { message: msg({ rootId: MSG2 }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["quoted reply", { message: msg({ replyToId: MSG2 }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["deleted message", { message: msg({ state: "deleted" }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["failed message", { message: msg({ state: "failed" }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["non-text message", { message: msg({ type: "system" }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["no mentions", { message: msg({ props: {} }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["two humans", { message: msg({ props: { mention_member_ids: [PEER, OTHER] } }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["human + agent (checked before human filter)", { message: msg({ props: { mention_member_ids: [PEER, AGENT] } }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["agent only", { message: msg({ body: "@agent1 확인", props: { mention_member_ids: [AGENT] } }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["self mention", { message: msg({ body: "@sender 메모", props: { mention_member_ids: [SELF] } }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["unknown member fail-closed", { message: msg(), selfMemberId: SELF, channelKind: "public", directory: makeDirectory([member(SELF, "작성자", "sender")]), nowMs: NOW }],
      ["group @channel token", { message: msg({ body: "@recipient @channel 확인해요" }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["group @here token", { message: msg({ body: "@recipient @here 확인해요" }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["group @전체 Korean token", { message: msg({ body: "@recipient @전체 확인해요" }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
      ["unresolved extra @token", { message: msg({ body: "@recipient @ghost 확인해요" }), selfMemberId: SELF, channelKind: "public", directory: DIR, nowMs: NOW }],
    ];

    for (const [label, input] of hiddenCases) {
      expect(evaluateMentionRenotify(input), label).toEqual({ status: "hidden" });
    }
  });

  it("ignores email addresses while rejecting unresolved @ tokens", () => {
    const target = { id: PEER, handle: "recipient", displayName: "수신자" };
    expect(bodyHasOnlySingleTargetMention("@recipient send to dev@example.com", target)).toBe(true);
    expect(bodyHasOnlySingleTargetMention("@수신자 테스트 확인 요청", target)).toBe(true);
    expect(bodyHasOnlySingleTargetMention("@recipient <@channel>", target)).toBe(false);
    expect(bodyHasOnlySingleTargetMention("plain text without mention", target)).toBe(false);
  });

  it("returns disabled with exact reason for edited, already requested, too early, too old, and rate limited", () => {
    const locale = koLocale();

    const edited = evaluateMentionRenotify({
      message: msg({ state: "edited", editedAtMs: NOW - 10_000 }),
      selfMemberId: SELF,
      channelKind: "public",
      directory: DIR,
      nowMs: NOW,
    });
    expect(edited.status).toBe("disabled");
    expect(buildMentionRenotifyMenuItem(edited, locale, NOW)?.detail).toBe(
      "고친 글은 다시 알릴 수 없어요"
    );

    const already = evaluateMentionRenotify({
      message: msg(),
      selfMemberId: SELF,
      channelKind: "public",
      directory: DIR,
      nowMs: NOW,
      alreadyRequested: true,
    });
    const alreadyItem = buildMentionRenotifyMenuItem(already, locale, NOW);
    expect(alreadyItem?.title).toBe("다시 알렸어요");
    expect(alreadyItem?.detail).toBe("이 글은 이미 다시 알렸어요");
    expect(alreadyItem?.disabled).toBe(true);

    const early = evaluateMentionRenotify({
      message: msg({ createdAtMs: NOW - 60_000 }),
      selfMemberId: SELF,
      channelKind: "public",
      directory: DIR,
      nowMs: NOW,
    });
    expect(early.status === "disabled" && early.reason).toBe("too_early");
    expect(buildMentionRenotifyMenuItem(early, locale, NOW)?.warnDetail).toBe(true);

    const old = evaluateMentionRenotify({
      message: msg({ createdAtMs: NOW - RENOTIFY_MAX_AGE_MS }),
      selfMemberId: SELF,
      channelKind: "public",
      directory: DIR,
      nowMs: NOW,
    });
    expect(old.status === "disabled" && old.reason).toBe("too_old");

    const limited = evaluateMentionRenotify({
      message: msg(),
      selfMemberId: SELF,
      channelKind: "public",
      directory: DIR,
      nowMs: NOW,
      rateLimitUntilMs: NOW + 3_600_000,
    });
    expect(limited.status === "disabled" && limited.reason).toBe("rate_limited");
  });
});

describe("mentionRenotify R2 store (idempotency, privacy, scope isolation, stale response)", () => {
  it("reuses the exact same clientRequestId across double-tap and network failure retry", async () => {
    const store = new MentionRenotifyClientStore();
    const scopeKey = mentionRenotifyScopeKey({
      serverBase: "https://oort.example",
      workspaceId: WS,
      memberId: SELF,
    });
    store.activateScope(scopeKey);

    const sentKeys: string[] = [];
    let releaseFirst!: () => void;
    let attempt = 0;
    const send = vi.fn((key: string) => {
      sentKeys.push(key);
      attempt += 1;
      if (attempt === 1) {
        return new Promise<never>((_resolve, reject) => {
          releaseFirst = () => reject(new NetworkError("unreachable", 15_000));
        });
      }
      return Promise.resolve({
        status: "accepted" as const,
        messageId: MSG1,
        requestedAtMs: NOW,
        expiresAtMs: NOW + RENOTIFY_MIN_AGE_MS,
      });
    });

    const createId = vi.fn(() => "01950000-0000-7000-8000-aaaaaaaaaaaa");
    const first = store.submit({
      scopeKey,
      channelId: CH,
      messageId: MSG1,
      createId,
      send,
      now: () => NOW,
    });
    // Rapid second tap while in-flight must be ignored without issuing a second request.
    const secondTap = await store.submit({
      scopeKey,
      channelId: CH,
      messageId: MSG1,
      createId,
      send,
      now: () => NOW,
    });
    expect(secondTap).toBe("ignored");
    expect(send).toHaveBeenCalledTimes(1);

    releaseFirst();
    expect(await first).toBe("network_error");
    expect(store.getNotice(scopeKey, MSG1)?.phase).toBe("network_error");

    // Retry after disconnect must send the exact same clientRequestId.
    expect(
      await store.submit({
        scopeKey,
        channelId: CH,
        messageId: MSG1,
        createId,
        send,
        now: () => NOW,
      })
    ).toBe("accepted");
    expect(sentKeys).toEqual([
      "01950000-0000-7000-8000-aaaaaaaaaaaa",
      "01950000-0000-7000-8000-aaaaaaaaaaaa",
    ]);
    expect(createId).toHaveBeenCalledTimes(1);

    const copy = buildMentionRenotifyInlineCopy(
      store.getNotice(scopeKey, MSG1)!,
      koLocale(),
      NOW
    );
    expect(copy.text).toBe(
      "요청을 받았어요. 읽음이나 전달 여부는 알려드리지 않아요"
    );

    // Reopening the channel clears the one-line inline notice while keeping the menu disabled.
    store.clearChannelInlineNotices(scopeKey, CH);
    expect(store.getNotice(scopeKey, MSG1)).toBeNull();
    expect(store.isAlreadyRequested(scopeKey, MSG1)).toBe(true);
  });

  it("drops stale responses and isolates state on account/workspace switch", async () => {
    const store = new MentionRenotifyClientStore();
    const scopeA = mentionRenotifyScopeKey({
      serverBase: "https://oort.example",
      workspaceId: WS,
      memberId: SELF,
    });
    const scopeB = mentionRenotifyScopeKey({
      serverBase: "https://oort.example",
      workspaceId: WS,
      memberId: PEER,
    });
    store.activateScope(scopeA);

    let resolveInFlight!: (v: {
      status: "accepted";
      messageId: string;
      requestedAtMs: number;
      expiresAtMs: number;
    }) => void;
    const inflight = store.submit({
      scopeKey: scopeA,
      channelId: CH,
      messageId: MSG1,
      createId: () => "01950000-0000-7000-8000-bbbbbbbbbbbb",
      send: () =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
        }),
      now: () => NOW,
    });

    // Switch account before the request finishes.
    store.activateScope(scopeB);
    expect(store.getNotice(scopeB, MSG1)).toBeNull();
    expect(store.isAlreadyRequested(scopeB, MSG1)).toBe(false);

    // Late response for scopeA must be completely discarded.
    resolveInFlight({
      status: "accepted",
      messageId: MSG1,
      requestedAtMs: NOW,
      expiresAtMs: NOW + RENOTIFY_MIN_AGE_MS,
    });
    expect(await inflight).toBe("ignored");
    expect(store.getNotice(scopeB, MSG1)).toBeNull();
    expect(store.isAlreadyRequested(scopeB, MSG1)).toBe(false);
    expect(store.getNotice(scopeA, MSG1)).toBeNull();
  });

  it("drops stale success and failure responses even after A -> B -> A scope round-trip", async () => {
    const store = new MentionRenotifyClientStore();
    const scopeA = mentionRenotifyScopeKey({
      serverBase: "https://oort.example",
      workspaceId: WS,
      memberId: SELF,
    });
    const scopeB = mentionRenotifyScopeKey({
      serverBase: "https://oort.example",
      workspaceId: WS,
      memberId: PEER,
    });
    store.activateScope(scopeA);

    let resolveOldSuccess!: (v: {
      status: "accepted";
      messageId: string;
      requestedAtMs: number;
      expiresAtMs: number;
    }) => void;
    let rejectOldFailure!: (err: unknown) => void;

    const oldSuccess = store.submit({
      scopeKey: scopeA,
      channelId: CH,
      messageId: MSG1,
      createId: () => "01950000-0000-7000-8000-cccccccccccc",
      send: () =>
        new Promise((resolve) => {
          resolveOldSuccess = resolve;
        }),
      now: () => NOW,
    });
    const oldFailure = store.submit({
      scopeKey: scopeA,
      channelId: CH,
      messageId: MSG2,
      createId: () => "01950000-0000-7000-8000-dddddddddddd",
      send: () =>
        new Promise((_resolve, reject) => {
          rejectOldFailure = reject;
        }),
      now: () => NOW,
    });

    // Switch A -> B -> A before either original A request settles.
    store.activateScope(scopeB);
    store.activateScope(scopeA);

    resolveOldSuccess({
      status: "accepted",
      messageId: MSG1,
      requestedAtMs: NOW,
      expiresAtMs: NOW + RENOTIFY_MIN_AGE_MS,
    });
    rejectOldFailure(new ApiError(429, "limit", "rate_limit_exceeded", 600));

    expect(await oldSuccess).toBe("ignored");
    expect(await oldFailure).toBe("ignored");
    expect(store.getNotice(scopeA, MSG1)).toBeNull();
    expect(store.getNotice(scopeA, MSG2)).toBeNull();
    expect(store.isAlreadyRequested(scopeA, MSG1)).toBe(false);
    expect(store.getRateLimitUntilMs(scopeA, NOW)).toBeNull();
  });

  it("distinguishes requester rate limit (429), unsupported server (405/501/plain 404), and network error", () => {
    expect(
      classifyMentionRenotifyError(
        new ApiError(429, "limit", "rate_limit_exceeded", 600),
        NOW
      )
    ).toEqual({ kind: "rate_limited", retryAtMs: NOW + 600_000 });
    expect(
      classifyMentionRenotifyError(new NetworkError("timeout", 15_000), NOW)
    ).toEqual({ kind: "network_error" });
    expect(isMentionRenotifyUnsupportedError(new ApiError(405, "not allowed"))).toBe(true);
    expect(isMentionRenotifyUnsupportedError(new ApiError(404, "not found"))).toBe(true);
    expect(
      isMentionRenotifyUnsupportedError(
        new ApiError(404, "missing", "message_not_found")
      )
    ).toBe(false);
    expect(
      parseMentionRenotifyResponse({
        status: "accepted",
        messageId: MSG1,
        requestedAt: "2026-12-16T01:00:00.000000Z",
        expiresAt: "2026-12-17T01:00:00.000000Z",
      })?.messageId
    ).toBe(MSG1);
  });
});

describe("mentionRenotify R3 inbox projection & deduplication", () => {
  const sampleItem: ServerInboxItem = {
    id: ITEM1,
    kind: "mention",
    reasons: ["mention"],
    channel: { id: CH, name: "일반", kind: "public" },
    message: {
      id: MSG1,
      seq: 42,
      authorMemberId: SELF,
      preview: "@recipient 테스트 멘션 본문 확인 요청",
      deleted: false,
    },
    actorMemberId: SELF,
    createdAtMs: NOW - RENOTIFY_MIN_AGE_MS,
    readAtMs: null,
  };

  const renotifyWire = {
    inboxItemId: ITEM1,
    messageId: MSG1,
    channelId: CH,
    requesterMemberId: SELF,
    requestedAt: "2026-12-16T09:00:00.000000Z",
    expiresAt: "2026-12-17T09:00:00.000000Z",
  };

  it("parses mentionRenotify on first page and ignores absent/malformed payloads safely", () => {
    const parsed = parseInboxPage({
      items: [],
      nextCursor: null,
      unreadCount: 2,
      mentionRenotify: renotifyWire,
    });
    expect(parsed?.mentionRenotify?.inboxItemId).toBe(ITEM1);
    expect(parsed?.unreadCount).toBe(2);

    const legacy = parseInboxPage({ items: [], nextCursor: null, unreadCount: 1 });
    expect(legacy?.mentionRenotify).toBeUndefined();

    const malformed = parseInboxPage({
      items: [],
      nextCursor: null,
      unreadCount: 1,
      mentionRenotify: { inboxItemId: "" },
    });
    expect(malformed).not.toBeNull();
    expect(malformed?.mentionRenotify).toBeUndefined();
  });

  it("shows only for all/unread/mention filters and hides on expiry, read update, deletion, lost access, or legacy server", () => {
    const activeChannels = new Set([CH.toLowerCase()]);
    const parsed = parseInboxPage({
      items: [],
      nextCursor: null,
      unreadCount: 1,
      mentionRenotify: renotifyWire,
    })!.mentionRenotify!;

    for (const filter of ["all", "unread", "mention", "mentions"]) {
      expect(
        resolveVisibleMentionRenotify({
          source: "server",
          renotify: parsed,
          filter,
          nowMs: NOW,
          items: [sampleItem],
          readStatesByChannel: new Map([[CH.toLowerCase(), { lastReadSeq: 41 }]]),
          activeChannelIds: activeChannels,
          channelsLoaded: true,
        }),
        `visible on ${filter}`
      ).not.toBeNull();
    }

    for (const filter of ["dm", "thread", "reply", "task", "reminders", "needs-action", "agents"]) {
      expect(
        resolveVisibleMentionRenotify({
          source: "server",
          renotify: parsed,
          filter,
          nowMs: NOW,
          items: [sampleItem],
          readStatesByChannel: new Map([[CH.toLowerCase(), { lastReadSeq: 41 }]]),
          activeChannelIds: activeChannels,
          channelsLoaded: true,
        }),
        `hidden on ${filter}`
      ).toBeNull();
    }

    // Read on another device (read cursor advanced past message seq) -> hidden.
    expect(
      resolveVisibleMentionRenotify({
        source: "server",
        renotify: parsed,
        filter: "all",
        nowMs: NOW,
        items: [sampleItem],
        readStatesByChannel: new Map([[CH.toLowerCase(), { lastReadSeq: 42 }]]),
        activeChannelIds: activeChannels,
        channelsLoaded: true,
      })
    ).toBeNull();

    // Expired (24h elapsed) -> hidden.
    expect(
      resolveVisibleMentionRenotify({
        source: "server",
        renotify: parsed,
        filter: "all",
        nowMs: parsed.expiresAtMs,
        items: [sampleItem],
        readStatesByChannel: new Map(),
        activeChannelIds: activeChannels,
        channelsLoaded: true,
      })
    ).toBeNull();

    // Lost channel access -> hidden.
    expect(
      resolveVisibleMentionRenotify({
        source: "server",
        renotify: parsed,
        filter: "all",
        nowMs: NOW,
        items: [sampleItem],
        readStatesByChannel: new Map(),
        activeChannelIds: new Set(),
        channelsLoaded: true,
      })
    ).toBeNull();

    // Legacy server -> hidden.
    expect(
      resolveVisibleMentionRenotify({
        source: "composed",
        renotify: parsed,
        filter: "all",
        nowMs: NOW,
        items: [sampleItem],
        readStatesByChannel: new Map(),
        activeChannelIds: activeChannels,
        channelsLoaded: true,
      })
    ).toBeNull();

    // Deduplicates matching row across pagination pages.
    const visible = resolveVisibleMentionRenotify({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: activeChannels,
      channelsLoaded: true,
    });
    const deduped = excludeRenotifiedEntry(
      [
        { itemId: "other-item", messageId: MSG2 },
        { itemId: ITEM1, messageId: MSG1 },
      ],
      visible
    );
    expect(deduped).toHaveLength(1);
    expect(deduped[0].itemId).toBe("other-item");
  });

  it("fails closed when channels are unloaded, offline, access-unverified, or access-lost without leaking previews back to regular rows", () => {
    const CH_OTHER = "01950000-0000-7000-8000-000000000099";
    const activeChannels = new Set([CH.toLowerCase(), CH_OTHER.toLowerCase()]);
    const parsed = parseInboxPage({
      items: [],
      nextCursor: null,
      unreadCount: 2,
      mentionRenotify: renotifyWire,
    })!.mentionRenotify!;
    const rows = [
      { itemId: ITEM1, messageId: MSG1, channelId: CH },
      { itemId: "same-channel-item", messageId: MSG2, channelId: CH },
      { itemId: "other-channel-item", messageId: "01950000-0000-7000-8000-000000001099", channelId: CH_OTHER },
    ];

    // Channels not yet loaded -> fail-closed hidden and renotified row suppressed from regular list.
    const unloaded = evaluateMentionRenotifyVisibility({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: new Set(),
      channelsLoaded: false,
      online: true,
      accessVerified: true,
    });
    expect(unloaded.status).toBe("hidden");
    expect(unloaded.status === "hidden" && unloaded.reason).toBe("access_unverified");
    expect(unloaded.visible).toBeNull();
    expect(excludeRenotifiedEntry(rows, unloaded.excludeFromList).map((r) => r.itemId)).toEqual([
      "same-channel-item",
      "other-channel-item",
    ]);

    // Offline -> hidden and renotified row does NOT fall back into regular list.
    const offline = evaluateMentionRenotifyVisibility({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: activeChannels,
      channelsLoaded: true,
      online: false,
      accessVerified: true,
    });
    expect(offline.status).toBe("hidden");
    expect(offline.status === "hidden" && offline.reason).toBe("offline");
    expect(excludeRenotifiedEntry(rows, offline.excludeFromList).map((r) => r.itemId)).toEqual([
      "same-channel-item",
      "other-channel-item",
    ]);

    // Refetch/permission error -> accessVerified: false -> hidden and renotified row suppressed.
    const failed = evaluateMentionRenotifyVisibility({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: activeChannels,
      channelsLoaded: true,
      online: true,
      accessVerified: false,
    });
    expect(failed.status).toBe("hidden");
    expect(failed.status === "hidden" && failed.reason).toBe("access_unverified");
    expect(excludeRenotifiedEntry(rows, failed.excludeFromList).map((r) => r.itemId)).toEqual([
      "same-channel-item",
      "other-channel-item",
    ]);

    // Lost channel access -> hidden AND all cached rows from that lost-access channel are suppressed.
    const lost = evaluateMentionRenotifyVisibility({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: new Set([CH_OTHER.toLowerCase()]),
      channelsLoaded: true,
      online: true,
      accessVerified: true,
    });
    expect(lost.status).toBe("hidden");
    expect(lost.status === "hidden" && lost.reason).toBe("access_lost");
    expect(excludeRenotifiedEntry(rows, lost.excludeFromList).map((r) => r.itemId)).toEqual([
      "other-channel-item",
    ]);

    // High 2: Lost channel access overlapping with offline or access_unverified MUST still suppress the entire channel.
    const lostAndOffline = evaluateMentionRenotifyVisibility({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: new Set([CH_OTHER.toLowerCase()]),
      channelsLoaded: true,
      online: false,
      accessVerified: true,
    });
    expect(lostAndOffline.status).toBe("hidden");
    expect(lostAndOffline.excludeFromList?.suppressChannel).toBe(true);
    expect(
      excludeRenotifiedEntry(rows, lostAndOffline.excludeFromList).map((r) => r.itemId)
    ).toEqual(["other-channel-item"]);

    const lostAndUnverified = evaluateMentionRenotifyVisibility({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: new Set([CH_OTHER.toLowerCase()]),
      channelsLoaded: true,
      online: true,
      accessVerified: false,
    });
    expect(lostAndUnverified.status).toBe("hidden");
    expect(lostAndUnverified.excludeFromList?.suppressChannel).toBe(true);
    expect(
      excludeRenotifiedEntry(rows, lostAndUnverified.excludeFromList).map((r) => r.itemId)
    ).toEqual(["other-channel-item"]);

    // High 2: Confirmed access loss stays suppressed across channels-unloaded/offline/error until re-allowed.
    const confirmedLostSet = new Set([CH.toLowerCase()]);
    const confirmedLostWhileUnloaded = evaluateMentionRenotifyVisibility({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: new Set(),
      channelsLoaded: false,
      online: false,
      accessVerified: false,
      confirmedAccessLostChannelIds: confirmedLostSet,
    });
    expect(confirmedLostWhileUnloaded.status).toBe("hidden");
    expect(confirmedLostWhileUnloaded.excludeFromList?.suppressChannel).toBe(true);
    expect(
      excludeRenotifiedEntry(rows, confirmedLostWhileUnloaded.excludeFromList, confirmedLostSet).map(
        (r) => r.itemId
      )
    ).toEqual(["other-channel-item"]);
    expect(
      isEntryExcludedByRenotify(rows[1], confirmedLostWhileUnloaded.excludeFromList, confirmedLostSet)
    ).toBe(true);
    expect(
      isEntryExcludedByRenotify(rows[2], confirmedLostWhileUnloaded.excludeFromList, confirmedLostSet)
    ).toBe(false);

    // High 2 (r3): Even when /inbox updated first (exclusion=null, suppressedChannelIds empty),
    // checking the selected row's channel against accessibleChannelIds still excludes lost channels
    // while keeping rows whose channel remains accessible.
    const latestAccessible = new Set([CH_OTHER.toLowerCase()]);
    expect(isEntryExcludedByRenotify(rows[1], null, new Set(), latestAccessible)).toBe(true);
    expect(isEntryExcludedByRenotify(rows[2], null, new Set(), latestAccessible)).toBe(false);
    expect(isEntryExcludedByRenotify(rows[1], null, new Set(), null)).toBe(false);

    // Re-allowed (online + accessVerified + channelsLoaded + channel back in activeChannelIds) clears suppression.
    const restored = evaluateMentionRenotifyVisibility({
      source: "server",
      renotify: parsed,
      filter: "all",
      nowMs: NOW,
      items: [sampleItem],
      readStatesByChannel: new Map(),
      activeChannelIds: activeChannels,
      channelsLoaded: true,
      online: true,
      accessVerified: true,
      confirmedAccessLostChannelIds: confirmedLostSet,
    });
    expect(restored.status).toBe("visible");
    expect(restored.excludeFromList).not.toBeNull();
    expect(restored.excludeFromList?.suppressChannel).toBe(false);
    expect(excludeRenotifiedEntry(rows, restored.excludeFromList).map((r) => r.itemId)).toEqual([
      "same-channel-item",
      "other-channel-item",
    ]);
  });

  it("formats all mention re-notification copy across all 7 supported locales", async () => {
    for (const loc of supportedLocales) {
      const catalog = await loadMessageCatalog(loc);
      const svc = createLocaleService({
        ...resolveLocaleContext(loc, {
          languages: [loc],
          timeZone: "UTC",
          hourCycle: "h23",
        }),
        catalog,
      });
      expect(svc.formatMessage("timeline.renotify.action").trim().length).toBeGreaterThan(0);
      expect(svc.formatMessage("timeline.renotify.accepted").trim().length).toBeGreaterThan(0);
      expect(svc.formatMessage("inbox.renotify.sectionTitle").trim().length).toBeGreaterThan(0);
      expect(
        svc.formatMessage("inbox.renotify.metaLine", { name: "Sender", time: "11:05" }).trim().length
      ).toBeGreaterThan(0);
    }
  });
});
