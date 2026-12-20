import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountOriginRefused } from "../../lib/accountSet";
import { ApiError } from "../../lib/api";
import { AuthRedirectRefused, NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import {
  buildCreateDevCredentialBody,
  buildUpdateDevAccessPolicyBody,
  createDevCredential,
  DEV_ALL_KNOWN_SCOPES,
  devAccessError,
  DevAccessPolicyUpdateError,
  getDevAccessPolicy,
  listDevCredentials,
  parseCreatedDevCredential,
  parseDevAccessPolicy,
  parseDevCredential,
  parseDevCredentialList,
  parseRevokeDevCredential,
  parseUpdateDevAccessPolicy,
  revokeDevCredential,
  updateDevAccessPolicy,
  type CreateDevCredentialInput,
  type DevAccessPolicyUpdateErrorReason,
  type DevAccessPolicyValue,
  type UpdateDevAccessPolicyInput,
} from "./devAccess";

// #4663: developer access wire (ADR-0216 D2, D3, D6, D7). The JSON below is the shape
// docs/api/openapi.yaml gives (DevAccessPolicyResponse, DevCredential,
// CreateDevCredentialResponse, RevokeDevCredentialResponse), with made-up people and
// made-up ids. The only fake is `fetch`: no server behaviour is imitated.

const WS = "019f9b10-0000-7000-8000-00000000a001";
const DOHYUN = "019f9b10-0000-7000-8000-00000000b001";
const SEOYEON = "019f9b10-0000-7000-8000-00000000b002";
const CARD_ID = "019f9b10-0000-7000-8000-00000000c001";
const SESSION_ID = "019f9b10-0000-7000-8000-00000000c002";
const CHANNEL_A = "019f9b10-0000-7000-8000-00000000d001";
const CHANNEL_B = "019f9b10-0000-7000-8000-00000000d002";

/** Same envelope and length as the real thing (43 characters), obviously not a secret. */
const FAKE_TOKEN = `momo_dev_v1.${WS}.${"EXAMPLE".repeat(6)}0`;

const READ_SCOPES = ["dev:identity", "dev:channels:read", "dev:messages:read", "dev:inbox:read"];

const POLICY = { policy: "admins", canCreate: true, canManageAll: true };

const CARD = {
  id: CARD_ID,
  memberId: DOHYUN,
  kind: "card",
  name: "이도현 노트북 Claude Code",
  tool: "claude_code",
  scopes: READ_SCOPES,
  channelRestricted: false,
  createdAtMs: 1_800_000_000_000,
  lastUsedAtMs: 1_800_000_600_000,
  expiresAtMs: 1_802_592_000_000,
};

const SESSION = {
  id: SESSION_ID,
  memberId: SEOYEON,
  kind: "session",
  name: "oort CLI · macOS",
  scopes: READ_SCOPES,
  channelRestricted: true,
  deviceName: "oort CLI · macOS",
  createdAtMs: 1_800_000_100_000,
  expiresAtMs: 1_800_100_000_000,
  lineageExpiresAtMs: 1_807_776_000_000,
};

const CREATED = {
  id: CARD_ID,
  kind: "card",
  name: "달무리 스튜디오 Codex",
  tool: "codex",
  scopes: [
    "dev:identity",
    "dev:channels:read",
    "dev:messages:read",
    "dev:messages:write",
    "dev:inbox:read",
  ],
  channelIds: [CHANNEL_A, CHANNEL_B],
  createdAtMs: 1_800_000_000_000,
  expiresAtMs: 1_802_592_000_000,
  token: FAKE_TOKEN,
};

const REVOKED = { id: CARD_ID, kind: "card", revokedNow: true };

function installHost(overrides: Partial<SessionPort> = {}): void {
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session: {
      getAccessToken: () => "access-token",
      getRefreshToken: () => null,
      getPersistedSession: () => null,
      applyLogin: () => {},
      applyRotation: () => {},
      markAuthExpired: () => {},
      clearSession: () => {},
      ...overrides,
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

interface Seen {
  url: string;
  method: string;
  body: unknown;
  cache: RequestCache | undefined;
}

/** Answers every request with `answer` and records what the server would have received. */
function stubFetch(answer: () => Response): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({
        url: String(url),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        cache: init?.cache,
      });
      return answer();
    })
  );
  return seen;
}

function omit<T extends Record<string, unknown>>(source: T, key: string): Record<string, unknown> {
  const { [key]: _dropped, ...rest } = source;
  return rest;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error
  );
}

describe("developer access policy wire", () => {
  it("reads the switch and what it lets the caller do", () => {
    expect(parseDevAccessPolicy(POLICY)).toEqual(POLICY);
    expect(parseDevAccessPolicy({ policy: "off", canCreate: false, canManageAll: false })).toEqual({
      policy: "off",
      canCreate: false,
      canManageAll: false,
    });
  });

  it.each([
    ["no policy", omit(POLICY, "policy")],
    ["an unknown policy", { ...POLICY, policy: "owners" }],
    ["no canCreate", omit(POLICY, "canCreate")],
    ["no canManageAll", omit(POLICY, "canManageAll")],
    ["canCreate as a string", { ...POLICY, canCreate: "true" }],
    ["not an object", "admins"],
    ["null", null],
  ])("refuses an answer with %s", (_name, body) => {
    expect(() => parseDevAccessPolicy(body)).toThrow(WireShapeError);
  });
});

