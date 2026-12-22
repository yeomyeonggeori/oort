import { afterEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import { ApiError } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import { settingsRequest } from "./api";
import {
  DELIVERY_LOG_LIMIT,
  DELIVERY_REDELIVER_WINDOW_MS,
  DESTINATION_MAX_LENGTH,
  EVENT_SUBSCRIPTION_KINDS,
  OUTBOUND_EVENT_SCOPE_SUPPORTED,
  OUTBOUND_SERVER_OORT_EVENT_KINDS,
  OUTBOUND_STAGE1_EVENT_KINDS,
  UNVERIFIED_CREATE_MESSAGE,
  canRedeliverDelivery,
  createEventSubscription,
  deliveryFailureLine,
  deliveryFromWire,
  destinationError,
  destinationProblem,
  disabledReasonLine,
  eventKindLabel,
  eventKindPayload,
  eventKindsLabel,
  eventSubscriptionErrorMessage,
  eventSubscriptionState,
  eventSubscriptionStatus,
  filterVisibleSubscriptions,
  formatDisabledReason,
  formatEventKindPayload,
  formatSubscriptionError,
  formatSubscriptionStatus,
  hasBodyEgress,
  isBodyIncludedForKind,
  isEventSubscriptionKind,
  isSelectableSubscriptionChannel,
  listEventSubscriptionDeliveries,
  listEventSubscriptions,
  maskSubscriptionDestination,
  nextSelectedChannelIds,
  normalizeDestination,
  offeredOutboundEventKinds,
  sealedProviderOfUrl,
  sortEventSubscriptions,
  type EventSubscription,
  type SelectableChannel,
} from "./eventSubscriptions";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    settingsRequest: vi.fn(),
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

const WORKSPACE = "019f94e3-0000-7000-8000-000000000001";

function row(overrides: Partial<EventSubscription> = {}): EventSubscription {
  return {
    id: "019f94e3-1111-7000-8000-000000000001",
    workspaceId: WORKSPACE,
    url: "https://hooks.example.com/oort",
    eventKinds: ["mention"],
    enabled: true,
    deliveryFailureCount: 0,
    createdAtMs: 1_770_000_000_000,
    updatedAtMs: 1_770_000_000_000,
    ...overrides,
  };
}

describe("outbound wire boundaries (#7470)", () => {
  it.each([
    "https://hooks.slack.com./services/T111/B222/FIXTURETOKEN1234",
    "https://discord.com./api/webhooks/123456789012345678/FIXTURETOKEN1234",
    "https://discord.com/api/%77ebhooks/123456789012345678/FIXTURETOKEN1234",
    "https://hooks.example.com/https://hooks.slack.com/services/T111/B222/FIXTURETOKEN1234",
    "https://hooks.example.com/?target=https://discord.com/api/webhooks/123456789012345678/FIXTURETOKEN1234",
  ])("High 1: provider aliases stay out of plaintext creates and legacy displays (%s)", async (url) => {
    expect(maskSubscriptionDestination(url, "oort")).not.toContain("FIXTURETOKEN");
    await expect(createEventSubscription(WORKSPACE, { url, eventKinds: ["mention"] }))
      .rejects.toBeInstanceOf(WireShapeError);
    expect(settingsRequest).not.toHaveBeenCalled();
  });

  it("High 1: the secondary URL field cannot retain an unmasked provider URL in the list cache", async () => {
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscriptions: [{ ...row(), urlMasked: "https://hooks.slack.com/services/T111/B222/FIXTURETOKEN1234" }],
    });
    const parsed = await listEventSubscriptions(WORKSPACE);
    expect(JSON.stringify(parsed)).not.toContain("FIXTURETOKEN");
  });

  it("High 2: private access requires a current member even when a cached channel is present", () => {
    const channel: SelectableChannel = {
      id: "private", kind: "private", workspaceId: WORKSPACE, memberIds: ["previous"],
    };
    const sub = row({ scope: "channels", channelIds: [channel.id] });
    expect(isSelectableSubscriptionChannel(channel, undefined, WORKSPACE)).toBe(false);
    expect(filterVisibleSubscriptions([sub], [channel], true, undefined)).toEqual([]);
    expect(filterVisibleSubscriptions([sub], [channel], true, "previous")).toEqual([sub]);
  });

  it("High 3: only an explicit boolean marks an orphan and a disabled row keeps its recorded reason", async () => {
    const dto = { ...row(), format: "oort", createdBy: "creator", updatedBy: "admin" };
    for (const [fields, expected] of [
      [{}, "enabled"],
      [{ ownerOrphaned: null }, "enabled"],
      [{ ownerOrphaned: false }, "enabled"],
      [{ ownerOrphaned: true }, "owner_orphaned"],
      [{ enabled: false, disabledReason: "destination_gone" }, "auto_disabled"],
      [{ enabled: false, ownerOrphaned: true, disabledReason: "private_channel_admin_absent" }, "auto_disabled"],
      [{ enabled: false, disabledReason: "owner_orphaned" }, "needs_review"],
    ] as const) {
      vi.mocked(settingsRequest).mockResolvedValueOnce({ eventSubscriptions: [{ ...dto, ...fields }] });
      const [parsed] = await listEventSubscriptions(WORKSPACE);
      expect(eventSubscriptionState(parsed)).toBe(expected);
    }
    for (const ownerOrphaned of ["false", "true", 1, {}]) {
      vi.mocked(settingsRequest).mockResolvedValueOnce({ eventSubscriptions: [{ ...dto, ownerOrphaned }] });
      await expect(listEventSubscriptions(WORKSPACE)).rejects.toBeInstanceOf(WireShapeError);
    }
  });
});

