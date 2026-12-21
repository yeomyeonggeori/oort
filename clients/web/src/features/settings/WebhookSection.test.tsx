// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { ApiError, type Channel, type RosterMember } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import {
  createWebhookInstallation,
  decideWebhookAssignee,
  listWebhookInstallations,
  listWebhookReceipts,
  revokeWebhookInstallation,
  rotateWebhookSecret,
  sendTestWebhookSignal,
  updateWebhookInstallation,
} from "@momo/core/features/webhooks/api";
import { fetchGithubOverview } from "@momo/core/features/github/api";
import { parseWorkspaceOverview } from "@momo/core/features/github/model";
import { listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { WebhookSection } from "./WebhookSection";
import { webhookDeliveriesQuery, webhookDeliveriesQueryKey } from "./webhookCredentialScope";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockAutomationProvided = true;

vi.mock("@momo/core/features/webhooks/model", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/webhooks/model")>();
  return {
    ...actual,
    isInboundWebhookAutomationProvided: () => mockAutomationProvided,
  };
});

vi.mock("@momo/core/features/webhooks/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/webhooks/api")>();
  return {
    ...actual,
    listWebhookInstallations: vi.fn(),
    createWebhookInstallation: vi.fn(),
    rotateWebhookSecret: vi.fn(),
    revokeWebhookInstallation: vi.fn(),
    updateWebhookInstallation: vi.fn(),
    decideWebhookAssignee: vi.fn(),
    sendTestWebhookSignal: vi.fn(),
    listWebhookReceipts: vi.fn(),
  };
});

vi.mock("@momo/core/features/github/api", () => ({
  fetchGithubOverview: vi.fn(),
}));

vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>();
  return {
    ...actual,
    listHostedConnections: vi.fn(),
  };
});

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    resolveServerBaseUrl: () => "https://oort.example",
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const ADMIN_ID = "00000000-0000-7000-8000-000000000101";
const OWNER_HUMAN_ID = "00000000-0000-7000-8000-000000000102";
const MEMBER_ID = "00000000-0000-7000-8000-000000000103";
const GUEST_ID = "00000000-0000-7000-8000-000000000104";
const AGENT_CONTROLLED_ID = "00000000-0000-7000-8000-000000000201";
const AGENT_EXTERNAL_ID = "00000000-0000-7000-8000-000000000202";
const AGENT_HERMES_ID = "00000000-0000-7000-8000-000000000203";
const AGENT_NO_OWNER_ID = "00000000-0000-7000-8000-000000000204";
const AGENT_LOCAL_SUB_ID = "00000000-0000-7000-8000-000000000205";
const AGENT_UNKNOWN_PLACE_ID = "00000000-0000-7000-8000-000000000206";
const AGENT_EXT_UNAPPROVED_ID = "00000000-0000-7000-8000-000000000207";

const CH_QA = "00000000-0000-7000-8000-000000000301";
const CH_PRIVATE_JOINED = "00000000-0000-7000-8000-000000000302";
const CH_PRIVATE_OUTSIDE = "00000000-0000-7000-8000-000000000303";
const CH_CONFIDENTIAL = "00000000-0000-7000-8000-000000000304";
const CH_DM = "00000000-0000-7000-8000-000000000305";

const INST_ACTIVE = "00000000-0000-7000-8000-000000000901";
const INST_PAUSED_AUTO = "00000000-0000-7000-8000-000000000902";
const INST_REVOKED = "00000000-0000-7000-8000-000000000903";

type TestChannel = Channel & { confidential?: boolean };

let mockChannels: TestChannel[] = [];
let mockDms: TestChannel[] = [];
let mockRoster: RosterMember[] = [];

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({
      groups: { channels: mockChannels, dms: mockDms },
      data: [...mockChannels, ...mockDms],
      isPending: false,
      isError: false,
    }),
    useDirectory: () => ({
      directory: actual.makeDirectory(mockRoster),
      data: mockRoster,
      isPending: false,
      isError: false,
    }),
  };
});

async function englishLocale(): Promise<AppLocale> {
  return createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
}

const TS = { createdAtMs: 1_754_000_000_000, updatedAtMs: 1_754_000_000_000 };

function defaultRoster(): RosterMember[] {
  return [
    {
      ...TS,
      id: ADMIN_ID,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "Admin Lead",
      handle: "adminlead",
      role: "admin",
      channelCount: 2,
      channelIds: [CH_QA, CH_PRIVATE_JOINED],
      capabilities: [],
    },
    {
      ...TS,
      id: OWNER_HUMAN_ID,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "Agent Owner",
      handle: "agentowner",
      role: "member",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
    },
    {
      ...TS,
      id: MEMBER_ID,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "Regular Member",
      handle: "member1",
      role: "member",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
    },
    {
      ...TS,
      id: GUEST_ID,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "Guest User",
      handle: "guest1",
      role: "guest",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
    },
    {
      ...TS,
      id: AGENT_CONTROLLED_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "Triage Bot",
      handle: "triage",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
      brain: "team_key",
      executionPlace: "shared_runner",
      ownerHumanId: OWNER_HUMAN_ID,
    },
    {
      ...TS,
      id: AGENT_EXTERNAL_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "External Bot",
      handle: "extbot",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
      brain: "external",
      executionPlace: "external_connection",
      ownerHumanId: OWNER_HUMAN_ID,
    },
    {
      ...TS,
      id: AGENT_HERMES_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "Hermes Local",
      handle: "hermes",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
      brain: "team_key",
      executionPlace: "same_server",
      ownerHumanId: OWNER_HUMAN_ID,
    },
    {
      ...TS,
      id: AGENT_NO_OWNER_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "Solo Bot",
      handle: "solobot",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
      brain: "team_key",
      executionPlace: "dedicated_runner",
    },
    {
      ...TS,
      id: AGENT_LOCAL_SUB_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "Local Sub Bot",
      handle: "localsub",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
      brain: "subscription",
      executionPlace: "local_machine",
      ownerHumanId: OWNER_HUMAN_ID,
    },
    {
      ...TS,
      id: AGENT_UNKNOWN_PLACE_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "Mystery Bot",
      handle: "mystery",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
      brain: "team_key",
    },
    {
      ...TS,
      id: AGENT_EXT_UNAPPROVED_ID,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "Unapproved External",
      handle: "unapprovedext",
      channelCount: 1,
      channelIds: [CH_QA],
      capabilities: [],
      brain: "external",
      executionPlace: "external_connection",
      ownerHumanId: OWNER_HUMAN_ID,
    },
  ];
}

function defaultChannels(): { channels: TestChannel[]; dms: TestChannel[] } {
  return {
    channels: [
      // Real server response shape (routes/channels.rs:140-158): non-DM channels always carry memberIds: []
      { id: CH_QA, workspaceId: WS, kind: "public", name: "qa-signals", memberIds: [], muted: false },
      {
        id: CH_PRIVATE_JOINED,
        workspaceId: WS,
        kind: "private",
        name: "ops-private",
        memberIds: [],
        muted: false,
      },
      {
        id: CH_PRIVATE_OUTSIDE,
        workspaceId: WS,
        kind: "private",
        name: "hidden-private",
        memberIds: [],
        muted: false,
      },
      {
        id: CH_CONFIDENTIAL,
        workspaceId: WS,
        kind: "private",
        name: "confidential-sec",
        memberIds: [],
        confidential: true,
        muted: false,
      },
    ],
    dms: [{ id: CH_DM, workspaceId: WS, kind: "dm", name: "dm-1", muted: false }],
  };
}

function defaultInstallations() {
  return [
    {
      id: INST_ACTIVE,
      channelId: CH_QA,
      authorMemberId: ADMIN_ID,
      mode: "native",
      label: "QA Feedback",
      status: "active",
      createdAtMs: 1_754_700_000_000,
      updatedAtMs: 1_754_700_000_000,
      assignedAgentId: AGENT_CONTROLLED_ID,
      assignedHumanId: OWNER_HUMAN_ID,
      assignedHumanStatus: "pending",
      temporaryAdminMemberId: ADMIN_ID,
      signalType: "feedback",
      signalSeverity: "normal",
      automationStage: "open_work",
      lastReceivedAtMs: 1_754_710_000_000,
      todayCount: 7,
    },
    {
      id: INST_PAUSED_AUTO,
      channelId: CH_QA,
      authorMemberId: ADMIN_ID,
      mode: "raw_json",
      label: "Incident JSON",
      status: "active",
      automationPaused: true,
      automationPausedReason: "consecutive_failures",
      createdAtMs: 1_754_600_000_000,
      updatedAtMs: 1_754_650_000_000,
      assignedAgentId: AGENT_CONTROLLED_ID,
      assignedHumanId: ADMIN_ID,
      assignedHumanStatus: "accepted",
      automationStage: "pull_request",
      allowedRepoIds: [501],
      prStageConfirmedAtMs: 1_754_600_000_000,
      todayCount: 3,
    },
    {
      id: INST_REVOKED,
      channelId: CH_QA,
      authorMemberId: ADMIN_ID,
      mode: "slack_compatible",
      label: "Retired Hook",
      status: "revoked",
      createdAtMs: 1_754_500_000_000,
      updatedAtMs: 1_754_550_000_000,
    },
  ];
}

