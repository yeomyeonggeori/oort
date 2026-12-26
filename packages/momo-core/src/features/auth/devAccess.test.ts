import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountOriginRefused } from "../../lib/accountSet";
import { ApiError } from "../../lib/api";
import { AuthRedirectRefused, NetworkError } from "../../lib/http";
import { nextSessionEpoch } from "../../lib/sessionStamp";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { createDeferred } from "../../testkit";
import {
  allowedDevScopesForPolicy,
  buildCreateDevCredentialBody,
  buildDevAccessPolicyPreviewBody,
  buildRevokeMemberDevCredentialsBody,
  buildUpdateDevAccessPolicyBody,
  createDevAccessPolicyPreviewTracker,
  createDevCredential,
  createDevCredentialCallsReader,
  DEV_ALL_KNOWN_SCOPES,
  DEV_BASE_SCOPES,
  DEV_CREDENTIAL_CALL_RESULTS,
  DEV_CREDENTIAL_CALLS_MAX,
  DEV_READ_SCOPES,
  DEV_READ_DEPENDENT_SCOPES,
  DEV_READ_WRITE_SCOPES,
  DEV_REQUIRED_READ_SCOPES,
  DEV_SCOPES,
  DEV_WORK_SCOPES,
  DevAccessPolicyUpdateError,
  DevCustomScopesError,
  devAccessError,
  devCredentialCallsKind,
  devCredentialCallsScopeKey,
  getDevAccessPolicy,
  isDevScope,
  listDevCredentialCalls,
  listDevCredentials,
  parseCreatedDevCredential,
  parseDevAccessPolicy,
  parseDevAccessPolicyPreview,
  parseDevCredential,
  parseDevCredentialCall,
  parseDevCredentialCallList,
  parseDevCredentialList,
  parseRevokeDevCredential,
  parseRevokeMemberDevCredentials,
  parseUpdateDevAccessPolicy,
  previewDevAccessPolicy,
  revokeDevCredential,
  revokeMemberDevCredentials,
  updateDevAccessPolicy,
  validateDevCustomScopes,
  type CreateDevCredentialInput,
  type DevAccessPolicy,
  type DevAccessPolicyUpdateErrorReason,
  type DevAccessPolicyValue,
  type DevCredentialCall,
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
    expect("unusedOver30Days" in row).toBe(false);
    expect(parseDevCredential({ ...CARD, unusedOver30Days: false }).unusedOver30Days).toBe(false);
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

describe("custom dev scopes validation and OpenAPI policy contrast (#7874)", () => {
  const OPEN_POLICY: DevAccessPolicy = {
    policy: "members", allowedScopes: [...DEV_ALL_KNOWN_SCOPES], guestsAllowed: true, canCreate: true, canManageAll: false,
  };
  const CUSTOM_BASE: CreateDevCredentialInput = { ...BASE_INPUT, preset: "custom" };

  it("refuses read-dependent scopes when any one read scope is missing, allows members:read alone, and never adds scopes", () => {
    for (const missing of DEV_REQUIRED_READ_SCOPES) {
      const partial = DEV_REQUIRED_READ_SCOPES.filter((s) => s !== missing);
      for (const dep of DEV_READ_DEPENDENT_SCOPES) {
        const input = Object.freeze([...partial, dep]);
        expect(validateDevCustomScopes(input)).toEqual({ ok: false, reason: "missing_read_scopes", scopes: [missing] });
        expect(() => buildCreateDevCredentialBody({ ...CUSTOM_BASE, scopes: input })).toThrow(DevCustomScopesError);
      }
      expect(validateDevCustomScopes([...partial, "dev:members:read"])).toEqual({ ok: true, scopes: [...partial, "dev:members:read"] });
    }
    for (const dep of DEV_READ_DEPENDENT_SCOPES) {
      const wanted = new Set<string>([...DEV_REQUIRED_READ_SCOPES, dep]);
      expect(validateDevCustomScopes([...wanted])).toEqual({ ok: true, scopes: DEV_BASE_SCOPES.filter((s) => wanted.has(s)) });
    }
    const membersOnly = Object.freeze(["dev:members:read"]);
    expect(validateDevCustomScopes(membersOnly)).toEqual({ ok: true, scopes: ["dev:members:read"] });
    expect(buildCreateDevCredentialBody({ ...CUSTOM_BASE, scopes: membersOnly }).scopes).toEqual(["dev:members:read"]);
    expect(validateDevCustomScopes([])).toEqual({ ok: false, reason: "empty", scopes: [] });
  });

  it("blocks dms:open and members:read on restricted channels, keeps guests read-only, blocks capped/unknown scopes, and keeps fixed presets", async () => {
    for (const restricted of ["dev:dms:open", "dev:members:read"] as const) {
      const scopes = restricted === "dev:dms:open" ? [...DEV_REQUIRED_READ_SCOPES, restricted] : [restricted];
      expect(validateDevCustomScopes(scopes, { channelRestricted: true })).toEqual({ ok: false, reason: "channel_restricted_scope", scopes: [restricted] });
      expect(() => buildCreateDevCredentialBody({ ...CUSTOM_BASE, scopes, channelIds: [CHANNEL_A] })).toThrow(DevCustomScopesError);
    }
    const restrictedOk = [...DEV_REQUIRED_READ_SCOPES, "dev:search", "dev:reactions:write", "dev:read-state:write"];
    expect(buildCreateDevCredentialBody({ ...CUSTOM_BASE, scopes: restrictedOk, channelIds: [CHANNEL_A] }).scopes).toEqual(restrictedOk);
    expect(allowedDevScopesForPolicy(OPEN_POLICY, { isGuest: true })).toEqual(DEV_READ_SCOPES);
    expect(validateDevCustomScopes([...DEV_REQUIRED_READ_SCOPES, "dev:search"], { isGuest: true, policy: OPEN_POLICY })).toEqual({
      ok: false, reason: "guest_read_only", scopes: ["dev:search"],
    });
    expect(validateDevCustomScopes(DEV_REQUIRED_READ_SCOPES, { isGuest: true, policy: OPEN_POLICY })).toEqual({
      ok: true, scopes: [...DEV_REQUIRED_READ_SCOPES],
    });
    installHost();
    const seen = stubFetch(() => jsonResponse(CREATED, 201));
    await expect(createDevCredential(WS, { ...CUSTOM_BASE, policy: { ...OPEN_POLICY, allowedScopes: [...DEV_READ_SCOPES] }, scopes: [...DEV_REQUIRED_READ_SCOPES, "dev:search"] }))
      .rejects.toMatchObject({ name: "DevCustomScopesError", reason: "scope_capped", scopes: ["dev:search"] });
    await expect(createDevCredential(WS, { ...CUSTOM_BASE, policy: { ...OPEN_POLICY, allowedScopes: [...DEV_BASE_SCOPES, "dev:future:write"] }, scopes: [...DEV_REQUIRED_READ_SCOPES, "dev:future:write"] }))
      .rejects.toMatchObject({ name: "DevCustomScopesError", reason: "unknown_scope", scopes: ["dev:future:write"] });
    await expect(createDevCredential(WS, { ...CUSTOM_BASE, policy: { ...OPEN_POLICY, allowedScopes: [] }, scopes: DEV_READ_SCOPES }))
      .rejects.toMatchObject({ name: "DevCustomScopesError", reason: "scope_capped" });
    expect(seen).toHaveLength(0);
    expect("scopes" in buildCreateDevCredentialBody(BASE_INPUT)).toBe(false);
    expect(buildCreateDevCredentialBody({ ...BASE_INPUT, preset: "read_write" }).scopes).toEqual(DEV_READ_WRITE_SCOPES);
  });

  it("separates base seven and work-enabled ten groups, rejects work:write or work:report alone, and deduplicates repeated scopes", () => {
    expect(DEV_SCOPES).toHaveLength(5);
    expect(DEV_BASE_SCOPES).toHaveLength(10);
    expect(DEV_WORK_SCOPES).toEqual(["dev:work:read", "dev:work:write", "dev:work:report"]);
    for (const s of DEV_WORK_SCOPES) expect(isDevScope(s)).toBe(false);
    expect(allowedDevScopesForPolicy(OPEN_POLICY)).toEqual([...DEV_BASE_SCOPES]);
    expect(allowedDevScopesForPolicy(OPEN_POLICY, { includeWorkScopes: true })).toEqual([...DEV_ALL_KNOWN_SCOPES]);
    expect(validateDevCustomScopes(["dev:work:read"], { policy: OPEN_POLICY })).toEqual({ ok: false, reason: "work_unavailable", scopes: ["dev:work:read"] });
    expect(validateDevCustomScopes(["dev:work:write"], { includeWorkScopes: true, policy: OPEN_POLICY })).toEqual({ ok: false, reason: "missing_work_read", scopes: ["dev:work:read"] });
    expect(validateDevCustomScopes([...DEV_REQUIRED_READ_SCOPES, "dev:work:write"], { includeWorkScopes: true, policy: OPEN_POLICY })).toEqual({ ok: false, reason: "missing_work_read", scopes: ["dev:work:read"] });
    expect(validateDevCustomScopes(["dev:work:read", "dev:work:write"], { includeWorkScopes: true, channelRestricted: true, policy: OPEN_POLICY })).toEqual({ ok: true, scopes: ["dev:work:read", "dev:work:write"] });
    expect(validateDevCustomScopes(["dev:work:report"], { includeWorkScopes: true, policy: OPEN_POLICY })).toEqual({ ok: false, reason: "missing_work_read", scopes: ["dev:work:read"] });
    expect(validateDevCustomScopes(["dev:work:read", "dev:work:report"], { includeWorkScopes: true, channelRestricted: true, policy: OPEN_POLICY })).toEqual({ ok: true, scopes: ["dev:work:read", "dev:work:report"] });
    // 상한에 「업무 보기」가 없으면 거기 기대는 둘도 고를 수 없다.
    expect(allowedDevScopesForPolicy({ ...OPEN_POLICY, allowedScopes: ["dev:identity", "dev:work:write", "dev:work:report"] }, { includeWorkScopes: true })).toEqual(["dev:identity"]);
    expect(buildCreateDevCredentialBody({
      ...CUSTOM_BASE,
      scopes: ["dev:search", "dev:inbox:read", "dev:channels:read", "dev:messages:read", "dev:search", "DEV:SEARCH"],
    }).scopes).toEqual(["dev:channels:read", "dev:messages:read", "dev:inbox:read", "dev:search"]);
  });

  it("contrasts pre-revoked denials against repeated identical requests and keeps only server-allowed scopes for guest, archived, and private channels", async () => {
    installHost();
    const queue: Array<() => Response> = [
      () => jsonResponse(OPEN_POLICY),
      () => jsonResponse({ ...OPEN_POLICY, policy: "off", canCreate: false }),
      () => jsonResponse({ error: { message: "denied", code: "dev_access_denied" } }, 403),
      () => jsonResponse({ error: { message: "capped", code: "dev_scope_capped" } }, 400),
      () => jsonResponse({ ...CREATED, scopes: [...DEV_READ_SCOPES, "dev:search"], channelIds: [CHANNEL_A] }, 201),
      () => jsonResponse({ ...CREATED, scopes: [...DEV_READ_SCOPES, "dev:search"], channelIds: [CHANNEL_A] }, 201),
      () => jsonResponse({ ...REVOKED, revokedNow: true }),
      () => jsonResponse({ ...REVOKED, revokedNow: false }),
      () => jsonResponse({ ...OPEN_POLICY, allowedScopes: ["dev:identity", "dev:channels:read"] }),
      () => jsonResponse({ error: { message: "channelIds must name channels you are a member of" } }, 400),
    ];
    const seen = stubFetch(() => (queue.shift() ?? (() => jsonResponse({}, 500)))());

    const livePolicy = await getDevAccessPolicy(WS);
    const revokedPolicy = await getDevAccessPolicy(WS);
    expect(validateDevCustomScopes(["dev:members:read"], { policy: revokedPolicy })).toEqual({ ok: false, reason: "policy_denied", scopes: [] });
    const req: CreateDevCredentialInput = { ...CUSTOM_BASE, policy: livePolicy, scopes: [...DEV_REQUIRED_READ_SCOPES, "dev:search"], channelIds: [CHANNEL_A] };
    expect(devAccessError(await caught(createDevCredential(WS, req)))).toEqual({ kind: "access_denied" });
    expect(devAccessError(await caught(createDevCredential(WS, req)))).toEqual({ kind: "invalid" });

    const first = await createDevCredential(WS, req);
    const second = await createDevCredential(WS, req);
    expect(seen[4]?.body).toEqual(seen[5]?.body);
    expect(first.scopes).toEqual([...DEV_READ_SCOPES, "dev:search"]);
    expect(second.channelIds).toEqual([CHANNEL_A]);
    await expect(revokeDevCredential(WS, CARD_ID)).resolves.toEqual({ id: CARD_ID, kind: "card", revokedNow: true });
    await expect(revokeDevCredential(WS, CARD_ID)).resolves.toEqual({ id: CARD_ID, kind: "card", revokedNow: false });

    const narrowedGuestPolicy = await getDevAccessPolicy(WS);
    expect(allowedDevScopesForPolicy(narrowedGuestPolicy, { isGuest: true })).toEqual(["dev:identity", "dev:channels:read"]);
    expect(allowedDevScopesForPolicy({ ...OPEN_POLICY, guestsAllowed: false }, { isGuest: true })).toEqual([]);
    const privateOrArchived = await caught(createDevCredential(WS, { ...CUSTOM_BASE, policy: livePolicy, scopes: DEV_REQUIRED_READ_SCOPES, channelIds: [CHANNEL_B] }));
    expect(devAccessError(privateOrArchived)).toEqual({ kind: "invalid" });
    expect(seen[9]?.body).toMatchObject({ channelIds: [CHANNEL_B], scopes: [...DEV_REQUIRED_READ_SCOPES] });
  });
});

// #7875 (mcp-U2-2): POST /v1/workspaces/{ws}/dev-access/preview (ADR-0216 D15·D16·D22·D28·D29,
// engine docs/api/openapi.yaml DevAccessPolicyPreviewResponse).
const PREVIEW_CURRENT = { policy: "members" as const, allowedScopes: [...READ_SCOPES, "dev:messages:write", "dev:search"], guestsAllowed: true };
const PREVIEW_PROPOSED = { policy: "admins" as const, allowedScopes: [...READ_SCOPES], guestsAllowed: false };
const PREVIEW_WIRE = {
  current: PREVIEW_CURRENT, proposed: PREVIEW_PROPOSED, totalConnections: 7, unchangedConnections: 2,
  partiallyBlockedConnections: 1, suspendedConnections: 1, revokedConnections: 3, revokedTokens: 5, revokedPendingLogins: 2,
};

describe("developer access policy preview (#7875)", () => {
  it("sends only changed fields and validates snapshots and the four-bucket partition", async () => {
    expect(buildDevAccessPolicyPreviewBody({ policy: "admins" })).toEqual({ policy: "admins" });
    expect(buildDevAccessPolicyPreviewBody(
      { policy: "members", allowedScopes: ["dev:identity", ...READ_SCOPES, "dev:messages:write", "dev:search"], guestsAllowed: false }, PREVIEW_CURRENT
    )).toEqual({ guestsAllowed: false });
    expect(buildDevAccessPolicyPreviewBody(
      { allowedScopes: ["dev:identity", "dev:channels:read", "dev:channels:read"] }, PREVIEW_CURRENT
    )).toEqual({ allowedScopes: ["dev:identity", "dev:channels:read"] });

    installHost();
    const seen = stubFetch(() => jsonResponse(PREVIEW_WIRE));
    for (const bad of [
      () => previewDevAccessPolicy(WS, {}),
      () => previewDevAccessPolicy(WS, { policy: "members", guestsAllowed: true }, { current: PREVIEW_CURRENT }),
      () => previewDevAccessPolicy(WS, { allowedScopes: ["dev:channels:read"] }),
      () => previewDevAccessPolicy(WS, { policy: null as unknown as "off" }),
      () => previewDevAccessPolicy(WS, { guestsAllowed: null as unknown as false }),
    ]) expect(await caught(bad())).toBeInstanceOf(RangeError);
    expect(seen).toHaveLength(0);

    const parsed = parseDevAccessPolicyPreview(PREVIEW_WIRE);
    expect(parsed).toEqual(PREVIEW_WIRE);
    expect(parsed.unchangedConnections + parsed.partiallyBlockedConnections + parsed.suspendedConnections + parsed.revokedConnections).toBe(parsed.totalConnections);
    expect(parseDevAccessPolicyPreview({
      ...PREVIEW_WIRE, totalConnections: 0, unchangedConnections: 0, partiallyBlockedConnections: 0,
      suspendedConnections: 0, revokedConnections: 0, revokedTokens: 0, revokedPendingLogins: 0,
    }).totalConnections).toBe(0);
  });

  it("keeps revokedTokens and revokedPendingLogins separate, refuses broken counts, and strips identifiers", () => {
    const parsed = parseDevAccessPolicyPreview({
      ...PREVIEW_WIRE, id: CARD_ID, credentialIds: [CARD_ID], memberIds: [DOHYUN],
      channelIds: [CHANNEL_A], archivedChannelIds: [CHANNEL_B], privateChannelIds: [CHANNEL_A], credentials: [CARD],
      current: { ...PREVIEW_CURRENT, channelIds: [CHANNEL_A] }, proposed: { ...PREVIEW_PROPOSED, memberIds: [SEOYEON] },
    });
    expect(Object.keys(parsed).sort()).toEqual([
      "current", "partiallyBlockedConnections", "proposed", "revokedConnections",
      "revokedPendingLogins", "revokedTokens", "suspendedConnections", "totalConnections", "unchangedConnections",
    ]);
    expect(Object.keys(parsed.current).sort()).toEqual(["allowedScopes", "guestsAllowed", "policy"]);
    expect(Object.keys(parsed.proposed).sort()).toEqual(["allowedScopes", "guestsAllowed", "policy"]);
    for (const key of ["id", "credentialIds", "memberIds", "channelIds", "archivedChannelIds", "privateChannelIds", "credentials"]) {
      expect(key in parsed).toBe(false);
    }

    const broken: Array<[string, Record<string, unknown>]> = [
      ["revokedTokens in total", { ...PREVIEW_WIRE, totalConnections: 12, revokedTokens: 5, revokedPendingLogins: 0 }],
      ["revokedPendingLogins in total", { ...PREVIEW_WIRE, totalConnections: 9, revokedPendingLogins: 2 }],
      ["bucket sum mismatch", { ...PREVIEW_WIRE, totalConnections: 8 }],
      ["negative count", { ...PREVIEW_WIRE, unchangedConnections: -1, totalConnections: 4 }],
      ["negative revokedTokens", { ...PREVIEW_WIRE, revokedTokens: -1 }],
      ["negative revokedPendingLogins", { ...PREVIEW_WIRE, revokedPendingLogins: -1 }],
      ["fractional count", { ...PREVIEW_WIRE, suspendedConnections: 1.5, totalConnections: 7.5 }],
      ["missing totalConnections", omit(PREVIEW_WIRE, "totalConnections")],
      ["missing suspendedConnections", omit(PREVIEW_WIRE, "suspendedConnections")],
      ["missing revokedTokens", omit(PREVIEW_WIRE, "revokedTokens")],
      ["missing revokedPendingLogins", omit(PREVIEW_WIRE, "revokedPendingLogins")],
      ["null revokedConnections", { ...PREVIEW_WIRE, revokedConnections: null }],
      ["missing current", omit(PREVIEW_WIRE, "current")],
      ["missing proposed", omit(PREVIEW_WIRE, "proposed")],
      ["bad snapshot policy", { ...PREVIEW_WIRE, proposed: { ...PREVIEW_PROPOSED, policy: "owners" } }],
      ["empty scope in snapshot", { ...PREVIEW_WIRE, proposed: { ...PREVIEW_PROPOSED, allowedScopes: [""] } }],
    ];
    for (const [label, wire] of broken) expect(() => parseDevAccessPolicyPreview(wire), label).toThrow(WireShapeError);
  });

  it("never calls PATCH on repeated proposals and never reuses stale previews on out-of-order or 403 answers", async () => {
    installHost();
    const seen = stubFetch(() => jsonResponse(PREVIEW_WIRE));
    expect(await previewDevAccessPolicy(WS, { policy: "admins" }, { current: PREVIEW_CURRENT })).toEqual(PREVIEW_WIRE);
    expect(await previewDevAccessPolicy(WS, { policy: "admins" }, { current: PREVIEW_CURRENT })).toEqual(PREVIEW_WIRE);
    expect(seen).toHaveLength(2);
    expect(seen.every((r) => r.method === "POST" && r.cache === "no-store")).toBe(true);
    expect(seen.filter((r) => r.method === "PATCH")).toHaveLength(0);
    expect(seen[0]?.url).toBe(`https://oort.test/v1/workspaces/${WS}/dev-access/preview`);
    expect(seen.map((r) => r.body)).toEqual([{ policy: "admins" }, { policy: "admins" }]);

    // Out-of-order 200: older response A arriving after newer B never overwrites B.
    const d1 = createDeferred<Response>(), d2 = createDeferred<Response>(), queue = [d1.promise, d2.promise];
    vi.stubGlobal("fetch", vi.fn(() => queue.shift()!));
    const tracker = createDevAccessPolicyPreviewTracker();
    const p1 = tracker.preview(WS, { policy: "admins" }), p2 = tracker.preview(WS, { policy: "off" });
    const previewB = { ...PREVIEW_WIRE, proposed: { ...PREVIEW_PROPOSED, policy: "off" as const }, totalConnections: 4, unchangedConnections: 0, partiallyBlockedConnections: 0, suspendedConnections: 0, revokedConnections: 4 };
    d2.resolve(jsonResponse(previewB));
    expect(await p2).toEqual({ applied: true, state: { status: "ready", preview: previewB, failure: null } });
    d1.resolve(jsonResponse(PREVIEW_WIRE));
    expect((await p1).applied).toBe(false);
    expect(tracker.state()).toEqual({ status: "ready", preview: previewB, failure: null });

    // Admin revoked -> 403 clears prior preview instead of reusing it.
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: { message: "workspace admin required" } }, 403)));
    expect(await tracker.preview(WS, { guestsAllowed: false })).toEqual({ applied: true, state: { status: "error", preview: null, failure: { kind: "forbidden" } } });
    expect(tracker.state().preview).toBeNull();

    // Revocation refusal finishes first, then earlier slow 200 arrives: preview stays null; reset invalidates in-flight.
    const slowOk = createDeferred<Response>(), fastDeny = createDeferred<Response>(), race = [slowOk.promise, fastDeny.promise];
    vi.stubGlobal("fetch", vi.fn(() => race.shift()!));
    const slowP = tracker.preview(WS, { guestsAllowed: false }), fastP = tracker.preview(WS, { policy: "off" });
    fastDeny.resolve(jsonResponse({ error: { message: "denied", code: "dev_route_not_allowed" } }, 403));
    expect((await fastP).state).toEqual({ status: "error", preview: null, failure: { kind: "forbidden" } });
    slowOk.resolve(jsonResponse(PREVIEW_WIRE));
    expect((await slowP).applied).toBe(false);
    expect(tracker.state()).toEqual({ status: "error", preview: null, failure: { kind: "forbidden" } });
    expect(tracker.reset()).toEqual({ status: "idle", preview: null, failure: null });
  });

  it("keeps guest suspension and server-allowed scope bounds intact without leaking channel scopes", async () => {
    installHost();
    const guestPauseWire = {
      current: { policy: "members", allowedScopes: [...READ_SCOPES], guestsAllowed: true },
      proposed: { policy: "members", allowedScopes: ["dev:identity"], guestsAllowed: false },
      totalConnections: 2, unchangedConnections: 0, partiallyBlockedConnections: 1,
      suspendedConnections: 1, revokedConnections: 0, revokedTokens: 0, revokedPendingLogins: 0,
    };
    const seen = stubFetch(() => jsonResponse(guestPauseWire));
    const res = await previewDevAccessPolicy(WS, { allowedScopes: ["dev:identity"], guestsAllowed: false });
    expect(res.proposed).toEqual({ policy: "members", allowedScopes: ["dev:identity"], guestsAllowed: false });
    expect([res.suspendedConnections, res.revokedConnections, res.revokedTokens]).toEqual([1, 0, 0]);
    expect(seen[0]?.body).toEqual({ allowedScopes: ["dev:identity"], guestsAllowed: false });

    const cardBody = buildCreateDevCredentialBody({ ...BASE_INPUT, channelIds: [CHANNEL_A, CHANNEL_B] });
    expect(cardBody.channelIds).toEqual([CHANNEL_A, CHANNEL_B]);
    expect("scopes" in cardBody).toBe(false);
  });
});

