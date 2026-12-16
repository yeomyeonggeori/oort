import { describe, expect, it } from "vitest";
import enExternalJson from "../../i18n/catalogs/en-US/externalWebhooks.json";
import esExternalJson from "../../i18n/catalogs/es-419/externalWebhooks.json";
import frExternalJson from "../../i18n/catalogs/fr-FR/externalWebhooks.json";
import jaExternalJson from "../../i18n/catalogs/ja-JP/externalWebhooks.json";
import koExternalJson from "../../i18n/catalogs/ko-KR/externalWebhooks.json";
import zhHansExternalJson from "../../i18n/catalogs/zh-Hans/externalWebhooks.json";
import zhHantExternalJson from "../../i18n/catalogs/zh-Hant/externalWebhooks.json";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import { ApiError } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import {
  eventKindLabel,
  eventSubscriptionState,
  eventSubscriptionStatus,
  sortEventSubscriptions,
  type EventSubscription,
} from "../settings/eventSubscriptions";
import { parseInstallations, webhookModeName, webhookStatusChip } from "./model";
import * as readonlyApi from "./readonlyApi";
import {
  canViewExternalWebhooks,
  collectRestrictedChannelIds,
  externalWebhookErrorKey,
  filterVisibleIncomingAddresses,
  filterVisibleOutgoingNotifications,
  incomingAddressStatusKey,
  incomingReceiptOutcomeKey,
  incomingRejectionReasonKey,
  incomingWebhookModeKey,
  isExternalWebhookAuthDenied,
  outgoingDeliveryOutcomeKey,
  outgoingDisabledReasonKey,
  outgoingEventKindKey,
  outgoingFailureClassKey,
  outgoingFormatKey,
  outgoingNotificationState,
  outgoingNotificationStatusKey,
  parseIncomingAddresses,
  parseIncomingReceipts,
  parseOutgoingDeliveries,
  parseOutgoingNotifications,
  sanitizeOutgoingDestination,
  WEBHOOK_RECENT_HISTORY_LIMIT,
} from "./readonlyStatus";

const EXTERNAL_CATALOGS: Readonly<Record<string, Record<string, string>>> = {
  "ko-KR": koExternalJson,
  "en-US": enExternalJson,
  "ja-JP": jaExternalJson,
  "zh-Hans": zhHansExternalJson,
  "zh-Hant": zhHantExternalJson,
  "es-419": esExternalJson,
  "fr-FR": frExternalJson,
};

const WS_A = "019f9b10-0000-7000-8000-000000000001";
const WS_B = "019f9b10-0000-7000-8000-000000000002";
const CH_PUBLIC = "019f9b10-0000-7000-8000-000000000201";
const CH_PRIVATE_IN = "019f9b10-0000-7000-8000-000000000202";
const CH_PRIVATE_OUT = "019f9b10-0000-7000-8000-000000000203";
const CH_DM = "019f9b10-0000-7000-8000-000000000204";
const CH_PUBLIC_UNJOINED = "019f9b10-0000-7000-8000-000000000205";
const CH_ARCHIVED = "019f9b10-0000-7000-8000-000000000206";
const INST_1 = "019f9b10-0000-7000-8000-0000000009a1";
const SUB_1 = "019f9b10-0000-7000-8000-0000000008b1";

const SECRET_MARKER = "whsec_" + "0".repeat(32);
const SLACK_SECRET_URL = [
  "https://hooks.slack.com",
  "services",
  "0".repeat(8),
  "0".repeat(8),
  "0".repeat(16),
].join("/");
const DISCORD_SECRET_URL = [
  "https://discord.com",
  "api",
  "webhooks",
  "0".repeat(10),
  "0".repeat(24),
].join("/");
const INCOMING_SECRET_URL = "/hooks/" + "0".repeat(24);
const GENERIC_PATH_SECRET = "0".repeat(24);
const BODY_MARKER = "CONFIDENTIAL_MESSAGE_BODY_SHOULD_NEVER_LEAK";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