describe("developer token wire", () => {
  it("reads a card and a login session, leaving out what the row did not carry", () => {
    const card = parseDevCredential(CARD);
    expect(card).toEqual(CARD);
    expect("deviceName" in card).toBe(false);
    expect("lineageExpiresAtMs" in card).toBe(false);

    const session = parseDevCredential(SESSION);
    expect(session).toEqual(SESSION);
    // A login session has no tool the maker chose. It stays absent, never "other".
    expect(session.tool).toBeUndefined();
    expect("tool" in session).toBe(false);
  });

  it("reads a token that was never used as one without lastUsedAtMs", () => {
    const row = parseDevCredential(omit(CARD, "lastUsedAtMs"));
    expect(row.lastUsedAtMs).toBeUndefined();
    expect("lastUsedAtMs" in row).toBe(false);
    expect(parseDevCredential({ ...CARD, lastUsedAtMs: null }).lastUsedAtMs).toBeUndefined();
  });

  it("reads a tool it does not know as other, and keeps the rest of the list", () => {
    const rows = parseDevCredentialList({
      credentials: [{ ...CARD, tool: "some_future_tool" }, SESSION, CARD],
    });
    expect(rows.map((row) => row.tool)).toEqual(["other", undefined, "claude_code"]);
  });

  it("keeps a scope name it does not know instead of dropping a power it cannot describe", () => {
    const row = parseDevCredential({ ...CARD, scopes: [...READ_SCOPES, "dev:future:write"] });
    expect(row.scopes).toContain("dev:future:write");
    expect(row.scopes).toHaveLength(5);
  });

  it("refuses a kind it does not know", () => {
    expect(() => parseDevCredential({ ...CARD, kind: "passkey" })).toThrow(WireShapeError);
  });

  it.each(["id", "memberId", "kind", "name", "scopes", "channelRestricted", "createdAtMs", "expiresAtMs"])(
    "refuses a row without %s",
    (field) => {
      expect(() => parseDevCredential(omit(CARD, field))).toThrow(WireShapeError);
    }
  );

  it.each([
    ["scopes that is not a list", { scopes: "dev:identity" }],
    ["a scope that is not text", { scopes: [...READ_SCOPES, 7] }],
    ["channelRestricted as text", { channelRestricted: "false" }],
    ["createdAtMs as text", { createdAtMs: "1800000000000" }],
    ["a lastUsedAtMs that is text, which must not read as never used", { lastUsedAtMs: "soon" }],
    ["a deviceName that is a number", { deviceName: 5 }],
    ["an empty id", { id: "" }],
  ])("refuses a row with %s", (_name, patch) => {
    expect(() => parseDevCredential({ ...CARD, ...patch })).toThrow(WireShapeError);
  });

  it("refuses a list that is missing credentials, and a list with one broken row", () => {
    expect(() => parseDevCredentialList({})).toThrow(WireShapeError);
    expect(() => parseDevCredentialList({ credentials: "none" })).toThrow(WireShapeError);
    expect(() => parseDevCredentialList({ credentials: [CARD, omit(SESSION, "memberId")] })).toThrow(
      WireShapeError
    );
    expect(parseDevCredentialList({ credentials: [] })).toEqual([]);
  });
});

describe("created token wire", () => {
  it("returns the secret exactly as the server sent it", () => {
    const created = parseCreatedDevCredential(CREATED);
    expect(created.token).toBe(FAKE_TOKEN);
    expect(created).toEqual(CREATED);
  });

  it("does not judge the secret's shape, so a future envelope is not lost", () => {
    expect(parseCreatedDevCredential({ ...CREATED, token: "momo_dev_v2.next-format" }).token).toBe(
      "momo_dev_v2.next-format"
    );
  });

  it("omits channelIds when the token has no restriction", () => {
    expect("channelIds" in parseCreatedDevCredential(omit(CREATED, "channelIds"))).toBe(false);
    expect("channelIds" in parseCreatedDevCredential({ ...CREATED, channelIds: [] })).toBe(false);
  });

  it("reads an unknown tool as other", () => {
    expect(parseCreatedDevCredential({ ...CREATED, tool: "someday" }).tool).toBe("other");
  });

  it.each(["id", "kind", "name", "tool", "scopes", "createdAtMs", "expiresAtMs", "token"])(
    "refuses a created token without %s",
    (field) => {
      expect(() => parseCreatedDevCredential(omit(CREATED, field))).toThrow(WireShapeError);
    }
  );

  it.each([
    ["an empty token", { token: "" }],
    ["a token that is not text", { token: 1234 }],
    ["a session kind, which a create never returns", { kind: "session" }],
    ["channelIds that is not a list", { channelIds: CHANNEL_A }],
  ])("refuses a created token with %s", (_name, patch) => {
    expect(() => parseCreatedDevCredential({ ...CREATED, ...patch })).toThrow(WireShapeError);
  });
});

