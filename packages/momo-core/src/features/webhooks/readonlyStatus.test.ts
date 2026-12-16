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
  externalWebhookErrorKey,
  filterVisibleIncomingAddresses,
  filterVisibleOutgoingNotifications,
  incomingAddressStatusKey,
  incomingReceiptOutcomeKey,
  incomingRejectionReasonKey,
  incomingWebhookModeKey,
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
const INST_1 = "019f9b10-0000-7000-8000-0000000009a1";
const SUB_1 = "019f9b10-0000-7000-8000-0000000008b1";

const SECRET_MARKER = "whsec_9f2c4a71b0e84d6fa3c1d5e7b28f0a46";
const SLACK_SECRET_URL = "https://hooks.slack.com/services/T01SECRET/B02SECRET/X99SUPERSECRETTOKEN";
const DISCORD_SECRET_URL = "https://discord.com/api/webhooks/1234567890/SUPER_SECRET_DISCORD_TOKEN";
const INCOMING_SECRET_URL = "/hooks/T0AB1CD2EF3GH4IJ5KL6MN7OP";
const BODY_MARKER = "CONFIDENTIAL_MESSAGE_BODY_SHOULD_NEVER_LEAK";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

describe("canViewExternalWebhooks (role gate)", () => {
  it("allows human owner and admin once roster is ready, refuses non-admins and pending rosters", () => {
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: "owner" })).toBe(true);
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: "admin" })).toBe(true);
    // Negative controls: non-admin assigned member, guest, agent, unresolved roster
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: "member" })).toBe(false);
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: "guest" })).toBe(false);
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "agent", role: "admin" })).toBe(false);
    expect(canViewExternalWebhooks({ rosterReady: false, memberKind: "human", role: "owner" })).toBe(false);
    expect(canViewExternalWebhooks({ rosterReady: true, memberKind: "human", role: undefined })).toBe(false);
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
          label: "배포 알림",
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
      url: "https://hooks.example.com/oort",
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
    expect(receipts).toHaveLength(WEBHOOK_RECENT_HISTORY_LIMIT);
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
    expect(deliveries).toHaveLength(WEBHOOK_RECENT_HISTORY_LIMIT);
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
            label: "QA 피드백",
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

    // Slack/Discord secret URLs are never returned raw even if urlMasked is missing or poisoned
    expect(sanitizeOutgoingDestination("slack", SLACK_SECRET_URL)).toBe("hooks.slack.com");
    expect(sanitizeOutgoingDestination("slack", SLACK_SECRET_URL, "hooks.slack.com/••••9f2a")).toBe(
      "hooks.slack.com/••••9f2a"
    );
    expect(sanitizeOutgoingDestination("discord", DISCORD_SECRET_URL)).toBe("discord.com");
    expect(
      sanitizeOutgoingDestination(
        "oort",
        "https://admin:SUPER_PASS@hooks.example.com/oort/events?token=QUERY_SECRET#frag"
      )
    ).toBe("https://hooks.example.com/oort/events");
    expect(
      sanitizeOutgoingDestination("oort", "https://hooks.example.com/hooks/RAW_SECRET_TOKEN")
    ).toBe("hooks.example.com");

    // Cross-workspace outgoing notification throws WireShapeError
    expect(() =>
      parseOutgoingNotifications(
        {
          eventSubscriptions: [
            {
              id: SUB_1,
              workspaceId: WS_B,
              url: "https://hooks.example.com/oort",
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
            url: "https://hooks.example.com/ws",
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
            urlMasked: "hooks.slack.com/••••9f2a",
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
            urlMasked: "discord.com/••••1a2b",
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