describe("canViewExternalWebhooks (role gate)", () => {
  it("allows human owner and admin once roster is ready, refuses non-admins, pending rosters, and 401/403 roster errors", () => {
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: "owner" })).toBe(true);
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: "admin" })).toBe(true);
    expect(
      canViewExternalWebhooks({ rosterReady: true, rosterError: null, memberKind: "human", role: "owner" })
    ).toBe(true);
    // Negative controls: non-admin assigned member, guest, agent, unresolved roster
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: "member" })).toBe(false);
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: "guest" })).toBe(false);
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "agent", role: "admin" })).toBe(false);
    expect(canViewExternalWebhooks({ rosterReady: false, memberKind: "human", role: "owner" })).toBe(false);
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: undefined })).toBe(false);
    // High 2: stale owner/admin role MUST be invalidated when latest roster refresh returned 403 or 401
    expect(
      canViewExternalWebhooks({
        rosterReady: true,
        rosterError: new ApiError(403, "workspace membership required"),
        memberKind: "human",
        role: "owner",
      })
    ).toBe(false);
    expect(
      canViewExternalWebhooks({
        rosterReady: true,
        rosterError: new ApiError(401, "session expired"),
        memberKind: "human",
        role: "admin",
      })
    ).toBe(false);
    expect(isExternalWebhookAuthDenied(new ApiError(403, "forbidden"))).toBe(true);
    expect(isExternalWebhookAuthDenied(new ApiError(401, "unauthorized"))).toBe(true);
    expect(isExternalWebhookAuthDenied(new ApiError(500, "server error"))).toBe(false);
  });
});

describe("web parity with existing incoming & outgoing models", () => {
  it("matches web parseInstallations ordering, mode labels, and status tones on shared incoming fixtures", () => {
    const wire = {
      installations: [
        {
          id: "019f9b10-0000-7000-8000-0000000000a1",
          channelId: CH_PUBLIC,
          authorMemberId: "019f9b10-0000-7000-8000-000000000101",
          mode: "native",
          label: "외부 수신 A",
          status: "active",
          createdAtMs: 1_754_700_000_000,
          updatedAtMs: 1_754_700_000_000,
        },
        {
          id: "019f9b10-0000-7000-8000-0000000000a2",
          channelId: CH_PUBLIC,
          authorMemberId: "019f9b10-0000-7000-8000-000000000101",
          mode: "slack_compatible",
          label: "모니터링",
          status: "revoked",
          createdAtMs: 1_754_800_000_000,
          updatedAtMs: 1_754_800_000_000,
        },
      ],
    };

    const webRows = parseInstallations(wire);
    const phoneRows = parseIncomingAddresses(wire, WS_A);

    expect(phoneRows.map((r) => r.id)).toEqual(webRows.map((r) => r.id));
    for (let i = 0; i < webRows.length; i++) {
      expect(ko(incomingWebhookModeKey(phoneRows[i].mode))).toBe(
        webhookModeName(webRows[i].mode)
      );
      expect(incomingAddressStatusKey(phoneRows[i].ingressStatus).tone).toBe(
        webhookStatusChip(webRows[i].status).tone
      );
    }
  });

  it("matches web eventSubscriptions ordering, state, status labels, and event kind labels on shared outgoing fixtures", () => {
    const baseSub = (overrides: Partial<EventSubscription>): EventSubscription => ({
      id: "019f9b10-0000-7000-8000-000000000801",
      workspaceId: WS_A,
      url: "https://receiver.example.test/events",
      eventKinds: ["mention", "approval_request", "work.status_changed"],
      enabled: true,
      deliveryFailureCount: 0,
      createdAtMs: 1_770_000_000_000,
      updatedAtMs: 1_770_000_000_000,
      ...overrides,
    });

    const fixtures: EventSubscription[] = [
      baseSub({ id: "019f9b10-0000-7000-8000-000000000801", createdAtMs: 1000, enabled: true }),
      baseSub({
        id: "019f9b10-0000-7000-8000-000000000802",
        createdAtMs: 3000,
        enabled: false,
        disabledReason: "disabled_by_admin",
      }),
      baseSub({
        id: "019f9b10-0000-7000-8000-000000000803",
        createdAtMs: 2000,
        enabled: false,
        disabledReason: "server_5xx_threshold",
        deliveryFailureCount: 5,
      }),
      baseSub({
        id: "019f9b10-0000-7000-8000-000000000804",
        createdAtMs: 1500,
        enabled: false,
      }),
    ];

    const webSorted = sortEventSubscriptions(fixtures);
    const phoneParsed = parseOutgoingNotifications({ eventSubscriptions: fixtures }, WS_A);

    expect(phoneParsed.map((r) => r.id)).toEqual(webSorted.map((r) => r.id));
    for (let i = 0; i < webSorted.length; i++) {
      expect(phoneParsed[i].state).toBe(eventSubscriptionState(webSorted[i]));
      const webChip = eventSubscriptionStatus(webSorted[i]);
      const phoneChip = outgoingNotificationStatusKey(phoneParsed[i].state);
      expect(phoneChip.tone).toBe(webChip.tone);
      expect(ko(phoneChip.labelKey)).toBe(webChip.label);
    }

    for (const kind of ["mention", "approval_request", "work.status_changed"]) {
      const key = outgoingEventKindKey(kind);
      expect(key).not.toBeNull();
      expect(ko(key!)).toBe(eventKindLabel(kind));
    }
    expect(outgoingEventKindKey("future.custom.event")).toBeNull();

    // v0.1.48 ADR-0233 D7 automatic disable reasons
    expect(outgoingNotificationState({ enabled: false, disabledReason: "destination_gone" })).toBe("auto_disabled");
    expect(outgoingNotificationState({ enabled: false, disabledReason: "consecutive_failures" })).toBe("auto_disabled");
    expect(outgoingDisabledReasonKey({ enabled: false, disabledReason: "destination_gone" })).toBe(
      "externalWebhooks.outgoing.reasonDestinationGone"
    );
    expect(outgoingDisabledReasonKey({ enabled: false, disabledReason: "consecutive_failures" })).toBe(
      "externalWebhooks.outgoing.reasonConsecutive"
    );
  });
});

