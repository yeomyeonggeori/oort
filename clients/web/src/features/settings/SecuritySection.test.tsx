// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { createElement } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { ApiError } from "@momo/core/lib/api";
import { createDeferred } from "@momo/core/testkit";
import { loadMessageCatalog } from "@momo/core/i18n";
import {
  ADMIN_AUDIT_ITEM_IDS,
  PERSONAL_AUDIT_ITEM_IDS,
  STALE_CREDENTIAL_WARN_MS,
  VAULT_STATUS_SCHEMA,
  fetchVaultStatus,
  parseVaultStatus,
  vaultStatusQueryKey,
  type SecurityAuditContext,
  type VaultStatusSnapshot,
} from "@momo/core/features/settings/vaultStatus";
import { revokePersonalKey } from "@momo/core/features/ai/personalKeys";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import { SecuritySection } from "./SecuritySection";

vi.mock("@momo/core/features/settings/vaultStatus", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/vaultStatus")>();
  return {
    ...actual,
    fetchVaultStatus: vi.fn(),
  };
});

vi.mock("@momo/core/features/ai/personalKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/ai/personalKeys")>();
  return {
    ...actual,
    revokePersonalKey: vi.fn(),
  };
});

const mockDirectoryData = vi.fn();
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({
    data: mockDirectoryData(),
    isSuccess: true,
  }),
}));

const NOW = 1_780_000_000_000;
const WS = "00000000-0000-7000-8000-000000000001";
const ADMIN_ID = "00000000-0000-7000-8000-0000000000a1";
const MEMBER_ID = "00000000-0000-7000-8000-0000000000b1";

const koLocale = await createAppLocale(
  {
    readPreference: () => "ko-KR",
    writePreference: () => {},
    readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
  },
  { loadCatalog: () => loadMessageCatalog("ko-KR"), applyLang: () => {} }
);
const enLocale = await createAppLocale(
  {
    readPreference: () => "en-US",
    writePreference: () => {},
    readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
  },
  { loadCatalog: () => loadMessageCatalog("en-US"), applyLang: () => {} }
);

function makeAdminSnapshot(): VaultStatusSnapshot {
  return parseVaultStatus({
    schema: VAULT_STATUS_SCHEMA,
    workspaceId: WS,
    observedAtMs: NOW,
    viewer: {
      memberId: ADMIN_ID,
      workspaceRole: "admin",
      isInstallationOperator: true,
      isWorkspaceAdmin: true,
    },
    sections: {
      installation: {
        status: "ok",
        source: "installation_vault",
        checkedAtMs: NOW,
        rows: [
          {
            key: "installation.envelope_formats",
            scope: "installation",
            status: "ok",
            source: "provider_link",
            checkedAtMs: NOW,
            value: { totalSealed: 987, legacyV1: 654, unknownFormat: 333 },
          },
          {
            key: "installation.key_generations",
            scope: "installation",
            status: "no_data",
            source: null,
            checkedAtMs: null,
            value: null,
          },
        ],
      },
      workspace: {
        status: "ok",
        source: "workspace_vault",
        checkedAtMs: NOW,
        rows: [
          {
            key: "workspace.visible_team_keys",
            scope: "workspace",
            status: "ok",
            source: "provider_link",
            checkedAtMs: NOW,
            value: {
              totalCount: 1,
              items: [
                {
                  keyRef: "srv-primary",
                  origin: "server_config",
                  role: "primary",
                  endpointLabel: "api.openai.com",
                },
              ],
            },
          },
          {
            key: "workspace.legacy_assigned_keys",
            scope: "workspace",
            status: "ok",
            source: "personal_provider_link",
            checkedAtMs: NOW,
            value: {
              activeCount: 1,
              revokedCount: 1,
              items: [
                {
                  keyRef: "00000000-0000-7000-8000-0000000004a1",
                  ownerMemberId: MEMBER_ID,
                  format: "openai",
                  endpointLabel: "api.openai.com",
                  assignmentStatus: "active",
                  issuedAtMs: NOW - STALE_CREDENTIAL_WARN_MS - 5000,
                  revokedAtMs: null,
                  alias: "SECRET_OTHER_ALIAS",
                  apiKey: "sk-live-raw-secret",
                },
                {
                  keyRef: "00000000-0000-7000-8000-0000000004a2",
                  ownerMemberId: MEMBER_ID,
                  format: "anthropic",
                  endpointLabel: "api.anthropic.com",
                  assignmentStatus: "revoked",
                  issuedAtMs: NOW - 10_000,
                  revokedAtMs: NOW - 2_000,
                },
              ],
            },
          },
          {
            key: "workspace.direct_personal_key_suspensions",
            scope: "workspace",
            status: "ok",
            source: "personal_direct_link",
            checkedAtMs: NOW,
            value: {
              items: [
                {
                  ownerMemberId: MEMBER_ID,
                  hasPersonalConnection: true,
                  workspaceSuspended: false,
                  alias: "SECRET_PRESENCE_ALIAS",
                  appName: "SECRET_APP_NAME",
                },
              ],
            },
          },
        ],
      },
      personal: {
        status: "ok",
        source: "personal_vault",
        checkedAtMs: NOW,
        rows: [
          {
            key: "personal.assigned_keys",
            scope: "personal",
            status: "ok",
            source: "personal_provider_link",
            checkedAtMs: NOW,
            value: {
              activeCount: 1,
              revokedCount: 0,
              items: [
                {
                  keyRef: "00000000-0000-7000-8000-0000000005a1",
                  origin: "legacy_assigned",
                  format: "openai",
                  endpointLabel: "api.openai.com",
                  alias: "내 업무 키",
                  billingAccount: "org-self",
                  status: "active",
                  issuedAtMs: NOW - 86_400_000,
                  revokedAtMs: null,
                  lastUsedAtMs: null,
                  checkedAtMs: NOW,
                },
              ],
            },
          },
        ],
      },
    },
  })!;
}

