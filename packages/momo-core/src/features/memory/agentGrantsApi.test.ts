import { afterEach, describe, expect, it, vi } from "vitest";
import { answerAgentAsk } from "./agentGrantPage";
import { ApiError } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import {
  agentTeamMemoryGrantQueryKey,
  agentTeamMemoryGrantsQueryKey,
  getAgentTeamMemoryGrant,
  grantAgentTeamMemory,
  listAgentTeamMemoryGrants,
  putAgentTeamMemoryOwnerOptOut,
  revokeAgentTeamMemory,
} from "./agentGrantsApi";
import {
  AGENT_TEAM_MEMORY_GRANT_SCHEMA,
  AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA,
  TEAM_MEMORY_ADMIN_GRANT_REQUIRED_CODE,
  classifyAgentTeamMemoryGrantError,
  isAgentTeamMemoryGrantsAbsent,
} from "./agentGrantsModel";

const WS = "00000000-0000-7000-8000-000000000001";
const AGENT = "00000000-0000-7000-8000-000000000801";
const OWNER = "00000000-0000-7000-8000-000000000802";
const ADMIN = "00000000-0000-7000-8000-000000000803";

function installHost(): void {
  const session: SessionPort = {
    getAccessToken: () => "access-token",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function grantWire(overrides: Record<string, unknown> = {}) {
  return {
    agentId: AGENT,
    handle: "team-bot",
    displayName: "팀 에이전트",
    status: "active",
    classification: "team",
    classificationStatus: "classified",
    invocationScope: "workspace",
    callableBy: "teammates",
    executionPlace: "shared_runner",
    authLocation: "server_vault",
    modelLicenseOwner: "team",
    grantState: "not_granted",
    adminGranted: false,
    ownerOptedOut: false,
    canReadTeamMemory: false,
    ...overrides,
  };
}

describe("agent team-memory grants REST client (#7390)", () => {
  it("builds stable workspace and agent query keys", () => {
    expect(agentTeamMemoryGrantsQueryKey(WS)).toEqual(["memory", "agent-grants", WS]);
    expect(agentTeamMemoryGrantQueryKey(WS, AGENT)).toEqual(["memory", "agent-grant", WS, AGENT]);
  });

  it("lists eligible agents from GET /memory/agent-grants and tolerates an empty list", async () => {
    installHost();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          schema: AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA,
          agents: [
            grantWire({ grantState: "granted", adminGranted: true, canReadTeamMemory: true }),
            grantWire({
              agentId: OWNER,
              handle: "my-bot",
              displayName: "개인 에이전트",
              classification: "personal",
              owner: { id: OWNER, displayName: "사용자" },
              invocationScope: "owner_only",
              callableBy: "owner_only",
              executionPlace: "local_machine",
              authLocation: "local_device",
              modelLicenseOwner: "owner",
              grantState: "owner_opted_out",
              adminGranted: true,
              ownerOptedOut: true,
              canReadTeamMemory: false,
            }),
          ],
        })
      )
      .mockResolvedValueOnce(
        jsonResponse(200, { schema: AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA, agents: [] })
      );
    vi.stubGlobal("fetch", fetchMock);

    const { agents: rows } = await listAgentTeamMemoryGrants(WS);
    expect(rows).toHaveLength(2);
    expect(rows[0].grantState).toBe("granted");
    expect(rows[1].grantState).toBe("owner_opted_out");
    expect(rows[1].executionPlace).toBe("local_machine");
    expect(rows[1].owner).toEqual({ id: OWNER, displayName: "사용자" });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://oort.test/v1/workspaces/${WS}/memory/agent-grants`);
    expect((init.headers as Headers).get("Authorization")).toBe("Bearer access-token");

    const empty = await listAgentTeamMemoryGrants(WS);
    expect(empty).toEqual({ agents: [] });
  });

  it("reads one agent grant from GET /agents/{agentId}/team-memory-grant", async () => {
    installHost();
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
        grant: grantWire({
          grantState: "revoked",
          revokedByMemberId: ADMIN,
          revokedAtMs: 1_800_000_001_000,
        }),
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const grant = await getAgentTeamMemoryGrant(WS, AGENT);
    expect(grant.grantState).toBe("revoked");
    expect(grant.revokedByMemberId).toBe(ADMIN);
    expect(fetchMock).toHaveBeenCalledWith(
      `https://oort.test/v1/workspaces/${WS}/agents/${AGENT}/team-memory-grant`,
      expect.anything()
    );
  });

  it("grants and revokes via PUT and DELETE /agents/{agentId}/team-memory-grant", async () => {
    installHost();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
          grant: grantWire({
            grantState: "granted",
            adminGranted: true,
            grantedByMemberId: ADMIN,
            grantedAtMs: 1_800_000_000_000,
            canReadTeamMemory: true,
          }),
          changed: true,
        })
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
          grant: grantWire({
            grantState: "granted",
            adminGranted: true,
            grantedByMemberId: ADMIN,
            grantedAtMs: 1_800_000_000_000,
            canReadTeamMemory: true,
          }),
          changed: false,
        })
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
          grant: grantWire({
            grantState: "revoked",
            adminGranted: false,
            revokedByMemberId: ADMIN,
            revokedAtMs: 1_800_000_002_000,
            canReadTeamMemory: false,
          }),
          changed: true,
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const granted = await grantAgentTeamMemory(WS, AGENT);
    expect(granted.changed).toBe(true);
    expect(granted.grant.grantState).toBe("granted");
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `https://oort.test/v1/workspaces/${WS}/agents/${AGENT}/team-memory-grant`,
      expect.objectContaining({ method: "PUT" })
    );

    const idempotent = await grantAgentTeamMemory(WS, AGENT);
    expect(idempotent.changed).toBe(false);

    const revoked = await revokeAgentTeamMemory(WS, AGENT);
    expect(revoked.changed).toBe(true);
    expect(revoked.grant.grantState).toBe("revoked");
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      `https://oort.test/v1/workspaces/${WS}/agents/${AGENT}/team-memory-grant`,
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("sends exact { optedOut } body to PUT .../owner-opt-out for turn-off and resume", async () => {
    installHost();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
          grant: grantWire({
            grantState: "owner_opted_out",
            adminGranted: true,
            ownerOptedOut: true,
            ownerOptedOutAtMs: 1_800_000_003_000,
            canReadTeamMemory: false,
          }),
          changed: true,
        })
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
          grant: grantWire({
            grantState: "granted",
            adminGranted: true,
            ownerOptedOut: false,
            canReadTeamMemory: true,
          }),
          changed: true,
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const turnedOff = await putAgentTeamMemoryOwnerOptOut(WS, AGENT, true);
    expect(turnedOff.grant.grantState).toBe("owner_opted_out");
    expect(turnedOff.changed).toBe(true);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `https://oort.test/v1/workspaces/${WS}/agents/${AGENT}/team-memory-grant/owner-opt-out`,
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ optedOut: true }) })
    );

    const resumed = await putAgentTeamMemoryOwnerOptOut(WS, AGENT, false);
    expect(resumed.grant.grantState).toBe("granted");
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `https://oort.test/v1/workspaces/${WS}/agents/${AGENT}/team-memory-grant/owner-opt-out`,
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ optedOut: false }) })
    );
  });

  it("preserves error.code (409), retryAfterSeconds (429), and absent status (404/405/501)", async () => {
    installHost();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse(409, {
            error: {
              code: TEAM_MEMORY_ADMIN_GRANT_REQUIRED_CODE,
              message: "workspace admin team memory grant is required",
            },
          })
        )
        .mockResolvedValueOnce(
          jsonResponse(
            429,
            { error: { message: "rate limited" } },
            { "retry-after": "12" }
          )
        )
        .mockResolvedValueOnce(new Response("", { status: 404 }))
        .mockResolvedValueOnce(jsonResponse(403, { error: { message: "workspace admin required" } }))
    );

    const err409 = await putAgentTeamMemoryOwnerOptOut(WS, AGENT, false).catch((e) => e);
    expect(err409).toBeInstanceOf(ApiError);
    expect(err409.status).toBe(409);
    expect(err409.code).toBe(TEAM_MEMORY_ADMIN_GRANT_REQUIRED_CODE);
    expect(classifyAgentTeamMemoryGrantError(err409)).toBe("admin_grant_required");

    const err429 = await listAgentTeamMemoryGrants(WS).catch((e) => e);
    expect(err429).toBeInstanceOf(ApiError);
    expect(err429.status).toBe(429);
    expect(err429.retryAfterSeconds).toBe(12);
    expect(classifyAgentTeamMemoryGrantError(err429)).toBe("rate_limited");

    const err404 = await listAgentTeamMemoryGrants(WS).catch((e) => e);
    expect(isAgentTeamMemoryGrantsAbsent(err404)).toBe(true);

    const err403 = await listAgentTeamMemoryGrants(WS).catch((e) => e);
    expect(isAgentTeamMemoryGrantsAbsent(err403)).toBe(false);
    expect(classifyAgentTeamMemoryGrantError(err403)).toBe("unavailable_or_forbidden");
  });

  it("rejects malformed payloads with WireShapeError and encodes path segments", async () => {
    installHost();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { schema: "bad", agents: [] }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
          grant: grantWire(),
          changed: true,
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(listAgentTeamMemoryGrants(WS)).rejects.toBeInstanceOf(WireShapeError);
    await grantAgentTeamMemory("ws/a", "ag/b");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://oort.test/v1/workspaces/ws%2Fa/agents/ag%2Fb/team-memory-grant",
      expect.anything()
    );
  });
});

