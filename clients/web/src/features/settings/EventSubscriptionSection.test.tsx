// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createEventSubscription,
  listEventSubscriptionDeliveries,
  listEventSubscriptions,
  redeliverEventSubscriptionDelivery,
  rotateEventSubscriptionSecret,
  testEventSubscription,
  type EventSubscription,
  type EventSubscriptionDelivery,
} from "@momo/core/features/settings/eventSubscriptions";
import { fetchRoster, listChannels, type Channel } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { koreanLocale } from "@/testing/koLocale";
import { EventSubscriptionSection } from "./EventSubscriptionSection";

vi.mock("@momo/core/features/settings/eventSubscriptions", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@momo/core/features/settings/eventSubscriptions")
  >();
  return {
    ...actual,
    listEventSubscriptions: vi.fn(),
    createEventSubscription: vi.fn(),
    listEventSubscriptionDeliveries: vi.fn(),
    testEventSubscription: vi.fn(),
    redeliverEventSubscriptionDelivery: vi.fn(),
    rotateEventSubscriptionSecret: vi.fn(),
  };
});

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    listChannels: vi.fn(),
    fetchRoster: vi.fn(),
  };
});

const WS = "019f94e3-0000-7000-8000-000000000001";
const ME = "019f94e3-aaaa-7000-8000-000000000001";
const OTHER = "019f94e3-bbbb-7000-8000-000000000002";

let ko: AppLocale;
let en: AppLocale;