describe("revoke wire", () => {
  it("reads both answers, a fresh revoke and a repeat", () => {
    expect(parseRevokeDevCredential(REVOKED)).toEqual(REVOKED);
    expect(parseRevokeDevCredential({ ...REVOKED, kind: "session", revokedNow: false })).toEqual({
      id: CARD_ID,
      kind: "session",
      revokedNow: false,
    });
  });

  it.each(["id", "kind", "revokedNow"])("refuses an answer without %s", (field) => {
    expect(() => parseRevokeDevCredential(omit(REVOKED, field))).toThrow(WireShapeError);
  });

  it("refuses an unknown kind and a revokedNow that is not a boolean", () => {
    expect(() => parseRevokeDevCredential({ ...REVOKED, kind: "other" })).toThrow(WireShapeError);
    expect(() => parseRevokeDevCredential({ ...REVOKED, revokedNow: "yes" })).toThrow(WireShapeError);
  });
});

const BASE_INPUT: CreateDevCredentialInput = {
  name: "이도현 노트북 Claude Code",
  tool: "claude_code",
  preset: "read",
  currentPassword: "fake password for tests",
};

describe("create body: a default is a missing key", () => {
  it("sends only the three required keys for the defaults", () => {
    const body = buildCreateDevCredentialBody(BASE_INPUT);
    expect(Object.keys(body).sort()).toEqual(["currentPassword", "name", "tool"]);
    expect(body).toEqual({
      name: "이도현 노트북 Claude Code",
      tool: "claude_code",
      currentPassword: "fake password for tests",
    });
  });

  it("leaves scopes out for the read-only preset, and spells all five out for read and send", () => {
    expect("scopes" in buildCreateDevCredentialBody(BASE_INPUT)).toBe(false);
    const body = buildCreateDevCredentialBody({ ...BASE_INPUT, preset: "read_write" });
    expect(body.scopes).toEqual([
      "dev:identity",
      "dev:channels:read",
      "dev:messages:read",
      "dev:inbox:read",
      "dev:messages:write",
    ]);
    expect(Object.keys(body).sort()).toEqual(["currentPassword", "name", "scopes", "tool"]);
  });

  it("leaves expiresInDays out for the default 30 days and sends any other whole number", () => {
    expect("expiresInDays" in buildCreateDevCredentialBody({ ...BASE_INPUT, expiresInDays: 30 })).toBe(false);
    expect("expiresInDays" in buildCreateDevCredentialBody({ ...BASE_INPUT })).toBe(false);
    expect(buildCreateDevCredentialBody({ ...BASE_INPUT, expiresInDays: 7 }).expiresInDays).toBe(7);
    expect(buildCreateDevCredentialBody({ ...BASE_INPUT, expiresInDays: 90 }).expiresInDays).toBe(90);
  });

  it("leaves channelIds out when no channel is chosen, and sends the chosen ones once each", () => {
    expect("channelIds" in buildCreateDevCredentialBody({ ...BASE_INPUT, channelIds: [] })).toBe(false);
    expect("channelIds" in buildCreateDevCredentialBody(BASE_INPUT)).toBe(false);
    const body = buildCreateDevCredentialBody({
      ...BASE_INPUT,
      channelIds: [CHANNEL_A, CHANNEL_B, CHANNEL_A.toUpperCase()],
    });
    expect(body.channelIds).toEqual([CHANNEL_A, CHANNEL_B]);
  });

  it("trims the name and sends the password exactly as typed", () => {
    const body = buildCreateDevCredentialBody({
      ...BASE_INPUT,
      name: "  달무리 서버 점검  ",
      currentPassword: "  spaces count  ",
    });
    expect(body.name).toBe("달무리 서버 점검");
    expect(body.currentPassword).toBe("  spaces count  ");
  });

  it("never sends null, an empty list or zero for anything, whatever the combination", () => {
    const inputs: CreateDevCredentialInput[] = [
      BASE_INPUT,
      { ...BASE_INPUT, preset: "read_write" },
      { ...BASE_INPUT, channelIds: [] },
      { ...BASE_INPUT, expiresInDays: 30 },
      { ...BASE_INPUT, channelIds: [CHANNEL_A], expiresInDays: 45, preset: "read_write" },
    ];
    for (const input of inputs) {
      for (const [key, value] of Object.entries(buildCreateDevCredentialBody(input))) {
        expect(value, key).not.toBeNull();
        expect(value, key).not.toBeUndefined();
        expect(value, key).not.toEqual([]);
        expect(value, key).not.toBe(0);
      }
    }
  });
});