it("질문은 0으로 답하고 되돌리기는 받은 번호를 쓴다. 나중에는 본문을 보내지 않는다", async () => {
  installHost();
  const agentDefault = {defaultOn: true, seq: 14, operatorEnabled: true, keptOffCount: 1, eligibleCount: 3};
  const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(200, {agentDefault}))
    .mockResolvedValueOnce(jsonResponse(200, {agentDefault: {...agentDefault, defaultOn: false}}))
    .mockResolvedValueOnce(jsonResponse(200, {changed: false}));
  vi.stubGlobal("fetch", fetchMock);
  const result = await answerAgentAsk(WS, {kind: "enable"});
  if (!result) throw new Error("Missing default");
  await answerAgentAsk(WS, {kind: "undo", seq: result.seq});
  await answerAgentAsk(WS, {kind: "later"});
  const path = "https://oort.test/v1/workspaces/" + WS + "/memory/agent-default";
  expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method, init.body && JSON.parse(init.body)])).toEqual([
    [path, "PUT", {choice: "all_on", expectedSeq: 0, setPlace: "one_time_ask"}],
    [path, "PUT", {choice: "one_by_one", expectedSeq: 14, setPlace: "one_time_ask"}],
    [path + "/ask/later", "POST", undefined],
  ]);
});