beforeAll(async () => {
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function sampleChannels(): (Channel & { confidential?: boolean })[] {
  return [
    {
      id: "ch-pub-1",
      workspaceId: WS,
      kind: "public",
      name: "general",
      muted: false,
    },
    {
      id: "ch-pub-2",
      workspaceId: WS,
      kind: "public",
      name: "alerts",
      muted: false,
    },
    {
      id: "ch-priv-in",
      workspaceId: WS,
      kind: "private",
      name: "ops-private",
      memberIds: [ME],
      muted: false,
    },
    {
      id: "ch-priv-out",
      workspaceId: WS,
      kind: "private",
      name: "hidden-private",
      memberIds: [OTHER],
      muted: false,
    },
    {
      id: "ch-dm",
      workspaceId: WS,
      kind: "dm",
      name: "dm-channel",
      muted: false,
    },
    {
      id: "ch-gdm",
      workspaceId: WS,
      kind: "group_dm" as Channel["kind"],
      name: "group-dm",
      muted: false,
    },
    {
      id: "ch-conf",
      workspaceId: WS,
      kind: "public",
      name: "confidential-board",
      confidential: true,
      muted: false,
    },
  ];
}

function sampleSub(overrides: Partial<EventSubscription> = {}): EventSubscription {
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

function mount(locale: AppLocale = ko) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    createElement(LocaleProvider, {
      locale,
      children: createElement(
        QueryClientProvider,
        { client },
        createElement(
          MemoryRouter,
          null,
          createElement(EventSubscriptionSection, {
            workspaceId: WS,
            memberId: ME,
            offline: false,
          })
        )
      ),
    })
  );
}

describe("EventSubscriptionSection (#7470)", () => {
  it("scopes channels to public multi-select or private single-select with preview, and exposes 0 DM/group-DM/confidential channels", async () => {
    vi.mocked(listEventSubscriptions).mockResolvedValue([]);
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());
    vi.mocked(fetchRoster).mockResolvedValue([]);

    mount(ko);
    await screen.findByTestId("event-subscription-empty");

    // Switch scope to channels
    const channelsRadio = screen.getByLabelText(/채널 선택/);
    fireEvent.click(channelsRadio);

    const picker = await screen.findByTestId("event-subscription-channel-picker");
    const options = within(picker).getAllByTestId("event-subscription-channel-option");
    const texts = options.map((o) => o.textContent ?? "");

    // Positive: public + member private
    expect(texts.some((t) => t.includes("#general"))).toBe(true);
    expect(texts.some((t) => t.includes("#alerts"))).toBe(true);
    expect(texts.some((t) => t.includes("#ops-private"))).toBe(true);
    // Negative: non-member private, DM, group DM, confidential are 0
    expect(texts.some((t) => t.includes("hidden-private"))).toBe(false);
    expect(texts.some((t) => t.includes("dm-channel"))).toBe(false);
    expect(texts.some((t) => t.includes("group-dm"))).toBe(false);
    expect(texts.some((t) => t.includes("confidential-board"))).toBe(false);

    // Select private channel -> single selection + preview notice shown
    const privCheckbox = within(picker).getByLabelText(/ops-private/) as HTMLInputElement;
    fireEvent.click(privCheckbox);
    expect(privCheckbox.checked).toBe(true);
    expect(screen.getByTestId("event-subscription-private-preview")).toBeTruthy();

    // Selecting a public channel replaces the private selection and hides preview
    const pubCheckbox = within(picker).getByLabelText(/general/) as HTMLInputElement;
    fireEvent.click(pubCheckbox);
    expect(pubCheckbox.checked).toBe(true);
    expect(privCheckbox.checked).toBe(false);
    expect(screen.queryByTestId("event-subscription-private-preview")).toBeNull();
  });

  it("highlights only body-egress event rows and shows one-time notice when enabling body on message.created", async () => {
    vi.mocked(listEventSubscriptions).mockResolvedValue([]);
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());
    vi.mocked(fetchRoster).mockResolvedValue([]);

    mount(ko);
    await screen.findByTestId("event-subscription-empty");

    // Mention & approval always highlight body; message.created & signal.received do not by default.
    expect(
      screen.getByTestId("event-subscription-kind-mention").getAttribute("data-sends-body")
    ).toBe("true");
    expect(
      screen
        .getByTestId("event-subscription-kind-approval_request")
        .getAttribute("data-sends-body")
    ).toBe("true");
    expect(
      screen
        .getByTestId("event-subscription-kind-message.created")
        .getAttribute("data-sends-body")
    ).toBe("false");
    expect(
      screen
        .getByTestId("event-subscription-kind-signal.received")
        .getAttribute("data-sends-body")
    ).toBe("false");

    // Select message.created -> body toggle appears, default off
    const msgCheckbox = within(
      screen.getByTestId("event-subscription-kind-message.created")
    ).getByRole("checkbox");
    fireEvent.click(msgCheckbox);

    const bodyToggle = screen.getByTestId("event-subscription-include-body") as HTMLInputElement;
    expect(bodyToggle.checked).toBe(false);
    expect(screen.queryByTestId("event-subscription-body-notice")).toBeNull();

    // Turning it on shows the notice and highlights message.created (still never signal.received)
    fireEvent.click(bodyToggle);
    expect(bodyToggle.checked).toBe(true);
    expect(screen.getByTestId("event-subscription-body-notice")).toBeTruthy();
    expect(
      screen
        .getByTestId("event-subscription-kind-message.created")
        .getAttribute("data-sends-body")
    ).toBe("true");
    expect(
      screen
        .getByTestId("event-subscription-kind-signal.received")
        .getAttribute("data-sends-body")
    ).toBe("false");
  });

  it("masks Slack/Discord URLs, hides non-member private subscriptions, and separates pause/resume vs redeliver", async () => {
    const now = Date.now();
    const oortSub = sampleSub({
      id: "sub-oort",
      format: "oort",
      url: "https://hooks.example.com/oort",
      enabled: false,
      disabledReason: "consecutive_failures",
    });
    const slackSub = sampleSub({
      id: "sub-slack",
      format: "slack",
      url: "https://hooks.slack.com/services/T111/B222/SECRETTOKEN9999",
      eventKinds: ["work.status_changed"],
      enabled: true,
      ownerOrphaned: true,
    });
    const hiddenPrivateSub = sampleSub({
      id: "sub-priv-out",
      format: "oort",
      url: "https://hooks.example.com/secret-private",
      scope: "channels",
      channelIds: ["ch-priv-out"],
      channelKind: "private",
    });

    vi.mocked(listEventSubscriptions).mockResolvedValue([
      oortSub,
      slackSub,
      hiddenPrivateSub,
    ]);
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());
    vi.mocked(fetchRoster).mockResolvedValue([]);

    const deliveries: EventSubscriptionDelivery[] = [
      {
        id: "del-recent-fail",
        subscriptionId: "sub-oort",
        eventKind: "mention",
        test: false,
        outcome: "failed",
        attempts: 8,
        httpStatus: 502,
        durationMs: 120,
        failureClass: "server_error",
        createdAtMs: now - 60_000,
      },
      {
        id: "del-old-fail",
        subscriptionId: "sub-oort",
        eventKind: "mention",
        test: false,
        outcome: "failed",
        attempts: 8,
        httpStatus: 500,
        durationMs: 90,
        failureClass: "server_error",
        createdAtMs: now - 8 * 24 * 60 * 60 * 1000,
      },
      {
        id: "del-ok",
        subscriptionId: "sub-oort",
        eventKind: "mention",
        test: false,
        outcome: "delivered",
        attempts: 1,
        httpStatus: 200,
        durationMs: 42,
        createdAtMs: now - 10_000,
      },
    ];
    vi.mocked(listEventSubscriptionDeliveries).mockResolvedValue(deliveries);
    vi.mocked(testEventSubscription).mockResolvedValue({
      completed: true,
      delivery: {
        id: "del-ping",
        subscriptionId: "sub-oort",
        eventKind: "ping",
        test: true,
        outcome: "delivered",
        attempts: 1,
        httpStatus: 200,
        durationMs: 88,
        createdAtMs: now,
      },
    });
    vi.mocked(rotateEventSubscriptionSecret).mockResolvedValue({
      id: "sub-oort",
      secret: "whsec_rotated_once_only",
      signatureVersion: "v1",
      algorithm: "HMAC-SHA256",
      previousSecretExpiresAtMs: now + 86_400_000,
    });
    vi.mocked(redeliverEventSubscriptionDelivery).mockResolvedValue({
      id: "del-new",
      subscriptionId: "sub-oort",
      eventKind: "mention",
      redeliveryOf: "del-recent-fail",
      test: false,
      outcome: "pending",
      attempts: 0,
      createdAtMs: now,
    });

    mount(ko);
    const rows = await screen.findAllByTestId("event-subscription-row");

    // Non-member private channel subscription is hidden (0 exposure)
    expect(rows).toHaveLength(2);
    expect(document.body.textContent).not.toContain("secret-private");

    // Slack row masks URL to host + last 4 chars, shows owner-orphaned status, and has no test/rotate buttons
    const slackRow = rows.find((r) => r.getAttribute("data-row-id") === "sub-slack")!;
    expect(within(slackRow).getByTestId("event-subscription-url").textContent).toBe(
      "hooks.slack.com/…9999"
    );
    expect(slackRow.textContent).not.toContain("SECRETTOKEN");
    expect(slackRow.getAttribute("data-state")).toBe("owner_orphaned");
    expect(within(slackRow).queryByTestId("event-subscription-test")).toBeNull();
    expect(within(slackRow).queryByTestId("event-subscription-rotate")).toBeNull();

    // Oort row shows auto_disabled and "다시 켜기" (distinct from "다시 보내기")
    const oortRow = rows.find((r) => r.getAttribute("data-row-id") === "sub-oort")!;
    expect(oortRow.getAttribute("data-state")).toBe("auto_disabled");
    expect(within(oortRow).getByTestId("event-subscription-toggle").textContent).toBe(
      "다시 켜기"
    );

    // Test send shows status and duration
    fireEvent.click(within(oortRow).getByTestId("event-subscription-test"));
    const testResult = await within(oortRow).findByTestId("event-subscription-test-result");
    expect(testResult.textContent).toContain("HTTP 200");
    expect(testResult.textContent).toContain(`${88}${"ms"}`);

    // Rotate secret shows one-time secret card with 24h overlap notice
    fireEvent.click(within(oortRow).getByTestId("event-subscription-rotate"));
    const confirmRotate = await within(oortRow).findByTestId(
      "event-subscription-rotate-confirm"
    );
    fireEvent.click(confirmRotate);
    const secretCard = await screen.findByTestId("event-subscription-secret");
    expect(secretCard.textContent).toContain("whsec_rotated_once_only");
    expect(secretCard.textContent).toContain("24시간");

    // Delivery log shows metadata only, and only the failed delivery within 7 days has "다시 보내기"
    fireEvent.click(within(oortRow).getByTestId("event-subscription-deliveries-toggle"));
    const deliveryRows = await within(oortRow).findAllByTestId(
      "event-subscription-delivery-row"
    );
    expect(deliveryRows).toHaveLength(3);
    const redeliverButtons = within(oortRow).getAllByTestId("event-subscription-redeliver");
    expect(redeliverButtons).toHaveLength(1);
    expect(redeliverButtons[0].textContent).toBe("다시 보내기");

    fireEvent.click(redeliverButtons[0]);
    await waitFor(() => {
      expect(redeliverEventSubscriptionDelivery).toHaveBeenCalledWith(
        WS,
        "sub-oort",
        "del-recent-fail"
      );
    });
  });

  it("renders zero Hangul characters on the English screen", async () => {
    vi.mocked(listEventSubscriptions).mockResolvedValue([
      sampleSub({
        id: "sub-en",
        format: "oort",
        enabled: true,
        ownerOrphaned: true,
      }),
    ]);
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());
    vi.mocked(fetchRoster).mockResolvedValue([]);
    vi.mocked(createEventSubscription).mockResolvedValue({
      eventSubscription: sampleSub({ id: "sub-created" }),
      secret: "whsec_en_test",
      signatureVersion: "v1",
      algorithm: "HMAC-SHA256",
    });

    const { container } = mount(en);
    await screen.findByTestId("event-subscription-list");

    expect(container.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});