describe("destination validation", () => {
  it("accepts a public https destination and trims it", () => {
    expect(normalizeDestination("  https://hooks.example.com/oort  ")).toBe(
      "https://hooks.example.com/oort"
    );
    expect(destinationError("https://hooks.example.com/oort")).toBeNull();
  });

  it("keeps http, which the server accepts outside production", () => {
    // The client must not invent a gate the server does not have: the SSRF and
    // https-in-production rules are server-side, and refusing http here would
    // block a self-hosted staging destination the server would have taken.
    expect(destinationProblem("http://hooks.internal.example/oort")).toBeNull();
  });

  /**
   * RED PROOF 1 — credentials in the destination.
   *
   * `new URL("https://svc:s3cr3t@hooks.example.com/oort")` parses happily, so a
   * validator built on parse-success alone stores a third-party password in a
   * plaintext column and then PRINTS it in the subscription list, on the one
   * panel whose entire discipline is that secrets are shown once and never
   * again. Deleting the `username || password` branch in `destinationProblem`
   * makes exactly this assertion fail.
   */
  it("refuses a destination carrying an embedded credential", () => {
    expect(destinationProblem("https://svc:s3cr3t@hooks.example.com/oort")).toBe(
      "credentials"
    );
    expect(destinationProblem("https://svc@hooks.example.com/oort")).toBe(
      "credentials"
    );
    expect(normalizeDestination("https://svc:s3cr3t@hooks.example.com/oort")).toBeNull();
    expect(destinationError("https://svc:s3cr3t@hooks.example.com/oort")).toContain(
      "서명 비밀"
    );
  });

  it("refuses a fragment, a foreign scheme, an empty draft and an over-long one", () => {
    expect(destinationProblem("https://hooks.example.com/oort#tail")).toBe("fragment");
    expect(destinationProblem("ftp://hooks.example.com/oort")).toBe("scheme");
    expect(destinationProblem("javascript:alert(1)")).toBe("scheme");
    expect(destinationProblem("   ")).toBe("empty");
    expect(destinationProblem("hooks.example.com/oort")).toBe("unparsable");
    const long = `https://hooks.example.com/${"a".repeat(DESTINATION_MAX_LENGTH)}`;
    expect(destinationProblem(long)).toBe("too_long");
  });

  it("measures length in bytes, not code points", () => {
    // The column check is `length(url) BETWEEN 1 AND 2048` on a text column, and
    // a Korean path segment is 3 bytes per syllable. Counting characters would
    // let a draft through that the server refuses with a 400.
    const korean = `https://hooks.example.com/${"경".repeat(700)}`;
    expect(korean.length).toBeLessThan(DESTINATION_MAX_LENGTH);
    expect(destinationProblem(korean)).toBe("too_long");
  });

  /**
   * RED PROOF 3 (corrected, design review #1203 M4) — the gate was already
   * right and the SENTENCE was wrong.
   *
   * `destinationProblem` measures bytes because the column and the server do
   * (`value.utf8.count`), and the original proof for that still stands above.
   * What nothing asserted was the copy: it said "2048자", so a Korean path that
   * is 683 characters long got refused by a rule about characters. In a
   * codebase where mixed Korean and English is the default the two units are
   * three times apart, and a limit stated in the wrong unit is not a limit
   * anyone can plan against. Putting "자" back in this message fails here.
   */
  it("states the length limit in the unit it actually measures", () => {
    const korean = `https://hooks.example.com/${"경".repeat(700)}`;
    const message = destinationError(korean);
    expect(message).toContain(`${DESTINATION_MAX_LENGTH}바이트`);
    expect(message).not.toContain(`${DESTINATION_MAX_LENGTH}자`);
    // And it says why 683 자 tripped a 2048 limit, rather than leaving that a
    // surprise the reader has to reverse-engineer.
    expect(message).toContain("3바이트");
  });

  it("gives every problem its own next step", () => {
    const messages = [
      "",
      "hooks.example.com",
      "ftp://hooks.example.com",
      "https://a:b@hooks.example.com",
      "https://hooks.example.com/#x",
    ].map((raw) => destinationError(raw));
    expect(new Set(messages).size).toBe(messages.length);
    for (const message of messages) expect(message).toBeTruthy();
  });
});

describe("subscription state", () => {
  /**
   * RED PROOF 2 — a row that is off with no reason recorded.
   *
   * The wire makes `disabledReason` optional, and the disable check only
   * requires `NOT enabled`. A mapping that treats "not enabled" as "an admin
   * turned it off" (the obvious two-branch version) tells an operator a person
   * did this, sending them to look for who instead of re-enabling or deleting.
   * Collapsing the default branch of `eventSubscriptionState` into
   * `disabled_by_admin` fails this test and nothing else.
   */
  it("does not blame an admin for a stop nobody recorded", () => {
    expect(eventSubscriptionState(row({ enabled: false }))).toBe("needs_review");
    expect(eventSubscriptionStatus(row({ enabled: false }))).toEqual({
      tone: "danger",
      label: "상태 확인 필요",
    });
    expect(disabledReasonLine(row({ enabled: false }))).toContain("기록되지 않았어요");

    // An unknown future reason lands in the same honest bucket, not in a
    // silently wrong one. `destination_gone` is now an official auto-disabled
    // reason (ADR-0233 D7 / #6714 · #6951).
    const future = row({ enabled: false, disabledReason: "unknown_future_reason" });
    expect(eventSubscriptionState(future)).toBe("needs_review");
    expect(
      eventSubscriptionState(row({ enabled: false, disabledReason: "destination_gone" }))
    ).toBe("auto_disabled");
    expect(
      eventSubscriptionState(row({ enabled: false, disabledReason: "consecutive_failures" }))
    ).toBe("auto_disabled");
    expect(
      eventSubscriptionState(row({ enabled: false, disabledReason: "private_channel_admin_absent" }))
    ).toBe("auto_disabled");
    expect(
      eventSubscriptionState(row({ enabled: true, ownerOrphaned: true }))
    ).toBe("owner_orphaned");
  });

  it("separates the admin stop from the automatic one", () => {
    const admin = row({ enabled: false, disabledReason: "disabled_by_admin" });
    const auto = row({
      enabled: false,
      disabledReason: "server_5xx_threshold",
      deliveryFailureCount: 3,
    });
    expect(eventSubscriptionStatus(admin)).toEqual({ tone: "muted", label: "관리자 중지" });
    expect(eventSubscriptionStatus(auto)).toEqual({ tone: "warn", label: "자동 중지" });
    expect(disabledReasonLine(auto)).toContain("0으로 돌아가요");
    expect(eventSubscriptionStatus(row())).toEqual({ tone: "ok", label: "사용 중" });
    expect(disabledReasonLine(row())).toBeNull();
  });

  it("states a failure streak only when there is one", () => {
    expect(deliveryFailureLine(0)).toBeNull();
    expect(deliveryFailureLine(3)).toBe("연속 전송 실패 3회");
  });

  it("orders newest first and holds still on a tie", () => {
    const a = row({ id: "aaa", createdAtMs: 5 });
    const b = row({ id: "bbb", createdAtMs: 9 });
    const c = row({ id: "ccc", createdAtMs: 5 });
    expect(sortEventSubscriptions([a, b, c]).map((r) => r.id)).toEqual([
      "bbb",
      "aaa",
      "ccc",
    ]);
    // Pure: the caller's array is not reordered under it.
    expect([a, b, c].map((r) => r.id)).toEqual(["aaa", "bbb", "ccc"]);
  });
});

