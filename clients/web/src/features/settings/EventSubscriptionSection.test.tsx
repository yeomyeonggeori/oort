// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settingsRequest } from "@momo/core/features/settings/api";
import { ApiError, fetchRoster, listChannels, type Channel } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { koreanLocale } from "@/testing/koLocale";
import { EventSubscriptionSection } from "./EventSubscriptionSection";

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    settingsRequest: vi.fn(),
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

beforeEach(() => {
  vi.mocked(fetchRoster).mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.mocked(listChannels).mockReset();
  vi.clearAllMocks();
});

function sampleChannels(): (Channel & { confidential?: boolean })[] {
  return [
    {
      id: "ch-pub-1",
      workspaceId: WS,
      kind: "public",
      name: "general",
      memberIds: [],
      muted: false,
    },
    {
      id: "ch-pub-2",
      workspaceId: WS,
      kind: "public",
      name: "alerts",
      memberIds: [],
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
      id: "ch-priv-empty-roster",
      workspaceId: WS,
      kind: "private",
      name: "sec-private",
      memberIds: [],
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

function wireSub(overrides: Record<string, unknown> = {}) {
  return {
    id: "019f94e3-1111-7000-8000-000000000001",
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

function mount(
  locale: AppLocale = ko,
  options?: { client?: QueryClient; extendedScopeSupported?: boolean }
) {
  const client =
    options?.client ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const rendered = render(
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
            extendedScopeSupported: options?.extendedScopeSupported,
          })
        )
      ),
    })
  );
  return { ...rendered, client };
}

