// @vitest-environment jsdom

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { CLAUDE_MCP_ASSIST_BUILD_FLAG, claudeMcpAssistBuildFlagOn } from "@/lib/env";

// Leave undefined by default so tests exercise the real build flag from @/lib/env;
// only set true in tests that explicitly verify the post-verification UI flow.
let mockAssistFlagOverride: boolean | undefined;
let mockIsMac = true;

vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    get CLAUDE_MCP_ASSIST_BUILD_FLAG() {
      return mockAssistFlagOverride ?? actual.CLAUDE_MCP_ASSIST_BUILD_FLAG;
    },
  };
});

const mockAgentPortRetireLegacy = vi.fn();
const mockPreview = vi.fn();
const mockStage = vi.fn();
const mockExecute = vi.fn();
const mockStatus = vi.fn();
const mockDisconnect = vi.fn();

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    isMacDesktop: () => mockIsMac,
    agentPortRetireLegacy: (...args: unknown[]) => mockAgentPortRetireLegacy(...args),
    devMcpInstallPreview: (...args: unknown[]) => mockPreview(...args),
    devMcpInstallStageCredential: (...args: unknown[]) => mockStage(...args),
    devMcpInstallExecute: (...args: unknown[]) => mockExecute(...args),
    devMcpInstallStatus: (...args: unknown[]) => mockStatus(...args),
    devMcpInstallDisconnect: (...args: unknown[]) => mockDisconnect(...args),
  };
});

const mockGetPolicy = vi.fn();
const mockCreateCredential = vi.fn();
const mockRevokeCredential = vi.fn();

vi.mock("@momo/core/features/auth/devAccess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/auth/devAccess")>();
  return {
    ...actual,
    getDevAccessPolicy: (...args: unknown[]) => mockGetPolicy(...args),
    createDevCredential: (...args: unknown[]) => mockCreateCredential(...args),
    revokeDevCredential: (...args: unknown[]) => mockRevokeCredential(...args),
  };
});

import { ClaudeCodeInstallCard } from "./ClaudeCodeInstallCard";

const WS_ID = "11111111-2222-4333-8444-555555555555";
const CONN_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TEST_SECRET = "momo_dev_v1.FAKE_UI_SECRET_NEVER_RENDERED_999999";

const READY_PREVIEW = {
  outcome: "ready" as const,
  tool: "claude_code" as const,
  executablePath: "/opt/homebrew/bin/claude",
  helperPath: "/Applications/oort.app/Contents/MacOS/oort",
  endpoint: "https://oort.example.test/v1/mcp/me",
  commandPreview:
    `/opt/homebrew/bin/claude mcp add-json --scope user oort '{"headersHelper":"/Applications/oort.app/Contents/MacOS/oort me <connection-id>","type":"http","url":"https://oort.example.test/v1/mcp/me"}'`,
};

let koAppLocale: AppLocale;
let enAppLocale: AppLocale;