describe("developer credential recent calls (#7877, ADR-0216 D25-D26/D29)", () => {
  const WS_B = "019f9b10-0000-7000-8000-00000000a002";
  const CALL_ROW = (overrides: Record<string, unknown> = {}) => ({
    name: "GET /v1/workspaces/{ws}/dev-access/self", result: "success" as const, calledAtMs: 1_800_000_000_000, ...overrides,
  });

  it("reads 0, 1, and 20 calls in server order on demand and keeps listDevCredentials separate", async () => {
    installHost();
    const twenty = Array.from({ length: DEV_CREDENTIAL_CALLS_MAX }, (_, i) => CALL_ROW({
      name: i % 2 === 0 ? "oort_me_read" : "GET /v1/workspaces/{ws}/channels/{ch}/messages",
      result: DEV_CREDENTIAL_CALL_RESULTS[i % DEV_CREDENTIAL_CALL_RESULTS.length],
      calledAtMs: 1_800_000_020_000 - i * 1000,
    }));
    const queue = [{ credentials: [CARD] }, { calls: [] }, { calls: [twenty[0]] }, { calls: twenty }];
    const seen = stubFetch(() => jsonResponse(queue.shift()!));
    await listDevCredentials(WS);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`https://oort.test/v1/workspaces/${WS}/dev-access/credentials`);
    await expect(listDevCredentialCalls(WS, CARD_ID)).resolves.toEqual([]);
    await expect(listDevCredentialCalls(WS, CARD_ID)).resolves.toEqual([twenty[0]]);
    const full = await listDevCredentialCalls(WS, CARD_ID);
    expect(full).toEqual(twenty);
    for (const req of seen.slice(1)) {
      expect(req).toEqual({
        url: `https://oort.test/v1/workspaces/${WS}/dev-access/credentials/${CARD_ID}/calls`,
        method: "GET", body: undefined, cache: "no-store",
      });
    }
    const encoded = stubFetch(() => jsonResponse({ calls: [] }));
    await listDevCredentialCalls("ws/odd id", "card/../id");
    expect(encoded[0]?.url).toBe("https://oort.test/v1/workspaces/ws%2Fodd%20id/dev-access/credentials/card%2F..%2Fid/calls");
    await expect(listDevCredentialCalls(" ", CARD_ID)).rejects.toBeInstanceOf(WireShapeError);
    await expect(listDevCredentialCalls(WS, "")).rejects.toBeInstanceOf(WireShapeError);
  });

  it("keeps only name, calledAtMs, and the five result values with zero args, paths, or secrets", () => {
    const parsed = parseDevCredentialCall({
      ...CALL_ROW({ name: "oort_me_send", result: "scope_capped" }),
      args: { query: "private" }, path: `/v1/workspaces/${WS}/channels/${CHANNEL_A}/messages`,
      channelId: CHANNEL_A, archived: true, secret: "x", authorization: "Bearer x",
    });
    expect(parsed).toEqual({ name: "oort_me_send", result: "scope_capped", calledAtMs: 1_800_000_000_000 });
    expect(Object.keys(parsed).sort()).toEqual(["calledAtMs", "name", "result"]);
    for (const result of DEV_CREDENTIAL_CALL_RESULTS) expect(parseDevCredentialCall(CALL_ROW({ result })).result).toBe(result);
    const badRows: unknown[] = [
      null, omit(CALL_ROW(), "name"), CALL_ROW({ name: "   " }),
      CALL_ROW({ name: "GET /v1/workspaces/{ws}/channels?limit=5" }), CALL_ROW({ name: `GET /v1/workspaces/${WS}/channels` }),
      CALL_ROW({ name: "oort_me_read momo_dev_v1.ws.ab" }), CALL_ROW({ name: "Bearer ab" }),
      CALL_ROW({ result: "denied" }), CALL_ROW({ result: "error" }),
      CALL_ROW({ calledAtMs: 1_800_000_000_000.5 }), CALL_ROW({ calledAtMs: -1 }), CALL_ROW({ calledAtMs: "1800000000000" }),
    ];
    for (const bad of badRows) expect(() => parseDevCredentialCall(bad)).toThrow(WireShapeError);
    expect(() => parseDevCredentialCallList({})).toThrow(WireShapeError);
    expect(() => parseDevCredentialCallList({ calls: "none" })).toThrow(WireShapeError);
    const over = Array.from({ length: DEV_CREDENTIAL_CALLS_MAX + 1 }, (_, i) => CALL_ROW({ calledAtMs: 1_800_000_000_000 + i }));
    expect(() => parseDevCredentialCallList({ calls: over })).toThrow(WireShapeError);
  });

  // 프로젝트로 좁힌 남의 연결이면 서버가 시각의 칸을 뺀다(ADR-0236 불변식 10). 그 한 줄 때문에 기록 전체를 못 읽으면 안 된다.
  it("reads a call whose time the server left out, and still refuses a null or malformed time", () => {
    const timeless = omit(CALL_ROW(), "calledAtMs");
    const read = parseDevCredentialCallList({ calls: [timeless, CALL_ROW()] });
    expect(read).toEqual([{ name: "GET /v1/workspaces/{ws}/dev-access/self", result: "success" }, CALL_ROW()]);
    expect(Object.keys(read[0]!)).not.toContain("calledAtMs");
    expect(() => parseDevCredentialCall(CALL_ROW({ calledAtMs: null }))).toThrow(WireShapeError);
  });

  it("preserves two distinct calls at the exact same calledAtMs in server order", () => {
    const sameMs = 1_800_000_000_123;
    const rows: DevCredentialCall[] = [
      { name: "oort_me_send", result: "scope_denied", calledAtMs: sameMs },
      { name: "oort_me_read", result: "success", calledAtMs: sameMs },
    ];
    const sameTool: DevCredentialCall[] = [
      { name: "oort_me_read", result: "rate_limited", calledAtMs: sameMs },
      { name: "oort_me_read", result: "success", calledAtMs: sameMs },
    ];
    expect(parseDevCredentialCallList({ calls: rows })).toEqual(rows);
    expect(parseDevCredentialCallList({ calls: sameTool })).toEqual(sameTool);
  });

  it("reads self/subordinate/guest-own calls, propagates peer-admin 404/403/503, and separates revoked history from empty", async () => {
    installHost();
    const guestRows: DevCredentialCall[] = [
      { name: "POST /v1/workspaces/{ws}/channels/{ch}/messages", result: "role_denied", calledAtMs: 1_800_000_000_200 },
      { name: "GET /v1/workspaces/{ws}/channels/{ch}/messages", result: "success", calledAtMs: 1_800_000_000_100 },
    ];
    stubFetch(() => jsonResponse({ calls: guestRows }));
    const reader = createDevCredentialCallsReader();
    expect(await reader.read(WS, CARD_ID)).toMatchObject({ applied: true, state: { status: "granted", data: guestRows } });
    expect(devCredentialCallsKind(reader.calls(), { revoked: false })).toBe("active_history");

    stubFetch(() => jsonResponse(REVOKED));
    await expect(revokeDevCredential(WS, CARD_ID)).resolves.toEqual(REVOKED);
    stubFetch(() => jsonResponse({ calls: [guestRows[1]] }));
    await reader.read(WS, CARD_ID);
    expect(reader.calls()).toEqual([guestRows[1]]);
    expect(devCredentialCallsKind(reader.calls(), { revoked: true })).toBe("revoked_history");

    stubFetch(() => jsonResponse({ calls: [] }));
    await reader.read(WS, SESSION_ID);
    expect(reader.getState().status).toBe("granted");
    expect(reader.calls()).toEqual([]);
    expect(devCredentialCallsKind([], { revoked: false })).toBe("empty");
    expect(devCredentialCallsKind([], { revoked: true })).toBe("empty");

    stubFetch(() => jsonResponse({ error: { message: "not found" } }, 404));
    const peerDenied = await reader.read(WS, CARD_ID);
    expect(peerDenied.state).toMatchObject({ status: "denied", deniedStatus: 404 });
    expect(devAccessError(peerDenied.state.error)).toEqual({ kind: "not_found" });
    expect(reader.calls()).toEqual([]);

    stubFetch(() => jsonResponse({ error: { message: "no", code: "dev_route_not_allowed" } }, 403));
    expect(devAccessError(await caught(listDevCredentialCalls(WS, CARD_ID)))).toEqual({ kind: "forbidden" });
    stubFetch(() => jsonResponse({ error: { message: "busy" } }, 503, { "Retry-After": "4" }));
    expect(devAccessError(await caught(listDevCredentialCalls(WS, CARD_ID)))).toEqual({ kind: "busy", retryAfterSeconds: 4 });
    stubFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    expect(await caught(listDevCredentialCalls(WS, CARD_ID))).toBeInstanceOf(WireShapeError);
  });

  it("blocks stale 200s across connection switch, permission revocation, duplicate requests, and session change", async () => {
    installHost();
    expect(devCredentialCallsScopeKey(WS.toUpperCase(), CARD_ID.toUpperCase())).toBe(devCredentialCallsScopeKey(WS, CARD_ID));
    let release!: (res: Response) => void;
    const stallFirst = (secondRes: Response, onAbort?: () => void) => {
      let step = 0;
      vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
        if (++step === 1) {
          if (onAbort) init?.signal?.addEventListener("abort", onAbort);
          return new Promise<Response>((r) => { release = r; });
        }
        return Promise.resolve(secondRes);
      }));
    };

    stallFirst(jsonResponse({ error: { message: "not found" } }, 404));
    const revokeReader = createDevCredentialCallsReader();
    const slowBeforeRevoke = revokeReader.read(WS, CARD_ID);
    expect((await revokeReader.read(WS, CARD_ID)).state).toMatchObject({ status: "denied", deniedStatus: 404 });
    release(jsonResponse({ calls: [CALL_ROW()] }));
    expect(await slowBeforeRevoke).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(revokeReader.calls()).toEqual([]);

    const oldCall = CALL_ROW({ name: "oort_me_read", calledAtMs: 1_800_000_000_001 });
    const freshCall = CALL_ROW({ name: "oort_me_send", calledAtMs: 1_800_000_000_002 });
    const newerCall = CALL_ROW({ name: "oort_me_channels", calledAtMs: 1_800_000_000_003 });
    stallFirst(jsonResponse({ calls: [freshCall] }));
    const dupReader = createDevCredentialCallsReader();
    const first = dupReader.read(WS, CARD_ID);
    expect(await dupReader.read(WS, CARD_ID)).toMatchObject({ applied: true, state: { status: "granted", data: [freshCall] } });
    release(jsonResponse({ calls: [oldCall] }));
    expect(await first).toMatchObject({ applied: false, discardReason: "stale_seq" });
    expect(dupReader.calls()).toEqual([freshCall]);
    stubFetch(() => jsonResponse({ calls: [newerCall] }));
    expect(await dupReader.read(WS, CARD_ID)).toMatchObject({ applied: true, state: { data: [newerCall] } });

    let aborted = false;
    stallFirst(jsonResponse({ calls: [] }), () => { aborted = true; });
    const switchReader = createDevCredentialCallsReader();
    const pendingCardA = switchReader.read(WS, CARD_ID);
    await switchReader.read(WS, SESSION_ID);
    expect(aborted).toBe(true);
    release(jsonResponse({ calls: [CALL_ROW()] }));
    expect(await pendingCardA).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(switchReader.calls()).toEqual([]);

    stallFirst(jsonResponse({ calls: [] }));
    const pendingWsA = switchReader.read(WS, CARD_ID);
    await switchReader.read(WS_B, CARD_ID);
    release(jsonResponse({ calls: [CALL_ROW()] }));
    expect(await pendingWsA).toMatchObject({ applied: false, discardReason: "scope_mismatch" });

    const releases: Array<(res: Response) => void> = [];
    stubFetch(() => jsonResponse({ calls: [CALL_ROW()] }));
    await switchReader.read(WS, CARD_ID);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { releases.push(r); })));
    const pendingDirect = listDevCredentialCalls(WS, CARD_ID);
    const pendingSession = switchReader.read(WS, CARD_ID);
    nextSessionEpoch();
    expect(switchReader.calls()).toEqual([]);
    for (const r of releases) r(jsonResponse({ calls: [CALL_ROW()] }));
    await expect(pendingDirect).rejects.toMatchObject({ name: "AbortError" });
    expect(await pendingSession).toMatchObject({ applied: false, discardReason: "session_mismatch" });
    expect(switchReader.calls()).toEqual([]);
  });
});