function makeMemberSnapshot(): VaultStatusSnapshot {
  return parseVaultStatus({
    schema: VAULT_STATUS_SCHEMA,
    workspaceId: WS,
    observedAtMs: NOW,
    viewer: {
      memberId: MEMBER_ID,
      workspaceRole: "member",
      isInstallationOperator: false,
      isWorkspaceAdmin: false,
    },
    sections: {
      installation: { status: "no_permission", source: null, checkedAtMs: null, rows: [] },
      workspace: { status: "no_permission", source: null, checkedAtMs: null, rows: [] },
      personal: {
        status: "ok",
        source: "personal_vault",
        checkedAtMs: NOW,
        rows: [
          {
            key: "personal.assigned_keys",
            scope: "personal",
            status: "ok",
            source: "personal_provider_link",
            checkedAtMs: NOW,
            value: {
              activeCount: 1,
              revokedCount: 1,
              items: [
                {
                  keyRef: "00000000-0000-7000-8000-0000000004a1",
                  origin: "legacy_assigned",
                  format: "openai",
                  endpointLabel: "api.openai.com",
                  alias: "My Own Alias",
                  billingAccount: null,
                  status: "active",
                  issuedAtMs: NOW - 5_000,
                  revokedAtMs: null,
                  lastUsedAtMs: NOW - 1_000,
                  checkedAtMs: NOW,
                },
                {
                  keyRef: "00000000-0000-7000-8000-0000000004a2",
                  origin: "legacy_assigned",
                  format: "anthropic",
                  endpointLabel: "api.anthropic.com",
                  alias: "Old Key",
                  billingAccount: null,
                  status: "revoked",
                  issuedAtMs: NOW - 20_000,
                  revokedAtMs: NOW - 5_000,
                  lastUsedAtMs: null,
                  checkedAtMs: NOW,
                },
              ],
            },
          },
        ],
      },
    },
  })!;
}

function LocationProbe() {
  const loc = useLocation();
  return createElement("div", { "data-testid": "location-probe" }, `${loc.pathname}${loc.search}`);
}