let container: HTMLDivElement;
let root: Root;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderSection(
  props: { memberId?: string; offline?: boolean } = {},
  localePromise: Promise<AppLocale> = koreanLocale()
) {
  const locale = await localePromise;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const renderElement = (p: { memberId?: string; offline?: boolean } = props): ReactElement => (
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <WebhookSection workspaceId={WS} memberId={p.memberId ?? ADMIN_ID} offline={p.offline ?? false} />
      </QueryClientProvider>
    </LocaleProvider>
  );
  const rerender = async (next: { memberId?: string; offline?: boolean } = props) => {
    await act(async () => { root.render(renderElement(next)); });
    await flush();
  };
  await act(async () => {
    root.unmount();
    root = createRoot(container);
    root.render(renderElement());
  });
  await flush();
  return { queryClient, rerender };
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function selectListboxOption(testId: string, optionText: string) {
  const trigger = container.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`
  );
  if (!trigger) throw new Error(`Missing select ${testId}`);
  await act(async () => {
    trigger.click();
  });
  await flush();
  const options = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]')
  );
  const match = options.find((opt) =>
    (opt.textContent ?? "").includes(optionText)
  );
  if (!match) {
    throw new Error(
      `Option "${optionText}" not found in [${options
        .map((o) => o.textContent)
        .join(", ")}]`
    );
  }
  await act(async () => {
    match.click();
  });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAutomationProvided = true;
  const ch = defaultChannels();
  mockChannels = ch.channels;
  mockDms = ch.dms;
  mockRoster = defaultRoster();

  vi.mocked(listHostedConnections).mockResolvedValue({
    connections: [
      {
        id: "conn-ext-1",
        agentMemberId: AGENT_EXTERNAL_ID,
        status: "active",
        authMode: "oauth",
        audience: "/v1/mcp/agent-port",
        approvedChannelIds: [CH_QA],
        approvedScopes: ["agent:port:connect"],
        createdAtMs: 1_754_000_000_000,
        updatedAtMs: 1_754_000_000_000,
      },
      {
        id: "conn-ext-2",
        agentMemberId: AGENT_EXT_UNAPPROVED_ID,
        status: "active",
        authMode: "oauth",
        audience: "/v1/mcp/agent-port",
        approvedChannelIds: [],
        approvedScopes: ["agent:port:connect"],
        createdAtMs: 1_754_000_000_000,
        updatedAtMs: 1_754_000_000_000,
      },
    ],
  });

  vi.mocked(listWebhookInstallations).mockResolvedValue({
    installations: defaultInstallations(),
  });
  vi.mocked(listWebhookReceipts).mockResolvedValue({
    receipts: [
      { receivedAtMs: 1_754_710_000_000, outcome: "accepted", bodyBytes: 420, redactedCount: 1, signalId: "sig-101", body: "LEAKED_BODY_DO_NOT_RENDER" },
      { receivedAtMs: 1_754_709_000_000, outcome: "body_too_large", bodyBytes: 300_000, redactedCount: 0, body: "ANOTHER_LEAKED_BODY" },
    ],
  });
  // Exercise the real parseWorkspaceOverview wire parser (never bypass parser)
  vi.mocked(fetchGithubOverview).mockResolvedValue(
    parseWorkspaceOverview({
      appRegistered: true,
      installations: [
        {
          installationId: 77,
          accountLogin: "acme-org",
          accountType: "Organization",
          repositorySelection: "selected",
          suspended: false,
          writePermissionsAccepted: true,
          repositories: [
            {
              repoId: 501,
              fullName: "acme-org/sandbox-repo",
              private: true,
              branchProtectionVerified: true,
            },
            {
              repoId: 502,
              fullName: "acme-org/unprotected-repo",
              private: false,
              branchProtectionVerified: false,
            },
            {
              repoId: 504,
              fullName: "acme-org/second-protected",
              private: true,
              branchProtectionVerified: true,
            },
          ],
        },
        {
          installationId: 78,
          accountLogin: "acme-readonly-org",
          accountType: "Organization",
          repositorySelection: "selected",
          suspended: false,
          writePermissionsAccepted: false,
          repositories: [
            {
              repoId: 503,
              fullName: "acme-readonly-org/protected-no-write",
              private: true,
              branchProtectionVerified: true,
            },
          ],
        },
      ],
      subscriptions: [],
      features: ["pulls", "issues"],
      defaultFeatures: ["pulls", "issues"],
    })
  );

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("WebhookSection — #7469 (S5~S7)", () => {
  it("blocks non-admin members and 403 responses from creating addresses", async () => {
    await renderSection({ memberId: MEMBER_ID });
    expect(container.querySelector('[data-testid="webhook-create-form"]')).toBeNull();
    expect(container.textContent).toContain("소유자나 관리자만");

    vi.mocked(listWebhookInstallations).mockRejectedValueOnce(
      new ApiError(403, "forbidden")
    );
    await renderSection({ memberId: ADMIN_ID });
    expect(container.querySelector('[data-testid="webhook-create-form"]')).toBeNull();
    expect(container.textContent).toContain("소유자나 관리자만");
  });

  it("enforces 80/81 label boundary, exposes 3 formats, excludes DM/confidential channels, and collapses automation without agent", async () => {
    vi.mocked(createWebhookInstallation).mockResolvedValue({
      installation: {
        id: "new-manual-1",
        channelId: CH_QA,
        authorMemberId: ADMIN_ID,
        mode: "raw_json",
        label: "가".repeat(80),
        status: "active",
        createdAtMs: 1_754_720_000_000,
        updatedAtMs: 1_754_720_000_000,
      },
      keyId: "key-manual-1",
      url: "/hooks/momo_hook_v1_onetime_secret_token",
    });

    await renderSection();

    // Channel picker must have 0 DMs, 0 confidential, 0 unjoined private channels
    const channelTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="webhook-channel"]'
    )!;
    await act(async () => {
      channelTrigger.click();
    });
    await flush();
    const channelTexts = Array.from(
      document.querySelectorAll('[role="option"]')
    ).map((el) => el.textContent ?? "");
    expect(channelTexts.join(" ")).toContain("qa-signals");
    expect(channelTexts.join(" ")).toContain("ops-private");
    expect(channelTexts.join(" ")).not.toContain("dm-1");
    expect(channelTexts.join(" ")).not.toContain("confidential-sec");
    expect(channelTexts.join(" ")).not.toContain("hidden-private");
    await act(async () => {
      document.querySelectorAll<HTMLElement>('[role="option"]')[0].click();
    });
    await flush();

    // 3 receive formats exist using "받는 꼴"
    const modeGroup = container.querySelector('[data-testid="webhook-mode"]')!;
    expect(modeGroup.textContent).toContain("받는 꼴");
    expect(modeGroup.textContent).toContain("oort 서명");
    expect(modeGroup.textContent).toContain("Slack 호환");
    expect(modeGroup.textContent).toContain("있는 그대로(JSON)");

    // Automation collapsed when no agent assigned
    expect(
      container.querySelector('[data-testid="webhook-automation-collapsed"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="webhook-automation-panel"]')
    ).toBeNull();

    // 81 chars rejected with 0 calls
    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="webhook-label"]'
    )!;
    await act(async () => {
      setInputValue(labelInput, "가".repeat(81));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);
    expect(container.textContent).toContain("80자까지");

    // 80 chars succeeds for manual raw_json receive + reveals one-time URL, then 0 re-exposure after close
    const rawRadio = container.querySelector<HTMLInputElement>(
      'input[name="webhook-mode"][value="raw_json"]'
    )!;
    await act(async () => {
      rawRadio.click();
    });
    await act(async () => {
      setInputValue(labelInput, "가".repeat(80));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();

    expect(createWebhookInstallation).toHaveBeenCalledTimes(1);
    expect(createWebhookInstallation).toHaveBeenCalledWith(WS, {
      channelId: CH_QA,
      mode: "raw_json",
      label: "가".repeat(80),
    });
    expect(container.textContent).toContain("momo_hook_v1_onetime_secret_token");

    // Closing reveal card removes one-time secret URL completely (0 re-exposure)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-reveal-done"]')!
        .click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-revealed"]')).toBeNull();
    expect(container.textContent).not.toContain("momo_hook_v1_onetime_secret_token");
  });

  it("shows automation fields, 6/30/5 limits, write/branch checks, locked .github/**, assignee fallback, and 0 auto-merge", async () => {
    await renderSection();

    // Assign controlled agent (with owner in channel)
    await selectListboxOption("webhook-agent", "Triage Bot");
    expect(
      container.querySelector('[data-testid="webhook-automation-panel"]')
    ).not.toBeNull();

    // Assignee preview: blank falls back to agent owner
    expect(
      container.querySelector('[data-testid="webhook-assignee-preview"]')?.textContent
    ).toContain("Agent Owner");

    // Default limits 6 / 30 / 5, write perm & branch protection, locked .github/**
    const limitsText =
      container.querySelector('[data-testid="webhook-default-limits"]')?.textContent ?? "";
    expect(limitsText).toContain("6");
    expect(limitsText).toContain("30");
    expect(limitsText).toContain("5");
    expect(
      container.querySelector('[data-testid="webhook-write-perm-status"]')?.textContent
    ).toContain("쓰기 승인됨");
    expect(
      container.querySelector('[data-testid="webhook-branch-protection-501"]')?.textContent
    ).toContain("가지 보호 확인됨");
    expect(
      container.querySelector('[data-testid="webhook-branch-protection-502"]')?.textContent
    ).toContain("가지 보호 미확인");
    expect(
      container.querySelector('[data-testid="webhook-excluded-github-locked"]')?.textContent
    ).toContain(".github/**");

    // Switching to PR stage shows explicit 0 auto-merge notice and no auto-merge toggle
    const prRadio = container.querySelector<HTMLInputElement>(
      'input[name="webhook-stage"][value="pull_request"]'
    )!;
    await act(async () => {
      prRadio.click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="webhook-no-auto-merge-notice"]')?.textContent
    ).toContain("자동 병합");
    expect(container.querySelector('[name*="autoMerge"]')).toBeNull();

    // Agent without owner falls back to admin
    await selectListboxOption("webhook-agent", "Solo Bot");
    expect(
      container.querySelector('[data-testid="webhook-assignee-preview"]')?.textContent
    ).toContain("Admin Lead");
  });

  it("distinguishes same-server tool caution vs external execution + PR confirmations (cancel = 0, confirm = 1 audit each)", async () => {
    vi.mocked(createWebhookInstallation).mockResolvedValue({
      installation: {
        id: "new-ext-pr",
        channelId: CH_QA,
        authorMemberId: ADMIN_ID,
        mode: "native",
        label: "External Auto PR",
        status: "active",
        createdAtMs: 1_754_720_000_000,
        updatedAtMs: 1_754_720_000_000,
        assignedAgentId: AGENT_EXTERNAL_ID,
        assignedHumanId: OWNER_HUMAN_ID,
        automationStage: "pull_request",
        allowedRepoIds: [501],
        executionSiteConfirmedAtMs: 1_754_720_000_000,
        prStageConfirmedAtMs: 1_754_720_000_000,
      },
      keyId: "key-ext-1",
      secret: "whsec_ext_only_once",
      url: `/v1/webhooks/${WS}/new-ext-pr`,
      confirmations: {
        auditEvents: [
          "webhook.execution_site.confirmed",
          "webhook.pr_stage.confirmed",
        ],
      },
    });

    await renderSection();

    // 1) Same-server tool-unrestricted runner (Hermes) shows ONLY tool caution, NOT external host notice
    await selectListboxOption("webhook-agent", "Hermes Local");
    expect(
      container.querySelector('[data-testid="webhook-same-server-tool-caution"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="webhook-external-host-notice"]')
    ).toBeNull();

    // 2) External agent + PR stage requires BOTH distinct confirmations
    await selectListboxOption("webhook-agent", "External Bot");
    expect(
      container.querySelector('[data-testid="webhook-external-host-notice"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="webhook-same-server-tool-caution"]')
    ).toBeNull();

    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="webhook-label"]'
    )!;
    await act(async () => {
      setInputValue(labelInput, "External Auto PR");
    });
    const prRadio = container.querySelector<HTMLInputElement>(
      'input[name="webhook-stage"][value="pull_request"]'
    )!;
    await act(async () => {
      prRadio.click();
    });
    const repoBox = container.querySelector<HTMLButtonElement>(
      '[data-testid="webhook-repo-501"]'
    )!;
    await act(async () => {
      repoBox.click();
    });
    await flush();

    // Submit -> opens external confirmation first; cancel makes 0 changes
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-external"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-external-cancel"]')!
        .click();
    });
    await flush();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

    // Submit again -> confirm external -> moves to PR confirmation -> cancel at PR makes 0 changes
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-external-commit"]')!
        .click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-pr"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-pr-cancel"]')!
        .click();
    });
    await flush();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

    // Submit again -> confirm external -> confirm PR (requires checkbox) -> 1 call with 2 distinct audit events
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-external-commit"]')!
        .click();
    });
    await flush();
    // Unchecked secrets checkbox blocks commit
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-pr-commit"]')!
        .click();
    });
    await flush();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-pr-secrets-checkbox"]')!
        .click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-pr-commit"]')!
        .click();
    });
    await flush();

    expect(createWebhookInstallation).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(createWebhookInstallation).mock.calls[0][1];
    expect(payload.confirmations?.externalExecutionConfirmed).toBe(true);
    expect(payload.confirmations?.prStageConfirmed).toBe(true);
    expect(payload.confirmations?.prWorkflowSecretsConfirmed).toBe(true);
    expect(payload.confirmations?.auditEvents).toEqual([
      "webhook.execution_site.confirmed",
      "webhook.pr_stage.confirmed",
    ]);
  });

  it("handles S6 details: last received, today count, body-free deliveries with rejections, test signal (0 jobs/0 PRs), separate pauses, 24h vs immediate recreate, and keeps revoked rows", async () => {
    vi.mocked(sendTestWebhookSignal).mockResolvedValue({
      installationId: INST_ACTIVE,
      channelId: CH_QA,
      messageId: "00000000-0000-7000-8000-000000000809",
      seq: 9,
      test: true,
      requestExample: {
        method: "POST",
        path: `/v1/webhooks/${WS}/${INST_ACTIVE}`,
        headers: { "Content-Type": "application/json", "X-Momo-Signature": "<hmac-sha256-hex>" },
        body: { text: "Test signal from oort", event_type: "test" },
      },
    });
    vi.mocked(updateWebhookInstallation).mockResolvedValue({
      installation: { ...defaultInstallations()[0], status: "paused" },
    });
    vi.mocked(rotateWebhookSecret).mockResolvedValue({
      installation: defaultInstallations()[0],
      keyId: "key-rot-1",
      secret: "whsec_rotated_immediate",
      url: `/v1/webhooks/${WS}/${INST_ACTIVE}`,
      overlapSeconds: 0,
    });

    await renderSection({ memberId: ADMIN_ID });

    // Revoked row stays visible in list
    const rows = container.querySelectorAll('[data-testid="webhook-row"]');
    expect(rows.length).toBe(3);
    expect(container.textContent).toContain("Retired Hook");
    expect(container.textContent).toContain("폐기됨");

    // Last received & today count visible
    expect(
      container.querySelector(`[data-testid="webhook-today-count-${INST_ACTIVE}"]`)?.textContent
    ).toContain("7");

    // Automation-paused banner shown on INST_PAUSED_AUTO
    expect(
      container.querySelector(
        `[data-testid="webhook-automation-paused-banner-${INST_PAUSED_AUTO}"]`
      )
    ).not.toBeNull();

    // Expand detail panel -> recent deliveries (with rejections, 0 body), admin cannot proxy-accept nominee
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-details-toggle-${INST_ACTIVE}"]`
        )!
        .click();
    });
    await flush();

    expect(
      container.querySelector(`[data-testid="webhook-deliveries-${INST_ACTIVE}"]`)?.textContent
    ).toContain("크기 초과(413)");
    expect(container.textContent).not.toContain("LEAKED_BODY_DO_NOT_RENDER");
    expect(container.textContent).not.toContain("ANOTHER_LEAKED_BODY");
    // Admin must NOT see proxy-accept button for OWNER_HUMAN_ID
    expect(
      container.querySelector(`[data-testid="webhook-assignee-accept-${INST_ACTIVE}"]`)
    ).toBeNull();

    // Send test signal -> 0 jobs, 0 PRs
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-test-${INST_ACTIVE}"]`)!
        .click();
    });
    await flush();
    expect(sendTestWebhookSignal).toHaveBeenCalledWith(WS, INST_ACTIVE);
    expect(
      container.querySelector(`[data-testid="webhook-test-result-${INST_ACTIVE}"]`)?.textContent
    ).toContain("일감 0건 · PR 0건");

    // Ingress pause vs automation-only pause are separate controls
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-ingress-pause-${INST_ACTIVE}"]`
        )!
        .click();
    });
    await flush();
    expect(updateWebhookInstallation).toHaveBeenCalledWith(WS, INST_ACTIVE, {
      ingressStatus: "paused",
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-automation-pause-${INST_ACTIVE}"]`
        )!
        .click();
    });
    await flush();
    expect(updateWebhookInstallation).toHaveBeenCalledWith(WS, INST_ACTIVE, {
      automationPaused: true,
    });

    // Recreate address distinguishes immediate cutoff (0) vs 24h overlap (86400)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-rotate-${INST_ACTIVE}"]`)!
        .click();
    });
    await flush();
    const immediateRadio = container.querySelector<HTMLInputElement>(
      `input[name="webhook-overlap-${INST_ACTIVE}"][value="immediate"]`
    )!;
    await act(async () => {
      immediateRadio.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-rotate-${INST_ACTIVE}-commit"]`
        )!
        .click();
    });
    await flush();
    expect(rotateWebhookSecret).toHaveBeenCalledWith(WS, INST_ACTIVE, 0);
    expect(
      container.querySelector('[data-testid="webhook-reveal-overlap-note"]')?.textContent
    ).toContain("즉시 끊겼어요");
  });

  it("allows the nominated human (and only them) to accept assignment", async () => {
    // Make OWNER_HUMAN_ID an admin so they can open the section and accept their own assignment
    mockRoster = defaultRoster().map((m) =>
      m.id === OWNER_HUMAN_ID ? { ...m, role: "admin" } : m
    );
    vi.mocked(decideWebhookAssignee).mockResolvedValue({
      installationId: INST_ACTIVE,
      channelId: CH_QA,
      decision: "accept",
      assigneeMemberId: OWNER_HUMAN_ID,
      assigneeAcceptedAtMs: 1_754_800_000_000,
      automationPaused: false,
    });

    await renderSection({ memberId: OWNER_HUMAN_ID });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-details-toggle-${INST_ACTIVE}"]`
        )!
        .click();
    });
    await flush();

    const acceptBtn = container.querySelector<HTMLButtonElement>(
      `[data-testid="webhook-assignee-accept-${INST_ACTIVE}"]`
    );
    expect(acceptBtn).not.toBeNull();
    await act(async () => {
      acceptBtn!.click();
    });
    await flush();
    expect(decideWebhookAssignee).toHaveBeenCalledTimes(1);
    expect(decideWebhookAssignee).toHaveBeenCalledWith(WS, INST_ACTIVE, "accept");
  });

  it("renders zero Korean characters across the English (en-US) screen", async () => {
    mockAutomationProvided = false;
    await renderSection({ memberId: ADMIN_ID }, englishLocale());
    expect(container.textContent ?? "").not.toMatch(/[가-힣]/);

    mockAutomationProvided = true;
    await renderSection({ memberId: ADMIN_ID }, englishLocale());

    await selectListboxOption("webhook-agent", "Triage Bot");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-details-toggle-${INST_ACTIVE}"]`
        )!
        .click();
    });
    await flush();

    expect(container.textContent ?? "").not.toMatch(/[가-힣]/);
  });

  it("High #1 regression: real memberIds:[] uses roster channelIds + external approvedChannelIds, resets on channel switch, and blocks ineligible edit save with 0 calls", async () => {
    vi.mocked(createWebhookInstallation).mockResolvedValue({
      installation: {
        id: "new-priv-manual",
        channelId: CH_PRIVATE_JOINED,
        authorMemberId: ADMIN_ID,
        mode: "native",
        label: "Switched Channel Hook",
        status: "active",
        createdAtMs: 1_754_720_000_000,
        updatedAtMs: 1_754_720_000_000,
      },
      keyId: "key-priv-1",
      secret: "whsec_priv_once",
      url: `/v1/webhooks/${WS}/new-priv-manual`,
    });

    await renderSection();

    // Unapproved external connection must NOT appear in agent picker even though it is in CH_QA roster
    const agentTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="webhook-agent"]'
    )!;
    await act(async () => {
      agentTrigger.click();
    });
    await flush();
    const agentOptions = Array.from(
      document.querySelectorAll('[role="option"]')
    ).map((el) => el.textContent ?? "");
    expect(agentOptions.join(" ")).toContain("Triage Bot");
    expect(agentOptions.join(" ")).toContain("External Bot");
    expect(agentOptions.join(" ")).not.toContain("Unapproved External");
    // Pick Triage Bot (only member of CH_QA, NOT CH_PRIVATE_JOINED)
    await act(async () => {
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((el) => (el.textContent ?? "").includes("Triage Bot"))!
        .click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="webhook-automation-panel"]')
    ).not.toBeNull();

    // Switch channel to ops-private -> previous agent selection MUST be cleared
    await selectListboxOption("webhook-channel", "ops-private");
    expect(
      container.querySelector('[data-testid="webhook-automation-collapsed"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="webhook-automation-panel"]')
    ).toBeNull();

    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="webhook-label"]'
    )!;
    await act(async () => {
      setInputValue(labelInput, "Switched Channel Hook");
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();

    // Must send minimal manual payload (no stale assignedAgentId or automationStage!)
    expect(createWebhookInstallation).toHaveBeenCalledTimes(1);
    expect(createWebhookInstallation).toHaveBeenCalledWith(WS, {
      channelId: CH_PRIVATE_JOINED,
      mode: "native",
      label: "Switched Channel Hook",
    });

    // If an installation's assigned agent loses channel eligibility, edit save MUST send 0 requests
    mockRoster = defaultRoster().map((m) =>
      m.id === AGENT_CONTROLLED_ID ? { ...m, channelIds: [] } : m
    );
    await renderSection();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-${INST_ACTIVE}"]`)!
        .click();
    });
    await flush();
    expect(
      container.querySelector(
        `[data-testid="webhook-edit-${INST_ACTIVE}-agent-ineligible-notice"]`
      )
    ).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-save-${INST_ACTIVE}"]`)!
        .click();
    });
    await flush();
    expect(updateWebhookInstallation).toHaveBeenCalledTimes(0);
  });

  it("High #2 regression: handles local_machine external confirm, same_server tool caution only, and blocks unknown executionPlace with 0 calls", async () => {
    await renderSection();

    // 1) subscription + local_machine -> external host notice + external confirm (0 calls on cancel)
    await selectListboxOption("webhook-agent", "Local Sub Bot");
    expect(
      container.querySelector('[data-testid="webhook-external-host-notice"]')
    ).not.toBeNull();
    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="webhook-label"]'
    )!;
    await act(async () => {
      setInputValue(labelInput, "Local Machine Hook");
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-external"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-external-cancel"]')!
        .click();
    });
    await flush();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

    // 2) missing executionPlace -> unknown notice + blocked save (0 calls)
    await selectListboxOption("webhook-agent", "Mystery Bot");
    expect(
      container.querySelector('[data-testid="webhook-unknown-execution-place-notice"]')
    ).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-external"]')).toBeNull();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);
  });

  it("High #3 regression: blocks unapproved/unprotected/missing repos (0 calls) and re-confirms on allowlist expansion", async () => {
    vi.mocked(updateWebhookInstallation).mockResolvedValue({
      installation: {
        ...defaultInstallations()[1],
        allowedRepoIds: [501, 504],
        prStageConfirmedAtMs: 1_754_730_000_000,
      },
      confirmations: {
        auditEvents: ["webhook.pr_stage.confirmed"],
      },
    });

    await renderSection();
    await selectListboxOption("webhook-agent", "Triage Bot");
    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="webhook-label"]'
    )!;
    await act(async () => {
      setInputValue(labelInput, "PR Guard Check");
    });
    const prRadio = container.querySelector<HTMLInputElement>(
      'input[name="webhook-stage"][value="pull_request"]'
    )!;
    await act(async () => {
      prRadio.click();
    });
    await flush();

    // 1) Empty repo list -> blocked (0 calls)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-pr"]')).toBeNull();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

    // 2) Protected repo from installation with writePermissionsAccepted: false (repo 503) -> blocked (0 calls)
    expect(
      container.querySelector('[data-testid="webhook-write-perm-503"]')?.textContent
    ).toContain("쓰기 미승인");
    expect(
      container.querySelector('[data-testid="webhook-branch-protection-503"]')?.textContent
    ).toContain("가지 보호 확인됨");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-repo-503"]')!.click();
    });
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-pr"]')).toBeNull();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

    // Uncheck 503, check unprotected repo 502 (write approved, branch protection false) -> blocked (0 calls)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-repo-503"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-repo-502"]')!.click();
    });
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-pr"]')).toBeNull();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

    // 3) Edit existing confirmed PR installation (INST_PAUSED_AUTO, allowedRepoIds: [501]) to expand to [501, 504]
    // Must require fresh PR + secrets confirmation (0 calls before confirm, 1 call after confirm)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-${INST_PAUSED_AUTO}"]`)!
        .click();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-edit-${INST_PAUSED_AUTO}-repo-504"]`
        )!
        .click();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-save-${INST_PAUSED_AUTO}"]`)!
        .click();
    });
    await flush();
    expect(updateWebhookInstallation).toHaveBeenCalledTimes(0);
    expect(container.querySelector('[data-testid="webhook-confirm-pr"]')).not.toBeNull();

    // Confirm secrets checkbox -> 1 call with confirmedRepoIds & audit event
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-pr-secrets-checkbox"]')!
        .click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-pr-commit"]')!
        .click();
    });
    await flush();
    expect(updateWebhookInstallation).toHaveBeenCalledTimes(1);
    const updateArg = vi.mocked(updateWebhookInstallation).mock.calls[0][2];
    expect(updateArg.allowedRepoIds).toEqual([501, 504]);
    expect(updateArg.confirmations?.confirmedRepoIds).toEqual([501, 504]);
    expect(updateArg.confirmations?.auditEvents).toEqual([
      "webhook.pr_stage.confirmed",
    ]);

    // 4) Missing repo ID in existing allowlist -> blocked with 0 calls
    vi.mocked(updateWebhookInstallation).mockClear();
    vi.mocked(listWebhookInstallations).mockResolvedValue({
      installations: [
        {
          ...defaultInstallations()[1],
          allowedRepoIds: [501, 999],
        },
      ],
    });
    await renderSection();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-${INST_PAUSED_AUTO}"]`)!
        .click();
    });
    await flush();
    expect(
      container.querySelector(
        `[data-testid="webhook-edit-${INST_PAUSED_AUTO}-missing-repos-notice"]`
      )
    ).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-save-${INST_PAUSED_AUTO}"]`)!
        .click();
    });
    await flush();
    expect(updateWebhookInstallation).toHaveBeenCalledTimes(0);
  });

  it("High #4 regression: delayed confirmation commit fires once, blocks cancel while in-flight, edit cancel clears card, and target switch resets secrets checkbox", async () => {
    let resolveCreate!: (value: unknown) => void;
    vi.mocked(createWebhookInstallation).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        })
    );
    await renderSection();

    // 1) Open PR confirm card in edit mode, check secrets checkbox, then click edit cancel -> card closes (0 calls)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-${INST_PAUSED_AUTO}"]`)!
        .click();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-edit-${INST_PAUSED_AUTO}-repo-504"]`
        )!
        .click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-save-${INST_PAUSED_AUTO}"]`)!
        .click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-pr"]')).not.toBeNull();
    const firstCheckbox = container.querySelector<HTMLButtonElement>(
      '[data-testid="webhook-confirm-pr-secrets-checkbox"]'
    )!;
    await act(async () => {
      firstCheckbox.click();
    });
    expect(firstCheckbox.getAttribute("aria-checked")).toBe("true");

    // Cancel edit -> confirm card MUST disappear immediately
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-testid="webhook-edit-cancel-${INST_PAUSED_AUTO}"]`
        )!
        .click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-pr"]')).toBeNull();
    expect(updateWebhookInstallation).toHaveBeenCalledTimes(0);

    // Open a different PR confirm target (create form) -> secrets checkbox MUST be reset to unchecked
    await selectListboxOption("webhook-agent", "Triage Bot");
    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="webhook-label"]'
    )!;
    await act(async () => {
      setInputValue(labelInput, "Fresh PR Target");
    });
    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[name="webhook-stage"][value="pull_request"]')!
        .click();
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-repo-501"]')!.click();
    });
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    const secondCheckbox = container.querySelector<HTMLButtonElement>(
      '[data-testid="webhook-confirm-pr-secrets-checkbox"]'
    )!;
    expect(secondCheckbox.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-pr-cancel"]')!
        .click();
    });
    await flush();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

    // 2) Delayed create response: double-click commit sends 1 request only, cancel while in-flight is ignored
    await selectListboxOption("webhook-agent", "External Bot");
    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[name="webhook-stage"][value="open_work"]')!
        .click();
      setInputValue(labelInput, "Delayed Hook");
    });
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-external"]')).not.toBeNull();

    const commitBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="webhook-confirm-external-commit"]'
    )!;
    await act(async () => {
      commitBtn.click();
      commitBtn.click();
    });
    await flush();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(1);

    // Cancel while in-flight must be ignored (confirm card remains locked)
    const cancelBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="webhook-confirm-external-cancel"]'
    )!;
    await act(async () => {
      cancelBtn.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-external"]')).not.toBeNull();

    await act(async () => {
      resolveCreate({
        installation: {
          id: "new-delayed-1",
          channelId: CH_QA,
          authorMemberId: ADMIN_ID,
          mode: "native",
          label: "Delayed Hook",
          status: "active",
          createdAtMs: 1_754_720_000_000,
          updatedAtMs: 1_754_720_000_000,
          assignedAgentId: AGENT_EXTERNAL_ID,
          assignedHumanId: OWNER_HUMAN_ID,
          automationStage: "open_work",
          executionSiteConfirmedAtMs: 1_754_720_000_000,
        },
        keyId: "key-delayed-1",
        secret: "whsec_delayed_once",
        url: `/v1/webhooks/${WS}/new-delayed-1`,
        confirmations: {
          auditEvents: ["webhook.execution_site.confirmed"],
        },
      });
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-external"]')).toBeNull();
    expect(container.querySelector('[data-testid="webhook-revealed"]')).not.toBeNull();

    // 3) Offline while confirm card is open blocks commit (0 additional calls)
    const locale = await koreanLocale();
    const offlineClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const renderWithOffline = async (offline: boolean) => {
      await act(async () => {
        root.render(
          <LocaleProvider locale={locale}>
            <QueryClientProvider client={offlineClient}>
              <WebhookSection workspaceId={WS} memberId={ADMIN_ID} offline={offline} />
            </QueryClientProvider>
          </LocaleProvider>
        );
      });
      await flush();
    };
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await renderWithOffline(false);
    await selectListboxOption("webhook-agent", "External Bot");
    const offlineLabel = container.querySelector<HTMLInputElement>(
      '[data-testid="webhook-label"]'
    )!;
    await act(async () => {
      setInputValue(offlineLabel, "Offline Confirm Guard");
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="webhook-confirm-external"]')).not.toBeNull();

    // Go offline while confirm card is open -> commit MUST send 0 calls
    await renderWithOffline(true);
    vi.mocked(createWebhookInstallation).mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="webhook-confirm-external-commit"]')!
        .click();
    });
    await flush();
    expect(createWebhookInstallation).toHaveBeenCalledTimes(0);
  });

  it("High #5 regression: defaults to manual-only when server automation surface is absent, and warns without losing credential on echo mismatch", async () => {
    // 1) When automation surface is not provided by the server (current engine default)
    mockAutomationProvided = false;
    await renderSection();

    expect(
      container.querySelector('[data-testid="webhook-automation-unavailable"]')
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="webhook-agent"]')).toBeNull();
    expect(
      container.querySelector(`[data-testid="webhook-edit-${INST_ACTIVE}"]`)
    ).toBeNull();
    expect(
      container.querySelector(`[data-testid="webhook-ingress-pause-${INST_ACTIVE}"]`)
    ).toBeNull();
    expect(
      container.querySelector(`[data-testid="webhook-automation-pause-${INST_ACTIVE}"]`)
    ).toBeNull();
    expect(
      container.querySelector(`[data-testid="webhook-details-toggle-${INST_ACTIVE}"]`)
    ).toBeNull();
    // Supported manual controls remain open (copy, rotate, revoke)
    expect(
      container.querySelector(`[data-testid="webhook-rotate-${INST_ACTIVE}"]`)
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="webhook-revoke-${INST_ACTIVE}"]`)
    ).not.toBeNull();
    // Zero calls to unmounted routes or auxiliary automation queries
    expect(listHostedConnections).toHaveBeenCalledTimes(0);
    expect(fetchGithubOverview).toHaveBeenCalledTimes(0);
    expect(listWebhookReceipts).toHaveBeenCalledTimes(0);

    // 2) When automation surface is enabled, server dropping automation fields on create
    // MUST preserve the minted one-time credential AND show explicit mismatch alert
    mockAutomationProvided = true;
    vi.mocked(createWebhookInstallation).mockResolvedValue({
      installation: {
        id: "new-manual-only-echo",
        channelId: CH_QA,
        authorMemberId: ADMIN_ID,
        mode: "native",
        label: "Server Dropped Auto",
        status: "active",
        createdAtMs: 1_754_720_000_000,
        updatedAtMs: 1_754_720_000_000,
      },
      keyId: "key-drop-1",
      secret: "whsec_dropped_auto_once",
      url: `/v1/webhooks/${WS}/new-manual-only-echo`,
    });

    await renderSection();
    await selectListboxOption("webhook-agent", "Triage Bot");
    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="webhook-label"]'
    )!;
    await act(async () => {
      setInputValue(labelInput, "Server Dropped Auto");
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
    });
    await flush();

    // One-time credential preserved (not lost) + explicit mismatch alert shown + label not silently cleared
    expect(container.querySelector('[data-testid="webhook-revealed"]')).not.toBeNull();
    expect(container.textContent).toContain("whsec_dropped_auto_once");
    expect(
      container.querySelector('[data-testid="webhook-create-automation-mismatch"]')
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="webhook-label"]')?.value
    ).toBe("Server Dropped Auto");

    // 3) PATCH response omitting requested automation fields keeps edit panel open and shows alert
    vi.mocked(updateWebhookInstallation).mockResolvedValue({
      installation: {
        id: INST_ACTIVE,
        channelId: CH_QA,
        authorMemberId: ADMIN_ID,
        mode: "native",
        label: "QA Feedback",
        status: "active",
        createdAtMs: 1_754_700_000_000,
        updatedAtMs: 1_754_700_000_000,
      },
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-${INST_ACTIVE}"]`)!
        .click();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid="webhook-edit-save-${INST_ACTIVE}"]`)!
        .click();
    });
    await flush();
    expect(
      container.querySelector(`[data-testid="webhook-edit-panel-${INST_ACTIVE}"]`)
    ).not.toBeNull();
    expect(container.textContent).toContain("확인 감사를 확인하지 못했어요");
  });

  describe("r2 High regression — create channel target binding", () => {
    async function mountLive() {
      const locale = await koreanLocale();
      const liveClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });
      const renderNow = async () => {
        await act(async () => {
          root.render(
            <LocaleProvider locale={locale}>
              <QueryClientProvider client={liveClient}>
                <WebhookSection
                  workspaceId={WS}
                  memberId={ADMIN_ID}
                  offline={false}
                />
              </QueryClientProvider>
            </LocaleProvider>
          );
        });
        await flush();
      };
      await renderNow();
      return { renderNow };
    }

    function stubCreateSuccess() {
      vi.mocked(createWebhookInstallation).mockImplementation(async (_ws, input) => ({
        installation: {
          id: `new-${input.channelId}`,
          channelId: input.channelId,
          authorMemberId: ADMIN_ID,
          mode: input.mode,
          label: input.label,
          status: "active",
          createdAtMs: 1_754_720_000_000,
          updatedAtMs: 1_754_720_000_000,
        },
        keyId: "key-live-1",
        secret: "whsec_live_once",
        url: `/v1/webhooks/${WS}/new-${input.channelId}`,
      }));
    }

    it("manual mode: membership loss clears selection and blocks create with 0 calls (never falls back to public channel) until re-selected", async () => {
      mockAutomationProvided = false;
      stubCreateSuccess();

      const live = await mountLive();
      // Switch between channels, ending on private channel ops-private
      await selectListboxOption("webhook-channel", "ops-private");
      await selectListboxOption("webhook-channel", "qa-signals");
      await selectListboxOption("webhook-channel", "ops-private");
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.getAttribute("data-value")
      ).toBe(CH_PRIVATE_JOINED);

      await act(async () => {
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-testid="webhook-label"]')!,
          "Private Ops Hook"
        );
      });

      // Lose membership in ops-private while viewing the screen
      mockRoster = defaultRoster().map((m) =>
        m.id === ADMIN_ID ? { ...m, channelIds: [CH_QA] } : m
      );
      await live.renderNow();

      const triggerAfterLoss = container.querySelector<HTMLButtonElement>(
        '[data-testid="webhook-channel"]'
      )!;
      expect(triggerAfterLoss.getAttribute("data-value")).toBe("");
      expect(triggerAfterLoss.textContent ?? "").not.toContain("qa-signals");
      const channelHintAfterLoss = container.querySelector('#webhook-channel-hint');
      expect(channelHintAfterLoss?.getAttribute("data-hint-tone")).toBe("danger");
      expect(channelHintAfterLoss?.getAttribute("role")).toBe("alert");

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

      // Even if membership returns later while cleared, must stay cleared until explicitly re-selected
      mockRoster = defaultRoster();
      await live.renderNow();
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.getAttribute("data-value")
      ).toBe("");
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

      // Explicitly pick qa-signals -> 1 request to CH_QA
      await selectListboxOption("webhook-channel", "qa-signals");
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.getAttribute("data-value")
      ).toBe(CH_QA);
      expect(
        container.querySelector('#webhook-channel-hint')?.getAttribute("data-hint-tone")
      ).toBe("muted");
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(createWebhookInstallation).toHaveBeenCalledTimes(1);
      expect(createWebhookInstallation).toHaveBeenCalledWith(WS, {
        channelId: CH_QA,
        mode: "native",
        label: "Private Ops Hook",
      });
    });

    it("manual mode: archiving the initial default channel clears selection and blocks create with 0 calls until re-selected", async () => {
      mockAutomationProvided = false;
      stubCreateSuccess();
      const baseChannels = defaultChannels().channels;
      mockChannels = [baseChannels[1], baseChannels[0]]; // ops-private first, qa-signals second
      mockRoster = defaultRoster();

      const live = await mountLive();
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.getAttribute("data-value")
      ).toBe(CH_PRIVATE_JOINED);

      await act(async () => {
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-testid="webhook-label"]')!,
          "Archived Target Hook"
        );
      });

      // Archive ops-private (user never clicked the channel dropdown because it was the initial default)
      mockChannels = [
        { ...baseChannels[1], archivedAtMs: 1_754_730_000_000 },
        baseChannels[0],
      ];
      await live.renderNow();

      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="webhook-channel"]'
      )!;
      expect(trigger.getAttribute("data-value")).toBe("");
      expect(trigger.textContent ?? "").not.toContain("qa-signals");

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

      await selectListboxOption("webhook-channel", "qa-signals");
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(createWebhookInstallation).toHaveBeenCalledTimes(1);
      expect(createWebhookInstallation).toHaveBeenCalledWith(WS, {
        channelId: CH_QA,
        mode: "native",
        label: "Archived Target Hook",
      });
    });

    it("manual mode: late-arriving channel list pins initial target and keeps it across channel list reorder (0 calls to other channel)", async () => {
      mockAutomationProvided = false;
      stubCreateSuccess();
      const baseChannels = defaultChannels().channels;
      mockChannels = [];
      mockRoster = defaultRoster();

      const live = await mountLive();
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.getAttribute("data-value")
      ).toBe("");

      // Channels arrive late with ops-private first
      mockChannels = [baseChannels[1], baseChannels[0]];
      await live.renderNow();
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.getAttribute("data-value")
      ).toBe(CH_PRIVATE_JOINED);
      expect(
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.textContent ?? ""
      ).toContain("ops-private");

      await act(async () => {
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-testid="webhook-label"]')!,
          "Late Reorder Hook"
        );
      });

      // Channel list reorders so qa-signals becomes index 0: pinned ops-private must NOT drift
      mockChannels = [baseChannels[0], baseChannels[1]];
      await live.renderNow();
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.getAttribute("data-value")
      ).toBe(CH_PRIVATE_JOINED);
      expect(
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.textContent ?? ""
      ).toContain("ops-private");

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(createWebhookInstallation).toHaveBeenCalledTimes(1);
      expect(createWebhookInstallation).toHaveBeenCalledWith(WS, {
        channelId: CH_PRIVATE_JOINED,
        mode: "native",
        label: "Late Reorder Hook",
      });
    });

    it("automation mode: membership loss while confirm card is open closes confirm, clears channel and automation draft (0 calls), and requires re-selection", async () => {
      mockAutomationProvided = true;
      stubCreateSuccess();
      mockChannels = defaultChannels().channels;
      mockRoster = defaultRoster().map((m) =>
        m.id === AGENT_EXTERNAL_ID || m.id === OWNER_HUMAN_ID
          ? { ...m, channelIds: [CH_QA, CH_PRIVATE_JOINED] }
          : m
      );
      vi.mocked(listHostedConnections).mockResolvedValue({
        connections: [
          {
            id: "conn-ext-1",
            agentMemberId: AGENT_EXTERNAL_ID,
            status: "active",
            authMode: "oauth",
            audience: "/v1/mcp/agent-port",
            approvedChannelIds: [CH_QA, CH_PRIVATE_JOINED],
            approvedScopes: ["agent:port:connect"],
            createdAtMs: 1_754_000_000_000,
            updatedAtMs: 1_754_000_000_000,
          },
        ],
      });

      const live = await mountLive();
      await selectListboxOption("webhook-channel", "ops-private");
      await selectListboxOption("webhook-agent", "External Bot");
      await act(async () => {
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-testid="webhook-label"]')!,
          "Auto Confirm Lost"
        );
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="webhook-confirm-external"]')
      ).not.toBeNull();

      // Lose membership in ops-private while confirm card is open
      mockRoster = mockRoster.map((m) =>
        m.id === ADMIN_ID ? { ...m, channelIds: [CH_QA] } : m
      );
      await live.renderNow();

      expect(
        container.querySelector('[data-testid="webhook-confirm-external"]')
      ).toBeNull();
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-testid="webhook-channel"]')
          ?.getAttribute("data-value")
      ).toBe("");
      expect(
        container.querySelector('[data-testid="webhook-automation-collapsed"]')
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="webhook-automation-panel"]')
      ).toBeNull();

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(createWebhookInstallation).toHaveBeenCalledTimes(0);

      // Re-pick qa-signals -> clean manual create call (stale agent cleared)
      await selectListboxOption("webhook-channel", "qa-signals");
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')!.click();
      });
      await flush();
      expect(createWebhookInstallation).toHaveBeenCalledTimes(1);
      expect(createWebhookInstallation).toHaveBeenCalledWith(WS, {
        channelId: CH_QA,
        mode: "native",
        label: "Auto Confirm Lost",
      });
    });
  });

  describe("webhook receipts — #7868 (OpenAPI listWebhookReceipts)", () => {
    const clickToggle = async (id: string) => {
      await act(async () => { container.querySelector<HTMLButtonElement>(`[data-testid="webhook-details-toggle-${id}"]`)!.click(); });
      await flush();
    };
    const items = () => container.querySelectorAll('[data-testid="webhook-delivery-item"]');

    it("renders same-timestamp rows without id, distinguishes accepted/test/5 rejections, replaces on repeat fetch, and strips body/url/headers", async () => {
      const rej = ["paused", "body_too_large", "rate_limited", "duplicate", "invalid_payload"];
      vi.mocked(listWebhookReceipts).mockResolvedValue({
        receipts: [
          { receivedAtMs: 1_754_710_000_000, outcome: "accepted", bodyBytes: 128, redactedCount: 2, signalId: "sig-acc", body: "CANARY_BODY", url: "https://hidden.example/h", headers: { "x-hdr": "CANARY_HDR" } },
          { receivedAtMs: 1_754_710_000_000, outcome: "test", bodyBytes: 64, redactedCount: 0 },
          ...rej.map((outcome, i) => ({ receivedAtMs: 1_754_709_000_000 - i * 1_000, outcome, bodyBytes: 10 + i, redactedCount: 0 })),
        ],
      });
      const { queryClient } = await renderSection();
      await clickToggle(INST_ACTIVE);
      expect(items()).toHaveLength(7);
      expect(items()[0].textContent).toContain("받음");
      expect(items()[0].textContent).toContain("128B · 가린 수 2");
      expect(items()[0].textContent).toContain("신호 sig-acc");
      expect(items()[1].textContent).toContain("시험");
      for (const idx of [1, 2, 3, 4, 5, 6]) expect(items()[idx].textContent).not.toContain("받음");
      for (const bad of ["CANARY_BODY", "hidden.example", "CANARY_HDR"]) expect(container.textContent).not.toContain(bad);
      await act(async () => { await queryClient.invalidateQueries({ queryKey: webhookDeliveriesQueryKey(WS, INST_ACTIVE) }); });
      await flush();
      expect(listWebhookReceipts).toHaveBeenCalledTimes(2);
      expect(items()).toHaveLength(7);
    });

    it("wipes cached receipts on 404, leaves 0 old records on late 200 after 403/demotion, and keeps guest/archived/private scope", async () => {
      await renderSection({ memberId: GUEST_ID });
      expect(listWebhookReceipts).toHaveBeenCalledTimes(0);

      const instPriv = { ...defaultInstallations()[0], id: "00000000-0000-7000-8000-000000000911", channelId: CH_PRIVATE_JOINED, label: "Priv Hook" };
      const instArch = { ...defaultInstallations()[0], id: "00000000-0000-7000-8000-000000000912", channelId: "00000000-0000-7000-8000-000000000399", label: "Arch Hook" };
      mockChannels = [...defaultChannels().channels, { id: instArch.channelId, workspaceId: WS, kind: "public", name: "archived-ch", memberIds: [], muted: false, archivedAtMs: 1_754_500_000_000 }];
      vi.mocked(listWebhookInstallations).mockResolvedValue({ installations: [instPriv, instArch] });
      vi.mocked(listWebhookReceipts).mockResolvedValueOnce({ receipts: [{ receivedAtMs: 1_754_710_000_000, outcome: "accepted", bodyBytes: 99, redactedCount: 0, signalId: "sig-old-priv" }] });
      const { queryClient, rerender } = await renderSection();
      await clickToggle(instPriv.id);
      expect(container.textContent).toContain("sig-old-priv");

      // Private-outside 404 & archived channel 404 -> 0 old records in DOM and cache
      vi.mocked(listWebhookReceipts).mockRejectedValueOnce(new ApiError(404, "not found"));
      await act(async () => { await queryClient.invalidateQueries({ queryKey: webhookDeliveriesQueryKey(WS, instPriv.id) }); });
      await flush();
      expect(items()).toHaveLength(0);
      expect(container.textContent).not.toContain("sig-old-priv");
      expect(queryClient.getQueryData(webhookDeliveriesQueryKey(WS, instPriv.id))).toBeUndefined();
      vi.mocked(listWebhookReceipts).mockRejectedValueOnce(new ApiError(404, "not found"));
      await clickToggle(instArch.id);
      expect(items()).toHaveLength(0);
      expect(queryClient.getQueryData(webhookDeliveriesQueryKey(WS, instArch.id))).toBeUndefined();

      // Preceding sibling receipt 403 bumps receiptsEpoch while another receipt request is in-flight -> late 200 leaves 0 old records
      let resolveOverlap!: (v: unknown) => void;
      vi.mocked(listWebhookReceipts)
        .mockImplementationOnce(() => new Promise((r) => { resolveOverlap = r; }))
        .mockRejectedValueOnce(new ApiError(403, "admin required"));
      await clickToggle(instPriv.id);
      await expect(queryClient.fetchQuery(webhookDeliveriesQuery(WS, instArch.id, true))).rejects.toMatchObject({ status: 403 });
      await act(async () => { resolveOverlap({ receipts: [{ receivedAtMs: 1_754_710_500_000, outcome: "accepted", bodyBytes: 66, redactedCount: 0, signalId: "sig-late-receipt-403" }] }); });
      await flush();
      expect(items()).toHaveLength(0);
      expect(container.textContent).not.toContain("sig-late-receipt-403");
      expect(queryClient.getQueryData(webhookDeliveriesQueryKey(WS, instPriv.id))).toBeUndefined();
      await clickToggle(instPriv.id);

      // Revocation 403 finishes first, then slow receipt resolves late with 200 -> 0 old records
      let resolveSlow!: (v: unknown) => void;
      vi.mocked(listWebhookReceipts).mockImplementationOnce(() => new Promise((r) => { resolveSlow = r; }));
      await clickToggle(instPriv.id);
      vi.mocked(listWebhookInstallations).mockRejectedValueOnce(new ApiError(403, "admin required"));
      await act(async () => { await queryClient.invalidateQueries({ queryKey: ["settings", "webhooks", WS] }); });
      await flush();
      await act(async () => { resolveSlow({ receipts: [{ receivedAtMs: 1_754_711_000_000, outcome: "accepted", bodyBytes: 77, redactedCount: 0, signalId: "sig-late-403" }] }); });
      await flush();
      expect(container.textContent).not.toContain("sig-late-403");
      expect(queryClient.getQueryData(webhookDeliveriesQueryKey(WS, instPriv.id))).toBeUndefined();

      // Roster demotion while request is in-flight -> late 200 leaves 0 old records
      vi.mocked(listWebhookInstallations).mockResolvedValue({ installations: [instPriv] });
      await act(async () => { await queryClient.invalidateQueries({ queryKey: ["settings", "webhooks", WS] }); });
      await flush();
      let resolveDemoted!: (v: unknown) => void;
      vi.mocked(listWebhookReceipts).mockImplementationOnce(() => new Promise((r) => { resolveDemoted = r; }));
      await clickToggle(instPriv.id);
      mockRoster = defaultRoster().map((m) => (m.id === ADMIN_ID ? { ...m, role: "member" } : m));
      await rerender({ memberId: ADMIN_ID });
      await act(async () => { resolveDemoted({ receipts: [{ receivedAtMs: 1_754_712_000_000, outcome: "accepted", bodyBytes: 88, redactedCount: 0, signalId: "sig-late-demote" }] }); });
      await flush();
      expect(container.textContent).not.toContain("sig-late-demote");
      expect(queryClient.getQueryData(webhookDeliveriesQueryKey(WS, instPriv.id))).toBeUndefined();
    });
  });

  describe("decideWebhookAssignee contract & security (#7866)", () => {
    const promoteNominee = (channelIds = [CH_QA]) => {
      mockRoster = defaultRoster().map((m) => (m.id === OWNER_HUMAN_ID ? { ...m, role: "admin", channelIds } : m));
    };
    const clickId = async (testId: string) => {
      await act(async () => { container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click(); });
      await flush();
    };
    const openDetail = async (memberId = OWNER_HUMAN_ID, id = INST_ACTIVE) => {
      await renderSection({ memberId });
      await clickId(`webhook-details-toggle-${id}`);
    };

    it("decline sends 1 request, validates narrow OpenAPI response, reloads list only, and keeps ingress open", async () => {
      promoteNominee();
      vi.mocked(decideWebhookAssignee).mockResolvedValueOnce({
        installationId: INST_ACTIVE, channelId: CH_QA, decision: "decline", assigneeMemberId: ADMIN_ID, automationPaused: true,
      });
      await openDetail();
      const before = vi.mocked(listWebhookInstallations).mock.calls.length;
      await clickId(`webhook-assignee-decline-${INST_ACTIVE}`);
      expect(decideWebhookAssignee).toHaveBeenCalledTimes(1);
      expect(decideWebhookAssignee).toHaveBeenCalledWith(WS, INST_ACTIVE, "decline");
      expect(vi.mocked(listWebhookInstallations).mock.calls.length).toBe(before + 1);
      expect(updateWebhookInstallation).not.toHaveBeenCalled();
      expect(revokeWebhookInstallation).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it("rejects mismatched installationId and 403/404 refusals (proxy, candidate, ineligible, revoked-before-decline) with 0 retries/success", async () => {
      promoteNominee();
      const cases: Array<{ btn: "accept" | "decline"; mock: () => void }> = [
        { btn: "accept", mock: () => void vi.mocked(decideWebhookAssignee).mockResolvedValueOnce({ installationId: INST_PAUSED_AUTO, channelId: CH_QA, decision: "accept", automationPaused: false }) },
        { btn: "accept", mock: () => void vi.mocked(decideWebhookAssignee).mockRejectedValueOnce(new ApiError(403, "proxy", "assignee_self_decision_required")) },
        { btn: "accept", mock: () => void vi.mocked(decideWebhookAssignee).mockRejectedValueOnce(new ApiError(403, "ineligible", "assignee_not_eligible")) },
        { btn: "decline", mock: () => void vi.mocked(decideWebhookAssignee).mockRejectedValueOnce(new ApiError(403, "revoked before decline", "assignee_self_decision_required")) },
        { btn: "decline", mock: () => void vi.mocked(decideWebhookAssignee).mockRejectedValueOnce(new ApiError(404, "private hidden after removal")) },
      ];
      for (const c of cases) {
        vi.mocked(decideWebhookAssignee).mockClear();
        c.mock();
        await openDetail();
        const before = vi.mocked(listWebhookInstallations).mock.calls.length;
        await clickId(`webhook-assignee-${c.btn}-${INST_ACTIVE}`);
        expect(decideWebhookAssignee).toHaveBeenCalledTimes(1);
        expect(vi.mocked(listWebhookInstallations).mock.calls.length).toBe(before);
        expect(updateWebhookInstallation).not.toHaveBeenCalled();
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
      }
    });

    it("deduplicates same click in-flight (1 call) and handles repeat after completion (403, 0 retry)", async () => {
      promoteNominee();
      let resolveFirst!: (v: unknown) => void;
      vi.mocked(decideWebhookAssignee)
        .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
        .mockRejectedValueOnce(new ApiError(403, "already decided", "assignee_self_decision_required"));
      await openDetail();
      const btn = container.querySelector<HTMLButtonElement>(`[data-testid="webhook-assignee-accept-${INST_ACTIVE}"]`)!;
      await act(async () => { btn.click(); btn.click(); });
      expect(decideWebhookAssignee).toHaveBeenCalledTimes(1);
      const before = vi.mocked(listWebhookInstallations).mock.calls.length;
      await act(async () => {
        resolveFirst({ installationId: INST_ACTIVE, channelId: CH_QA, decision: "accept", assigneeMemberId: OWNER_HUMAN_ID, automationPaused: false });
      });
      await flush();
      expect(vi.mocked(listWebhookInstallations).mock.calls.length).toBe(before + 1);
      const beforeSecond = vi.mocked(listWebhookInstallations).mock.calls.length;
      await clickId(`webhook-assignee-accept-${INST_ACTIVE}`);
      expect(decideWebhookAssignee).toHaveBeenCalledTimes(2);
      expect(vi.mocked(listWebhookInstallations).mock.calls.length).toBe(beforeSecond);
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });

    it("keeps server scope for guest, admin proxy, archived, and private channels", async () => {
      await renderSection({ memberId: GUEST_ID });
      expect(container.querySelector(`[data-testid="webhook-assignee-accept-${INST_ACTIVE}"]`)).toBeNull();
      expect(decideWebhookAssignee).not.toHaveBeenCalled();
      await openDetail(ADMIN_ID);
      expect(container.querySelector(`[data-testid="webhook-assignee-accept-${INST_ACTIVE}"]`)).toBeNull();
      expect(container.querySelector(`[data-testid="webhook-assignee-decline-${INST_ACTIVE}"]`)).toBeNull();
      promoteNominee([CH_QA, CH_PRIVATE_JOINED]);
      mockChannels = defaultChannels().channels.map((c) => (c.id === CH_QA ? { ...c, archivedAtMs: 1_754_000_000_000 } : c));
      vi.mocked(listWebhookInstallations).mockResolvedValue({
        installations: [
          { ...defaultInstallations()[0], id: INST_ACTIVE, channelId: CH_PRIVATE_JOINED },
          { ...defaultInstallations()[0], id: INST_PAUSED_AUTO, channelId: CH_QA, assignedHumanId: OWNER_HUMAN_ID, assignedHumanStatus: "pending" },
        ],
      });
      vi.mocked(decideWebhookAssignee)
        .mockResolvedValueOnce({ installationId: INST_ACTIVE, channelId: CH_PRIVATE_JOINED, decision: "accept", assigneeMemberId: OWNER_HUMAN_ID, automationPaused: false })
        .mockRejectedValueOnce(new ApiError(403, "archived", "assignee_not_eligible"));
      await openDetail(OWNER_HUMAN_ID, INST_ACTIVE);
      await clickId(`webhook-assignee-accept-${INST_ACTIVE}`);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      await clickId(`webhook-details-toggle-${INST_PAUSED_AUTO}`);
      await clickId(`webhook-assignee-accept-${INST_PAUSED_AUTO}`);
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });
  });

  describe("test signal contract & security (#7867)", () => {
    const testWire = (installationId: string, channelId: string, seq = 1) => ({
      installationId, channelId, messageId: `00000000-0000-7000-8000-00000000080${seq}`, seq, test: true,
      requestExample: {
        method: "POST", path: `/v1/webhooks/${WS}/${installationId}`,
        headers: { "Content-Type": "application/json", "X-Probe": "EX_HEADER_NEVER_COPY" },
        body: { text: "Test signal from oort", probe: "EX_BODY_NEVER_COPY" },
      },
    });
    const mountWithClient = async (client: QueryClient) => {
      const locale = await koreanLocale();
      await act(async () => {
        root.render(
          <LocaleProvider locale={locale}>
            <QueryClientProvider client={client}><WebhookSection workspaceId={WS} memberId={ADMIN_ID} offline={false} /></QueryClientProvider>
          </LocaleProvider>
        );
      });
      await flush();
    };
    const clickTest = async (id: string) => {
      if (!container.querySelector(`[data-testid="webhook-test-${id}"]`)) {
        await act(async () => { container.querySelector<HTMLButtonElement>(`[data-testid="webhook-details-toggle-${id}"]`)!.click(); });
        await flush();
      }
      await act(async () => { container.querySelector<HTMLButtonElement>(`[data-testid="webhook-test-${id}"]`)!.click(); });
      await flush();
    };

    it("rejects empty, test=false, legacy jobsCreated, and wrong-target responses, and never copies requestExample", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
        await mountWithClient(client);
        const bads = [
          {}, { testMarker: true, jobsCreated: 0, prsCreated: 0 }, { ...testWire(INST_ACTIVE, CH_QA), test: false },
          testWire(INST_PAUSED_AUTO, CH_QA), testWire(INST_ACTIVE, CH_PRIVATE_JOINED),
        ];
        for (const bad of bads) {
          vi.mocked(sendTestWebhookSignal).mockResolvedValueOnce(bad);
          await clickTest(INST_ACTIVE);
          expect(container.querySelector(`[data-testid="webhook-test-result-${INST_ACTIVE}"]`)).toBeNull();
          expect(container.querySelector('[role="alert"]')).not.toBeNull();
        }
        vi.mocked(sendTestWebhookSignal).mockResolvedValueOnce(testWire(INST_ACTIVE, CH_QA, 7));
        await clickTest(INST_ACTIVE);
        const resultEl = container.querySelector(`[data-testid="webhook-test-result-${INST_ACTIVE}"]`);
        expect(resultEl).not.toBeNull();
        const stored = (resultEl?.textContent ?? "") + JSON.stringify(client.getMutationCache().getAll().map((m) => m.state.data));
        expect(stored).not.toContain(`/v1/webhooks/${WS}/${INST_ACTIVE}`);
        expect(stored + container.textContent).not.toContain("EX_HEADER_NEVER_COPY");
        expect(stored + container.textContent).not.toContain("EX_BODY_NEVER_COPY");
        expect(logSpy).not.toHaveBeenCalled();
      } finally { logSpy.mockRestore(); }
    });

    it("blocks guest, archived, confidential, outside-private, and revoked-permission (403) while allowing joined private channel", async () => {
      await renderSection({ memberId: GUEST_ID });
      expect(container.querySelector(`[data-testid="webhook-test-${INST_ACTIVE}"]`)).toBeNull();
      expect(sendTestWebhookSignal).toHaveBeenCalledTimes(0);

      const [PRIV_OK, PRIV_OUT, CONF] = ["911", "912", "913"].map((n) => `00000000-0000-7000-8000-000000000${n}`);
      mockChannels = mockChannels.map((c) => (c.id === CH_QA ? { ...c, archivedAtMs: 1_754_800_000_000 } : c));
      vi.mocked(listWebhookInstallations).mockResolvedValue({
        installations: [
          defaultInstallations()[0],
          { ...defaultInstallations()[0], id: PRIV_OK, channelId: CH_PRIVATE_JOINED, label: "Joined Private" },
          { ...defaultInstallations()[0], id: PRIV_OUT, channelId: CH_PRIVATE_OUTSIDE, label: "Outside Private" },
          { ...defaultInstallations()[0], id: CONF, channelId: CH_CONFIDENTIAL, label: "Confidential Hook" },
        ],
      });
      await renderSection({ memberId: ADMIN_ID });
      for (const blockedId of [INST_ACTIVE, PRIV_OUT, CONF]) {
        await clickTest(blockedId);
        expect(container.querySelector(`[data-testid="webhook-test-result-${blockedId}"]`)).toBeNull();
      }
      expect(sendTestWebhookSignal).toHaveBeenCalledTimes(0);

      vi.mocked(sendTestWebhookSignal).mockResolvedValueOnce(testWire(PRIV_OK, CH_PRIVATE_JOINED, 2));
      await clickTest(PRIV_OK);
      expect(sendTestWebhookSignal).toHaveBeenCalledTimes(1);
      expect(container.querySelector(`[data-testid="webhook-test-result-${PRIV_OK}"]`)).not.toBeNull();

      vi.mocked(sendTestWebhookSignal).mockRejectedValueOnce(new ApiError(403, "human workspace admin required"));
      await clickTest(PRIV_OK);
      expect(sendTestWebhookSignal).toHaveBeenCalledTimes(2);
      expect(container.querySelector(`[data-testid="webhook-test-result-${PRIV_OK}"]`)).toBeNull();
    });

    it("sends 1 POST on rapid double click and never retries on lost response even when QueryClient retries mutations", async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: 2, retryDelay: 0 } } });
      await mountWithClient(client);
      let resolveFirst!: (value: unknown) => void;
      vi.mocked(sendTestWebhookSignal).mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
      await act(async () => { container.querySelector<HTMLButtonElement>(`[data-testid="webhook-details-toggle-${INST_ACTIVE}"]`)!.click(); });
      await flush();
      const btn = container.querySelector<HTMLButtonElement>(`[data-testid="webhook-test-${INST_ACTIVE}"]`)!;
      await act(async () => { btn.click(); btn.click(); });
      expect(sendTestWebhookSignal).toHaveBeenCalledTimes(1);
      await act(async () => { resolveFirst(testWire(INST_ACTIVE, CH_QA, 3)); });
      await flush();
      expect(container.querySelector(`[data-testid="webhook-test-result-${INST_ACTIVE}"]`)).not.toBeNull();

      vi.mocked(sendTestWebhookSignal).mockClear();
      vi.mocked(sendTestWebhookSignal).mockRejectedValue(new NetworkError("timeout", 15_000));
      await act(async () => { btn.click(); });
      await flush();
      expect(sendTestWebhookSignal).toHaveBeenCalledTimes(1);
      expect(container.querySelector(`[data-testid="webhook-test-result-${INST_ACTIVE}"]`)).toBeNull();
    });
  });
});