describe("member-wide developer credential revoke (#7878, ADR-0216 D25)", () => {
  const GUEST_ID = "019f9b10-0000-7000-8000-00000000b003";
  const CARD_2_ID = "019f9b10-0000-7000-8000-00000000c003";
  const CARD_3_ID = "019f9b10-0000-7000-8000-00000000c004";
  const MEMBER_REVOKED = {
    memberId: SEOYEON,
    revokedTokens: 4,
    revokedPendingLogins: 2,
  };

  it("builds a closed { memberId } body and rejects empty input before fetch", async () => {
    installHost();
    const seen = stubFetch(() => jsonResponse(MEMBER_REVOKED));
    const body = buildRevokeMemberDevCredentialsBody(SEOYEON);
    expect(body).toEqual({ memberId: SEOYEON });
    expect(Object.keys(body)).toEqual(["memberId"]);
    expect(buildRevokeMemberDevCredentialsBody(`  ${SEOYEON}  `)).toEqual({ memberId: SEOYEON });

    expect(() => buildRevokeMemberDevCredentialsBody("")).toThrow(RangeError);
    expect(() => buildRevokeMemberDevCredentialsBody("   ")).toThrow(RangeError);
    expect(await caught(revokeMemberDevCredentials(WS, "   "))).toBeInstanceOf(RangeError);
    expect(seen).toHaveLength(0);
  });

  it("sends one POST with only memberId and zero DELETE calls even for a member with three live connections", async () => {
    installHost();
    const threeConnections = [
      { ...CARD, id: CARD_2_ID, memberId: SEOYEON, name: "workstation-a" },
      { ...CARD, id: CARD_3_ID, memberId: SEOYEON, name: "workstation-b" },
      SESSION,
      CARD,
    ];
    let step = 0;
    const seen = stubFetch(() => {
      step += 1;
      return step === 1 ? jsonResponse({ credentials: threeConnections }) : jsonResponse(MEMBER_REVOKED);
    });

    const listed = await listDevCredentials(WS, { all: true });
    expect(listed.filter((row) => row.memberId === SEOYEON)).toHaveLength(3);

    const result = await revokeMemberDevCredentials(WS, SEOYEON);
    expect(result).toEqual(MEMBER_REVOKED);
    expect(seen).toHaveLength(2);
    expect(seen.filter((req) => req.method === "DELETE")).toHaveLength(0);
    expect(seen[1]).toEqual({
      url: `https://oort.test/v1/workspaces/${WS}/dev-access/credentials/revoke-member`,
      method: "POST",
      body: { memberId: SEOYEON },
      cache: "no-store",
    });
    expect(Object.keys(seen[1]?.body as object)).toEqual(["memberId"]);
  });

  it("encodes workspaceId in the path and keeps per-credential DELETE separate", async () => {
    installHost();
    let step = 0;
    const seen = stubFetch(() => {
      step += 1;
      return step === 1 ? jsonResponse(MEMBER_REVOKED) : jsonResponse(REVOKED);
    });

    await revokeMemberDevCredentials("ws/odd id", SEOYEON);
    await revokeDevCredential("ws/odd id", CARD_ID);

    expect(seen[0]?.url).toBe(
      "https://oort.test/v1/workspaces/ws%2Fodd%20id/dev-access/credentials/revoke-member"
    );
    expect(seen[0]?.method).toBe("POST");
    expect(seen[1]?.url).toBe(
      `https://oort.test/v1/workspaces/ws%2Fodd%20id/dev-access/credentials/${CARD_ID}`
    );
    expect(seen[1]?.method).toBe("DELETE");
  });

  it("validates memberId case-insensitively, requires non-negative integer counts, and drops extra fields", () => {
    expect(parseRevokeMemberDevCredentials(MEMBER_REVOKED, SEOYEON)).toEqual(MEMBER_REVOKED);
    expect(
      parseRevokeMemberDevCredentials(
        { memberId: SEOYEON.toLowerCase(), revokedTokens: 0, revokedPendingLogins: 0, extra: "drop" },
        SEOYEON.toUpperCase()
      )
    ).toEqual({ memberId: SEOYEON.toLowerCase(), revokedTokens: 0, revokedPendingLogins: 0 });
  });

  it.each([
    ["mismatched memberId", { ...MEMBER_REVOKED, memberId: DOHYUN }],
    ["missing memberId", omit(MEMBER_REVOKED, "memberId")],
    ["empty memberId", { ...MEMBER_REVOKED, memberId: "" }],
    ["missing revokedTokens", omit(MEMBER_REVOKED, "revokedTokens")],
    ["missing revokedPendingLogins", omit(MEMBER_REVOKED, "revokedPendingLogins")],
    ["negative revokedTokens", { ...MEMBER_REVOKED, revokedTokens: -1 }],
    ["negative revokedPendingLogins", { ...MEMBER_REVOKED, revokedPendingLogins: -1 }],
    ["fractional revokedTokens", { ...MEMBER_REVOKED, revokedTokens: 1.5 }],
    ["fractional revokedPendingLogins", { ...MEMBER_REVOKED, revokedPendingLogins: 0.5 }],
    ["string revokedTokens", { ...MEMBER_REVOKED, revokedTokens: "4" }],
    ["boolean revokedPendingLogins", { ...MEMBER_REVOKED, revokedPendingLogins: false }],
    ["unsafe integer revokedTokens", { ...MEMBER_REVOKED, revokedTokens: Number.MAX_SAFE_INTEGER + 1 }],
    ["null payload", null],
  ])("refuses member revoke response with %s", (_name, payload) => {
    expect(() => parseRevokeMemberDevCredentials(payload, SEOYEON)).toThrow(WireShapeError);
  });

  it("returns 0 and 0 on a repeat without summing into the first result", async () => {
    installHost();
    const answers = [
      MEMBER_REVOKED,
      { memberId: SEOYEON, revokedTokens: 0, revokedPendingLogins: 0 },
      { memberId: SEOYEON, revokedTokens: 1, revokedPendingLogins: 1 },
    ];
    let index = 0;
    const seen = stubFetch(() => jsonResponse(answers[index++] ?? answers[1]));

    const first = await revokeMemberDevCredentials(WS, SEOYEON);
    const second = await revokeMemberDevCredentials(WS, SEOYEON);
    const third = await revokeMemberDevCredentials(WS, SEOYEON);

    expect(first).toEqual({ memberId: SEOYEON, revokedTokens: 4, revokedPendingLogins: 2 });
    expect(second).toEqual({ memberId: SEOYEON, revokedTokens: 0, revokedPendingLogins: 0 });
    expect(third).toEqual({ memberId: SEOYEON, revokedTokens: 1, revokedPendingLogins: 1 });
    expect(seen).toHaveLength(3);
    expect(seen.every((req) => req.method === "POST")).toBe(true);
  });

  it.each([
    ["revoked admin permission (403)", 403, { error: { message: "workspace admin required" } }, "forbidden"],
    ["revoked session (401)", 401, { error: { message: "invalid or expired token" } }, "unauthorized"],
    ["developer token caller (403)", 403, { error: { message: "no", code: "dev_route_not_allowed" } }, "forbidden"],
    ["guest caller (403)", 403, { error: { message: "workspace admin required" } }, "forbidden"],
    [
      "same-rank or self target (403)",
      403,
      { error: { message: "not permitted to revoke this member's developer credentials" } },
      "forbidden",
    ],
    ["invalid body or workspace (400)", 400, { error: { message: "invalid memberId" } }, "invalid"],
  ])("never treats %s as success and never retries", async (_label, status, body, kind) => {
    installHost();
    const seen = stubFetch(() => jsonResponse(body, status));
    const error = await caught(revokeMemberDevCredentials(WS, SEOYEON));
    expect(error).toBeInstanceOf(ApiError);
    expect(devAccessError(error)).toEqual({ kind });
    expect(seen).toHaveLength(1);
  });

  it("refuses a 200 response for a different member and never auto-retries on disconnect or 503", async () => {
    installHost();
    const wrongMemberSeen = stubFetch(() => jsonResponse({ ...MEMBER_REVOKED, memberId: DOHYUN }));
    expect(await caught(revokeMemberDevCredentials(WS, SEOYEON))).toBeInstanceOf(WireShapeError);
    expect(wrongMemberSeen).toHaveLength(1);

    const dropFetch = vi.fn(async () => {
      throw new TypeError("connection dropped");
    });
    vi.stubGlobal("fetch", dropFetch);
    const dropError = await caught(revokeMemberDevCredentials(WS, SEOYEON));
    expect(dropError).toBeInstanceOf(NetworkError);
    expect(devAccessError(dropError)).toEqual({ kind: "network" });
    expect(dropFetch).toHaveBeenCalledTimes(1);

    const truncatedSeen = stubFetch(() => new Response('{"memberId":', { status: 200 }));
    expect(await caught(revokeMemberDevCredentials(WS, SEOYEON))).toBeInstanceOf(WireShapeError);
    expect(truncatedSeen).toHaveLength(1);

    const busySeen = stubFetch(() =>
      jsonResponse({ error: { message: "membership change in progress" } }, 503, { "Retry-After": "4" })
    );
    const busyError = await caught(revokeMemberDevCredentials(WS, SEOYEON));
    expect(busyError).toBeInstanceOf(ApiError);
    expect(devAccessError(busyError)).toEqual({ kind: "busy", retryAfterSeconds: 4 });
    expect(busySeen).toHaveLength(1);
  });

  it("contrasts permission-revocation-first refusal against a repeat and preserves guest/channel scope boundaries", async () => {
    installHost();
    // Permission revocation finishes first -> 403 refusal stays a failure on both attempts (never 0/0 success).
    const deniedSeen = stubFetch(() => jsonResponse({ error: { message: "workspace admin required" } }, 403));
    const deniedFirst = await caught(revokeMemberDevCredentials(WS, SEOYEON));
    const deniedSecond = await caught(revokeMemberDevCredentials(WS, SEOYEON));
    expect(deniedFirst).toBeInstanceOf(ApiError);
    expect(deniedSecond).toBeInstanceOf(ApiError);
    expect(devAccessError(deniedFirst).kind).toBe("forbidden");
    expect(devAccessError(deniedSecond).kind).toBe("forbidden");
    expect(deniedSeen).toHaveLength(2);

    // Guest read-only / restricted channel row keeps only server-permitted scopes (no archived/private channel IDs),
    // and revoking that guest member sends only { memberId }.
    const guestRow = {
      ...CARD,
      id: CARD_2_ID,
      memberId: GUEST_ID,
      scopes: READ_SCOPES,
      cappedScopes: ["dev:messages:write"],
      channelRestricted: true,
    };
    let step = 0;
    const scopeSeen = stubFetch(() => {
      step += 1;
      if (step === 1) return jsonResponse({ credentials: [guestRow] });
      return jsonResponse({ memberId: GUEST_ID, revokedTokens: 1, revokedPendingLogins: 1 });
    });
    const rows = await listDevCredentials(WS, { all: true });
    expect(rows).toEqual([guestRow]);
    expect("channelIds" in (rows[0] ?? {})).toBe(false);
    expect(await revokeMemberDevCredentials(WS, GUEST_ID)).toEqual({
      memberId: GUEST_ID,
      revokedTokens: 1,
      revokedPendingLogins: 1,
    });
    expect(scopeSeen[1]?.body).toEqual({ memberId: GUEST_ID });
    expect(scopeSeen.filter((req) => req.method === "DELETE")).toHaveLength(0);
  });
});