describe("developer access client", () => {
  it("reads the policy", async () => {
    installHost();
    const seen = stubFetch(() => jsonResponse(POLICY));
    await expect(getDevAccessPolicy(WS)).resolves.toEqual(POLICY);
    expect(seen[0]?.url).toBe(`https://oort.test/v1/workspaces/${WS}/dev-access`);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.cache).toBe("no-store");
  });

  it("lists the caller's own tokens without a query, and everyone's with scope=all", async () => {
    installHost();
    const seen = stubFetch(() => jsonResponse({ credentials: [CARD, SESSION] }));
    const own = await listDevCredentials(WS);
    expect(own.map((row) => row.id)).toEqual([CARD_ID, SESSION_ID]);
    expect(seen[0]?.url.endsWith(`/v1/workspaces/${WS}/dev-access/credentials`)).toBe(true);
    expect(seen[0]?.url).not.toContain("?");
    expect(seen[0]?.cache).toBe("no-store");

    await listDevCredentials(WS, { all: false });
    expect(seen[1]?.url).not.toContain("?");

    await listDevCredentials(WS, { all: true });
    expect(seen[2]?.url.endsWith(`/v1/workspaces/${WS}/dev-access/credentials?scope=all`)).toBe(true);
    expect(seen[2]?.cache).toBe("no-store");
  });

  it("makes a token with a body that leaves the defaults out, and returns the secret", async () => {
    installHost();
    const seen = stubFetch(() => jsonResponse(CREATED, 201, { "cache-control": "no-store" }));
    const created = await createDevCredential(WS, { ...BASE_INPUT, tool: "codex" });
    expect(created.token).toBe(FAKE_TOKEN);
    expect(created.id).toBe(CARD_ID);
    expect(seen[0]?.url).toBe(`https://oort.test/v1/workspaces/${WS}/dev-access/credentials`);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.cache).toBe("no-store");
    expect(Object.keys(seen[0]?.body as object).sort()).toEqual(["currentPassword", "name", "tool"]);
  });

  it("revokes one id, and reads a repeat as success", async () => {
    installHost();
    const seen = stubFetch(() => jsonResponse({ ...REVOKED, revokedNow: false }));
    await expect(revokeDevCredential(WS, CARD_ID)).resolves.toEqual({
      id: CARD_ID,
      kind: "card",
      revokedNow: false,
    });
    expect(seen[0]?.url).toBe(`https://oort.test/v1/workspaces/${WS}/dev-access/credentials/${CARD_ID}`);
    expect(seen[0]?.method).toBe("DELETE");
  });

  it("encodes the ids it puts in a path", async () => {
    installHost();
    const seen = stubFetch(() => jsonResponse(REVOKED));
    await revokeDevCredential("ws/odd id", "card/../id");
    expect(seen[0]?.url).toBe(
      "https://oort.test/v1/workspaces/ws%2Fodd%20id/dev-access/credentials/card%2F..%2Fid"
    );
  });

  it("turns an answer that is not the documented shape into a WireShapeError", async () => {
    installHost();
    stubFetch(() => jsonResponse({ credentials: [omit(CARD, "memberId")] }));
    expect(await caught(listDevCredentials(WS))).toBeInstanceOf(WireShapeError);

    stubFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    expect(await caught(getDevAccessPolicy(WS))).toBeInstanceOf(WireShapeError);

    stubFetch(() => new Response(null, { status: 200 }));
    expect(await caught(revokeDevCredential(WS, CARD_ID))).toBeInstanceOf(WireShapeError);
  });
});

