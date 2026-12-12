import { describe, expect, it } from "vitest";
import { hostedConnectionListRow, hostedOAuthAvailable } from "./listRow";
import { parseHostedConnections } from "./model";

// HostedAgentConnectionListResponse, engine f164c6861. Both rows are pending
// so the method chip must come from authMode, not the connection status.
const response = {
  oauthAvailable: true,
  connections: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      agentMemberId: "00000000-0000-4000-8000-000000000002",
      status: "pairing_pending",
      authMode: "static_bearer",
      audience: "/v1/mcp/agent-port",
      approvedChannelIds: [],
      approvedScopes: [],
      createdAtMs: 1_800_000_010_000,
      updatedAtMs: 1_800_000_010_000,
    },
    {
      id: "00000000-0000-4000-8000-000000000003",
      agentMemberId: "00000000-0000-4000-8000-000000000004",
      status: "pairing_pending",
      authMode: "oauth",
      audience: "/v1/mcp/agent-port",
      approvedChannelIds: [],
      approvedScopes: [],
      createdAtMs: 1_800_000_000_000,
      updatedAtMs: 1_800_000_000_000,
      authorizationExpiresAtMs: 1_800_000_720_123,
    },
  ],
};

function listRows() {
  const nowMs = 1_800_000_720_122;
  return parseHostedConnections(response).map((connection) =>
    hostedConnectionListRow(connection, nowMs),
  );
}

describe("HostedAgentConnectionListResponse (X-6 / X-7)", () => {
  it("maps each row's authMode to its method chip", () => {
    expect(listRows()).toMatchObject([
      { method: "credential", methodKey: "hostedAgents.listChip.methodCredential", deadline: null },
      { method: "address", methodKey: "hostedAgents.listChip.methodAddress" },
    ]);
  });

  it("keeps the pending OAuth deadline in milliseconds without estimating it", () => {
    const [, pending] = listRows();
    expect(pending).toMatchObject({
      status: "pairing_pending",
      deadline: { expiresAtMs: 1_800_000_720_123, estimated: false },
    });
  });

  it("opens OAuth only for a top-level boolean true", () => {
    expect(hostedOAuthAvailable(response)).toBe(true);
    const { connections } = response;
    expect(hostedOAuthAvailable({ connections })).toBe(false);
    expect(hostedOAuthAvailable({
      connections: connections.map((row) => ({ ...row, oauthAvailable: true })),
    })).toBe(false);
    for (const oauthAvailable of [false, "true", 1, null]) {
      expect(hostedOAuthAvailable({ connections, oauthAvailable })).toBe(false);
    }
  });
});
