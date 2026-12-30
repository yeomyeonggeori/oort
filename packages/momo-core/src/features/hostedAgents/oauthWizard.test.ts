import { afterEach, expect, it, vi } from "vitest";
import { coreHost, installCoreHost, resetCoreHost } from "../../runtime/host";
import { createHostedOauthConnection, hostedOauthChecker } from "./api";
import type { HostedAgentConnection } from "./model";
import { HOSTED_OAUTH_CODE_MS, hostedOauthPoll, hostedOauthPollDelay, hostedOauthWizard as wizard } from "./oauthWizard";

const connection = {
  id: "00000000-0000-4000-8000-000000000001",
  agentMemberId: "00000000-0000-4000-8000-000000000002",
  status: "pairing_pending", authMode: "oauth", audience: "/v1/mcp/agent-port",
  approvedChannelIds: [], approvedScopes: [], createdAtMs: 100_000, updatedAtMs: 100_000,
} as const satisfies HostedAgentConnection;

// OpenAPI CreateHostedOauthAgentConnectionResponse (201)
const created = { connection, authorizationExpiresAtMs: 900_000 };
const input = { displayName: "Test", handle: "test" };

function serve(...responses: unknown[]) {
  installCoreHost({ ...coreHost(), apiBase: () => "https://api.test", buildMode: () => "test" });
  const fetch = vi.fn(async (_url: string, init: RequestInit) =>
    new Response(JSON.stringify(responses.shift()), { status: init.method === "POST" ? 201 : 200 }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetCoreHost();
});

it("posts only OAuth fields and never propagates or logs credentials", async () => {
  const logs = (["log", "info", "debug", "warn", "error"] as const).map(key =>
    vi.spyOn(console, key).mockImplementation(() => {}));
  const extra = { pairingCredential: "sentinel", access_token: "sentinel" };
  const fetch = serve(created, { ...created, ...extra, connection: { ...connection, ...extra } });
  const expected = { ...created, connection: { ...connection, authorizationExpiresAtMs: 900_000 } };
  expect(await createHostedOauthConnection("ws", input)).toEqual(expected);
  const result = await createHostedOauthConnection("ws", { ...input, ...extra });
  expect(result).toEqual(expected);
  expect(fetch.mock.calls[1][0]).toBe("https://api.test/v1/workspaces/ws/hosted-agent-connections");
  expect(fetch.mock.calls[1][1].method).toBe("POST");
  expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({ ...input, authMode: "oauth" });
  expect(JSON.stringify(wizard({ connection: result.connection, nowMs: 100_000 }))).not.toContain("sentinel");
  for (const log of logs) expect(log).not.toHaveBeenCalled();
});

it("keeps refusal status without passing through error text or inventing a code", async () => {
  const fetch = serve();
  const error = { message: "sentinel", code: ["sentinel"] };
  fetch.mockResolvedValue(new Response(JSON.stringify({ error }), { status: 403 }));
  await expect(createHostedOauthConnection("ws", input)).rejects.toMatchObject({
    status: 403, message: "HTTP 403", code: undefined,
  });
  fetch.mockResolvedValue(new Response("sentinel"));
  await expect(hostedOauthChecker("ws", connection)()).rejects.toMatchObject({ name: "WireShapeError" });
});

it("keeps the refusal code on create and the retry delay on polling", async () => {
  const fetch = serve();
  const error = { message: "sentinel", code: "oauth_disabled" };
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error }), { status: 400 }));
  await expect(createHostedOauthConnection("ws", input)).rejects.toMatchObject({
    status: 400, message: "HTTP 400", code: error.code,
  });
  fetch.mockResolvedValueOnce(new Response("sentinel", {
    status: 429, headers: { "Retry-After": "17" },
  }));
  await expect(hostedOauthChecker("ws", connection)()).rejects.toMatchObject({
    status: 429, message: "HTTP 429", retryAfterSeconds: 17,
  });
});

it.each([
  { connection, pairingExpiresAtMs: 900_000 },
  { ...created, connection: { ...connection, authMode: "static_bearer" } },
  { ...created, connection: { ...connection, status: "active" } },
])("rejects a non-OA1 creation %#", async wire => {
  serve(wire);
  await expect(createHostedOauthConnection("ws", input)).rejects.toMatchObject({ name: "WireShapeError" });
});

