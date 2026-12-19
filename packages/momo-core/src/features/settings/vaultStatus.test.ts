import { describe, expect, it } from "vitest";
import {
  ADMIN_AUDIT_ITEM_IDS,
  PERSONAL_AUDIT_ITEM_IDS,
  STALE_CREDENTIAL_DANGER_MS,
  STALE_CREDENTIAL_WARN_MS,
  VAULT_STATUS_SCHEMA,
  canRevokePersonalAssignedKey,
  canRevokeTeamAssignedKey,
  evaluateSecurityAudit,
  filterActiveHumanMemberIds,
  parseVaultStatus,
} from "./vaultStatus";

const NOW = 1_780_000_000_000;
const WS_ID = "00000000-0000-7000-8000-000000000001";
const ADMIN_ID = "00000000-0000-7000-8000-0000000000a1";
const MEMBER_ID = "00000000-0000-7000-8000-0000000000b1";

function adminRawResponse(overrides?: Record<string, unknown>) {
  return {
    schema: VAULT_STATUS_SCHEMA,
    workspaceId: WS_ID,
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
            key: "installation.server_team_keys",
            scope: "installation",
            status: "ok",
            source: "provider_link",
            checkedAtMs: NOW,
            value: {
              primaryCount: 1,
              backupCount: 2,
              enabledBackupCount: 1,
              disabledBackupCount: 1,
              items: [
                {
                  keyRef: "srv-1",
                  role: "primary",
                  position: 0,
                  source: "db",
                  endpointLabel: "api.openai.com",
                  mode: "openai_compatible",
                  enabled: true,
                  state: "active",
                  updatedAtMs: NOW - 1000,
                },
              ],
            },
          },
          {
            key: "installation.envelope_formats",
            scope: "installation",
            status: "ok",
            source: "provider_link",
            checkedAtMs: NOW,
            value: { totalSealed: 42, legacyV1: 40, unknownFormat: 2 },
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
                  issuedAtMs: NOW - 5_000,
                  revokedAtMs: null,
                  // Hostile / forbidden fields that must NEVER survive parsing:
                  alias: "OTHER_MEMBER_SECRET_ALIAS",
                  label: "OTHER_MEMBER_LABEL",
                  billingAccount: "other-billing@example.com",
                  appName: "OtherPrivateApp",
                  apiKey: "sk-raw-secret-1234",
                  keyFingerprint: "fp-9999",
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
                  alias: "MUST_DROP_ALIAS",
                  billingAccount: "MUST_DROP_BILLING",
                  appName: "MUST_DROP_APP",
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
                  alias: "My Work Key",
                  billingAccount: "org-mine",
                  status: "active",
                  issuedAtMs: NOW - 86_400_000,
                  revokedAtMs: null,
                  lastUsedAtMs: null,
                  checkedAtMs: NOW,
                  apiKey: "sk-never-read-this",
                  keyFingerprint: "fp-never-read",
                },
              ],
            },
          },
          {
            key: "personal.direct_keys",
            scope: "personal",
            status: "no_data",
            source: null,
            checkedAtMs: null,
            value: null,
          },
          {
            key: "personal.app_connections",
            scope: "personal",
            status: "no_data",
            source: null,
            checkedAtMs: null,
            value: null,
          },
        ],
      },
    },
    ...overrides,
  };
}

function memberRawResponse() {
  return {
    schema: VAULT_STATUS_SCHEMA,
    workspaceId: WS_ID,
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
              revokedCount: 0,
              items: [
                {
                  keyRef: "00000000-0000-7000-8000-0000000004a1",
                  origin: "legacy_assigned",
                  format: "openai",
                  endpointLabel: "api.openai.com",
                  alias: "My Personal Alias",
                  billingAccount: null,
                  status: "active",
                  issuedAtMs: NOW - 5_000,
                  revokedAtMs: null,
                  lastUsedAtMs: NOW - 1_000,
                  checkedAtMs: NOW,
                },
              ],
            },
          },
        ],
      },
    },
  };
}