describe("event kinds", () => {
  it("names the three the server accepts", () => {
    expect([...EVENT_SUBSCRIPTION_KINDS]).toEqual([
      "mention",
      "approval_request",
      "work.status_changed",
    ]);
    expect(eventKindsLabel(["mention", "work.status_changed"])).toBe(
      "멘션 · 작업 상태 변경"
    );
    expect(isEventSubscriptionKind("mention")).toBe(true);
    expect(isEventSubscriptionKind("channel.created")).toBe(false);
  });

  /**
   * A kind this build does not know still has to reach the screen: this panel
   * exists to say what leaves the workspace, and a label that dropped the
   * unknown entry would understate exactly that.
   */
  it("renders an unknown kind as itself rather than dropping it", () => {
    expect(eventKindLabel("channel.created")).toBe("channel.created");
    expect(eventKindsLabel(["mention", "channel.created"])).toBe(
      "멘션 · channel.created"
    );
  });

  it("says which events carry the message body", () => {
    expect(eventKindPayload("mention").content).toContain("본문");
    expect(eventKindPayload("approval_request").content).toContain("본문");
    expect(eventKindPayload("work.status_changed").content).toContain(
      "메시지 본문은 들어 있지 않아요"
    );
  });

  /**
   * RED PROOF 4 (design review #1203 H1) — an enumeration is read as a complete
   * list, so an incomplete one in a complete list's grammar lies.
   *
   * Two ways the first version got this wrong, both of which this test catches:
   * `mention_member_ids` — who was mentioned, the most personal field after the
   * body itself — was on the wire and not in the sentence; and 멘션 named
   * 채널/작성자 while 승인 요청 stayed silent about the identical fields, which
   * reads as "승인 요청 does not send those".
   *
   * Dropping the mention clause, or letting one kind describe its identifiers
   * while another does not, fails here and nowhere else.
   */
  it("names every field the trigger puts on the wire, in one grammar", () => {
    const mention = eventKindPayload("mention");
    const approval = eventKindPayload("approval_request");
    const work = eventKindPayload("work.status_changed");

    // 033_event_subscription.sql: both message projections carry the mention
    // list — `mention_member_ids` directly, `props` as the whole bag.
    expect(mention.content).toContain("멘션된 멤버 ID");
    expect(approval.content).toContain("멘션된 멤버 ID");

    // The same identifiers, named by both, in the same clause shape.
    for (const payload of [mention, approval]) {
      expect(payload.identifiers).toContain("채널");
      expect(payload.identifiers).toContain("작성자");
      expect(payload.identifiers).toContain("순번");
    }

    // No kind gets to skip the identifier clause: silence is what made the two
    // message kinds read as if they sent different things.
    for (const kind of EVENT_SUBSCRIPTION_KINDS) {
      const payload = eventKindPayload(kind);
      expect(payload.content).toMatch(/나가요\./);
      expect(payload.identifiers).toMatch(/ID.*함께 붙어요\.$/);
    }

    // 작업 상태 변경 says its own full set, message body explicitly excluded.
    for (const fact of ["도구 이름", "종료 코드", "종료 사유", "시작·끝 시각"]) {
      expect(work.content).toContain(fact);
    }
    // 12/12, not 11/12: `resumed_from_session_id` rides along too (R2 N-R1).
    for (const id of ["작업 세션", "이어받은 세션", "채널", "스레드", "멤버"]) {
      expect(work.identifiers).toContain(id);
    }
  });
});

describe("failure copy", () => {
  const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
  const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

  it("names the action and the next move for every status", () => {
    expect(eventSubscriptionErrorMessage(ko, "load", new ApiError(403, "nope"))).toContain(
      "소유자나 관리자"
    );
    expect(eventSubscriptionErrorMessage(ko, "delete", new ApiError(404, "gone"))).toBe(
      "구독을 지우지 못했어요. 이 구독은 이미 바뀌었거나 지워졌어요. 목록을 다시 불러오세요."
    );
    expect(eventSubscriptionErrorMessage(ko, "create", new ApiError(400, "bad"))).toContain(
      "공개 https"
    );
    expect(eventSubscriptionErrorMessage(ko, "enable", new ApiError(429, "slow"))).toContain(
      "잠시 뒤에"
    );
  });

  it("never leaks the wire message from a mapped status", () => {
    const wire = "event subscriptions require a human admin";
    expect(eventSubscriptionErrorMessage(ko, "create", new ApiError(403, wire))).not.toContain(
      wire
    );
  });

  /**
   * A create that answered 2xx with a body this client could not verify is not
   * "try again": the row may exist and its signing secret is already gone for
   * good, so the sentence has to say to reconcile the list first.
   */
  it("treats an unverifiable create as its own outcome", () => {
    expect(eventSubscriptionErrorMessage(ko, "create", new WireShapeError())).toBe(
      UNVERIFIED_CREATE_MESSAGE
    );
    expect(eventSubscriptionErrorMessage(ko, "create", new WireShapeError())).toContain(
      "다시 받을 수 없으니"
    );
    // Every other action keeps the plain reload instruction.
    expect(eventSubscriptionErrorMessage(ko, "load", new WireShapeError())).toContain(
      "목록을 다시 불러오세요"
    );
  });

  it("resolves NetworkError through the active dictionary instead of leaking diagnostic English", () => {
    const unreachable = new NetworkError("unreachable", 15_000);
    expect(eventSubscriptionErrorMessage(ko, "load", unreachable)).toBe(
      "구독 목록을 불러오지 못했어요. 서버에 닿지 못했어요. 주소와 네트워크를 확인하고 다시 시도해 주세요."
    );
    expect(eventSubscriptionErrorMessage(en, "load", unreachable)).toContain(
      "We couldn't reach the server."
    );
    expect(eventSubscriptionErrorMessage(ko, "load", unreachable)).not.toContain(
      "Network unreachable"
    );

    const timeout = new NetworkError("timeout", 15_000);
    expect(eventSubscriptionErrorMessage(ko, "create", timeout)).toBe(
      "구독을 만들지 못했어요. 서버가 15초 안에 응답하지 않았어요. 주소와 네트워크를 확인하고 다시 시도해 주세요."
    );
    expect(eventSubscriptionErrorMessage(ko, "create", timeout)).not.toContain(
      "Network timeout"
    );
  });
});