it("shares one GET, retains known time, releases failures and reads fresh status", async () => {
  const fetch = serve({ connection }, { connection: { ...connection, id: "other" } },
    { connection: { ...connection, authorizationExpiresAtMs: 950_000 } },
    { connection: { ...connection, status: "active", pairingCredential: "sentinel" } });
  const check = hostedOauthChecker("ws", { ...connection, authorizationExpiresAtMs: 900_000 });
  const first = check();
  expect(check()).toBe(first);
  expect(await first).toEqual({ ...connection, authorizationExpiresAtMs: 900_000 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(`https://api.test/v1/workspaces/ws/hosted-agent-connections/${connection.id}`);
  expect(fetch.mock.calls[0][1].method ?? "GET").toBe("GET");
  await expect(check()).rejects.toMatchObject({ name: "WireShapeError" });
  expect(await check()).toEqual({ ...connection, authorizationExpiresAtMs: 950_000 });
  expect(await check()).toEqual({ ...connection, status: "active" });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("X-1 offers address first only when available and delegates credential", () => {
  expect(wizard({ oauthAvailable: true })).toEqual({
    step: "method", primary: "continue", canGoBack: false, methods: ["address", "credential"],
    check: "ready", canContinue: true,
  });
  expect(wizard({ oauthAvailable: false, method: "address" })).toMatchObject({ methods: ["credential"] });
  expect(wizard({ oauthAvailable: true, method: "credential" })).toEqual({ step: "credential" });
  const name = { oauthAvailable: true, method: "address" } as const;
  expect(wizard(name)).toEqual({ step: "name", primary: "getAddress", canGoBack: true });
  expect(wizard({ ...name, creating: true }).canGoBack).toBe(false);
});

it("X-2 switches primary after copying; X-3 resumes with an estimate", () => {
  const state = { connection, nowMs: 240_000 };
  expect(wizard({ ...state, address: "copy" })).toMatchObject({ step: "address", primary: "copy", canGoBack: false });
  expect(wizard({ ...state, address: "copied" })).toMatchObject({ primary: "pasted", canGoBack: false });
  expect(wizard(state)).toMatchObject({
    step: "waiting", primary: "check", canGoBack: false, minutes: 12, seconds: 40,
    deadline: { expiresAtMs: 1_000_000, estimated: true },
  });
});

it.each([
  [120_000, 2, 0, false], [72_000, 1, 12, true], [60_000, 1, 0, true],
  [59_000, 0, 59, true], [1, 0, 1, true], [0, 0, 0, false], [-1, 0, 0, false],
] as const)("X-3 / X-5 server deadline with %i ms left", (left, minutes, seconds, soon) => {
  expect(wizard({
    connection: { ...connection, authorizationExpiresAtMs: 900_000 }, nowMs: 900_000 - left,
  })).toMatchObject({
    minutes, seconds, soon, deadline: { expiresAtMs: 900_000, estimated: false },
    step: left > 0 ? "waiting" : "expired", primary: left > 0 ? "check" : "restart", canGoBack: false,
  });
});

it("does not extend the countdown or revive an expired address on rollback", () => {
  expect(wizard({ connection, nowMs: 0 })).toMatchObject({ minutes: 15, seconds: 0 });
  expect(wizard({ connection, nowMs: 0, previousNowMs: 940_000 })).toMatchObject({ minutes: 1, seconds: 0 });
  expect(wizard({ connection, nowMs: 0, previousNowMs: 1_000_000, address: "copy" })).toMatchObject({ step: "expired" });
});

it.each([
  ["detected", [], "finishing", "close"], ["active", [], "connected", "close"],
  ["active", ["channel"], "connected", "openChannel"], ["expired", [], "expired", "restart"],
] as const)("X-4 / X-5 respects %s", (status, channels, step, primary) => {
  expect(wizard({
    connection: { ...connection, status, approvedChannelIds: [...channels] },
    nowMs: status === "expired" ? 100_000 : 1_100_000,
  })).toMatchObject({ step, primary, canGoBack: false });
});

it("X-1b holds the method page with nothing to pick; X-1d leaves only the credential path (#6952)", () => {
  expect(wizard({ oauthAvailable: false, check: "reading" })).toMatchObject({
    step: "method", check: "reading", canContinue: false, methods: [],
  });
  expect(wizard({ oauthAvailable: false, check: "failed" })).toMatchObject({
    step: "method", check: "failed", canContinue: true, methods: ["credential"],
  });
  // A server answer wins over a stale reading or failure.
  expect(wizard({ oauthAvailable: true, check: "failed" })).toMatchObject({
    step: "method", check: "ready", methods: ["address", "credential"],
  });
  expect(wizard({ oauthAvailable: false, check: "failed", method: "credential" })).toEqual({ step: "credential" });
});

it("reads every 5 seconds while a visible open wait lasts, and the consent deadline is the cap (#6952)", () => {
  expect(hostedOauthPoll).toEqual({ intervalMs: 5_000 });
  expect(hostedOauthPollDelay("waiting", true, true)).toBe(5_000);
  expect(hostedOauthPollDelay("finishing", true, true)).toBe(5_000);
  expect(hostedOauthPollDelay("waiting", false, true)).toBe(0);
  expect(hostedOauthPollDelay("waiting", true, false)).toBe(0);
  expect(hostedOauthPollDelay("connected", true, true)).toBe(0);
  expect(hostedOauthPollDelay("address", true, true)).toBe(0);
  // No attempt cap: the last millisecond before the deadline still reads, the deadline itself does not.
  const due = { ...connection, authorizationExpiresAtMs: 900_000 };
  expect(hostedOauthPollDelay(wizard({ connection: due, nowMs: 899_999 }).step, true, true)).toBe(5_000);
  expect(hostedOauthPollDelay(wizard({ connection: due, nowMs: 900_000 }).step, true, true)).toBe(0);
});

it("a flow without a 'pasted' button reads on the address page too (#8092)", () => {
  expect(hostedOauthPollDelay("address", true, true, true)).toBe(5_000);
  expect(hostedOauthPollDelay("address", true, false, true)).toBe(0);
  expect(hostedOauthPollDelay("name", true, true, true)).toBe(0);
});

it("an approval whose code was never exchanged runs out, because the server leaves it as detected (#8092)", () => {
  const detected = { ...connection, status: "detected", updatedAtMs: 200_000 } as const;
  const at = (nowMs: number) => wizard({ connection: detected, nowMs });
  expect(HOSTED_OAUTH_CODE_MS).toBe(600_000);
  expect(at(799_999)).toMatchObject({ step: "finishing", lapsed: false });
  expect(at(800_000)).toMatchObject({ step: "finishing", lapsed: true });
});