describe("parseVaultStatus", () => {
  it("strips raw secrets, fingerprints, other members' aliases, and operator-only numeric metrics", () => {
    const parsed = parseVaultStatus(adminRawResponse());
    expect(parsed).not.toBeNull();
    const serialized = JSON.stringify(parsed);

    expect(serialized).not.toContain("OTHER_MEMBER_SECRET_ALIAS");
    expect(serialized).not.toContain("OTHER_MEMBER_LABEL");
    expect(serialized).not.toContain("other-billing@example.com");
    expect(serialized).not.toContain("OtherPrivateApp");
    expect(serialized).not.toContain("sk-raw-secret-1234");
    expect(serialized).not.toContain("sk-never-read-this");
    expect(serialized).not.toContain("fp-9999");
    expect(serialized).not.toContain("fp-never-read");
    expect(serialized).not.toContain("MUST_DROP_ALIAS");
    expect(serialized).not.toContain("MUST_DROP_BILLING");
    expect(serialized).not.toContain("MUST_DROP_APP");
    // Operator-only metrics must never be retained in the UI snapshot:
    expect(serialized).not.toContain("totalSealed");
    expect(serialized).not.toContain("legacyV1");
    expect(serialized).not.toContain("disabledBackupCount");
    expect(serialized).not.toContain("openai_compatible");

    // Own alias IS preserved for self, and lastUsedAtMs stays null (never copied from issuedAtMs):
    expect(parsed!.personal.assignedKeys.items[0].alias).toBe("My Work Key");
    expect(parsed!.personal.assignedKeys.items[0].lastUsedAtMs).toBeNull();

    // Admin personal presence only retains booleans (R46):
    expect(parsed!.workspace.directPersonalPresence.items).toEqual([
      {
        ownerMemberId: MEMBER_ID,
        hasPersonalConnection: true,
        workspaceSuspended: false,
      },
    ]);
  });

  it("downgrades ok/empty rows without source or checkedAtMs to no_data", () => {
    const raw = memberRawResponse();
    raw.sections.personal.rows[0].source = "" as unknown as string;
    const parsed = parseVaultStatus(raw);
    expect(parsed?.personal.assignedKeys.meta.status).toBe("no_data");
    expect(parsed?.personal.assignedKeys.items).toEqual([]);
  });

  it("enforces workspace no_permission when viewer is not a workspace admin even if rows are injected", () => {
    const raw = adminRawResponse();
    raw.viewer.isWorkspaceAdmin = false;
    raw.viewer.workspaceRole = "member";
    const parsed = parseVaultStatus(raw);
    expect(parsed?.workspace.status).toBe("no_permission");
    expect(parsed?.workspace.visibleTeamKeys.items).toEqual([]);
    expect(parsed?.workspace.legacyAssignedKeys.items).toEqual([]);
  });
});

describe("existing revoke-path permission gates", () => {
  it("opens personal revoke only for active own keys and closes for revoked keys", () => {
    const member = parseVaultStatus(memberRawResponse())!;
    expect(canRevokePersonalAssignedKey({ status: "active" }, member)).toBe(true);
    expect(canRevokePersonalAssignedKey({ status: "revoked" }, member)).toBe(false);
  });

  it("opens team revoke only for workspace admins on active assigned keys", () => {
    const admin = parseVaultStatus(adminRawResponse())!;
    const member = parseVaultStatus(memberRawResponse())!;
    expect(canRevokeTeamAssignedKey({ assignmentStatus: "active" }, admin)).toBe(true);
    expect(canRevokeTeamAssignedKey({ assignmentStatus: "revoked" }, admin)).toBe(false);
    expect(canRevokeTeamAssignedKey({ assignmentStatus: "active" }, member)).toBe(false);
  });
});