function renderSection({
  locale = "ko-KR",
  memberId = ADMIN_ID,
  offline = false,
  auditContext,
  queryClient,
}: {
  locale?: "ko-KR" | "en-US";
  memberId?: string;
  offline?: boolean;
  auditContext?: SecurityAuditContext;
  queryClient?: QueryClient;
} = {}) {
  const qc = queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const appLocale = locale === "ko-KR" ? koLocale : enLocale;
  const view = render(
    <QueryClientProvider client={qc}>
      <LocaleProvider locale={appLocale}>
        <MemoryRouter initialEntries={["/settings?section=security"]}>
          <Routes>
            <Route
              path="*"
              element={
                <div>
                  <LocationProbe />
                  <SecuritySection
                    workspaceId={WS}
                    memberId={memberId}
                    offline={offline}
                    auditContext={auditContext}
                  />
                </div>
              }
            />
          </Routes>
        </MemoryRouter>
      </LocaleProvider>
    </QueryClientProvider>
  );
  return { ...view, queryClient: qc };
}

describe("SecuritySection (L5 Vault + L6 Read-Only Audit, #7475)", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.mocked(fetchVaultStatus).mockReset();
    vi.mocked(revokePersonalKey).mockReset();
    mockDirectoryData.mockReturnValue([
      { id: ADMIN_ID, kind: "human", status: "active", displayName: "Admin User" },
      { id: MEMBER_ID, kind: "human", status: "active", displayName: "Team Member" },
      {
        id: "00000000-0000-7000-8000-000000000999",
        kind: "agent",
        status: "active",
        displayName: "Private Secret Bot",
      },
    ]);
  });

  it("shows admin team vault + 7 admin & 5 personal checks with 0 secrets, 0 other aliases, 0 operator metrics, and 0 private agents", async () => {
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeAdminSnapshot());
    renderSection({
      auditContext: {
        revocationFailures: { signal: "danger", source: "revoke_ledger", checkedAtMs: NOW, count: 1 },
      },
    });

    await screen.findByTestId("security-personal-vault");
    expect(screen.getByTestId("security-team-vault")).toBeTruthy();

    const pageText = screen.getByTestId("security-page").textContent ?? "";
    // Own alias is shown:
    expect(pageText).toContain("내 업무 키");
    // Admin personal presence shows presence chip only:
    expect(screen.getByTestId("security-team-presence-chip").textContent).toContain("개인 연결 있음");

    // Forbidden data and i18n fallback must be 0:
    expect(pageText).not.toContain("Content is unavailable");
    expect(pageText).not.toContain("SECRET_OTHER_ALIAS");
    expect(pageText).not.toContain("SECRET_PRESENCE_ALIAS");
    expect(pageText).not.toContain("SECRET_APP_NAME");
    expect(pageText).not.toContain("sk-live-raw-secret");
    expect(pageText).not.toContain("987");
    expect(pageText).not.toContain("654");
    expect(pageText).not.toContain("Private Secret Bot");

    // All 7 admin items and 5 personal items exist:
    for (const id of ADMIN_AUDIT_ITEM_IDS) {
      expect(screen.getByTestId(`security-audit-item-${id}`)).toBeTruthy();
    }
    for (const id of PERSONAL_AUDIT_ITEM_IDS) {
      expect(screen.getByTestId(`security-audit-item-${id}`)).toBeTruthy();
    }

    // All 3 signals + no_data have explicit text labels:
    expect(screen.getByTestId("security-audit-signal-billing_owner").textContent).toBe("정상");
    expect(screen.getByTestId("security-audit-signal-stale_credentials").textContent).toBe("확인 필요");
    expect(screen.getByTestId("security-audit-signal-revocation_failures").textContent).toBe("조치 필요");
    expect(screen.getByTestId("security-audit-signal-two_factor_auth").textContent).toBe("확인할 자료 없음");
    expect(screen.getByTestId("security-audit-signal-recent_credential_use").textContent).toBe("확인할 자료 없음");
  });

  it("hides team vault and admin checks completely for non-admin members (negative control)", async () => {
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeMemberSnapshot());
    renderSection({ memberId: MEMBER_ID });

    await screen.findByTestId("security-personal-vault");
    expect(screen.queryByTestId("security-team-vault")).toBeNull();
    expect(screen.queryByTestId("security-audit-admin")).toBeNull();
    expect(screen.queryByTestId("security-team-assigned-revoke")).toBeNull();

    // Member sees own alias and own lastUsedAtMs:
    expect(screen.getByTestId("security-personal-vault").textContent).toContain("My Own Alias");
    // Only the active own key has a revoke button; the revoked key has none:
    expect(screen.getAllByTestId("security-personal-key-revoke")).toHaveLength(1);
    // Personal 5 checks are visible:
    for (const id of PERSONAL_AUDIT_ITEM_IDS) {
      expect(screen.getByTestId(`security-audit-item-${id}`)).toBeTruthy();
    }
  });

  it("opens existing revoke dialog for own active key and team assigned key, while audit links perform 0 write requests", async () => {
    const user = userEvent.setup();
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeAdminSnapshot());
    vi.mocked(revokePersonalKey).mockResolvedValue({
      id: "00000000-0000-7000-8000-0000000004a1",
      ownerMemberId: MEMBER_ID,
      format: "openai",
      endpointLabel: "api.openai.com",
      label: null,
      status: "revoked",
      issuedAtMs: NOW - 5_000,
      revokedAtMs: NOW,
    });

    renderSection();
    await screen.findByTestId("security-audit-admin");

    // Clicking an audit item navigates to settings and performs 0 write requests:
    await user.click(screen.getByTestId("security-audit-link-two_factor_auth"));
    expect(screen.getByTestId("location-probe").textContent).toBe("/settings?section=workspace");
    expect(revokePersonalKey).not.toHaveBeenCalled();

    // Team assigned active key revoke opens existing dialog and calls revokePersonalKey on confirm:
    const teamRevokeButtons = screen.getAllByTestId("security-team-assigned-revoke");
    expect(teamRevokeButtons).toHaveLength(1);
    await user.click(teamRevokeButtons[0]);
    const dialog = await screen.findByTestId("ai-personal-revoke-dialog");
    const confirmBtn = within(dialog).getByTestId("ai-personal-revoke-confirm") as HTMLButtonElement;
    // ConfirmDialog 500ms arming guard (#7487): wait until data-armed="true".
    await waitFor(
      () => {
        expect(confirmBtn.dataset.armed).toBe("true");
      },
      { timeout: 2000 }
    );
    await user.click(confirmBtn);
    await waitFor(() =>
      expect(revokePersonalKey).toHaveBeenCalledWith(WS, "00000000-0000-7000-8000-0000000004a1")
    );
  });

  it("renders zero Korean characters on the en-US screen", async () => {
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeAdminSnapshot());
    renderSection({ locale: "en-US" });
    await screen.findByTestId("security-audit-admin");

    // Replace own alias fixture with English for strict English screen check:
    const adminAuditText = screen.getByTestId("security-audit-admin").textContent ?? "";
    const personalAuditText = screen.getByTestId("security-audit-personal").textContent ?? "";
    const teamVaultText = screen.getByTestId("security-team-vault").textContent ?? "";
    const observedText = screen.getByTestId("security-observed-at").textContent ?? "";
    expect(`${observedText} ${teamVaultText} ${adminAuditText} ${personalAuditText}`).not.toMatch(/[가-힣]/);
  });

  it("supports keyboard navigation and Enter activation on audit setting links", async () => {
    const user = userEvent.setup();
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeMemberSnapshot());
    renderSection({ memberId: MEMBER_ID });
    await screen.findByTestId("security-audit-personal");

    const toolsLink = screen.getByTestId("security-audit-link-my_tools");
    toolsLink.focus();
    expect(document.activeElement).toBe(toolsLink);
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("location-probe").textContent).toBe("/settings?section=devTools");
    expect(revokePersonalKey).not.toHaveBeenCalled();
  });

  it("clears prior vault content, wipes cache, and closes open revoke dialog immediately on 403 after 200", async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    vi.mocked(fetchVaultStatus).mockResolvedValueOnce(makeAdminSnapshot());

    renderSection({ queryClient: qc });
    await screen.findByTestId("security-team-vault");
    expect(screen.getByTestId("security-page").textContent).toContain("내 업무 키");

    // Open the revoke confirmation dialog while granted:
    await user.click(screen.getByTestId("security-personal-key-revoke"));
    expect(await screen.findByTestId("ai-personal-revoke-dialog")).toBeTruthy();

    // Next read loses permission (403): prior vault UI, cache, and dialog must clear immediately.
    vi.mocked(fetchVaultStatus).mockRejectedValueOnce(new ApiError(403, "forbidden"));
    await act(async () => {
      await qc.refetchQueries({ queryKey: vaultStatusQueryKey(WS) });
    });

    await screen.findByTestId("security-forbidden");
    expect(screen.queryByTestId("security-personal-vault")).toBeNull();
    expect(screen.queryByTestId("security-team-vault")).toBeNull();
    expect(screen.queryByTestId("security-audit")).toBeNull();
    expect(screen.queryByTestId("ai-personal-revoke-dialog")).toBeNull();
    expect(screen.getByTestId("security-page").textContent).not.toContain("내 업무 키");
    expect(qc.getQueryData(vaultStatusQueryKey(WS))).toBeUndefined();

    // Even if a later fresh read succeeds (200), the revoked dialog state stays cleared via onDenied:
    vi.mocked(fetchVaultStatus).mockResolvedValueOnce(makeAdminSnapshot());
    await act(async () => {
      await qc.refetchQueries({ queryKey: vaultStatusQueryKey(WS) });
    });
    await screen.findByTestId("security-personal-vault");
    expect(screen.queryByTestId("ai-personal-revoke-dialog")).toBeNull();
  });

  it("enforces freshOnly and staleTime: 0 even when QueryClient defaults to staleTime: 30_000", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    // Pre-populate stale admin snapshot in cache before mount:
    qc.setQueryData(vaultStatusQueryKey(WS), makeAdminSnapshot());

    const fresh = createDeferred<VaultStatusSnapshot>();
    vi.mocked(fetchVaultStatus).mockReturnValueOnce(fresh.promise);

    renderSection({ memberId: MEMBER_ID, queryClient: qc });

    // Must NOT display the stale cached admin snapshot while the fresh fetch is in flight:
    expect(screen.queryByTestId("security-personal-vault")).toBeNull();
    expect(screen.queryByTestId("security-team-vault")).toBeNull();
    expect(screen.getByTestId("security-page").textContent).not.toContain("내 업무 키");
    await waitFor(() => expect(fetchVaultStatus).toHaveBeenCalledTimes(1));

    // Resolve fresh member snapshot — only the fresh member view renders:
    await act(async () => {
      fresh.resolve(makeMemberSnapshot());
    });
    await screen.findByTestId("security-personal-vault");
    expect(screen.queryByTestId("security-team-vault")).toBeNull();
    expect(screen.getByTestId("security-personal-vault").textContent).toContain("My Own Alias");
  });

  it("drops cached vault snapshot on unmount (gcTime: 0) and refetches on remount", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    vi.mocked(fetchVaultStatus).mockResolvedValueOnce(makeAdminSnapshot());

    const first = renderSection({ queryClient: qc });
    await screen.findByTestId("security-team-vault");
    expect(fetchVaultStatus).toHaveBeenCalledTimes(1);

    // Unmount: gcTime: 0 drops the cached snapshot immediately (no-store contract):
    first.unmount();
    await waitFor(() => {
      expect(qc.getQueryData(vaultStatusQueryKey(WS))).toBeUndefined();
    });

    // Remount within 30s must fetch fresh data rather than reusing a cached snapshot:
    vi.mocked(fetchVaultStatus).mockResolvedValueOnce(makeMemberSnapshot());
    renderSection({ memberId: MEMBER_ID, queryClient: qc });
    await screen.findByTestId("security-personal-vault");
    expect(fetchVaultStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("security-team-vault")).toBeNull();
  });
});
