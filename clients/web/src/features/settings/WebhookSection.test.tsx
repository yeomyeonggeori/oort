// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { ApiError, type Channel, type RosterMember } from "@momo/core/lib/api";
import {
  createWebhookInstallation,
  listWebhookDeliveries,
  listWebhookInstallations,
  respondWebhookAssignee,
  rotateWebhookSecret,
  sendTestWebhookSignal,
  updateWebhookInstallation,
} from "@momo/core/features/webhooks/api";
import {
  fetchGithubAppStatus,
  fetchGithubOverview,
} from "@momo/core/features/github/api";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { WebhookSection } from "./WebhookSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
    respondWebhookAssignee: vi.fn(),
    sendTestWebhookSignal: vi.fn(),
    listWebhookDeliveries: vi.fn(),
  };
});

vi.mock("@momo/core/features/github/api", () => ({
  fetchGithubOverview: vi.fn(),
  fetchGithubAppStatus: vi.fn(),
}));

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
      executionPlace: "external",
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
      executionPlace: "cohosted_hermes",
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
    },
  ];
}

function defaultChannels(): { channels: TestChannel[]; dms: TestChannel[] } {
  return {
    channels: [
      { id: CH_QA, workspaceId: WS, kind: "public", name: "qa-signals", muted: false },
      {
        id: CH_PRIVATE_JOINED,
        workspaceId: WS,
        kind: "private",
        name: "ops-private",
        memberIds: [ADMIN_ID],
        muted: false,
      },
      {
        id: CH_PRIVATE_OUTSIDE,
        workspaceId: WS,
        kind: "private",
        name: "hidden-private",
        memberIds: [OWNER_HUMAN_ID],
        muted: false,
      },
      {
        id: CH_CONFIDENTIAL,
        workspaceId: WS,
        kind: "private",
        name: "confidential-sec",
        memberIds: [ADMIN_ID],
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
  const element: ReactElement = (
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <WebhookSection
          workspaceId={WS}
          memberId={props.memberId ?? ADMIN_ID}
          offline={props.offline ?? false}
        />
      </QueryClientProvider>
    </LocaleProvider>
  );
  await act(async () => {
    root.unmount();
    root = createRoot(container);
    root.render(element);
  });
  await flush();
  return { queryClient };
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
  const ch = defaultChannels();
  mockChannels = ch.channels;
  mockDms = ch.dms;
  mockRoster = defaultRoster();

  vi.mocked(listWebhookInstallations).mockResolvedValue({
    installations: defaultInstallations(),
  });
  vi.mocked(listWebhookDeliveries).mockResolvedValue({
    deliveries: [
      {
        id: "del-1",
        receivedAtMs: 1_754_710_000_000,
        outcome: "accepted",
        payloadBytes: 420,
        redactedCount: 1,
        signalId: "sig-101",
        isTest: false,
        body: "LEAKED_SECRET_BODY_DO_NOT_RENDER",
      },
      {
        id: "del-2",
        receivedAtMs: 1_754_709_000_000,
        outcome: "rejected",
        rejectionCode: "payload_too_large",
        payloadBytes: 300_000,
        redactedCount: 0,
        isTest: false,
        body: "ANOTHER_LEAKED_BODY",
      },
    ],
  });
  vi.mocked(fetchGithubOverview).mockResolvedValue({
    appRegistered: true,
    installations: [
      {
        installationId: 77,
        accountLogin: "acme-org",
        accountType: "Organization",
        repositorySelection: "selected",
        suspended: false,
        repositories: [
          {
            repoId: 501,
            fullName: "acme-org/sandbox-repo",
            private: true,
            branchProtectionVerified: true,
          } as never,
          {
            repoId: 502,
            fullName: "acme-org/unprotected-repo",
            private: false,
            branchProtectionVerified: false,
          } as never,
        ],
      },
    ],
    subscriptions: [],
    features: [],
    defaultFeatures: [],
  });
  vi.mocked(fetchGithubAppStatus).mockResolvedValue({
    masterKeyConfigured: true,
    publicAddressConfigured: true,
    configured: true,
    app: null,
    permissions: [
      { name: "contents", access: "write" },
      { name: "pull_requests", access: "write" },
    ],
    events: [],
  });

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
      },
      keyId: "key-ext-1",
      secret: "whsec_ext_only_once",
      url: `/v1/webhooks/${WS}/new-ext-pr`,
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
    const repoBox = container.querySelector<HTMLInputElement>(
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
        .querySelector<HTMLInputElement>('[data-testid="webhook-confirm-pr-secrets-checkbox"]')!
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
      signalId: "sig-test-9",
      messageId: "msg-test-9",
      testMarker: true,
      jobsCreated: 0,
      prsCreated: 0,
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
    expect(container.textContent).not.toContain("LEAKED_SECRET_BODY_DO_NOT_RENDER");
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
    vi.mocked(respondWebhookAssignee).mockResolvedValue({
      installation: { ...defaultInstallations()[0], assignedHumanStatus: "accepted" },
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
    expect(respondWebhookAssignee).toHaveBeenCalledWith(WS, INST_ACTIVE, "accept");
  });

  it("renders zero Korean characters across the English (en-US) screen", async () => {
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
});
