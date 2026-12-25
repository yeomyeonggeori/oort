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
                  apiKey: "sample value 1",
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

/** 접힌 두 묶음(괜찮아요 · 아직 확인하지 못해요)을 펼친다. */
async function openReviewFolds(user: ReturnType<typeof userEvent.setup>) {
  for (const id of ["security-audit-ok-toggle", "security-audit-unknown-toggle"]) {
    const toggle = screen.queryByTestId(id);
    if (toggle && !toggle.closest("details")?.open) await user.click(toggle);
  }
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
    const user = userEvent.setup();
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeAdminSnapshot());
    renderSection({
      auditContext: {
        revocationFailures: { signal: "danger", source: "revoke_ledger", checkedAtMs: NOW, count: 1 },
      },
    });

    await screen.findByTestId("security-personal-vault");
    expect(screen.getByTestId("security-team-vault")).toBeTruthy();
    await openReviewFolds(user);

    const pageText = screen.getByTestId("security-page").textContent ?? "";
    // Own alias is shown:
    expect(pageText).toContain("내 업무 키");
    // Admin personal presence is a count only:
    expect(screen.getByTestId("security-team-presence-row").textContent).toBe(
      "멤버가 각자 맡긴 것1명이 맡겼어요. 무엇인지는 본인만 봐요."
    );

    // Forbidden data and i18n fallback must be 0:
    expect(pageText).not.toContain("Content is unavailable");
    expect(pageText).not.toContain("SECRET_OTHER_ALIAS");
    expect(pageText).not.toContain("SECRET_PRESENCE_ALIAS");
    expect(pageText).not.toContain("SECRET_APP_NAME");
    expect(pageText).not.toContain("sample value 1");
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

    // Problems stand as sentences, danger before warn, and the heading counts only them:
    const review = screen.getByTestId("security-audit");
    expect(review.querySelector("h2")?.textContent).toBe("살펴볼 것 2");
    const danger = screen.getByTestId("security-audit-item-revocation_failures");
    const stale = screen.getByTestId("security-audit-item-stale_credentials");
    expect(danger.textContent).toContain("회수가 안 끝난 키");
    expect(stale.textContent).toContain("만든 지 90일 넘은 키 1개");
    expect(danger.compareDocumentPosition(stale) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Unmeasured checks are never counted as fine:
    const fine = within(screen.getByTestId("security-audit-ok"));
    const unknown = within(screen.getByTestId("security-audit-unknown"));
    expect(screen.getByTestId("security-audit-ok-toggle").textContent).toContain("3가지는 괜찮아요");
    expect(fine.getByTestId("security-audit-item-billing_owner")).toBeTruthy();
    expect(screen.getByTestId("security-audit-unknown-toggle").textContent).toContain(
      "7가지는 아직 확인하지 못해요"
    );
    expect(unknown.getByTestId("security-audit-item-two_factor_auth")).toBeTruthy();
    expect(unknown.getByTestId("security-audit-item-recent_credential_use")).toBeTruthy();
  });

  it("says what the vault is, marks each company, and lists my key once (#8102, W-7)", async () => {
    const user = userEvent.setup();
    const base = makeAdminSnapshot();
    const [mine] = base.personal.assignedKeys.items;
    const [memberKey] = base.workspace.legacyAssignedKeys.items;
    vi.mocked(fetchVaultStatus).mockResolvedValue({
      ...base,
      personal: {
        ...base.personal,
        assignedKeys: {
          ...base.personal.assignedKeys,
          items: [{ ...mine!, endpointLabel: "https://api.anthropic.com/v1" }],
        },
      },
      workspace: {
        ...base.workspace,
        legacyAssignedKeys: {
          ...base.workspace.legacyAssignedKeys,
          activeCount: 3,
          items: [
            { ...memberKey!, endpointLabel: "https://api.x.ai/v1" },
            { ...memberKey!, keyRef: mine!.keyRef, ownerMemberId: ADMIN_ID },
            {
              ...memberKey!,
              keyRef: "00000000-0000-7000-8000-0000000004a9",
              ownerMemberId: "00000000-0000-7000-8000-00000000dead",
              issuedAtMs: NOW - 1_000,
              endpointLabel: "invalid url",
            },
          ],
        },
      },
    });
    renderSection();
    await screen.findByTestId("security-team-vault");

    const head = screen.getByTestId("security-vault-head");
    expect(head.querySelector("h2")?.textContent).toBe("금고");
    expect(head.textContent).toContain("API 키를 맡겨 두는 곳이에요.");
    expect(screen.getByTestId("security-vault-counts").textContent).toBe("내 것 1 · 팀 것 3");
    expect(screen.getByTestId("security-personal-vault").querySelector("h2")?.textContent).toBe("내가 맡긴 것");
    // 머리에 「소유자와 관리자에게만 보여요」를 붙이지 않는다(owner 2026-12-26).
    const teamHead = screen.getByTestId("security-team-vault").querySelector("h2");
    expect(teamHead?.textContent).toBe("팀이 함께 쓰는 것");
    expect(teamHead?.parentElement?.querySelector("p")).toBeNull();

    const marks = (el: Element) => [
      ...new Set([...el.querySelectorAll("img[data-tool-logo]")].map((img) => img.getAttribute("data-tool-logo"))),
    ];
    const myRow = screen.getByTestId("security-personal-key-row");
    expect(marks(myRow)).toEqual(["claude"]);
    expect(myRow.textContent).toContain("Anthropic");
    // 받아 둔 표식이 없는 회사는 같은 칸에 열쇠가 선다.
    const teamKey = screen.getByTestId("security-team-key-row");
    expect(teamKey.textContent).toContain("OpenAI");
    expect(marks(teamKey)).toEqual([]);
    expect(teamKey.querySelector("svg")).not.toBeNull();

    const [memberRow, orphanRow, ...rest] = screen.getAllByTestId("security-team-assigned-row");
    expect(rest).toEqual([]);
    expect(marks(memberRow!)).toEqual(["grok"]);
    expect(memberRow!.textContent).toContain("xAI");
    expect(memberRow!.textContent).toContain("Team Member 님만 부르는 에이전트가 써요");
    expect(memberRow!.textContent).toContain("90일 넘음");
    expect(orphanRow!.textContent).toContain("주인 없음");
    expect(orphanRow!.textContent).toContain("알 수 없는 주소");
    expect(orphanRow!.textContent).not.toContain("invalid url");

    await openReviewFolds(user);
    expect(screen.getByTestId("security-page").textContent).not.toMatch(/주인 부재|청구 주체|키 세대|확인할 자료 없음/);
  });

  it("hides team vault and admin checks completely for non-admin members (negative control)", async () => {
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeMemberSnapshot());
    renderSection({ memberId: MEMBER_ID });

    await screen.findByTestId("security-personal-vault");
    await openReviewFolds(userEvent.setup());
    expect(screen.queryByTestId("security-team-vault")).toBeNull();
    for (const id of ADMIN_AUDIT_ITEM_IDS) {
      expect(screen.queryByTestId(`security-audit-item-${id}`)).toBeNull();
    }
    expect(screen.getByTestId("security-vault-counts").textContent).toBe("내 것 1");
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
    await screen.findByTestId("security-audit");
    await openReviewFolds(user);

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
    const user = userEvent.setup();
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeAdminSnapshot());
    renderSection({ locale: "en-US" });
    await screen.findByTestId("security-audit");
    await openReviewFolds(user);

    // The only Korean on this screen is my own alias, which is data:
    const pageText = screen.getByTestId("security-page").textContent ?? "";
    expect(pageText).toContain("내 업무 키");
    expect(pageText.replace("내 업무 키", "")).not.toMatch(/[가-힣]/);
  });

  it("supports keyboard navigation and Enter activation on audit setting links", async () => {
    const user = userEvent.setup();
    vi.mocked(fetchVaultStatus).mockResolvedValue(makeMemberSnapshot());
    renderSection({ memberId: MEMBER_ID });
    const toggle = await screen.findByTestId("security-audit-unknown-toggle");
    // 접는 줄은 네이티브 `summary`라 Enter는 브라우저가 처리한다(브라우저 시험이 잰다). jsdom에서는 눌러 연다.
    await user.click(toggle);
    expect(toggle.closest("details")?.open).toBe(true);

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