describe("developer access failures", () => {
  const cases: Array<[string, ApiError, ReturnType<typeof devAccessError>]> = [
    ["400 with no code", new ApiError(400, "invalid name"), { kind: "invalid" }],
    ["401", new ApiError(401, "expired"), { kind: "unauthorized" }],
    [
      "403 current_password_incorrect",
      new ApiError(403, "wrong", "current_password_incorrect"),
      { kind: "password_incorrect" },
    ],
    [
      "403 current_password_unavailable",
      new ApiError(403, "none", "current_password_unavailable"),
      { kind: "password_unavailable" },
    ],
    ["403 dev_access_denied", new ApiError(403, "no", "dev_access_denied"), { kind: "access_denied" }],
    ["403 dev_route_not_allowed", new ApiError(403, "no", "dev_route_not_allowed"), { kind: "forbidden" }],
    ["403 with no code", new ApiError(403, "forbidden"), { kind: "forbidden" }],
    ["403 with a code it does not know", new ApiError(403, "no", "something_new"), { kind: "forbidden" }],
    ["404", new ApiError(404, "not found"), { kind: "not_found" }],
    ["409 dev_credential_limit", new ApiError(409, "full", "dev_credential_limit"), { kind: "limit" }],
    ["409 with no code", new ApiError(409, "conflict"), { kind: "unknown" }],
    ["409 with another code", new ApiError(409, "conflict", "other_conflict"), { kind: "unknown" }],
    ["429 with 30 seconds", new ApiError(429, "slow", undefined, 30), { kind: "rate_limited", retryAfterSeconds: 30 }],
    ["429 with no wait given", new ApiError(429, "slow"), { kind: "rate_limited" }],
    ["503 with 5 seconds", new ApiError(503, "busy", undefined, 5), { kind: "busy", retryAfterSeconds: 5 }],
    ["503 with no wait given", new ApiError(503, "busy"), { kind: "busy" }],
    ["500", new ApiError(500, "boom"), { kind: "unknown" }],
    ["502 that carries a wait", new ApiError(502, "gateway", undefined, 9), { kind: "unknown" }],
  ];

  it.each(cases)("classifies %s", (_name, error, expected) => {
    const result = devAccessError(error);
    expect(result).toEqual(expected);
    // A wait is part of the answer only when the server gave one.
    expect("retryAfterSeconds" in result).toBe("retryAfterSeconds" in expected);
  });

  it("decides on status and code, never on the message text", () => {
    expect(devAccessError(new ApiError(403, "current_password_incorrect")).kind).toBe("forbidden");
    expect(devAccessError(new ApiError(403, "아무 말", "current_password_incorrect")).kind).toBe(
      "password_incorrect"
    );
    expect(devAccessError(new ApiError(409, "dev_credential_limit")).kind).toBe("unknown");
  });

  it("classifies an absent connection as network, and anything else as unknown", () => {
    expect(devAccessError(new NetworkError("timeout", 15_000))).toEqual({ kind: "network" });
    expect(devAccessError(new NetworkError("unreachable", 15_000))).toEqual({ kind: "network" });
    expect(devAccessError(new WireShapeError())).toEqual({ kind: "unknown" });
    expect(devAccessError(new Error("boom"))).toEqual({ kind: "unknown" });
    expect(devAccessError(undefined)).toEqual({ kind: "unknown" });
    expect(devAccessError("403")).toEqual({ kind: "unknown" });
  });

  it("carries the Retry-After seconds from a 429 all the way to the classification", async () => {
    installHost();
    stubFetch(() =>
      jsonResponse({ error: { message: "too many" } }, 429, { "Retry-After": "7" })
    );
    const error = await caught(createDevCredential(WS, BASE_INPUT));
    expect(error).toBeInstanceOf(ApiError);
    expect(devAccessError(error)).toEqual({ kind: "rate_limited", retryAfterSeconds: 7 });
  });

  it("carries the Retry-After seconds of a 503 the same way", async () => {
    installHost();
    stubFetch(() => jsonResponse({ error: { message: "busy" } }, 503, { "Retry-After": "3" }));
    const error = await caught(createDevCredential(WS, BASE_INPUT));
    expect(devAccessError(error)).toEqual({ kind: "busy", retryAfterSeconds: 3 });
  });

  it("gives no seconds when the 429 has no usable Retry-After", async () => {
    installHost();
    const unusable: Array<Record<string, string>> = [
      {},
      { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" },
      { "Retry-After": "soon" },
    ];
    for (const headers of unusable) {
      stubFetch(() => jsonResponse({ error: { message: "too many" } }, 429, headers));
      const result = devAccessError(await caught(listDevCredentials(WS)));
      expect(result.kind).toBe("rate_limited");
      expect("retryAfterSeconds" in result).toBe(false);
    }
  });

  it("reads the code of a refused create from the answer body", async () => {
    installHost();
    stubFetch(() =>
      jsonResponse({ error: { message: "x", code: "current_password_incorrect" } }, 403)
    );
    expect(devAccessError(await caught(createDevCredential(WS, BASE_INPUT))).kind).toBe(
      "password_incorrect"
    );

    stubFetch(() => jsonResponse({ error: { message: "x", code: "dev_credential_limit" } }, 409));
    expect(devAccessError(await caught(createDevCredential(WS, BASE_INPUT))).kind).toBe("limit");
  });

  it("classifies a 404 on revoke and a refused list", async () => {
    installHost();
    stubFetch(() => jsonResponse({ error: { message: "no" } }, 404));
    expect(devAccessError(await caught(revokeDevCredential(WS, CARD_ID))).kind).toBe("not_found");

    stubFetch(() => jsonResponse({ error: { message: "no", code: "dev_route_not_allowed" } }, 403));
    expect(devAccessError(await caught(listDevCredentials(WS, { all: true }))).kind).toBe("forbidden");
  });
});

describe("mcp-E3 / mcp-E4 / mcp-E8 wire contract (#7456)", () => {
  it("preserves allowedScopes and guestsAllowed when present, and omits them on legacy answers", () => {
    const modern = parseDevAccessPolicy({
      policy: "members",
      allowedScopes: ["dev:identity", "dev:channels:read", "dev:messages:read", "dev:inbox:read"],
      guestsAllowed: false,
      canCreate: false,
      canManageAll: false,
    });
    expect(modern.allowedScopes).toEqual([
      "dev:identity",
      "dev:channels:read",
      "dev:messages:read",
      "dev:inbox:read",
    ]);
    expect(modern.guestsAllowed).toBe(false);

    const emptyCap = parseDevAccessPolicy({
      policy: "members",
      allowedScopes: [],
      guestsAllowed: true,
      canCreate: true,
      canManageAll: false,
    });
    expect(emptyCap.allowedScopes).toEqual([]);
    expect(emptyCap.guestsAllowed).toBe(true);

    const legacy = parseDevAccessPolicy(POLICY);
    expect("allowedScopes" in legacy).toBe(false);
    expect("guestsAllowed" in legacy).toBe(false);
  });

  it.each([
    ["allowedScopes not an array", { ...POLICY, allowedScopes: "dev:identity" }],
    ["allowedScopes with a number", { ...POLICY, allowedScopes: ["dev:identity", 1] }],
    ["guestsAllowed not a boolean", { ...POLICY, guestsAllowed: "false" }],
  ])("refuses a policy answer with %s", (_name, body) => {
    expect(() => parseDevAccessPolicy(body)).toThrow(WireShapeError);
  });

  it("reads cappedScopes on credential rows and preserves grok_build and antigravity tools", () => {
    const row = parseDevCredential({
      ...CARD,
      tool: "grok_build",
      cappedScopes: ["dev:messages:write", "dev:search"],
    });
    expect(row.tool).toBe("grok_build");
    expect(row.cappedScopes).toEqual(["dev:messages:write", "dev:search"]);

    const antigravity = parseDevCredential({
      ...CARD,
      tool: "antigravity",
      cappedScopes: [],
    });
    expect(antigravity.tool).toBe("antigravity");
    expect(antigravity.cappedScopes).toEqual([]);

    const legacy = parseDevCredential(CARD);
    expect("cappedScopes" in legacy).toBe(false);
    expect("cappedScopes" in parseDevCredential({ ...CARD, cappedScopes: null })).toBe(false);
  });

  it.each([
    ["cappedScopes not an array", { cappedScopes: "dev:search" }],
    ["cappedScopes with non-string", { cappedScopes: ["dev:search", 9] }],
  ])("refuses a credential row with %s", (_name, patch) => {
    expect(() => parseDevCredential({ ...CARD, ...patch })).toThrow(WireShapeError);
  });
});

describe("updateDevAccessPolicy (PATCH /dev-access, #7876)", () => {
  const UPDATED = {
    policy: "members" as const,
    allowedScopes: [...DEV_ALL_KNOWN_SCOPES],
    guestsAllowed: true,
    revokedTokens: 0,
  };

  it("sends only changed fields, preserves false, and distinguishes identity-only from explicit full list", () => {
    expect(buildUpdateDevAccessPolicyBody({ guestsAllowed: false })).toStrictEqual({ guestsAllowed: false });
    expect(buildUpdateDevAccessPolicyBody({ policy: "admins", guestsAllowed: undefined })).toStrictEqual({ policy: "admins" });

    const identityOnly = buildUpdateDevAccessPolicyBody({ allowedScopes: ["dev:identity"] });
    const explicitAll = buildUpdateDevAccessPolicyBody({ allowedScopes: [...DEV_ALL_KNOWN_SCOPES, "dev:identity"] });
    expect(identityOnly).toStrictEqual({ allowedScopes: ["dev:identity"] });
    expect(explicitAll).toStrictEqual({ allowedScopes: [...DEV_ALL_KNOWN_SCOPES] });
    expect(explicitAll.allowedScopes).not.toEqual(identityOnly.allowedScopes);
    expect(buildUpdateDevAccessPolicyBody({ policy: "off", allowedScopes: ["dev:identity"], guestsAllowed: false }))
      .toStrictEqual({ policy: "off", allowedScopes: ["dev:identity"], guestsAllowed: false });
    expect(buildUpdateDevAccessPolicyBody({ guestsAllowed: false, extra: "drop" } as unknown as UpdateDevAccessPolicyInput))
      .toStrictEqual({ guestsAllowed: false });
  });

  it.each<[string, UpdateDevAccessPolicyInput, DevAccessPolicyUpdateErrorReason]>([
    ["empty object", {}, "empty_update"],
    ["all undefined", { policy: undefined, allowedScopes: undefined, guestsAllowed: undefined }, "empty_update"],
    ["explicit null policy", { policy: null as unknown as DevAccessPolicyValue }, "explicit_null"],
    ["explicit null allowedScopes", { allowedScopes: null as unknown as string[] }, "explicit_null"],
    ["explicit null guestsAllowed", { guestsAllowed: null as unknown as boolean }, "explicit_null"],
    ["policy with null guestsAllowed", { policy: "admins", guestsAllowed: null as unknown as boolean }, "explicit_null"],
    ["empty allowedScopes", { allowedScopes: [] }, "identity_required"],
    ["missing dev:identity", { allowedScopes: ["dev:channels:read", "dev:messages:read"] }, "identity_required"],
    ["unknown policy", { policy: "everyone" as unknown as DevAccessPolicyValue }, "invalid_policy"],
    ["non-boolean guestsAllowed", { guestsAllowed: "false" as unknown as boolean }, "invalid_guests_allowed"],
    ["empty scope entry", { allowedScopes: ["dev:identity", ""] }, "invalid_allowed_scopes"],
    ["whitespace-padded scope", { allowedScopes: [" dev:identity "] }, "invalid_allowed_scopes"],
    ["non-array allowedScopes", { allowedScopes: "dev:identity" as unknown as string[] }, "invalid_allowed_scopes"],
  ])("refuses invalid patch input (%s) before sending any request", async (_label, input, reason) => {
    installHost();
    const seen = stubFetch(() => jsonResponse(UPDATED));
    let syncErr: unknown;
    try {
      buildUpdateDevAccessPolicyBody(input);
    } catch (error) {
      syncErr = error;
    }
    expect(syncErr).toBeInstanceOf(DevAccessPolicyUpdateError);
    expect((syncErr as DevAccessPolicyUpdateError).reason).toBe(reason);
    const asyncErr = await caught(updateDevAccessPolicy(WS, input));
    expect(asyncErr).toBeInstanceOf(DevAccessPolicyUpdateError);
    expect((asyncErr as DevAccessPolicyUpdateError).reason).toBe(reason);
    expect(seen).toHaveLength(0);
  });

  it("parses UpdateDevAccessPolicyResponse without guessing canCreate or canManageAll", () => {
    const narrow = parseUpdateDevAccessPolicy({
      policy: "admins", allowedScopes: ["dev:identity"], guestsAllowed: false, revokedTokens: 3,
    });
    expect(narrow).toStrictEqual({
      policy: "admins", allowedScopes: ["dev:identity"], guestsAllowed: false, revokedTokens: 3,
    });
    expect("canCreate" in narrow).toBe(false);
    expect("canManageAll" in narrow).toBe(false);

    const full = parseUpdateDevAccessPolicy({ ...UPDATED, canCreate: true, canManageAll: true });
    expect(full).toStrictEqual(UPDATED);
    expect("canCreate" in full).toBe(false);
    expect("canManageAll" in full).toBe(false);
    expect(full.allowedScopes).toHaveLength(DEV_ALL_KNOWN_SCOPES.length);
  });

  it.each([
    ["missing policy", omit(UPDATED, "policy")],
    ["missing allowedScopes", omit(UPDATED, "allowedScopes")],
    ["missing guestsAllowed", omit(UPDATED, "guestsAllowed")],
    ["missing revokedTokens", omit(UPDATED, "revokedTokens")],
    ["negative revokedTokens", { ...UPDATED, revokedTokens: -1 }],
    ["fractional revokedTokens", { ...UPDATED, revokedTokens: 1.5 }],
    ["string revokedTokens", { ...UPDATED, revokedTokens: "0" }],
    ["null allowedScopes", { ...UPDATED, allowedScopes: null }],
    ["null guestsAllowed", { ...UPDATED, guestsAllowed: null }],
  ])("refuses malformed PATCH response (%s)", (_label, body) => {
    expect(() => parseUpdateDevAccessPolicy(body)).toThrow(WireShapeError);
  });

  it("never auto-retries once sent and never accumulates revokedTokens across identical calls", async () => {
    installHost();
    const replies = [
      () => jsonResponse({ ...UPDATED, policy: "admins", revokedTokens: 3 }),
      () => jsonResponse({ ...UPDATED, policy: "admins", revokedTokens: 0 }),
      () => jsonResponse({ ...UPDATED, policy: "off", revokedTokens: 2 }),
    ];
    let i = 0;
    const seen = stubFetch(() => replies[i++]!());

    expect((await updateDevAccessPolicy(WS, { policy: "admins" })).revokedTokens).toBe(3);
    expect((await updateDevAccessPolicy(WS, { policy: "admins" })).revokedTokens).toBe(0);
    expect((await updateDevAccessPolicy(WS, { policy: "off" })).revokedTokens).toBe(2);
    expect(seen.slice(0, 2)).toEqual([
      { url: `https://oort.test/v1/workspaces/${WS}/dev-access`, method: "PATCH", body: { policy: "admins" }, cache: "no-store" },
      { url: `https://oort.test/v1/workspaces/${WS}/dev-access`, method: "PATCH", body: { policy: "admins" }, cache: "no-store" },
    ]);

    const busySeen = stubFetch(() => jsonResponse({ error: { message: "lock busy" } }, 503, { "Retry-After": "4" }));
    expect(devAccessError(await caught(updateDevAccessPolicy(WS, { guestsAllowed: false })))).toEqual({ kind: "busy", retryAfterSeconds: 4 });
    expect(busySeen).toHaveLength(1);
    expect(busySeen[0]?.body).toStrictEqual({ guestsAllowed: false });

    const netCalls = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    vi.stubGlobal("fetch", netCalls);
    expect(devAccessError(await caught(updateDevAccessPolicy(WS, { guestsAllowed: false })))).toEqual({ kind: "network" });
    expect(netCalls).toHaveBeenCalledTimes(1);

    const htmlSeen = stubFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    expect(await caught(updateDevAccessPolicy("ws/odd id", { guestsAllowed: false }))).toBeInstanceOf(WireShapeError);
    expect(htmlSeen[0]?.url).toBe("https://oort.test/v1/workspaces/ws%2Fodd%20id/dev-access");
  });

  it("contrasts prior admin-revocation or guest rejection with repeat calls and keeps server-allowed scopes", async () => {
    installHost();
    for (const [status, code, kind] of [
      [403, undefined, "forbidden"],
      [403, "dev_route_not_allowed", "forbidden"],
      [401, undefined, "unauthorized"],
    ] as const) {
      const seen = stubFetch(() => jsonResponse({ error: { message: "denied", ...(code ? { code } : {}) } }, status));
      const err = await caught(updateDevAccessPolicy(WS, { guestsAllowed: true }));
      expect(err).toBeInstanceOf(ApiError);
      expect(devAccessError(err)).toEqual({ kind });
      expect(seen).toHaveLength(1);
    }

    const guestOffSeen = stubFetch(() =>
      jsonResponse({ policy: "members", allowedScopes: READ_SCOPES, guestsAllowed: false, revokedTokens: 0 })
    );
    const guestOff = await updateDevAccessPolicy(WS, { guestsAllowed: false });
    expect(guestOffSeen[0]?.body).toStrictEqual({ guestsAllowed: false });
    expect(guestOff).toStrictEqual({ policy: "members", allowedScopes: READ_SCOPES, guestsAllowed: false, revokedTokens: 0 });
    expect("canCreate" in guestOff).toBe(false);

    stubFetch(() => jsonResponse({ policy: "members", allowedScopes: READ_SCOPES, guestsAllowed: false, canCreate: false, canManageAll: false }));
    expect(await getDevAccessPolicy(WS)).toStrictEqual({
      policy: "members", allowedScopes: READ_SCOPES, guestsAllowed: false, canCreate: false, canManageAll: false,
    });

    const scopedSeen = stubFetch(() => jsonResponse({ ...CREATED, scopes: READ_SCOPES, channelIds: [CHANNEL_A] }, 201));
    const created = await createDevCredential(WS, { ...BASE_INPUT, channelIds: [CHANNEL_A, CHANNEL_B, CHANNEL_A] });
    expect(scopedSeen[0]?.body).toMatchObject({ channelIds: [CHANNEL_A, CHANNEL_B] });
    expect(created.scopes).toEqual(READ_SCOPES);
    expect(created.channelIds).toEqual([CHANNEL_A]);

    const deniedChanSeen = stubFetch(() => jsonResponse({ error: { message: "channel not accessible" } }, 400));
    expect(devAccessError(await caught(createDevCredential(WS, { ...BASE_INPUT, channelIds: [CHANNEL_B] })))).toEqual({ kind: "invalid" });
    expect(deniedChanSeen).toHaveLength(1);
  });

  it("never rotates or replays PATCH on 401 in a refreshable session, contrasted with normal save, no-refresh 401, pin, and redirect", async () => {
    const applyRotation = vi.fn();
    const markAuthExpired = vi.fn();
    installHost({
      getAccessToken: () => "access-token",
      getRefreshToken: () => "refresh-token",
      getPersistedSession: () => ({
        refreshToken: "refresh-token",
        realtimeWebSocketUrl: "wss://oort.test/ws",
        member: { id: DOHYUN, workspaceId: WS, kind: "human", displayName: "이도현", handle: "dohyeon" },
      }),
      applyRotation,
      markAuthExpired,
    });

    const calls: Array<{ url: string; method: string; auth: string | null; redirect: RequestRedirect | undefined }> = [];
    let patchReply: () => Response = () => jsonResponse({ error: { message: "expired" } }, 401);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method ?? "GET",
          auth: new Headers(init?.headers).get("Authorization"),
          redirect: init?.redirect,
        });
        if (url.endsWith("/v1/auth/refresh")) {
          return jsonResponse({ accessToken: "rotated-access", refreshToken: "rotated-refresh" });
        }
        return patchReply();
      })
    );

    const err = await caught(updateDevAccessPolicy(WS, { policy: "admins" }));
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect(devAccessError(err)).toEqual({ kind: "unauthorized" });
    expect(calls).toEqual([
      {
        url: `https://oort.test/v1/workspaces/${WS}/dev-access`,
        method: "PATCH",
        auth: "Bearer access-token",
        redirect: "manual",
      },
    ]);
    expect(applyRotation).not.toHaveBeenCalled();
    expect(markAuthExpired).not.toHaveBeenCalled();

    calls.length = 0;
    patchReply = () => jsonResponse(UPDATED);
    await expect(updateDevAccessPolicy(WS, { policy: "members" })).resolves.toStrictEqual(UPDATED);
    expect(calls).toHaveLength(1);
    expect(applyRotation).not.toHaveBeenCalled();
    expect(markAuthExpired).not.toHaveBeenCalled();

    const noRefreshExpired = vi.fn();
    installHost({ getRefreshToken: () => null, markAuthExpired: noRefreshExpired });
    const noRefreshSeen = stubFetch(() => jsonResponse({ error: { message: "denied" } }, 401));
    const noRefreshErr = await caught(updateDevAccessPolicy(WS, { policy: "admins" }));
    expect(noRefreshErr).toBeInstanceOf(ApiError);
    expect(devAccessError(noRefreshErr)).toEqual({ kind: "unauthorized" });
    expect(noRefreshSeen).toHaveLength(1);
    expect(noRefreshExpired).toHaveBeenCalledTimes(1);

    installHost({ getRefreshToken: () => "refresh-token", accountOrigin: () => "https://other.test" });
    const offPinSeen = stubFetch(() => jsonResponse(UPDATED));
    expect(await caught(updateDevAccessPolicy(WS, { guestsAllowed: false }))).toBeInstanceOf(AccountOriginRefused);
    expect(offPinSeen).toHaveLength(0);

    installHost({ getRefreshToken: () => "refresh-token", accountOrigin: () => "https://oort.test" });
    const redirectFetch = vi.fn(async () => new Response(null, { status: 302, headers: { Location: "https://other.test/x" } }));
    vi.stubGlobal("fetch", redirectFetch);
    const redirectErr = await caught(updateDevAccessPolicy(WS, { guestsAllowed: false }));
    expect(redirectErr).toBeInstanceOf(NetworkError);
    expect((redirectErr as NetworkError).cause).toBeInstanceOf(AuthRedirectRefused);
    expect(devAccessError(redirectErr)).toEqual({ kind: "network" });
    expect(redirectFetch).toHaveBeenCalledTimes(1);
  });
});
