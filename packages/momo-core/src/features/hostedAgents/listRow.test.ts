import { describe, expect, it } from "vitest";
import { hostedConnectionListRow, hostedOAuthAvailable } from "./listRow";
import { hostedConnectionMethod, parseHostedConnections } from "./model";

// OpenAPI HostedAgentConnection / HostedAgentConnectionListResponse
const pending = {
  id: "00000000-0000-4000-8000-000000000001",
  agentMemberId: "00000000-0000-4000-8000-000000000002",
  authMode: "oauth",
  status: "pairing_pending",
  audience: "/v1/mcp/agent-port",
  approvedChannelIds: [],
  approvedScopes: [],
  createdAtMs: 100_000,
  updatedAtMs: 110_000,
};

function row(fields: Record<string, unknown>, nowMs: number) {
  const [connection] = parseHostedConnections({ connections: [{ ...pending, ...fields }] });
  if (!connection) throw new Error("Missing connection");
  return hostedConnectionListRow(connection, nowMs);
}

describe("X-6 / X-7", () => {
  it("guides expired credentials to reissue without asking for a new connection", () => {
    expect(row({ authMode: "static_bearer", status: "expired" }, 120_000)).toMatchObject({
      metaKey: null,
      metaDetail: "연결 값이 만료됐어요. 새 값을 발급해 AI 회사 설정을 다시 채우세요.",
    });
    expect(row({ authMode: "future", status: "expired" }, 120_000)).toMatchObject({
      metaKey: null, metaDetail: null,
    });
  });

  it.each([
    ["static_bearer", "credential", "hostedAgents.listChip.methodCredential"],
    ["oauth", "address", "hostedAgents.listChip.methodAddress"],
    ["future", "unknown", "hostedAgents.listChip.methodUnknown"],
  ])("maps %s without dropping the row", (authMode, method, methodKey) => {
    expect(hostedConnectionMethod(authMode)).toBe(method);
    expect(row({ authMode }, 120_000)).toMatchObject({ method, methodKey, methodTone: "neutral" });
  });

  it.each([
    ["active", "hostedAgents.listChip.statusActive", "ok"],
    ["detected", "hostedAgents.listChip.statusDetected", "warn"],
    ["expired", "hostedAgents.listChip.statusExpired", "danger"],
    ["cleanup_pending", "hostedAgents.listChip.statusCleanupPending", "neutral"],
    ["disconnected", "hostedAgents.listChip.statusDisconnected", "neutral"],
  ])("preserves %s after the consent window", (status, statusKey, statusTone) => {
    expect(row({ status }, 1_100_000)).toMatchObject({
      status, statusKey, statusTone, deadline: null,
      metaKey: status === "expired" ? "hostedAgents.listChip.expiredMeta" : null,
    });
  });

  it.each(["static_bearer", "future"])("does not time out %s as OAuth", (authMode) => {
    expect(row({ authMode }, 1_100_000)).toMatchObject({
      status: "pairing_pending", deadline: null, metaKey: null,
    });
  });

  it.each([
    [{ authorizationExpiresAtMs: 200_000 }, 200_000, false],
    [{}, 1_000_000, true],
  ] as const)("uses the consent boundary for %o", (fields, expiresAtMs, estimated) => {
    const deadline = { expiresAtMs, estimated };
    expect(row(fields, expiresAtMs - 1)).toMatchObject({
      status: "pairing_pending", statusKey: "hostedAgents.listChip.statusPending",
      statusTone: "neutral", metaKey: "hostedAgents.listChip.pendingMeta", deadline,
    });
    for (const nowMs of [expiresAtMs, expiresAtMs + 1]) {
      expect(row(fields, nowMs)).toMatchObject({
        status: "expired", statusKey: "hostedAgents.listChip.statusExpired",
        statusTone: "danger", metaKey: "hostedAgents.listChip.expiredMeta", deadline,
      });
    }
  });

  it("requires the literal true on the list response", () => {
    expect(hostedOAuthAvailable({ connections: [], oauthAvailable: true })).toBe(true);
    expect(hostedOAuthAvailable({ connections: [] })).toBe(false);
    for (const oauthAvailable of [false, "true", 1, null]) {
      expect(hostedOAuthAvailable({ connections: [], oauthAvailable })).toBe(false);
    }
  });
});