describe("evaluateSecurityAudit", () => {
  it("returns all 7 admin items and 5 personal items for workspace admin, and 0 admin items for member", () => {
    const admin = parseVaultStatus(adminRawResponse())!;
    const member = parseVaultStatus(memberRawResponse())!;

    const adminReport = evaluateSecurityAudit(admin, {
      roster: [{ id: MEMBER_ID, kind: "human", status: "active" }],
    });
    expect(adminReport.adminItems.map((i) => i.id)).toEqual([...ADMIN_AUDIT_ITEM_IDS]);
    expect(adminReport.personalItems.map((i) => i.id)).toEqual([...PERSONAL_AUDIT_ITEM_IDS]);

    const memberReport = evaluateSecurityAudit(member);
    expect(memberReport.adminItems).toEqual([]);
    expect(memberReport.personalItems.map((i) => i.id)).toEqual([...PERSONAL_AUDIT_ITEM_IDS]);
  });

  it("marks items without provenance as no_data and never uses issuedAtMs for recent_credential_use", () => {
    const admin = parseVaultStatus(adminRawResponse())!;
    const report = evaluateSecurityAudit(admin);

    const recentUse = report.personalItems.find((i) => i.id === "recent_credential_use")!;
    expect(recentUse.signal).toBe("no_data");
    expect(recentUse.checkedAtMs).toBeNull();

    const twoFa = report.adminItems.find((i) => i.id === "two_factor_auth")!;
    expect(twoFa.signal).toBe("no_data");
    expect(twoFa.source).toBeNull();

    const keyGen = report.adminItems.find((i) => i.id === "key_generations")!;
    expect(keyGen.signal).toBe("no_data");
  });

  it("distinguishes ok, warn, and danger signals with provenance", () => {
    const raw = adminRawResponse();
    const assignedItem = raw.sections.workspace.rows[1].value!.items![0] as Record<string, unknown>;
    // Make one active key stale (> 90 days)
    assignedItem.issuedAtMs = NOW - STALE_CREDENTIAL_WARN_MS - 1000;
    const warnSnap = parseVaultStatus(raw)!;
    const warnReport = evaluateSecurityAudit(warnSnap, {
      roster: [{ id: MEMBER_ID, kind: "human", status: "active" }],
      broadPermissions: { signal: "warn", source: "role_audit", checkedAtMs: NOW, count: 2 },
      revocationFailures: { signal: "danger", source: "revoke_ledger", checkedAtMs: NOW, count: 1 },
      twoFactorAuth: { signal: "ok", source: "auth_policy", checkedAtMs: NOW },
      myTools: { signal: "ok", source: "dev_tokens", checkedAtMs: NOW, count: 1 },
      myDevices: { signal: "warn", source: "device_keys", checkedAtMs: NOW, count: 1 },
    });

    expect(warnReport.adminItems.find((i) => i.id === "stale_credentials")?.signal).toBe("warn");
    expect(warnReport.adminItems.find((i) => i.id === "broad_permissions")?.signal).toBe("warn");
    expect(warnReport.adminItems.find((i) => i.id === "revocation_failures")?.signal).toBe("danger");
    expect(warnReport.adminItems.find((i) => i.id === "two_factor_auth")?.signal).toBe("ok");
    expect(warnReport.adminItems.find((i) => i.id === "billing_owner")?.signal).toBe("ok");
    expect(warnReport.personalItems.find((i) => i.id === "my_tools")?.signal).toBe("ok");
    expect(warnReport.personalItems.find((i) => i.id === "my_devices")?.signal).toBe("warn");

    // Danger threshold (> 180 days)
    assignedItem.issuedAtMs = NOW - STALE_CREDENTIAL_DANGER_MS - 1000;
    const dangerSnap = parseVaultStatus(raw)!;
    expect(evaluateSecurityAudit(dangerSnap).adminItems.find((i) => i.id === "stale_credentials")?.signal).toBe(
      "danger"
    );
  });

  it("excludes private agents from roster ownership checks (0 rows, 0 count)", () => {
    const humans = filterActiveHumanMemberIds([
      { id: MEMBER_ID, kind: "human", status: "active" },
      { id: "00000000-0000-7000-8000-000000000999", kind: "agent", status: "active" },
      { id: "00000000-0000-7000-8000-000000000998", kind: "human", status: "suspended" },
    ]);
    expect(humans.has(MEMBER_ID)).toBe(true);
    expect(humans.has("00000000-0000-7000-8000-000000000999")).toBe(false);
    expect(humans.has("00000000-0000-7000-8000-000000000998")).toBe(false);

    // If an active key's owner is only matched by an agent id (not active human), it is flagged as unowned.
    const raw = adminRawResponse();
    (raw.sections.workspace.rows[1].value!.items![0] as Record<string, unknown>).ownerMemberId =
      "00000000-0000-7000-8000-000000000999";
    const snap = parseVaultStatus(raw)!;
    const report = evaluateSecurityAudit(snap, {
      roster: [{ id: "00000000-0000-7000-8000-000000000999", kind: "agent", status: "active" }],
    });
    const unowned = report.adminItems.find((i) => i.id === "unowned_resources")!;
    expect(unowned.signal).toBe("danger");
    expect(unowned.count).toBe(1);
  });
});