describe("ADR-0233 D2~D9 outbound notifications contract (#7470)", () => {
  const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
  const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

  it("enforces Slack and Discord official webhook hosts and rejects disallowed variants", () => {
    // Positive controls (matching engine snowflake 10..22 digits and token >= 8 chars)
    expect(
      destinationProblem("https://hooks.slack.com/services/T123/B456/secretToken99", "slack")
    ).toBeNull();
    expect(
      destinationProblem(
        "https://discord.com/api/webhooks/123456789012345678/secretToken99",
        "discord"
      )
    ).toBeNull();
    expect(
      destinationProblem(
        "https://discord.com/api/v10/webhooks/123456789012345678/secretToken99",
        "discord"
      )
    ).toBeNull();

    // Negative controls
    expect(
      destinationProblem("https://hooks.slack-gov.com/services/T123/B456/secretToken99", "slack")
    ).toBe("slack_host");
    expect(
      destinationProblem("https://evil.example.com/services/T123/B456/secretToken99", "slack")
    ).toBe("slack_host");
    expect(
      destinationProblem("https://discordapp.com/api/webhooks/123456789012345678/secretToken99", "discord")
    ).toBe("discord_host");
    expect(
      destinationProblem("https://canary.discord.com/api/webhooks/123456789012345678/secretToken99", "discord")
    ).toBe("discord_host");
    expect(
      destinationProblem("https://ptb.discord.com/api/webhooks/123456789012345678/secretToken99", "discord")
    ).toBe("discord_host");
    // Too-short Discord snowflake ID (< 10 digits) is rejected to match engine outbound.rs.
    expect(
      destinationProblem("https://discord.com/api/webhooks/123456/secretToken99", "discord")
    ).toBe("discord_host");

    // High 1: Slack/Discord bearer URLs are refused under oort (and cross-provider) formats.
    expect(
      destinationProblem("https://hooks.slack.com/services/T123/B456/secretToken99", "oort")
    ).toBe("use_slack_format");
    expect(
      destinationProblem(
        "https://discord.com/api/webhooks/123456789012345678/secretToken99",
        "oort"
      )
    ).toBe("use_discord_format");
    expect(
      destinationProblem(
        "https://discord.com/api/webhooks/123456789012345678/secretToken99",
        "slack"
      )
    ).toBe("use_discord_format");
    expect(
      destinationProblem("https://hooks.slack.com/services/T123/B456/secretToken99", "discord")
    ).toBe("use_slack_format");
  });

  it("masks Slack and Discord destinations to host + last 4 chars only, including legacy oort rows", () => {
    const slackUrl = "https://hooks.slack.com/services/T0001/B0002/SUPERSECRETABCD";
    const maskedSlack = maskSubscriptionDestination(slackUrl, "slack");
    expect(maskedSlack).toBe("hooks.slack.com/…ABCD");
    expect(maskedSlack).not.toContain("SUPERSECRET");

    const discordUrl = "https://discord.com/api/webhooks/123456789012345678/MYSECRETWXYZ";
    const maskedDiscord = maskSubscriptionDestination(discordUrl, "discord");
    expect(maskedDiscord).toBe("discord.com/…WXYZ");
    expect(maskedDiscord).not.toContain("MYSECRET");

    // Legacy oort rows storing a Slack/Discord webhook URL must also be masked.
    expect(maskSubscriptionDestination(slackUrl, "oort")).toBe("hooks.slack.com/…ABCD");
    expect(maskSubscriptionDestination(discordUrl, "oort")).toBe("discord.com/…WXYZ");
    // Short tokens (< 8 chars) mask completely to host/…
    expect(
      maskSubscriptionDestination("https://hooks.slack.com/services/T01/B02/short", "slack")
    ).toBe("hooks.slack.com/…");

    // High 1: extra characters between host and last 4 chars are never echoed; only canonical masks are rebuilt.
    expect(
      maskSubscriptionDestination("hooks.slack.com/EXTRA_LEAK••••ABCD", "slack")
    ).toBe("hooks.slack.com/…");
    expect(
      maskSubscriptionDestination(
        "hooks.slack.com/EXTRA_LEAK••••ABCD",
        "slack",
        "hooks.slack.com/EXTRA_LEAK••••ABCD"
      )
    ).not.toContain("EXTRA_LEAK");
    expect(
      maskSubscriptionDestination("hooks.slack.com/••••ABCD", "slack", "hooks.slack.com/••••ABCD")
    ).toBe("hooks.slack.com/••••ABCD");
    expect(sealedProviderOfUrl("hooks.slack.com/services/T111/B222/SECRET9999")).toBe("slack");
    expect(
      sealedProviderOfUrl("discord.com/api/webhooks/123456789012345678/SECRET9999")
    ).toBe("discord");
  });

  it("excludes DM, group DM, confidential, archived, foreign-workspace, and non-member private channels", () => {
    const me = "member-admin-1";
    const otherWs = "019f94e3-0000-7000-8000-000000000099";
    const channels: SelectableChannel[] = [
      { id: "c-pub", workspaceId: WORKSPACE, kind: "public", name: "general", archivedAtMs: undefined },
      { id: "c-priv-in", workspaceId: WORKSPACE, kind: "private", name: "ops", memberIds: [me] },
      { id: "c-priv-out", workspaceId: WORKSPACE, kind: "private", name: "secret-ops", memberIds: ["other-admin"] },
      { id: "c-dm", workspaceId: WORKSPACE, kind: "dm", name: "dm" },
      { id: "c-gdm", workspaceId: WORKSPACE, kind: "group_dm" as SelectableChannel["kind"], name: "gdm" },
      { id: "c-conf", workspaceId: WORKSPACE, kind: "public", name: "board", confidential: true },
      { id: "c-arch", workspaceId: WORKSPACE, kind: "public", name: "old", archivedAtMs: 1_700_000_000_000 },
      { id: "c-foreign-ws", workspaceId: otherWs, kind: "public", name: "other-ws-general" },
      { id: "c-missing-ws", kind: "public", name: "missing-ws-general" },
    ];
    const allowedWithoutWs = channels
      .slice(0, 7)
      .filter((c) => isSelectableSubscriptionChannel(c, me));
    expect(allowedWithoutWs.map((c) => c.id)).toEqual(["c-pub", "c-priv-in"]);

    // High 2: passing current workspaceId excludes foreign-workspace and workspace-less channels.
    const allowedForWs = channels.filter((c) =>
      isSelectableSubscriptionChannel(c, me, WORKSPACE)
    );
    expect(allowedForWs.map((c) => c.id)).toEqual(["c-pub", "c-priv-in"]);
  });

  it("allows multi-select for public channels but enforces single-channel selection for private", () => {
    const all: Pick<SelectableChannel, "id" | "kind">[] = [
      { id: "pub-1", kind: "public" },
      { id: "pub-2", kind: "public" },
      { id: "priv-1", kind: "private" },
    ];
    let selected = nextSelectedChannelIds([], all[0], all);
    selected = nextSelectedChannelIds(selected, all[1], all);
    expect(selected).toEqual(["pub-1", "pub-2"]);

    // Selecting a private channel replaces public selections with the single private channel.
    selected = nextSelectedChannelIds(selected, all[2], all);
    expect(selected).toEqual(["priv-1"]);

    // Selecting a public channel clears the private channel.
    selected = nextSelectedChannelIds(selected, all[0], all);
    expect(selected).toEqual(["pub-1"]);
  });

  it("hides channel-scoped subscriptions until accessible workspace channels are confirmed, even when channelKind is omitted", () => {
    const me = "member-admin-1";
    const channels: SelectableChannel[] = [
      { id: "pub-1", workspaceId: WORKSPACE, kind: "public", name: "general", memberIds: [] },
      { id: "priv-in", workspaceId: WORKSPACE, kind: "private", name: "ops", memberIds: [me] },
      // Engine GET /channels emits memberIds: [] for non-DM channels; membership is already enforced by the endpoint.
      { id: "priv-empty-roster", workspaceId: WORKSPACE, kind: "private", name: "sec-ops", memberIds: [] },
    ];
    const subs: EventSubscription[] = [
      row({ id: "s-ws", scope: "workspace" }),
      row({ id: "s-priv-in", scope: "channels", channelIds: ["priv-in"], channelKind: "private" }),
      row({ id: "s-priv-empty-roster", scope: "channels", channelIds: ["priv-empty-roster"] }),
      row({ id: "s-priv-out", scope: "channels", channelIds: ["priv-out"], channelKind: "private" }),
      row({ id: "s-omitted-kind-out", scope: "channels", channelIds: ["priv-out"] }),
      row({ id: "s-empty-channels", scope: "channels", channelIds: [] }),
      row({ id: "s-pub", scope: "channels", channelIds: ["pub-1"] }),
    ];

    // Fail-closed while channels are not loaded/errored: ALL channel-scoped rows are hidden (including omitted channelKind).
    expect(filterVisibleSubscriptions(subs, [], false, me).map((s) => s.id)).toEqual(["s-ws"]);

    // Loaded: workspace + confirmed public + confirmed member private (both explicit & empty memberIds) survive;
    // non-member private (with or without channelKind) and empty channelIds are 0.
    expect(filterVisibleSubscriptions(subs, channels, true, me).map((s) => s.id)).toEqual([
      "s-ws",
      "s-priv-in",
      "s-priv-empty-roster",
      "s-pub",
    ]);

    // High 2: channels with missing or foreign workspaceId cannot authorize subscriptions.
    const unverifiedWsChannels: SelectableChannel[] = [
      { id: "pub-1", kind: "public", name: "missing-ws", memberIds: [] },
      {
        id: "priv-in",
        workspaceId: "019f94e3-0000-7000-8000-000000000099",
        kind: "private",
        name: "foreign-ws",
        memberIds: [me],
      },
    ];
    expect(
      filterVisibleSubscriptions(subs, unverifiedWsChannels, true, me).map((s) => s.id)
    ).toEqual(["s-ws"]);
  });

  it("separates body-included kinds from ID-only kinds and never includes body for signal.*", () => {
    expect(OUTBOUND_STAGE1_EVENT_KINDS).toContain("message.created");
    expect(OUTBOUND_STAGE1_EVENT_KINDS).toContain("signal.received");

    // Mention & approval always include body even when includeBody is false.
    expect(isBodyIncludedForKind("mention", false)).toBe(true);
    expect(isBodyIncludedForKind("approval_request", false)).toBe(true);

    // New message.created is off by default, on only when explicitly enabled.
    expect(isBodyIncludedForKind("message.created", false)).toBe(false);
    expect(isBodyIncludedForKind("message.created", true)).toBe(true);

    // Signal & other metadata-only events never include body even when includeBody is true.
    expect(isBodyIncludedForKind("signal.received", true)).toBe(false);
    expect(isBodyIncludedForKind("work.status_changed", true)).toBe(false);
    expect(isBodyIncludedForKind("subscription.disabled", true)).toBe(false);

    expect(hasBodyEgress({ eventKinds: ["message.created"], includeBody: false })).toBe(false);
    expect(hasBodyEgress({ eventKinds: ["message.created"], includeBody: true })).toBe(true);
    expect(hasBodyEgress({ eventKinds: ["mention"], includeBody: false })).toBe(true);
  });

  it("strips unexpected body/secret fields from delivery log rows and gates 7-day failed redelivery on finishedAtMs and enabled state", () => {
    const now = 1_770_000_000_000;
    const wire = {
      id: "d-1",
      subscriptionId: "s-1",
      eventKind: "message.created",
      outcome: "failed",
      attempts: 8,
      httpStatus: 502,
      durationMs: 145,
      failureClass: "server_error",
      createdAtMs: now - 8 * 24 * 60 * 60 * 1000,
      finishedAtMs: now - 1000,
      body: "SECRET_MESSAGE_BODY_LEAK",
      secret: "whsec_leak",
      url: "https://hooks.slack.com/services/T/B/LEAK",
    };
    const parsed = deliveryFromWire(wire);
    expect(JSON.stringify(parsed)).not.toContain("SECRET_MESSAGE_BODY_LEAK");
    expect(JSON.stringify(parsed)).not.toContain("whsec_leak");
    expect(JSON.stringify(parsed)).not.toContain("hooks.slack.com");
    expect(DELIVERY_LOG_LIMIT).toBe(50);

    // Positive: created >7d ago, but terminal failure (finishedAtMs) is within 7 days on enabled subscription.
    expect(canRedeliverDelivery(parsed, { nowMs: now, subscriptionEnabled: true })).toBe(true);
    // Exact 7-day boundary inclusive (age === DELIVERY_REDELIVER_WINDOW_MS -> allowed).
    expect(
      canRedeliverDelivery(
        { ...parsed, finishedAtMs: now - DELIVERY_REDELIVER_WINDOW_MS },
        { nowMs: now, subscriptionEnabled: true }
      )
    ).toBe(true);
    // Exact 7-day boundary exclusive (age === DELIVERY_REDELIVER_WINDOW_MS + 1 -> blocked).
    expect(
      canRedeliverDelivery(
        { ...parsed, finishedAtMs: now - DELIVERY_REDELIVER_WINDOW_MS - 1 },
        { nowMs: now, subscriptionEnabled: true }
      )
    ).toBe(false);
    // Missing finishedAtMs (not yet terminally failed) -> blocked.
    expect(
      canRedeliverDelivery(
        { ...parsed, finishedAtMs: undefined },
        { nowMs: now, subscriptionEnabled: true }
      )
    ).toBe(false);
    // Paused/disabled subscription -> blocked (engine returns 409).
    expect(canRedeliverDelivery(parsed, { nowMs: now, subscriptionEnabled: false })).toBe(false);
    expect(canRedeliverDelivery({ ...parsed, outcome: "delivered" }, now)).toBe(false);
    expect(canRedeliverDelivery({ ...parsed, test: true }, now)).toBe(false);
    // 409 error on redeliver maps to paused-subscription message.
    expect(formatSubscriptionError(ko, "redeliver", new ApiError(409, "disabled"))).toContain(
      "다시 켜세요"
    );
  });

  it("blocks wrong-format and incomplete-scope requests with 0 wire calls, and verifies create response against request", async () => {
    const slackUrl = "https://hooks.slack.com/services/T0001/B0002/SUPERSECRET9999";
    const discordUrl = "https://discord.com/api/webhooks/123456789012345678/MYSECRETWXYZ";

    // High 1: Slack/Discord URL under oort format must NOT call the network.
    await expect(
      createEventSubscription(WORKSPACE, {
        url: slackUrl,
        format: "oort",
        eventKinds: ["mention"],
      })
    ).rejects.toBeInstanceOf(WireShapeError);
    await expect(
      createEventSubscription(WORKSPACE, {
        url: discordUrl,
        format: "oort",
        eventKinds: ["mention"],
      })
    ).rejects.toBeInstanceOf(WireShapeError);
    // High 3: incomplete channel scope must NOT silently widen to workspace.
    await expect(
      createEventSubscription(WORKSPACE, {
        url: "https://hooks.example.com/oort",
        format: "oort",
        scope: "channels",
        channelIds: [],
        eventKinds: ["mention"],
      })
    ).rejects.toBeInstanceOf(WireShapeError);
    expect(settingsRequest).not.toHaveBeenCalled();

    // Positive: valid Slack create sends format:"slack" and accepts server masked destination.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscription: {
        id: "sub-slack-1",
        workspaceId: WORKSPACE,
        format: "slack",
        url: "hooks.slack.com/••••9999",
        urlMasked: "hooks.slack.com/••••9999",
        eventKinds: ["mention"],
        enabled: true,
        deliveryFailureCount: 0,
        createdAtMs: 1_770_000_000_000,
        updatedAtMs: 1_770_000_000_000,
      },
    });
    const createdSlack = await createEventSubscription(WORKSPACE, {
      url: slackUrl,
      format: "slack",
      eventKinds: ["mention"],
    });
    expect(createdSlack.eventSubscription.format).toBe("slack");
    expect(createdSlack.eventSubscription.url).toBe("hooks.slack.com/••••9999");
    expect(settingsRequest).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(
      (vi.mocked(settingsRequest).mock.calls[0]?.[1]?.body as string) ?? "{}"
    );
    expect(sentBody).toEqual({
      url: slackUrl,
      eventKinds: ["mention"],
      enabled: true,
      format: "slack",
    });

    // Negative: server echoes plaintext URL for Slack -> rejected as WireShapeError.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscription: {
        id: "sub-slack-leak",
        workspaceId: WORKSPACE,
        format: "slack",
        url: slackUrl,
        eventKinds: ["mention"],
        enabled: true,
        deliveryFailureCount: 0,
        createdAtMs: 1_770_000_000_000,
        updatedAtMs: 1_770_000_000_000,
      },
    });
    await expect(
      createEventSubscription(WORKSPACE, {
        url: slackUrl,
        format: "slack",
        eventKinds: ["mention"],
      })
    ).rejects.toBeInstanceOf(WireShapeError);

    // Negative: server returns wrong format (oort instead of slack) -> rejected.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscription: {
        id: "sub-wrong-fmt",
        workspaceId: WORKSPACE,
        format: "oort",
        url: "hooks.slack.com/••••9999",
        eventKinds: ["mention"],
        enabled: true,
        deliveryFailureCount: 0,
        createdAtMs: 1_770_000_000_000,
        updatedAtMs: 1_770_000_000_000,
      },
    });
    await expect(
      createEventSubscription(WORKSPACE, {
        url: slackUrl,
        format: "slack",
        eventKinds: ["mention"],
      })
    ).rejects.toBeInstanceOf(WireShapeError);

    // Negative: server widens channel scope to workspace -> rejected.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscription: {
        id: "sub-widened",
        workspaceId: WORKSPACE,
        format: "oort",
        url: "https://hooks.example.com/oort",
        eventKinds: ["mention"],
        scope: "workspace",
        enabled: true,
        deliveryFailureCount: 0,
        createdAtMs: 1_770_000_000_000,
        updatedAtMs: 1_770_000_000_000,
      },
      secret: "whsec_should_not_return",
      signatureVersion: "v1",
      algorithm: "HMAC-SHA256",
    });
    await expect(
      createEventSubscription(WORKSPACE, {
        url: "https://hooks.example.com/oort",
        format: "oort",
        scope: "channels",
        channelIds: ["ch-1"],
        eventKinds: ["mention"],
      })
    ).rejects.toBeInstanceOf(WireShapeError);

    // Negative: server flips includeBody on when requested off -> rejected.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscription: {
        id: "sub-body-flip",
        workspaceId: WORKSPACE,
        format: "oort",
        url: "https://hooks.example.com/oort",
        eventKinds: ["message.created"],
        includeBody: true,
        enabled: true,
        deliveryFailureCount: 0,
        createdAtMs: 1_770_000_000_000,
        updatedAtMs: 1_770_000_000_000,
      },
      secret: "whsec_should_not_return",
      signatureVersion: "v1",
      algorithm: "HMAC-SHA256",
    });
    await expect(
      createEventSubscription(WORKSPACE, {
        url: "https://hooks.example.com/oort",
        format: "oort",
        eventKinds: ["message.created"],
        includeBody: false,
      })
    ).rejects.toBeInstanceOf(WireShapeError);

    // High 1: extra characters between host and last 4 chars in masked Slack response -> rejected.
    for (const badMasked of [
      "hooks.slack.com/EXTRA••••9999",
      "hooks.slack.com/••••EXTRA9999",
      "hooks.slack.com/T0001/B0002/9999",
    ]) {
      vi.mocked(settingsRequest).mockResolvedValueOnce({
        eventSubscription: {
          id: "sub-slack-bad-mask",
          workspaceId: WORKSPACE,
          format: "slack",
          url: badMasked,
          urlMasked: badMasked,
          eventKinds: ["mention"],
          enabled: true,
          deliveryFailureCount: 0,
          createdAtMs: 1_770_000_000_000,
          updatedAtMs: 1_770_000_000_000,
        },
      });
      await expect(
        createEventSubscription(WORKSPACE, {
          url: slackUrl,
          format: "slack",
          eventKinds: ["mention"],
        })
      ).rejects.toBeInstanceOf(WireShapeError);
    }

    // High 1: valid urlMasked paired with leaked extra chars in url -> rejected.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscription: {
        id: "sub-slack-url-leak",
        workspaceId: WORKSPACE,
        format: "slack",
        url: "hooks.slack.com/LEAK••••9999",
        urlMasked: "hooks.slack.com/••••9999",
        eventKinds: ["mention"],
        enabled: true,
        deliveryFailureCount: 0,
        createdAtMs: 1_770_000_000_000,
        updatedAtMs: 1_770_000_000_000,
      },
    });
    await expect(
      createEventSubscription(WORKSPACE, {
        url: slackUrl,
        format: "slack",
        eventKinds: ["mention"],
      })
    ).rejects.toBeInstanceOf(WireShapeError);

    // High 3: explicit unknown format/scope with same URL & valid secret -> rejected (never coerced to oort/workspace).
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscription: {
        id: "sub-unknown-fields",
        workspaceId: WORKSPACE,
        format: "teams",
        scope: "dm_all",
        url: "https://hooks.example.com/oort",
        eventKinds: ["mention"],
        enabled: true,
        deliveryFailureCount: 0,
        createdAtMs: 1_770_000_000_000,
        updatedAtMs: 1_770_000_000_000,
      },
      secret: "whsec_unknown_format_must_not_return",
      signatureVersion: "v1",
      algorithm: "HMAC-SHA256",
    });
    await expect(
      createEventSubscription(WORKSPACE, {
        url: "https://hooks.example.com/oort",
        format: "oort",
        eventKinds: ["mention"],
      })
    ).rejects.toBeInstanceOf(WireShapeError);

    // High 3 positive control: older server omitting format and scope on oort workspace create still succeeds.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscription: {
        id: "sub-legacy-omitted",
        workspaceId: WORKSPACE,
        url: "https://hooks.example.com/oort",
        eventKinds: ["mention"],
        enabled: true,
        deliveryFailureCount: 0,
        createdAtMs: 1_770_000_000_000,
        updatedAtMs: 1_770_000_000_000,
      },
      secret: "whsec_legacy_ok",
      signatureVersion: "v1",
      algorithm: "HMAC-SHA256",
    });
    const legacyCreated = await createEventSubscription(WORKSPACE, {
      url: "https://hooks.example.com/oort",
      format: "oort",
      eventKinds: ["mention"],
    });
    expect(legacyCreated.eventSubscription.format).toBe("oort");
    expect(legacyCreated.eventSubscription.scope).toBe("workspace");
    expect(legacyCreated.secret).toBe("whsec_legacy_ok");
  });

  it("caps delivery list at 50 rows when server returns 51 rows, rebuilds malformed masked Slack URLs, and rejects unknown explicit format/scope on list", async () => {
    const now = 1_770_000_000_000;
    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({
      id: `d-${i + 1}`,
      subscriptionId: "s-1",
      eventKind: "mention",
      outcome: "delivered",
      attempts: 1,
      httpStatus: 200,
      durationMs: 30,
      createdAtMs: now - i * 1000,
      finishedAtMs: now - i * 1000,
      body: `SHOULD_BE_STRIPPED_${i}`,
    }));
    vi.mocked(settingsRequest).mockResolvedValueOnce({ deliveries: fiftyOne });
    const result = await listEventSubscriptionDeliveries(WORKSPACE, "s-1");
    expect(result).toHaveLength(50);
    expect(JSON.stringify(result)).not.toContain("SHOULD_BE_STRIPPED");

    // Legacy oort row carrying a Slack URL is masked on list ingress too; malformed masked strings strip extra chars.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscriptions: [
        {
          id: "sub-legacy-slack",
          workspaceId: WORKSPACE,
          format: "oort",
          url: "https://hooks.slack.com/services/T111/B222/LEGACYSECRET8888",
          eventKinds: ["mention"],
          enabled: true,
          deliveryFailureCount: 0,
          createdAtMs: now,
          updatedAtMs: now,
        },
        {
          id: "sub-malformed-mask",
          workspaceId: WORKSPACE,
          format: "slack",
          url: "hooks.slack.com/MIDDLE_LEAK••••8888",
          urlMasked: "hooks.slack.com/MIDDLE_LEAK••••8888",
          eventKinds: ["mention"],
          enabled: true,
          deliveryFailureCount: 0,
          createdAtMs: now - 10,
          updatedAtMs: now - 10,
        },
      ],
    });
    const subs = await listEventSubscriptions(WORKSPACE);
    expect(subs[0]?.url).toBe("hooks.slack.com/…8888");
    expect(subs[1]?.url).toBe("hooks.slack.com/…");
    expect(JSON.stringify(subs)).not.toContain("LEGACYSECRET");
    expect(JSON.stringify(subs)).not.toContain("MIDDLE_LEAK");

    // High 3: list rejects explicit unknown format or scope instead of coercing to oort/workspace.
    vi.mocked(settingsRequest).mockResolvedValueOnce({
      eventSubscriptions: [
        {
          id: "sub-unknown-scope",
          workspaceId: WORKSPACE,
          format: "oort",
          scope: "dm_all",
          url: "https://hooks.example.com/oort",
          eventKinds: ["mention"],
          enabled: true,
          deliveryFailureCount: 0,
          createdAtMs: now,
          updatedAtMs: now,
        },
      ],
    });
    await expect(listEventSubscriptions(WORKSPACE)).rejects.toBeInstanceOf(WireShapeError);
  });

  it("describes actual per-format payload fields and clarifies 24h overlap sends two signatures, not secrets", () => {
    const oortApproval = formatEventKindPayload(ko, "approval_request", false, "oort");
    const slackApproval = formatEventKindPayload(ko, "approval_request", false, "slack");
    const discordApproval = formatEventKindPayload(ko, "approval_request", false, "discord");

    expect(oortApproval.content).toContain("속성 전체가 나가요");
    expect(slackApproval.content).toContain("속성 전체는 보내지 않아요");
    expect(discordApproval.content).toContain("속성 전체는 보내지 않아요");
    expect(slackApproval.identifiers).not.toContain("작성자");

    // Rotation wording must state two signatures are sent, never secrets themselves.
    expect(ko("outboundNotifications.action.rotateQuestion")).toContain("서명");
    expect(ko("outboundNotifications.secret.overlapNote")).toContain("서명");
    expect(ko("outboundNotifications.secret.overlapNote")).toContain("비밀 자체는 보내지 않아요");
    expect(en("outboundNotifications.secret.overlapNote")).toContain("signatures");
    expect(en("outboundNotifications.secret.overlapNote")).not.toMatch(/[가-힣]/);
  });

  it("distinguishes owner-orphaned vs auto-disabled in localized status and reason copy", () => {
    const orphaned = row({ enabled: true, ownerOrphaned: true });
    const gone = row({ enabled: false, disabledReason: "destination_gone" });
    const noChannelAdmin = row({ enabled: false, disabledReason: "no_channel_admin" });
    expect(formatSubscriptionStatus(ko, orphaned).label).toBe("주인 없음");
    expect(formatSubscriptionStatus(ko, gone).label).toBe("자동 꺼짐");
    expect(eventSubscriptionState(noChannelAdmin)).toBe("auto_disabled");
    expect(formatSubscriptionStatus(ko, noChannelAdmin).label).toBe("자동 꺼짐");
    expect(formatDisabledReason(ko, orphaned)).toContain("관리자");
    expect(formatDisabledReason(ko, gone)).toContain("410/404");
    expect(formatDisabledReason(ko, noChannelAdmin)).toBe(
      ko("outboundNotifications.reason.adminAbsent")
    );

    // English copy has zero Hangul characters.
    const enText = [
      formatSubscriptionStatus(en, orphaned).label,
      formatSubscriptionStatus(en, gone).label,
      formatSubscriptionStatus(en, noChannelAdmin).label,
      formatDisabledReason(en, orphaned) ?? "",
      formatDisabledReason(en, gone) ?? "",
      formatDisabledReason(en, noChannelAdmin) ?? "",
    ].join(" ");
    expect(enText).not.toMatch(/[가-힣]/);
  });

  it("enables extended scope by default and narrows offered kinds to live server contracts per format", () => {
    expect(OUTBOUND_EVENT_SCOPE_SUPPORTED).toBe(true);
    expect(offeredOutboundEventKinds("oort")).toEqual(OUTBOUND_SERVER_OORT_EVENT_KINDS);
    expect(offeredOutboundEventKinds("oort")).toEqual([
      "mention",
      "approval_request",
      "work.status_changed",
      "message.created",
      "approval.resolved",
      "subscription.disabled",
    ]);
    expect(offeredOutboundEventKinds("slack")).toEqual(EVENT_SUBSCRIPTION_KINDS);
    expect(offeredOutboundEventKinds("discord")).toEqual(EVENT_SUBSCRIPTION_KINDS);
    expect(offeredOutboundEventKinds("oort", false)).toEqual(EVENT_SUBSCRIPTION_KINDS);
  });
});