describe("recent history cap (50) and rejection vs delivery failure distinction", () => {
  it("caps incoming receipts and outgoing deliveries at 50 newest-first records", () => {
    const rawReceipts = Array.from({ length: 65 }, (_, index) => ({
      id: `rcpt-${String(index).padStart(3, "0")}`,
      installationId: INST_1,
      receivedAtMs: 1_770_000_000_000 + index * 1000,
      outcome: index % 3 === 0 ? "rejected" : "accepted",
      rejectionCode: index % 3 === 0 ? "payload_too_large" : undefined,
      httpStatus: index % 3 === 0 ? 413 : 200,
      payloadBytes: 1024 + index,
      redactedCount: index % 2,
      body: BODY_MARKER,
      secret: SECRET_MARKER,
    }));

    const receipts = parseIncomingReceipts({ receipts: rawReceipts }, INST_1);
    expect(WEBHOOK_RECENT_HISTORY_LIMIT).toBe(50);
    expect(receipts).toHaveLength(50);
    expect(receipts[0].id).toBe("rcpt-064");
    expect(receipts[49].id).toBe("rcpt-015");
    expect(JSON.stringify(receipts)).not.toContain(BODY_MARKER);
    expect(JSON.stringify(receipts)).not.toContain(SECRET_MARKER);

    const rawDeliveries = Array.from({ length: 62 }, (_, index) => ({
      id: `dlv-${String(index).padStart(3, "0")}`,
      subscriptionId: SUB_1,
      eventKind: "mention",
      test: false,
      outcome: index % 4 === 0 ? "failed" : "delivered",
      attempts: index % 4 === 0 ? 8 : 1,
      httpStatus: index % 4 === 0 ? 502 : 200,
      durationMs: 85 + index,
      failureClass: index % 4 === 0 ? "server_error" : undefined,
      createdAtMs: 1_770_000_000_000 + index * 1000,
      body: BODY_MARKER,
      url: SLACK_SECRET_URL,
      secret: SECRET_MARKER,
    }));

    const deliveries = parseOutgoingDeliveries({ deliveries: rawDeliveries }, SUB_1);
    expect(deliveries).toHaveLength(50);
    expect(deliveries[0].id).toBe("dlv-061");
    expect(deliveries[49].id).toBe("dlv-012");
    expect(JSON.stringify(deliveries)).not.toContain(BODY_MARKER);
    expect(JSON.stringify(deliveries)).not.toContain(SLACK_SECRET_URL);
    expect(JSON.stringify(deliveries)).not.toContain(SECRET_MARKER);
  });

  it("distinguishes rejected incoming receipts from failed outgoing deliveries in both ko-KR and en-US", () => {
    const rejectedReceipt = incomingReceiptOutcomeKey("rejected");
    const failedDelivery = outgoingDeliveryOutcomeKey("failed");

    expect(rejectedReceipt.labelKey).not.toBe(failedDelivery.labelKey);
    expect(ko(rejectedReceipt.labelKey)).toBe("받기 거절");
    expect(ko(failedDelivery.labelKey)).toBe("보내기 실패");
    expect(en(rejectedReceipt.labelKey)).toBe("Receive rejected");
    expect(en(failedDelivery.labelKey)).toBe("Delivery failed");

    expect(ko(incomingRejectionReasonKey("paused"))).toContain("거절");
    expect(ko(outgoingFailureClassKey("timeout"))).toContain("시간 초과");
  });
});