describe("EventSubscriptionSection (#7470)", () => {
  it("scopes channels to public multi-select or private single-select with preview, and exposes 0 DM/group-DM/confidential channels", async () => {
    vi.mocked(settingsRequest).mockResolvedValue({ eventSubscriptions: [] });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());

    mount(ko);
    await screen.findByTestId("event-subscription-empty");

    const channelsRadio = screen.getByLabelText(/채널 선택/);
    fireEvent.click(channelsRadio);

    const picker = await screen.findByTestId("event-subscription-channel-picker");
    const options = within(picker).getAllByTestId("event-subscription-channel-option");
    const texts = options.map((o) => o.textContent ?? "");

    expect(texts.some((t) => t.includes("#general"))).toBe(true);
    expect(texts.some((t) => t.includes("#alerts"))).toBe(true);
    expect(texts.some((t) => t.includes("#ops-private"))).toBe(true);
    expect(texts.some((t) => t.includes("#sec-private"))).toBe(true);
    expect(texts.some((t) => t.includes("hidden-private"))).toBe(false);
    expect(texts.some((t) => t.includes("dm-channel"))).toBe(false);
    expect(texts.some((t) => t.includes("group-dm"))).toBe(false);
    expect(texts.some((t) => t.includes("confidential-board"))).toBe(false);

    const privCheckbox = within(picker).getByLabelText(/ops-private/) as HTMLInputElement;
    fireEvent.click(privCheckbox);
    expect(privCheckbox.checked).toBe(true);
    expect(screen.getByTestId("event-subscription-private-preview")).toBeTruthy();

    const pubCheckbox = within(picker).getByLabelText(/general/) as HTMLInputElement;
    fireEvent.click(pubCheckbox);
    expect(pubCheckbox.checked).toBe(true);
    expect(privCheckbox.checked).toBe(false);
    expect(screen.queryByTestId("event-subscription-private-preview")).toBeNull();
  });

  it("highlights only body-egress event rows and shows one-time notice when enabling body on message.created", async () => {
    vi.mocked(settingsRequest).mockResolvedValue({ eventSubscriptions: [] });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());

    mount(ko);
    await screen.findByTestId("event-subscription-empty");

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
        .getByTestId("event-subscription-kind-approval.resolved")
        .getAttribute("data-sends-body")
    ).toBe("false");
    expect(
      screen
        .getByTestId("event-subscription-kind-subscription.disabled")
        .getAttribute("data-sends-body")
    ).toBe("false");
    expect(screen.queryByTestId("event-subscription-kind-signal.received")).toBeNull();

    const msgCheckbox = within(
      screen.getByTestId("event-subscription-kind-message.created")
    ).getByRole("checkbox");
    fireEvent.click(msgCheckbox);

    const bodyToggle = screen.getByTestId("event-subscription-include-body") as HTMLInputElement;
    expect(bodyToggle.checked).toBe(false);
    expect(screen.queryByTestId("event-subscription-body-notice")).toBeNull();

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
        .getByTestId("event-subscription-kind-approval.resolved")
        .getAttribute("data-sends-body")
    ).toBe("false");

    // Switching to Slack narrows offered kinds to the 3 server-accepted adapter kinds and clears oort-only choices.
    fireEvent.click(
      within(screen.getByTestId("event-subscription-format")).getByLabelText(/Slack/)
    );
    expect(screen.queryByTestId("event-subscription-kind-message.created")).toBeNull();
    expect(screen.queryByTestId("event-subscription-include-body")).toBeNull();
    expect(
      within(screen.getByTestId("event-subscription-kinds")).getAllByRole("checkbox")
    ).toHaveLength(3);
  });

  it.each([
    ["Slack", "https://hooks.slack.com/services/T111/B222/"],
    ["Discord", "https://discord.com/api/webhooks/123456789012345678/"],
  ])("High 1: %s rejection survives split input, paste, undo and redo until explicit reset", async (provider, prefix) => {
    vi.mocked(settingsRequest).mockResolvedValue({ eventSubscriptions: [] });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());
    mount();
    await screen.findByTestId("event-subscription-empty");
    const input = () => screen.getByTestId("event-subscription-url-input") as HTMLInputElement;
    const form = screen.getByTestId("event-subscription-create-form") as HTMLFormElement;
    const token = "FIXTURETOKEN1234";
    const edit = (value: string, inputType: string) => {
      fireEvent.input(input(), { inputType, target: { value } });
    };
    const expectScrubbed = () => {
      expect(input().value).toBe("");
      expect(input().type).toBe("password");
      expect(form.innerHTML).not.toContain(token);
      expect(form.textContent).toContain(provider + (provider === "Slack" ? "을 고른 뒤" : "를 고른 뒤"));
      expect(new FormData(form).get("url")).toBeNull();
    };
    edit(prefix, "insertText");
    expectScrubbed();
    for (const [value, type] of [
      [token, "insertFromPaste"],
      [prefix + token, "historyUndo"],
      [token, "historyRedo"],
      ["https://hooks.example.com/" + token, "insertText"],
    ]) {
      edit(value, type);
      expectScrubbed();
    }
    fireEvent.click(within(screen.getByTestId("event-subscription-kind-mention")).getByRole("checkbox"));
    await act(async () => { fireEvent.submit(form); });
    expect(vi.mocked(settingsRequest).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("event-subscription-url-reset"));
    for (const char of prefix) {
      edit(input().value + char, "insertText");
      expect(input().type).toBe("password");
    }
    expectScrubbed();
    for (const char of token) {
      edit(input().value + char, "insertText");
      expectScrubbed();
    }
    fireEvent.click(within(screen.getByTestId("event-subscription-format")).getByLabelText(new RegExp(provider)));
    edit(prefix + token, "insertFromPaste");
    expect(input().type).toBe("password");
    expect(form.innerHTML).not.toContain(token);
    expect(new FormData(form).get("url")).toBeNull();
    await act(async () => { fireEvent.submit(form); });
    const posts = vi.mocked(settingsRequest).mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0][1]?.body))).toMatchObject({ url: prefix + token, format: provider.toLowerCase() });
    expect(input().value).toBe("");
  });

  it("High 1: a secret pasted into an existing destination never enters the edit history or a request", async () => {
    vi.mocked(settingsRequest).mockResolvedValue({ eventSubscriptions: [] });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());
    mount();
    await screen.findByTestId("event-subscription-empty");
    const input = screen.getByTestId("event-subscription-url-input") as HTMLInputElement;
    const address = "https://hooks.slack.com/services/T111/B222/FIXTURETOKEN1234";
    fireEvent.change(input, { target: { value: "https://hooks.example.com/" } });
    expect(fireEvent.paste(input, { clipboardData: { getData: () => address } })).toBe(false);
    expect(input.value).toBe("");
    expect(input.readOnly).toBe(true);
    fireEvent.click(screen.getByTestId("event-subscription-url-reset"));
    expect(input.readOnly).toBe(false);
    fireEvent.input(input, { inputType: "historyUndo", target: { value: address } });
    expect(input.value).toBe("");
    expect(input.type).toBe("password");
    expect(screen.getByTestId("event-subscription-create-form").innerHTML).not.toContain("FIXTURETOKEN");
    expect(vi.mocked(settingsRequest).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it("High 1 + Medium 1: clears URL on format switch, masks Slack/Discord input, refuses Slack URL under oort, and varies payload copy by format", async () => {
    vi.mocked(settingsRequest).mockResolvedValue({ eventSubscriptions: [] });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());

    mount(ko);
    await screen.findByTestId("event-subscription-empty");

    let urlInput = screen.getByTestId("event-subscription-url-input") as HTMLInputElement;
    expect(urlInput.type).toBe("password");
    expect(urlInput.inputMode).toBe("url");

    // oort shows full properties for approval_request
    expect(
      screen.getByTestId("event-subscription-kind-approval_request").textContent
    ).toContain("속성 전체가 나가요");

    // Pasting a Slack bearer URL under oort format must mask & scrub the input, block submission with 0 POST calls, and never echo the URL
    const slackSecretUrl = "https://hooks.slack.com/services/T111/B222/SECRETTOKEN9999";
    fireEvent.change(urlInput, { target: { value: slackSecretUrl } });
    expect(urlInput.value).toBe("");
    expect(urlInput.type).toBe("password");
    expect(urlInput.getAttribute("autocomplete")).toBe("new-password");

    fireEvent.click(
      within(screen.getByTestId("event-subscription-kind-mention")).getByRole("checkbox")
    );
    fireEvent.click(screen.getByTestId("event-subscription-create"));

    const form = screen.getByTestId("event-subscription-create-form");
    expect(form.textContent).toContain("Slack을 고른 뒤");
    expect(form.textContent).not.toContain("SECRETTOKEN9999");
    expect(urlInput.value).toBe("");
    expect(urlInput.value).not.toContain("SECRETTOKEN9999");
    expect(urlInput.type).toBe("password");
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => c[1]?.method === "POST")
    ).toHaveLength(0);

    // Pasting a Discord bearer URL under default oort format is also scrubbed & masked with 0 POST calls
    const discordSecretUrl =
      "https://discord.com/api/webhooks/123456789012345678/DISCORDSECRET8888";
    fireEvent.change(urlInput, { target: { value: discordSecretUrl } });
    fireEvent.click(screen.getByTestId("event-subscription-create"));
    expect(form.textContent).toContain("Discord를 고른 뒤");
    expect(form.textContent).not.toContain("DISCORDSECRET8888");
    expect(urlInput.value).toBe("");
    expect(urlInput.type).toBe("password");
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => c[1]?.method === "POST")
    ).toHaveLength(0);

    // Switching format to Slack clears the URL input, masks it with type="password", and updates approval_request payload copy
    const slackRadio = within(screen.getByTestId("event-subscription-format")).getByLabelText(
      /Slack/
    );
    fireEvent.click(slackRadio);
    expect(urlInput.value).toBe("");
    urlInput = screen.getByTestId("event-subscription-url-input") as HTMLInputElement;
    expect(urlInput.value).toBe("");
    expect(urlInput.type).toBe("password");
    expect(
      screen.getByTestId("event-subscription-kind-approval_request").textContent
    ).toContain("속성 전체는 보내지 않아요");
    expect(
      screen.getByTestId("event-subscription-kind-approval_request").textContent
    ).not.toContain("속성 전체가 나가요");

    // Switching to Discord also clears URL and keeps password masking
    fireEvent.change(urlInput, { target: { value: slackSecretUrl } });
    const discordRadio = within(screen.getByTestId("event-subscription-format")).getByLabelText(
      /Discord/
    );
    fireEvent.click(discordRadio);
    expect(urlInput.value).toBe("");
    urlInput = screen.getByTestId("event-subscription-url-input") as HTMLInputElement;
    expect(urlInput.value).toBe("");
    expect(urlInput.type).toBe("password");
  });

  it("High 3: the default form never promises extended kinds or carries a previous channel/body choice into workspace creation", async () => {
    vi.mocked(settingsRequest).mockResolvedValue({ eventSubscriptions: [] });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const section = (extendedScopeSupported?: boolean) => (
      <LocaleProvider locale={ko}>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <EventSubscriptionSection workspaceId={WS} memberId={ME} offline={false}
              extendedScopeSupported={extendedScopeSupported} />
          </MemoryRouter>
        </QueryClientProvider>
      </LocaleProvider>
    );
    const { rerender } = render(section(true));
    await screen.findByTestId("event-subscription-empty");
    fireEvent.click(screen.getByLabelText(/채널 선택/));
    fireEvent.click(await screen.findByLabelText(/ops-private/));
    fireEvent.click(within(screen.getByTestId("event-subscription-kind-message.created")).getByRole("checkbox"));
    fireEvent.click(screen.getByTestId("event-subscription-include-body"));
    fireEvent.change(screen.getByTestId("event-subscription-url-input"), {
      target: { value: "https://hooks.example.com/channel-only" },
    });
    rerender(section(false));
    const form = screen.getByTestId("event-subscription-create-form");
    expect(within(form).getAllByRole("checkbox")).toHaveLength(3);
    expect(within(form).queryByTestId("event-subscription-channel-picker")).toBeNull();
    expect(within(form).queryByTestId("event-subscription-include-body")).toBeNull();
    await act(async () => { fireEvent.submit(form); });
    expect(vi.mocked(settingsRequest).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    expect(form.textContent).not.toContain("모든 1단계 이벤트");
    expect((screen.getByTestId("event-subscription-url-input") as HTMLInputElement).value).toBe("");
  });

  it("High 3: default build exposes live engine scope + 6 oort kinds (3 for Slack/Discord), sends clean payload, and refuses mismatched create response", async () => {
    const slackUrl = "https://hooks.slack.com/services/T111/B222/SECRETTOKEN9999";
    let storedSubs: Record<string, unknown>[] = [];
    vi.mocked(settingsRequest).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && path.endsWith("/event-subscriptions")) {
        const body = JSON.parse(String(init.body));
        // Return a matching sealed Slack row on first POST, and a mismatched format on second POST
        if (storedSubs.length === 0) {
          const row = wireSub({
            id: "019f94e3-3333-7000-8000-000000000001",
            format: body.format ?? "oort",
            url: "hooks.slack.com/••••9999",
            urlMasked: "hooks.slack.com/••••9999",
            eventKinds: body.eventKinds,
          });
          storedSubs = [row];
          return { eventSubscription: row };
        }
        return {
          eventSubscription: wireSub({
            id: "019f94e3-3333-7000-8000-000000000002",
            format: "teams",
            scope: "dm_all",
            url: body.url,
            eventKinds: body.eventKinds,
          }),
          secret: "whsec_must_never_render",
          signatureVersion: "v1",
          algorithm: "HMAC-SHA256",
        };
      }
      return { eventSubscriptions: storedSubs };
    });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());

    mount(ko);
    await screen.findByTestId("event-subscription-empty");

    // Default surface exposes channel scope and the 6 live engine oort kinds (never unlanded signal.* or false "모든 1단계 이벤트").
    expect(screen.getByTestId("event-subscription-scope")).toBeTruthy();
    expect(screen.queryByTestId("event-subscription-workspace-only-note")).toBeNull();
    expect(screen.getByTestId("event-subscription-kind-mention")).toBeTruthy();
    expect(screen.getByTestId("event-subscription-kind-approval_request")).toBeTruthy();
    expect(screen.getByTestId("event-subscription-kind-work.status_changed")).toBeTruthy();
    expect(screen.getByTestId("event-subscription-kind-message.created")).toBeTruthy();
    expect(screen.getByTestId("event-subscription-kind-approval.resolved")).toBeTruthy();
    expect(screen.getByTestId("event-subscription-kind-subscription.disabled")).toBeTruthy();
    expect(screen.queryByTestId("event-subscription-kind-signal.received")).toBeNull();
    expect(screen.getByTestId("event-subscription-create-form").textContent).not.toContain(
      "모든 1단계 이벤트"
    );

    // Create valid Slack subscription -> Slack offers only 3 core kinds and sends clean workspace payload
    fireEvent.click(
      within(screen.getByTestId("event-subscription-format")).getByLabelText(/Slack/)
    );
    expect(screen.queryByTestId("event-subscription-kind-message.created")).toBeNull();
    fireEvent.change(screen.getByTestId("event-subscription-url-input"), {
      target: { value: slackUrl },
    });
    fireEvent.click(
      within(screen.getByTestId("event-subscription-kind-mention")).getByRole("checkbox")
    );
    fireEvent.click(screen.getByTestId("event-subscription-create"));

    await screen.findByTestId("event-subscription-created-notice");
    const postCalls = vi
      .mocked(settingsRequest)
      .mock.calls.filter((c) => c[1]?.method === "POST");
    expect(postCalls).toHaveLength(1);
    expect(JSON.parse(String(postCalls[0]?.[1]?.body))).toEqual({
      url: slackUrl,
      eventKinds: ["mention"],
      enabled: true,
      format: "slack",
    });

    // Second POST gets same URL + valid secret but explicit unknown format/scope -> NO secret card,
    // previous created notice is cleared, shows unverified error + reload button
    fireEvent.change(screen.getByTestId("event-subscription-url-input"), {
      target: { value: "https://hooks.example.com/expected" },
    });
    fireEvent.click(
      within(screen.getByTestId("event-subscription-kind-mention")).getByRole("checkbox")
    );
    fireEvent.click(screen.getByTestId("event-subscription-create"));

    await screen.findByTestId("event-subscription-create-error");
    expect(screen.queryByTestId("event-subscription-created-notice")).toBeNull();
    expect(screen.getByTestId("event-subscription-create-reload")).toBeTruthy();
    expect(screen.queryByTestId("event-subscription-secret")).toBeNull();
    expect(document.body.textContent).not.toContain("whsec_must_never_render");
  });

  it("High 2: a late first load cannot authorize a later connection", async () => {
    const sub = wireSub({ scope: "channels", channelIds: ["ch-priv-in"] });
    vi.mocked(settingsRequest).mockResolvedValue({ eventSubscriptions: [sub] });
    let first!: (channels: Channel[]) => void;
    let current!: (channels: Channel[]) => void;
    vi.mocked(listChannels)
      .mockImplementationOnce(() => new Promise<Channel[]>((resolve) => { first = resolve; }))
      .mockImplementationOnce(() => new Promise<Channel[]>((resolve) => { current = resolve; }));
    mount();
    await waitFor(() => expect(listChannels).toHaveBeenCalledTimes(1));
    await act(async () => { onlineManager.setOnline(false); });
    await act(async () => { onlineManager.setOnline(true); });
    await act(async () => { first(sampleChannels()); });
    expect(listChannels).toHaveBeenCalledTimes(2);
    expect(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
    await act(async () => { current([]); });
    await screen.findByTestId("event-subscription-empty");
    expect(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
  });

  it.each(["test", "toggle", "rotate", "delete", "redeliver"])("High 2: private %s cannot replay across disconnect", async (operation) => {
    const sub = wireSub({ scope: "channels", channelIds: ["ch-priv-in"] });
    const delivery = {
      id: "delivery", subscriptionId: sub.id, eventKind: "mention", outcome: "failed",
      attempts: 1, createdAtMs: Date.now() - 2000, finishedAtMs: Date.now() - 1000,
    };
    vi.mocked(settingsRequest).mockImplementation(async (path) =>
      path.endsWith("/event-subscriptions") ? { eventSubscriptions: [sub] } : { deliveries: [delivery] }
    );
    vi.mocked(listChannels).mockResolvedValueOnce(sampleChannels());
    const { client } = mount();
    if (operation === "redeliver") {
      fireEvent.click(await screen.findByTestId("event-subscription-deliveries-toggle"));
    }
    let action = await screen.findByTestId(`event-subscription-${operation}`);
    if (operation === "rotate" || operation === "delete") {
      fireEvent.click(action);
      action = await screen.findByTestId(`event-subscription-${operation}-confirm`);
    }
    vi.mocked(settingsRequest).mockClear();
    let finish!: (channels: Channel[]) => void;
    vi.mocked(listChannels).mockImplementationOnce(() => new Promise<Channel[]>((resolve) => { finish = resolve; }));
    await act(async () => {
      fireEvent.click(action);
      onlineManager.setOnline(false);
      await client.invalidateQueries({ queryKey: ["channels", WS] });
    });
    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(listChannels).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(client.getMutationCache().getAll()).toHaveLength(1);
    expect(vi.mocked(settingsRequest).mock.calls.filter(([path]) => path.includes(sub.id))).toHaveLength(0);
    await act(async () => { finish([]); });
    await screen.findByTestId("event-subscription-empty");
    expect(vi.mocked(settingsRequest).mock.calls.filter(([path]) => path.includes(sub.id))).toHaveLength(0);
  });

  it.each(["retained", "left", "fresh-cache"])("High 2: reconnect waits for membership before any private request (%s)", async (scenario) => {
    const sub = wireSub({ scope: "channels", channelIds: ["ch-priv-in"] });
    const delivery = {
      id: "delivery", subscriptionId: sub.id, eventKind: "mention", outcome: "failed",
      attempts: 1, createdAtMs: Date.now() - 2000, finishedAtMs: Date.now() - 1000,
    };
    vi.mocked(settingsRequest).mockImplementation(async (path) =>
      path.endsWith("/event-subscriptions") ? { eventSubscriptions: [sub] } : { deliveries: [delivery] }
    );
    vi.mocked(listChannels).mockResolvedValueOnce(sampleChannels());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    mount(ko, { client });
    fireEvent.click(await screen.findByTestId("event-subscription-deliveries-toggle"));
    await screen.findByTestId("event-subscription-delivery-row");
    const requests = () => vi.mocked(settingsRequest).mock.calls.filter(([path, init]) =>
      path.includes(sub.id) || init?.method === "POST"
    );
    expect(requests()).toHaveLength(1);
    let finish!: (channels: Channel[]) => void;
    vi.mocked(listChannels).mockImplementationOnce(() => new Promise<Channel[]>((resolve) => { finish = resolve; }));
    await act(async () => {
      onlineManager.setOnline(false);
      if (scenario !== "fresh-cache") {
        await client.invalidateQueries({ queryKey: ["channels", WS] });
        expect(client.getQueryState(["channels", WS])?.fetchStatus).toBe("paused");
        await client.invalidateQueries({ queryKey: ["settings", "event-subscription-deliveries"] });
      }
    });
    expect.soft(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
    expect.soft(screen.queryAllByTestId("event-subscription-delivery-row")).toHaveLength(0);
    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(listChannels).toHaveBeenCalledTimes(2));
    expect(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
    expect(screen.queryAllByTestId("event-subscription-delivery-row")).toHaveLength(0);
    expect(requests()).toHaveLength(1);
    await act(async () => {
      finish(sampleChannels().filter((ch) => scenario !== "left" || ch.id !== "ch-priv-in"));
    });
    if (scenario === "left") {
      await screen.findByTestId("event-subscription-empty");
      expect(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
      expect(requests()).toHaveLength(1);
    } else {
      await screen.findByTestId("event-subscription-row");
      expect(requests()).toHaveLength(1);
      fireEvent.click(screen.getByTestId("event-subscription-deliveries-toggle"));
      await screen.findByTestId("event-subscription-delivery-row");
      await waitFor(() => expect(requests()).toHaveLength(2));
    }
  });

  it("High 2: hides channel subscriptions (even with omitted channelKind) while channels load or fail, fires 0 delivery requests, and blocks create if selected channel disappears", async () => {
    const omittedKindChannelSub = wireSub({
      id: "019f94e3-4444-7000-8000-000000000001",
      url: "https://hooks.example.com/omitted-kind-private",
      scope: "channels",
      channelIds: ["ch-priv-empty-roster"],
    });
    const nonMemberPrivateSub = wireSub({
      id: "019f94e3-4444-7000-8000-000000000002",
      url: "https://hooks.example.com/non-member-private",
      scope: "channels",
      channelIds: ["ch-priv-out"],
      channelKind: "private",
    });
    vi.mocked(settingsRequest).mockImplementation(async (path) => {
      if (path.endsWith("/event-subscriptions")) {
        return { eventSubscriptions: [omittedKindChannelSub, nonMemberPrivateSub] };
      }
      return { deliveries: [] };
    });

    // 1. Channels fail to load -> 0 channel rows shown, error banner shown, 0 delivery requests
    vi.mocked(listChannels).mockRejectedValueOnce(new Error("channels unavailable"));
    const { client } = mount(ko, { extendedScopeSupported: true });
    await screen.findByTestId("event-subscription-channels-error");
    expect(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("omitted-kind-private");
    expect(document.body.textContent).not.toContain("non-member-private");
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => String(c[0]).includes("/deliveries"))
    ).toHaveLength(0);

    // 2. Channels succeed -> member private channel (with memberIds: []) appears, non-member stays hidden
    vi.mocked(listChannels).mockResolvedValueOnce(sampleChannels());
    fireEvent.click(
      within(screen.getByTestId("event-subscription-channels-error")).getByRole("button")
    );
    const rows = await screen.findAllByTestId("event-subscription-row");
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute("data-row-id")).toBe("019f94e3-4444-7000-8000-000000000001");
    expect(document.body.textContent).not.toContain("non-member-private");

    // 3. Select a private channel in CreateForm, then remove it from accessible channels -> submit is blocked (0 POST)
    fireEvent.click(screen.getByLabelText(/채널 선택/));
    const picker = await screen.findByTestId("event-subscription-channel-picker");
    fireEvent.click(within(picker).getByLabelText(/ops-private/));
    fireEvent.change(screen.getByTestId("event-subscription-url-input"), {
      target: { value: "https://hooks.example.com/private-hook" },
    });
    fireEvent.click(
      within(screen.getByTestId("event-subscription-kind-mention")).getByRole("checkbox")
    );

    // Simulate user leaving ops-private channel
    vi.mocked(listChannels).mockResolvedValueOnce(
      sampleChannels().filter((c) => c.id !== "ch-priv-in")
    );
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["channels", WS] });
    });

    await screen.findByTestId("event-subscription-channel-unavailable-error");
    fireEvent.click(screen.getByTestId("event-subscription-create"));
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => c[1]?.method === "POST")
    ).toHaveLength(0);
  });

  it("High 2: hides stale private rows and blocks deliveries/create while channels refetch, then reflects retained vs left membership and excludes foreign-workspace channels", async () => {
    const privateSubId = "019f94e3-4444-7000-8000-000000000010";
    const foreignWs = "019f94e3-0000-7000-8000-000000000099";
    const privateSub = wireSub({
      id: privateSubId,
      url: "https://hooks.example.com/private-refetch-sub",
      scope: "channels",
      channelIds: ["ch-priv-empty-roster"],
    });

    vi.mocked(settingsRequest).mockImplementation(async (path) => {
      if (String(path).endsWith("/event-subscriptions")) {
        return { eventSubscriptions: [privateSub] };
      }
      if (String(path).includes("/deliveries")) {
        return { deliveries: [] };
      }
      throw new Error(`Unexpected settingsRequest: ${String(path)}`);
    });

    const channelsWithForeign: (Channel & { confidential?: boolean })[] = [
      ...sampleChannels(),
      {
        id: "ch-foreign-ws",
        workspaceId: foreignWs,
        kind: "public",
        name: "foreign-workspace-chan",
        memberIds: [],
        muted: false,
      },
    ];

    vi.mocked(listChannels).mockResolvedValueOnce(channelsWithForeign);
    const { client } = mount(ko, { extendedScopeSupported: true });

    // 1. Initial load confirmed -> private row appears, foreign workspace channel excluded from picker
    const initialRows = await screen.findAllByTestId("event-subscription-row");
    expect(initialRows).toHaveLength(1);
    expect(initialRows[0].getAttribute("data-row-id")).toBe(privateSubId);

    fireEvent.click(screen.getByLabelText(/채널 선택/));
    const picker = await screen.findByTestId("event-subscription-channel-picker");
    expect(picker.textContent).not.toContain("foreign-workspace-chan");

    // Select a private channel in CreateForm so we also verify create is blocked during refetch
    fireEvent.click(within(picker).getByLabelText(/ops-private/));
    fireEvent.change(screen.getByTestId("event-subscription-url-input"), {
      target: { value: "https://hooks.example.com/during-refetch" },
    });
    fireEvent.click(
      within(screen.getByTestId("event-subscription-kind-mention")).getByRole("checkbox")
    );

    // Open deliveries panel once, then trigger channel refetch -> row & deliveries must NOT persist/fire while refetch is in-flight
    let resolveRefetch1: ((channels: Channel[]) => void) | null = null;
    vi.mocked(listChannels).mockImplementationOnce(
      () =>
        new Promise<Channel[]>((resolve) => {
          resolveRefetch1 = resolve;
        })
    );

    act(() => {
      void client.invalidateQueries({ queryKey: ["channels", WS] });
    });

    await waitFor(() => {
      expect(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
    });
    expect(document.body.textContent).not.toContain("private-refetch-sub");
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => String(c[0]).includes("/deliveries"))
    ).toHaveLength(0);

    // Create while channel refetch is in-flight -> blocked with 0 POST calls
    fireEvent.click(screen.getByTestId("event-subscription-create"));
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => c[1]?.method === "POST")
    ).toHaveLength(0);

    // 2. Refetch 1 resolves with membership RETAINED -> row reappears and deliveries can be opened
    await act(async () => {
      resolveRefetch1?.(sampleChannels());
    });
    const retainedRows = await screen.findAllByTestId("event-subscription-row");
    expect(retainedRows).toHaveLength(1);
    fireEvent.click(within(retainedRows[0]).getByTestId("event-subscription-deliveries-toggle"));
    await within(retainedRows[0]).findByTestId("event-subscription-deliveries-empty");
    const deliveriesAfterRetain = vi
      .mocked(settingsRequest)
      .mock.calls.filter((c) => String(c[0]).includes("/deliveries")).length;
    expect(deliveriesAfterRetain).toBe(1);

    // 3. Refetch 2 starts -> row hides immediately during in-flight, 0 new deliveries requests
    let resolveRefetch2: ((channels: Channel[]) => void) | null = null;
    vi.mocked(listChannels).mockImplementationOnce(
      () =>
        new Promise<Channel[]>((resolve) => {
          resolveRefetch2 = resolve;
        })
    );
    act(() => {
      void client.invalidateQueries({ queryKey: ["channels", WS] });
    });
    await waitFor(() => {
      expect(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
    });
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => String(c[0]).includes("/deliveries"))
    ).toHaveLength(deliveriesAfterRetain);

    // 4. Refetch 2 resolves with user LEFT private channel -> row remains 0, 0 new deliveries requests
    await act(async () => {
      resolveRefetch2?.(sampleChannels().filter((c) => c.id !== "ch-priv-empty-roster"));
    });
    await screen.findByTestId("event-subscription-empty");
    expect(screen.queryAllByTestId("event-subscription-row")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("private-refetch-sub");
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => String(c[0]).includes("/deliveries"))
    ).toHaveLength(deliveriesAfterRetain);
  });

  it("masks Slack/Discord and legacy oort Slack URLs, gates redeliver on enabled state & finishedAtMs, caps 51 deliveries at 50, deletes & refetches, and scrubs secrets on dismiss/access loss", async () => {
    const now = Date.now();
    const pausedOortId = "019f94e3-1111-7000-8000-000000000010";
    const activeOortId = "019f94e3-1111-7000-8000-000000000011";
    const slackId = "019f94e3-1111-7000-8000-000000000012";
    const legacySlackAsOortId = "019f94e3-1111-7000-8000-000000000013";
    const hiddenPrivateId = "019f94e3-1111-7000-8000-000000000014";

    let currentSubs = [
      wireSub({
        id: pausedOortId,
        format: "oort",
        url: "https://hooks.example.com/paused",
        enabled: false,
        disabledReason: "consecutive_failures",
        createdAtMs: now - 4000,
      }),
      wireSub({
        id: activeOortId,
        format: "oort",
        url: "https://hooks.example.com/active",
        enabled: true,
        createdAtMs: now - 3000,
      }),
      wireSub({
        id: slackId,
        format: "slack",
        url: "https://hooks.slack.com/services/T111/B222/SECRETTOKEN9999",
        eventKinds: ["work.status_changed"],
        enabled: true,
        ownerOrphaned: true,
        createdAtMs: now - 2000,
      }),
      wireSub({
        id: legacySlackAsOortId,
        format: "oort",
        url: "https://hooks.slack.com/services/T111/B222/LEGACYTOKEN7777",
        eventKinds: ["mention"],
        enabled: true,
        createdAtMs: now - 1000,
      }),
      wireSub({
        id: hiddenPrivateId,
        format: "oort",
        url: "https://hooks.example.com/secret-private",
        scope: "channels",
        channelIds: ["ch-priv-out"],
        channelKind: "private",
        createdAtMs: now - 500,
      }),
    ];

    // 51 deliveries for activeOortId: 1 recent-finished fail (created 8d ago, finished 1m ago),
    // 1 expired fail (finished 8d ago), plus 49 delivered rows -> UI must show exactly 50 rows.
    const fiftyOneDeliveries = [
      {
        id: "del-recent-fail",
        subscriptionId: activeOortId,
        eventKind: "mention",
        test: false,
        outcome: "failed",
        attempts: 8,
        httpStatus: 502,
        durationMs: 120,
        failureClass: "server_error",
        createdAtMs: now - 8 * 24 * 60 * 60 * 1000,
        finishedAtMs: now - 60_000,
      },
      {
        id: "del-old-fail",
        subscriptionId: activeOortId,
        eventKind: "mention",
        test: false,
        outcome: "failed",
        attempts: 8,
        httpStatus: 500,
        durationMs: 90,
        failureClass: "server_error",
        createdAtMs: now - 9 * 24 * 60 * 60 * 1000,
        finishedAtMs: now - 8 * 24 * 60 * 60 * 1000,
      },
      ...Array.from({ length: 49 }, (_, i) => ({
        id: `del-ok-${i}`,
        subscriptionId: activeOortId,
        eventKind: "mention",
        test: false,
        outcome: "delivered",
        attempts: 1,
        httpStatus: 200,
        durationMs: 42,
        createdAtMs: now - (i + 1) * 1000,
        finishedAtMs: now - (i + 1) * 1000,
      })),
    ];

    const pausedDeliveries = [
      {
        id: "del-paused-fail",
        subscriptionId: pausedOortId,
        eventKind: "mention",
        test: false,
        outcome: "failed",
        attempts: 8,
        httpStatus: 502,
        durationMs: 120,
        failureClass: "server_error",
        createdAtMs: now - 60_000,
        finishedAtMs: now - 60_000,
      },
    ];

    vi.mocked(settingsRequest).mockImplementation(async (path, init) => {
      const p = String(path);
      const method = init?.method ?? "GET";
      if (method === "GET" && p.endsWith("/event-subscriptions")) {
        return { eventSubscriptions: currentSubs };
      }
      if (method === "GET" && p.endsWith(`/${activeOortId}/deliveries`)) {
        return { deliveries: fiftyOneDeliveries };
      }
      if (method === "GET" && p.endsWith(`/${pausedOortId}/deliveries`)) {
        return { deliveries: pausedDeliveries };
      }
      if (method === "POST" && p.endsWith(`/${activeOortId}/test`)) {
        return {
          completed: true,
          delivery: {
            id: "del-ping",
            subscriptionId: activeOortId,
            eventKind: "ping",
            test: true,
            outcome: "delivered",
            attempts: 1,
            httpStatus: 200,
            durationMs: 88,
            createdAtMs: now,
            finishedAtMs: now,
          },
        };
      }
      if (method === "POST" && p.endsWith(`/${activeOortId}/rotate`)) {
        return {
          id: activeOortId,
          secret: "whsec_rotated_once_only",
          signatureVersion: "v1",
          algorithm: "HMAC-SHA256",
          previousSecretExpiresAtMs: now + 86_400_000,
        };
      }
      if (
        method === "POST" &&
        p.endsWith(`/${activeOortId}/deliveries/del-recent-fail/redeliver`)
      ) {
        return {
          delivery: {
            id: "del-new",
            subscriptionId: activeOortId,
            eventKind: "mention",
            redeliveryOf: "del-recent-fail",
            test: false,
            outcome: "pending",
            attempts: 0,
            createdAtMs: now,
          },
        };
      }
      if (method === "DELETE" && p.endsWith(`/${slackId}`)) {
        const deleted = currentSubs.find((s) => s.id === slackId)!;
        currentSubs = currentSubs.filter((s) => s.id !== slackId);
        return { eventSubscription: deleted };
      }
      throw new Error(`Unexpected settingsRequest: ${method} ${p}`);
    });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());

    const { client } = mount(ko);
    const rows = await screen.findAllByTestId("event-subscription-row");

    // Non-member private channel subscription is hidden (0 exposure, 0 delivery requests)
    expect(rows).toHaveLength(4);
    expect(document.body.textContent).not.toContain("secret-private");

    // Slack row masks URL to host + last 4 chars, shows owner-orphaned, and has no test/rotate buttons
    const slackRow = rows.find((r) => r.getAttribute("data-row-id") === slackId)!;
    expect(within(slackRow).getByTestId("event-subscription-url").textContent).toBe(
      "hooks.slack.com/…9999"
    );
    expect(slackRow.textContent).not.toContain("SECRETTOKEN");
    expect(
      within(slackRow).getByTestId("event-subscription-toggle").getAttribute("aria-label")
    ).not.toContain("SECRETTOKEN");
    expect(slackRow.getAttribute("data-state")).toBe("owner_orphaned");
    expect(within(slackRow).queryByTestId("event-subscription-test")).toBeNull();
    expect(within(slackRow).queryByTestId("event-subscription-rotate")).toBeNull();

    // High 1: legacy oort row with Slack URL is ALSO masked in both text and aria-label
    const legacyRow = rows.find((r) => r.getAttribute("data-row-id") === legacySlackAsOortId)!;
    expect(within(legacyRow).getByTestId("event-subscription-url").textContent).toBe(
      "hooks.slack.com/…7777"
    );
    expect(legacyRow.textContent).not.toContain("LEGACYTOKEN");
    expect(
      within(legacyRow).getByTestId("event-subscription-toggle").getAttribute("aria-label")
    ).not.toContain("LEGACYTOKEN");

    // Medium 2: Paused row shows "다시 켜기" and blocks redelivery (0 "다시 보내기" buttons + note)
    const pausedRow = rows.find((r) => r.getAttribute("data-row-id") === pausedOortId)!;
    expect(pausedRow.getAttribute("data-state")).toBe("auto_disabled");
    expect(within(pausedRow).getByTestId("event-subscription-toggle").textContent).toBe(
      "다시 켜기"
    );
    fireEvent.click(within(pausedRow).getByTestId("event-subscription-deliveries-toggle"));
    await within(pausedRow).findByTestId("event-subscription-redeliver-disabled-note");
    expect(within(pausedRow).queryAllByTestId("event-subscription-redeliver")).toHaveLength(0);

    // Active oort row: test send, rotate (with 24h signature copy & 0 secret in MutationCache), dismiss, redeliver, 50 cap
    const activeRow = rows.find((r) => r.getAttribute("data-row-id") === activeOortId)!;
    fireEvent.click(within(activeRow).getByTestId("event-subscription-test"));
    const testResult = await within(activeRow).findByTestId("event-subscription-test-result");
    expect(testResult.textContent).toContain("HTTP 200");
    expect(testResult.textContent).toContain(`${88}${"ms"}`);

    // Rotate secret -> verify 24h overlap mentions two signatures (not secrets) & MutationCache holds 0 secret
    fireEvent.click(within(activeRow).getByTestId("event-subscription-rotate"));
    const confirmRotate = await within(activeRow).findByTestId(
      "event-subscription-rotate-confirm"
    );
    fireEvent.click(confirmRotate);
    const secretCard = await screen.findByTestId("event-subscription-secret");
    expect(secretCard.textContent).toContain("whsec_rotated_once_only");
    expect(secretCard.textContent).toContain("24시간");
    expect(secretCard.textContent).toContain("서명");
    expect(JSON.stringify(client.getMutationCache().getAll())).not.toContain(
      "whsec_rotated_once_only"
    );

    // Dismiss secret card -> removed from DOM and still 0 in MutationCache
    fireEvent.click(screen.getByTestId("event-subscription-secret-dismiss"));
    expect(screen.queryByTestId("event-subscription-secret")).toBeNull();
    expect(JSON.stringify(client.getMutationCache().getAll())).not.toContain(
      "whsec_rotated_once_only"
    );

    // Delivery log on active row: 51 server rows -> renders 50 rows; only recent-finished fail has "다시 보내기"
    fireEvent.click(within(activeRow).getByTestId("event-subscription-deliveries-toggle"));
    const deliveryRows = await within(activeRow).findAllByTestId(
      "event-subscription-delivery-row"
    );
    expect(deliveryRows).toHaveLength(50);
    const redeliverButtons = within(activeRow).getAllByTestId("event-subscription-redeliver");
    expect(redeliverButtons).toHaveLength(1);
    expect(redeliverButtons[0].textContent).toBe("다시 보내기");

    fireEvent.click(redeliverButtons[0]);
    await waitFor(() => {
      expect(settingsRequest).toHaveBeenCalledWith(
        expect.stringContaining(`/${activeOortId}/deliveries/del-recent-fail/redeliver`),
        expect.objectContaining({ method: "POST" })
      );
    });

    // Delete Slack row -> confirm -> refetches list -> row disappears
    fireEvent.click(within(slackRow).getByTestId("event-subscription-delete"));
    const confirmDelete = await within(slackRow).findByTestId(
      "event-subscription-delete-confirm"
    );
    fireEvent.click(confirmDelete);
    await waitFor(() => {
      expect(screen.getAllByTestId("event-subscription-row")).toHaveLength(3);
    });
    expect(screen.getByTestId("event-subscription-removed").textContent).toBeTruthy();
    expect(
      vi.mocked(settingsRequest).mock.calls.filter((c) => String(c[0]).includes(hiddenPrivateId))
    ).toHaveLength(0);
  });

  it("Medium 3: closes open secret card when subscription disappears or access is lost, and discards late rotate responses", async () => {
    const subId = "019f94e3-5555-7000-8000-000000000001";
    let listResponse: () => Promise<unknown> = async () => ({
      eventSubscriptions: [wireSub({ id: subId })],
    });
    let resolveLateRotate: ((value: unknown) => void) | null = null;
    let rotateCall = 0;

    vi.mocked(settingsRequest).mockImplementation(async (path, init) => {
      const p = String(path);
      if ((init?.method ?? "GET") === "GET" && p.endsWith("/event-subscriptions")) {
        return listResponse();
      }
      if (init?.method === "POST" && p.endsWith(`/${subId}/rotate`)) {
        rotateCall += 1;
        if (rotateCall === 1) {
          return {
            id: subId,
            secret: "whsec_first_secret",
            signatureVersion: "v1",
            algorithm: "HMAC-SHA256",
          };
        }
        return new Promise((resolve) => {
          resolveLateRotate = resolve;
        });
      }
      throw new Error(`Unexpected: ${p}`);
    });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());

    const { client } = mount(ko);
    const row = await screen.findByTestId("event-subscription-row");

    // 1. Rotate opens secret card; when row disappears from list on refetch, secret card closes immediately
    fireEvent.click(within(row).getByTestId("event-subscription-rotate"));
    fireEvent.click(await within(row).findByTestId("event-subscription-rotate-confirm"));
    expect((await screen.findByTestId("event-subscription-secret")).textContent).toContain(
      "whsec_first_secret"
    );

    listResponse = async () => ({ eventSubscriptions: [] });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["settings", "event-subscriptions", WS] });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("event-subscription-secret")).toBeNull();
    });

    // 2. Restore row, start a second rotate, lose admin access (403) before rotate resolves -> late secret is discarded
    listResponse = async () => ({ eventSubscriptions: [wireSub({ id: subId })] });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["settings", "event-subscriptions", WS] });
    });
    const rowAgain = await screen.findByTestId("event-subscription-row");
    fireEvent.click(within(rowAgain).getByTestId("event-subscription-rotate"));
    fireEvent.click(await within(rowAgain).findByTestId("event-subscription-rotate-confirm"));

    await waitFor(() => expect(resolveLateRotate).not.toBeNull());

    listResponse = async () => {
      throw new ApiError(403, "forbidden");
    };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["settings", "event-subscriptions", WS] });
    });
    await screen.findByTestId("operator-notice");

    await act(async () => {
      resolveLateRotate?.({
        id: subId,
        secret: "whsec_late_secret_must_be_discarded",
        signatureVersion: "v1",
        algorithm: "HMAC-SHA256",
      });
    });
    expect(screen.queryByTestId("event-subscription-secret")).toBeNull();
    expect(document.body.textContent).not.toContain("whsec_late_secret_must_be_discarded");
    expect(JSON.stringify(client.getMutationCache().getAll())).not.toContain(
      "whsec_late_secret_must_be_discarded"
    );
  });

  it("renders zero Hangul characters on the English screen", async () => {
    vi.mocked(settingsRequest).mockResolvedValue({
      eventSubscriptions: [
        wireSub({
          id: "019f94e3-6666-7000-8000-000000000001",
          format: "oort",
          enabled: true,
          ownerOrphaned: true,
        }),
      ],
    });
    vi.mocked(listChannels).mockResolvedValue(sampleChannels());

    const { container } = mount(en);
    await screen.findByTestId("event-subscription-list");

    expect(container.textContent ?? "").not.toMatch(/[가-힣]/);
  });

  it("B1: renders channel-scoped lists as wrapping full text outside shrink-0 chips so narrow widths never clip channel names", async () => {
    const longPublicName =
      "2026-하반기-고객지원-에스컬레이션-및-장애대응-customer-escalation-war-room";
    const longPrivateName =
      "2026-비공개-장애대응-전용-에스컬레이션-채널-이름-private-incident-room";
    const narrowChannels: (Channel & { confidential?: boolean })[] = [
      { id: "ch-pub-1", workspaceId: WS, kind: "public", name: "general", memberIds: [], muted: false },
      { id: "ch-pub-2", workspaceId: WS, kind: "public", name: "엔진", memberIds: [], muted: false },
      { id: "ch-pub-3", workspaceId: WS, kind: "public", name: "release-notes", memberIds: [], muted: false },
      { id: "ch-pub-4", workspaceId: WS, kind: "public", name: "고객지원", memberIds: [], muted: false },
      { id: "ch-pub-5", workspaceId: WS, kind: "public", name: "디자인", memberIds: [], muted: false },
      { id: "ch-pub-6", workspaceId: WS, kind: "public", name: "모바일", memberIds: [], muted: false },
      { id: "ch-pub-long", workspaceId: WS, kind: "public", name: longPublicName, memberIds: [], muted: false },
      { id: "ch-priv-long", workspaceId: WS, kind: "private", name: longPrivateName, memberIds: [ME], muted: false },
    ];
    const multiId = "019f94e3-7777-7000-8000-000000000001";
    const longPubId = "019f94e3-7777-7000-8000-000000000002";
    const longPrivId = "019f94e3-7777-7000-8000-000000000003";
    const workspaceIdSub = "019f94e3-7777-7000-8000-000000000004";

    vi.mocked(settingsRequest).mockResolvedValue({
      eventSubscriptions: [
        wireSub({
          id: multiId,
          scope: "channels",
          channelIds: ["ch-pub-1", "ch-pub-2", "ch-pub-3", "ch-pub-4", "ch-pub-5", "ch-pub-6"],
        }),
        wireSub({
          id: longPubId,
          scope: "channels",
          channelIds: ["ch-pub-1", "ch-pub-long"],
        }),
        wireSub({
          id: longPrivId,
          scope: "channels",
          channelKind: "private",
          channelIds: ["ch-priv-long"],
        }),
        wireSub({
          id: workspaceIdSub,
          scope: "workspace",
        }),
      ],
    });
    vi.mocked(listChannels).mockResolvedValue(narrowChannels);

    mount(ko);
    const list = await screen.findByTestId("event-subscription-list");
    const rows = within(list).getAllByTestId("event-subscription-row");
    expect(rows).toHaveLength(4);

    function assertWrapsWithinNarrowRow(
      row: HTMLElement,
      listEl: HTMLElement,
      expectedChannelTokens: string[]
    ) {
      const scopeEl = within(row).getByTestId("event-subscription-row-scope");
      expect(scopeEl.tagName).toBe("P");
      const text = scopeEl.textContent ?? "";
      for (const token of expectedChannelTokens) {
        expect(text).toContain(token);
      }
      expect(text).not.toContain("…");

      // Scope line must shrink and wrap long channel names instead of living in a non-shrinking chip.
      const tokens = scopeEl.className.split(/\s+/);
      expect(tokens).toContain("min-w-0");
      expect(tokens.some((c) => c === "break-words" || c === "break-all")).toBe(true);
      expect(tokens).not.toContain("shrink-0");
      expect(tokens).not.toContain("whitespace-nowrap");
      expect(tokens).not.toContain("truncate");
      expect(tokens).not.toContain("overflow-hidden");
      expect(tokens.some((c) => c.startsWith("line-clamp-"))).toBe(false);

      // Every flex ancestor up to the list container must allow shrinking without nowrap.
      let cur: HTMLElement | null = scopeEl.parentElement;
      while (cur && cur !== listEl.parentElement) {
        const cls = cur.className.split(/\s+/);
        expect(cls).toContain("min-w-0");
        expect(cls).not.toContain("shrink-0");
        expect(cls).not.toContain("whitespace-nowrap");
        cur = cur.parentElement;
      }

      // No shrink-0 StatusChip inside the row may hold channel names.
      const nonShrinkingSpans = [...row.querySelectorAll("span")].filter((el) =>
        el.className.split(/\s+/).includes("shrink-0")
      );
      for (const chip of nonShrinkingSpans) {
        for (const token of expectedChannelTokens) {
          expect(chip.textContent ?? "").not.toContain(token);
        }
      }
    }

    const multiRow = rows.find((r) => r.getAttribute("data-row-id") === multiId)!;
    assertWrapsWithinNarrowRow(multiRow, list, [
      "#general",
      "#엔진",
      "#release-notes",
      "#고객지원",
      "#디자인",
      "#모바일",
    ]);

    const longPubRow = rows.find((r) => r.getAttribute("data-row-id") === longPubId)!;
    assertWrapsWithinNarrowRow(longPubRow, list, ["#general", `#${longPublicName}`]);

    const longPrivRow = rows.find((r) => r.getAttribute("data-row-id") === longPrivId)!;
    assertWrapsWithinNarrowRow(longPrivRow, list, [`#${longPrivateName}`]);
    expect(within(longPrivRow).getByTestId("event-subscription-row-scope").textContent).toContain(
      "비공개 채널"
    );

    const workspaceRow = rows.find((r) => r.getAttribute("data-row-id") === workspaceIdSub)!;
    expect(within(workspaceRow).queryByTestId("event-subscription-row-scope")).toBeNull();
    expect(workspaceRow.textContent).toContain("공간 전체(공개 채널)");

    // Verify en-US rendering uses the same non-overflowing scope line.
    cleanup();
    mount(en);
    const enList = await screen.findByTestId("event-subscription-list");
    const enRows = within(enList).getAllByTestId("event-subscription-row");
    const enMultiRow = enRows.find((r) => r.getAttribute("data-row-id") === multiId)!;
    assertWrapsWithinNarrowRow(enMultiRow, enList, ["#general", "#release-notes"]);
    expect(within(enMultiRow).getByTestId("event-subscription-row-scope").textContent).toMatch(
      /^Channels: /
    );
  });
});