beforeAll(async () => {
  koAppLocale = await koreanLocale();
  enAppLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

function renderCard(options?: {
  locale?: "ko-KR" | "en-US";
  canCreate?: boolean;
  offline?: boolean;
  onAnnounce?: (msg: string) => void;
}) {
  const appLocale = options?.locale === "en-US" ? enAppLocale : koAppLocale;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LocaleProvider locale={appLocale}>
        <ClaudeCodeInstallCard
          workspaceId={WS_ID}
          canCreate={options?.canCreate ?? true}
          offline={options?.offline ?? false}
          onAnnounce={options?.onAnnounce ?? (() => undefined)}
        />
      </LocaleProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  mockAssistFlagOverride = undefined;
  mockIsMac = true;
  vi.clearAllMocks();
  mockAgentPortRetireLegacy.mockResolvedValue({ outcome: "already_done", removedMcp: false });
  mockStatus.mockResolvedValue({ installed: false, connectionId: null, origin: null });
  mockPreview.mockResolvedValue(READY_PREVIEW);
  mockGetPolicy.mockResolvedValue({
    policy: "members",
    canCreate: true,
    canManageAll: false,
  });
  mockCreateCredential.mockResolvedValue({
    id: CONN_ID,
    kind: "card",
    name: "Claude Code",
    tool: "claude_code",
    scopes: ["dev:identity", "dev:channels:read", "dev:messages:read", "dev:inbox:read"],
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 30 * 86400_000,
    token: TEST_SECRET,
  });
  mockStage.mockResolvedValue(true);
  mockExecute.mockResolvedValue({ outcome: "connected", connectionId: CONN_ID });
  mockDisconnect.mockResolvedValue({
    removedStore: true,
    removedCli: true,
    connectionId: CONN_ID,
  });
  mockRevokeCredential.mockResolvedValue({ id: CONN_ID, kind: "card", revokedNow: true });
});

afterEach(() => {
  cleanup();
});

describe("ClaudeCodeInstallCard (#7459)", () => {
  it("keeps build flag off by default and renders 0 execute buttons before live verification", async () => {
    const actualEnv = await vi.importActual<typeof import("@/lib/env")>("@/lib/env");
    expect(actualEnv.CLAUDE_MCP_ASSIST_BUILD_FLAG).toBe(false);
    expect(CLAUDE_MCP_ASSIST_BUILD_FLAG).toBe(false);
    expect(claudeMcpAssistBuildFlagOn(undefined)).toBe(false);
    expect(claudeMcpAssistBuildFlagOn("false")).toBe(false);
    expect(claudeMcpAssistBuildFlagOn("1")).toBe(true);

    renderCard();
    expect(screen.getByTestId("claude-assist-card")).toBeTruthy();
    expect(screen.getByTestId("claude-assist-unverified")).toBeTruthy();
    expect(screen.queryByTestId("claude-assist-open")).toBeNull();
    expect(screen.queryByTestId("claude-assist-confirm")).toBeNull();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("renders nothing on non-macOS platforms", () => {
    mockIsMac = false;
    mockAssistFlagOverride = true;
    const { container } = renderCard();
    expect(container.innerHTML).toBe("");
  });

  it("renders all 7 consent items, runs 0 times on open/cancel, and runs 1 time on confirm", async () => {
    mockAssistFlagOverride = true;
    const onAnnounce = vi.fn();
    renderCard({ onAnnounce });

    // Mount alone triggers 0 CLI executions.
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockCreateCredential).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("claude-assist-open"));
    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-consent-dialog")).toBeTruthy();
    });

    // Opening consent dialog calls preview only, 0 execute, 0 credential creation.
    expect(mockPreview).toHaveBeenCalledWith("claude_code");
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockCreateCredential).not.toHaveBeenCalled();

    // All 7 required items are visible on one screen.
    expect(screen.getByTestId("claude-assist-item-tool").textContent).toContain(
      "/opt/homebrew/bin/claude"
    );
    expect(screen.getByTestId("claude-assist-item-command").textContent).toContain(
      "/v1/mcp/me"
    );
    expect(screen.getByTestId("claude-assist-item-command").textContent).toContain(
      "<connection-id>"
    );
    expect(screen.getByTestId("claude-assist-item-scope")).toBeTruthy();
    expect(screen.getByTestId("claude-assist-item-storage")).toBeTruthy();
    expect(screen.getByTestId("claude-assist-item-revoke")).toBeTruthy();
    expect(screen.getByTestId("claude-assist-item-password")).toBeTruthy();
    expect(screen.getByTestId("claude-assist-cancel")).toBeTruthy();
    expect(screen.getByTestId("claude-assist-confirm")).toBeTruthy();

    // Cancel closes dialog with 0 executions.
    fireEvent.click(screen.getByTestId("claude-assist-cancel"));
    await waitFor(() => {
      expect(screen.queryByTestId("claude-assist-consent-dialog")).toBeNull();
    });
    expect(mockExecute).not.toHaveBeenCalled();

    // Re-open, enter password, click Connect -> exactly 1 execution with tool enum only.
    fireEvent.click(screen.getByTestId("claude-assist-open"));
    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-password-input")).toBeTruthy();
    });
    fireEvent.change(screen.getByTestId("claude-assist-password-input"), {
      target: { value: "correct-password-123" },
    });
    mockStatus.mockResolvedValue({
      installed: true,
      connectionId: CONN_ID,
      origin: "https://oort.example.test",
    });
    fireEvent.click(screen.getByTestId("claude-assist-confirm"));

    await waitFor(() => {
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });
    expect(mockGetPolicy).toHaveBeenCalledWith(WS_ID);
    expect(mockCreateCredential).toHaveBeenCalledWith(
      WS_ID,
      expect.objectContaining({
        tool: "claude_code",
        preset: "read",
        currentPassword: "correct-password-123",
      })
    );
    expect(mockStage).toHaveBeenCalledWith({
      connectionId: CONN_ID,
      credential: TEST_SECRET,
    });
    expect(mockExecute).toHaveBeenCalledWith("claude_code");
    // Secret is never rendered anywhere in the DOM.
    expect(document.body.textContent).not.toContain(TEST_SECRET);
    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-disconnect")).toBeTruthy();
    });
    expect(onAnnounce).toHaveBeenCalled();
  });

  it("blocks issuance when re-checked workspace policy denies creation", async () => {
    mockAssistFlagOverride = true;
    mockGetPolicy.mockResolvedValue({
      policy: "off",
      canCreate: false,
      canManageAll: false,
    });
    renderCard();

    fireEvent.click(screen.getByTestId("claude-assist-open"));
    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-password-input")).toBeTruthy();
    });
    fireEvent.change(screen.getByTestId("claude-assist-password-input"), {
      target: { value: "correct-password-123" },
    });
    fireEvent.click(screen.getByTestId("claude-assist-confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-dialog-error")).toBeTruthy();
    });
    expect(mockCreateCredential).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("falls back to collapsed manual details on preview failure with 0 credential issuance", async () => {
    mockAssistFlagOverride = true;
    mockPreview.mockResolvedValue({ outcome: "manual", reason: "endpoint_not_allowed" });
    renderCard();

    fireEvent.click(screen.getByTestId("claude-assist-open"));
    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-manual-fallback")).toBeTruthy();
    });
    const details = screen.getByTestId("claude-assist-manual-details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(mockCreateCredential).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("revokes server credential on CLI failure and surfaces cleanup failure notices", async () => {
    mockAssistFlagOverride = true;
    mockExecute.mockResolvedValue({
      outcome: "manual",
      reason: "cli_failed",
      storeCleaned: false,
    });
    mockRevokeCredential.mockRejectedValue(new Error("server unavailable"));
    renderCard();

    fireEvent.click(screen.getByTestId("claude-assist-open"));
    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-password-input")).toBeTruthy();
    });
    fireEvent.change(screen.getByTestId("claude-assist-password-input"), {
      target: { value: "correct-password-123" },
    });
    fireEvent.click(screen.getByTestId("claude-assist-confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-manual-fallback")).toBeTruthy();
    });
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(mockRevokeCredential).toHaveBeenCalledWith(WS_ID, CONN_ID);
    expect(screen.getByTestId("claude-assist-cleanup-server-failed")).toBeTruthy();
    expect(screen.getByTestId("claude-assist-cleanup-store-failed")).toBeTruthy();
    const details = screen.getByTestId("claude-assist-manual-details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
  });

  it("disconnects local store/CLI and revokes the server credential", async () => {
    mockAssistFlagOverride = true;
    mockStatus.mockResolvedValue({
      installed: true,
      connectionId: CONN_ID,
      origin: "https://oort.example.test",
    });
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-disconnect")).toBeTruthy();
    });
    mockStatus.mockResolvedValue({ installed: false, connectionId: null, origin: null });
    fireEvent.click(screen.getByTestId("claude-assist-disconnect"));

    await waitFor(() => {
      expect(mockDisconnect).toHaveBeenCalledWith("claude_code");
      expect(mockRevokeCredential).toHaveBeenCalledWith(WS_ID, CONN_ID);
    });
  });

  it("renders zero Korean characters on the English (en-US) screen", async () => {
    mockAssistFlagOverride = true;
    renderCard({ locale: "en-US" });
    expect(document.body.textContent ?? "").not.toMatch(/[\uAC00-\uD7A3]/);

    fireEvent.click(screen.getByTestId("claude-assist-open"));
    await waitFor(() => {
      expect(screen.getByTestId("claude-assist-consent-dialog")).toBeTruthy();
    });
    expect(document.body.textContent ?? "").not.toMatch(/[\uAC00-\uD7A3]/);
  });

  it("D3-k #3 source contract: only ClaudeCodeInstallCard invokes devMcpInstallExecute/Disconnect", () => {
    const srcRoot = path.resolve(__dirname, "../..");
    const callers: string[] = [];
    function walk(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.(ts|tsx)$/.test(entry.name)) {
          continue;
        }
        const rel = path.relative(srcRoot, full).replace(/\\/g, "/");
        if (rel === "lib/tauri.ts" || rel === "features/settings/ClaudeCodeInstallCard.tsx") {
          continue;
        }
        const content = fs.readFileSync(full, "utf8");
        if (
          content.includes("devMcpInstallExecute") ||
          content.includes("devMcpInstallDisconnect") ||
          content.includes("dev_mcp_install_execute") ||
          content.includes("dev_mcp_install_disconnect")
        ) {
          callers.push(rel);
        }
      }
    }
    walk(srcRoot);
    expect(callers).toEqual([]);
  });
});