describe("secret, body, secret-URL redaction, private channel, and cross-workspace guards", () => {
  it("strips secret, secret-bearing URLs, userinfo, and query tokens from incoming and outgoing rows", () => {
    const incoming = parseIncomingAddresses(
      {
        installations: [
          {
            id: INST_1,
            workspaceId: WS_A,
            channelId: CH_PUBLIC,
            mode: "raw_json",
            label: "외부 수신 B",
            ingressStatus: "paused",
            automationPaused: true,
            createdAtMs: 1_770_000_000_000,
            updatedAtMs: 1_770_000_000_000,
            secret: SECRET_MARKER,
            url: INCOMING_SECRET_URL,
            signingKey: SECRET_MARKER,
            body: BODY_MARKER,
          },
          {
            // Cross-workspace row must be dropped
            id: "019f9b10-0000-7000-8000-0000000009a9",
            workspaceId: WS_B,
            channelId: CH_PUBLIC,
            mode: "native",
            label: "다른 공간",
            status: "active",
            createdAtMs: 1_770_000_000_000,
            updatedAtMs: 1_770_000_000_000,
          },
        ],
      },
      WS_A
    );
    expect(incoming).toHaveLength(1);
    expect(incoming[0].ingressStatus).toBe("paused");
    expect(incoming[0].automationPaused).toBe(true);
    expect(JSON.stringify(incoming)).not.toContain(SECRET_MARKER);
    expect(JSON.stringify(incoming)).not.toContain(INCOMING_SECRET_URL);
    expect(JSON.stringify(incoming)).not.toContain(BODY_MARKER);

    // Slack/Discord and generic-format URLs only ever return a verified masked label or host only
    expect(sanitizeOutgoingDestination("slack", SLACK_SECRET_URL)).toBe("hooks.slack.com");
    expect(sanitizeOutgoingDestination("slack", SLACK_SECRET_URL, "hooks.slack.com/••••0000")).toBe(
      "hooks.slack.com/••••0000"
    );
    expect(sanitizeOutgoingDestination("discord", DISCORD_SECRET_URL)).toBe("discord.com");
    expect(
      sanitizeOutgoingDestination(
        "oort",
        `https://admin:${"0".repeat(20)}@receiver.example.test/events/hook?token=${"0".repeat(22)}#frag`
      )
    ).toBe("receiver.example.test");
    expect(
      sanitizeOutgoingDestination("oort", `https://receiver.example.test/hooks/${GENERIC_PATH_SECRET}`)
    ).toBe("receiver.example.test");
    // High 2 regression: generic non-/hooks/ path carrying a secret token strips path & token, leaving only host
    const genericSanitized = sanitizeOutgoingDestination(
      "oort",
      `https://relay.example.test/v1/ingest/${GENERIC_PATH_SECRET}/callback`,
      `https://relay.example.test/v1/ingest/${GENERIC_PATH_SECRET}`
    );
    expect(genericSanitized).toBe("relay.example.test");
    expect(genericSanitized).not.toContain(GENERIC_PATH_SECRET);
    expect(genericSanitized).not.toContain("/v1/ingest");
    // Verified masked label is accepted on generic format too
    expect(
      sanitizeOutgoingDestination(
        "oort",
        `https://relay.example.test/v1/ingest/${GENERIC_PATH_SECRET}`,
        "relay.example.test/••••0000"
      )
    ).toBe("relay.example.test/••••0000");

    // Cross-workspace outgoing notification throws WireShapeError
    expect(() =>
      parseOutgoingNotifications(
        {
          eventSubscriptions: [
            {
              id: SUB_1,
              workspaceId: WS_B,
              url: "https://receiver.example.test/events",
              eventKinds: ["mention"],
              enabled: true,
              deliveryFailureCount: 0,
              createdAtMs: 1000,
              updatedAtMs: 1000,
            },
          ],
        },
        WS_A
      )
    ).toThrow(WireShapeError);
  });

  it("hides private-channel incoming addresses and private-channel outgoing notifications for out-of-channel admins", () => {
    const visibleChannels = [
      { id: CH_PUBLIC, kind: "public", name: "general" },
      { id: CH_PRIVATE_IN, kind: "private", name: "secret-in" },
      { id: CH_DM, kind: "dm", name: "" },
    ];

    const incoming = parseIncomingAddresses(
      {
        installations: [
          {
            id: "019f9b10-0000-7000-8000-000000000001",
            channelId: CH_PUBLIC,
            channelKind: "public",
            mode: "native",
            label: "공개 주소",
            status: "active",
            createdAtMs: 3000,
            updatedAtMs: 3000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000002",
            channelId: CH_PRIVATE_IN,
            channelKind: "private",
            mode: "native",
            label: "내가 든 비공개 주소",
            status: "active",
            createdAtMs: 2000,
            updatedAtMs: 2000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000003",
            channelId: CH_PRIVATE_OUT,
            channelKind: "private",
            mode: "native",
            label: "채널 밖 비공개 주소",
            status: "active",
            createdAtMs: 1000,
            updatedAtMs: 1000,
          },
        ],
      },
      WS_A
    );
    const visibleIncoming = filterVisibleIncomingAddresses(incoming, visibleChannels);
    expect(visibleIncoming.map((r) => r.label)).toEqual(["공개 주소", "내가 든 비공개 주소"]);

    const outgoing = parseOutgoingNotifications(
      {
        eventSubscriptions: [
          {
            id: "019f9b10-0000-7000-8000-000000000101",
            workspaceId: WS_A,
            format: "oort",
            url: "https://receiver.example.test/ws",
            eventKinds: ["mention"],
            scope: "workspace",
            enabled: true,
            deliveryFailureCount: 0,
            createdAtMs: 3000,
            updatedAtMs: 3000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000102",
            workspaceId: WS_A,
            format: "slack",
            url: SLACK_SECRET_URL,
            urlMasked: "hooks.slack.com/••••0000",
            eventKinds: ["mention"],
            scope: "channel",
            channelIds: [CH_PRIVATE_IN],
            channelKind: "private",
            enabled: true,
            deliveryFailureCount: 0,
            createdAtMs: 2000,
            updatedAtMs: 2000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000103",
            workspaceId: WS_A,
            format: "discord",
            url: DISCORD_SECRET_URL,
            urlMasked: "discord.com/••••0000",
            eventKinds: ["mention"],
            scope: "channel",
            channelIds: [CH_PRIVATE_OUT],
            channelKind: "private",
            enabled: true,
            deliveryFailureCount: 0,
            createdAtMs: 1000,
            updatedAtMs: 1000,
          },
        ],
      },
      WS_A
    );
    const visibleOutgoing = filterVisibleOutgoingNotifications(outgoing, visibleChannels);
    expect(visibleOutgoing.map((r) => r.id)).toEqual([
      "019f9b10-0000-7000-8000-000000000101",
      "019f9b10-0000-7000-8000-000000000102",
    ]);
  });

  it("keeps unjoined public channels visible when real server rows omit channelKind, while hiding confirmed private channels immediately on leave", () => {
    const joinedBeforeLeave = [
      { id: CH_PUBLIC, kind: "public", name: "general" },
      { id: CH_PRIVATE_IN, kind: "private", name: "secret-in" },
      { id: CH_ARCHIVED, kind: "public", name: "old-public", archivedAtMs: 1_700_000_000_000 },
    ];
    const joinedAfterLeave = [
      { id: CH_PUBLIC, kind: "public", name: "general" },
      { id: CH_ARCHIVED, kind: "public", name: "old-public", archivedAtMs: 1_700_000_000_000 },
    ];
    const knownRestricted = collectRestrictedChannelIds(joinedBeforeLeave);

    // Real engine WebhookInstallationDto omits channelKind and workspaceId
    const incomingRealShape = parseIncomingAddresses(
      {
        installations: [
          {
            id: "019f9b10-0000-7000-8000-000000000201",
            channelId: CH_PUBLIC,
            authorMemberId: "019f9b10-0000-7000-8000-000000000101",
            mode: "native",
            label: "공개 주소",
            status: "active",
            createdAtMs: 6000,
            updatedAtMs: 6000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000202",
            channelId: CH_PRIVATE_IN,
            authorMemberId: "019f9b10-0000-7000-8000-000000000101",
            mode: "native",
            label: "비공개 채널 주소(종류 미기재)",
            status: "active",
            createdAtMs: 5000,
            updatedAtMs: 5000,
          },
          {
            // Real engine response for an unjoined public channel: NO channelKind field
            id: "019f9b10-0000-7000-8000-000000000205",
            channelId: CH_PUBLIC_UNJOINED,
            authorMemberId: "019f9b10-0000-7000-8000-000000000101",
            mode: "native",
            label: "미가입 공개 주소(실제 응답)",
            status: "active",
            createdAtMs: 4000,
            updatedAtMs: 4000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000203",
            channelId: CH_PUBLIC_UNJOINED,
            channelKind: "public",
            mode: "native",
            label: "미가입 공개 주소(명시적 공개)",
            status: "active",
            createdAtMs: 3000,
            updatedAtMs: 3000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000206",
            channelId: CH_PRIVATE_OUT,
            channelKind: "private",
            mode: "native",
            label: "미가입 비공개 주소(명시적 비공개)",
            status: "active",
            createdAtMs: 2500,
            updatedAtMs: 2500,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000204",
            channelId: CH_ARCHIVED,
            channelKind: "public",
            mode: "native",
            label: "보관된 공개 주소",
            status: "active",
            createdAtMs: 2000,
            updatedAtMs: 2000,
          },
        ],
      },
      WS_A
    );

    expect(
      filterVisibleIncomingAddresses(incomingRealShape, joinedBeforeLeave, knownRestricted).map(
        (r) => r.label
      )
    ).toEqual([
      "공개 주소",
      "비공개 채널 주소(종류 미기재)",
      "미가입 공개 주소(실제 응답)",
      "미가입 공개 주소(명시적 공개)",
    ]);

    // Private channel leave reflected before installations list refetches -> immediately hidden,
    // while unjoined public channel (even without channelKind) stays visible.
    expect(
      filterVisibleIncomingAddresses(incomingRealShape, joinedAfterLeave, knownRestricted).map(
        (r) => r.label
      )
    ).toEqual([
      "공개 주소",
      "미가입 공개 주소(실제 응답)",
      "미가입 공개 주소(명시적 공개)",
    ]);

    // Channel-scoped outgoing notifications without channelKind/privateChannel
    const outgoingRealShape = parseOutgoingNotifications(
      {
        eventSubscriptions: [
          {
            id: "019f9b10-0000-7000-8000-000000000301",
            workspaceId: WS_A,
            format: "oort",
            url: "https://ws.example.test/events",
            eventKinds: ["mention"],
            scope: "workspace",
            enabled: true,
            deliveryFailureCount: 0,
            createdAtMs: 5000,
            updatedAtMs: 5000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000302",
            workspaceId: WS_A,
            format: "slack",
            url: SLACK_SECRET_URL,
            urlMasked: "hooks.slack.com/••••0000",
            eventKinds: ["mention"],
            scope: "channel",
            channelIds: [CH_PRIVATE_IN],
            enabled: true,
            deliveryFailureCount: 0,
            createdAtMs: 4000,
            updatedAtMs: 4000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000304",
            workspaceId: WS_A,
            format: "oort",
            url: "https://unjoined-public.example.test/events",
            eventKinds: ["mention"],
            scope: "channel",
            channelIds: [CH_PUBLIC_UNJOINED],
            enabled: true,
            deliveryFailureCount: 0,
            createdAtMs: 3000,
            updatedAtMs: 3000,
          },
          {
            id: "019f9b10-0000-7000-8000-000000000303",
            workspaceId: WS_A,
            format: "oort",
            url: "https://public.example.test/events",
            eventKinds: ["mention"],
            scope: "channel",
            channelIds: [CH_PUBLIC_UNJOINED],
            channelKind: "public",
            enabled: true,
            deliveryFailureCount: 0,
            createdAtMs: 2000,
            updatedAtMs: 2000,
          },
        ],
      },
      WS_A
    );

    expect(
      filterVisibleOutgoingNotifications(outgoingRealShape, joinedBeforeLeave, knownRestricted).map(
        (r) => r.id
      )
    ).toEqual([
      "019f9b10-0000-7000-8000-000000000301",
      "019f9b10-0000-7000-8000-000000000302",
      "019f9b10-0000-7000-8000-000000000304",
      "019f9b10-0000-7000-8000-000000000303",
    ]);

    expect(
      filterVisibleOutgoingNotifications(outgoingRealShape, joinedAfterLeave, knownRestricted).map(
        (r) => r.id
      )
    ).toEqual([
      "019f9b10-0000-7000-8000-000000000301",
      "019f9b10-0000-7000-8000-000000000304",
      "019f9b10-0000-7000-8000-000000000303",
    ]);
  });

  it("maps errors strictly by status/kind without echoing raw wire text, and exposes zero write functions in readonlyApi", () => {
    expect(externalWebhookErrorKey(new ApiError(403, "LEAKED_INTERNAL_MESSAGE"))).toBe(
      "externalWebhooks.error.forbidden"
    );
    expect(externalWebhookErrorKey(new ApiError(401, "expired"))).toBe(
      "externalWebhooks.error.unauthorized"
    );
    expect(externalWebhookErrorKey(new ApiError(429, "slow down"))).toBe(
      "externalWebhooks.error.rateLimited"
    );
    expect(externalWebhookErrorKey(new WireShapeError())).toBe(
      "externalWebhooks.error.wireShape"
    );
    expect(externalWebhookErrorKey(new NetworkError("unreachable", 10_000))).toBe(
      "externalWebhooks.error.network"
    );
    expect(outgoingFormatKey("slack")).toBe("externalWebhooks.outgoing.formatSlack");
    expect(outgoingFormatKey("discord")).toBe("externalWebhooks.outgoing.formatDiscord");

    // Readonly API exports ONLY the 4 GET fetch functions (0 create/update/rotate/revoke/test/redeliver)
    expect(Object.keys(readonlyApi).sort()).toEqual([
      "fetchIncomingAddressReceipts",
      "fetchIncomingAddresses",
      "fetchOutgoingNotificationDeliveries",
      "fetchOutgoingNotifications",
    ]);
  });
});

describe("7-language externalWebhooks catalog completeness", () => {
  it("keeps identical non-empty keys across all 7 locales and 0 Hangul characters outside ko-KR", () => {
    const expectedKeys = Object.keys(koExternalJson).sort();
    expect(expectedKeys.length).toBeGreaterThan(80);

    for (const [locale, json] of Object.entries(EXTERNAL_CATALOGS)) {
      expect(Object.keys(json).sort()).toEqual(expectedKeys);
      for (const [key, value] of Object.entries(json)) {
        expect([locale, key, value.trim().length > 0]).toEqual([locale, key, true]);
        if (locale !== "ko-KR") {
          expect([locale, key, /[가-힣]/.test(value)]).toEqual([locale, key, false]);
        }
      }
    }
  });
});
