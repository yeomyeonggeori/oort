import { afterEach, describe, expect, it, vi } from "vitest";
import { canReadTeamProfileChangedNotice, createAgentOwnerNotificationsReader, isTeamProfileNoticeCandidate, selectTeamProfileChangedNotification } from "../features/agents/ownerNotifications";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  AGENT_OWNER_NOTIFICATION_ACTIONS, AGENT_OWNER_NOTIFICATION_DEFAULT_LIMIT, ApiError,
  agentOwnerNotificationsFromWire, listAgentOwnerNotifications, markAgentOwnerNotificationRead, type ListAgentOwnerNotificationsOptions,
} from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const AGENT_1 = "00000000-0000-7000-8000-000000000101", AGENT_2 = "00000000-0000-7000-8000-000000000102";
const OWNER = "00000000-0000-7000-8000-000000000201", ADMIN = "00000000-0000-7000-8000-000000000202";
const AUDIT = "00000000-0000-7000-8000-000000000301", NOTE_1 = "00000000-0000-7000-8000-0000000004a1", NOTE_OLD = "00000000-0000-7000-8000-0000000004b0";

const row = (overrides: Record<string, unknown> = {}) => ({
  id: NOTE_1, workspaceId: WS_A, agentMemberId: AGENT_1, actorMemberId: ADMIN,
  action: "profile_changed", auditLogId: AUDIT,
  summaryLine: "  관리자가 팀봇 이름을 바꿨어요: 옛이름 -> 새이름  ",
  createdAtMs: 1734700000000, ...overrides,
});
// Read a repository file in Vitest only, as in features/settings/linkDiagnostics.server.test.ts.
const nodeModule = (name: string) => import(/* @vite-ignore */ name) as Promise<{
  readFileSync(path: URL, encoding: "utf8"): string;
}>;
const { readFileSync } = await nodeModule("node:fs");
// eslint-disable-next-line no-restricted-syntax
const OPENAPI = new URL("../../../../docs/api/openapi.yaml", (import.meta as unknown as { url: string }).url);

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setupHost(initialMemberId = OWNER, initialWorkspaceId = WS_A) {
  let token: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null =
    { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "u1", displayName: "Owner" };
  const session: SessionPort = {
    getAccessToken: () => token, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {},
    clearSession: () => { token = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return {
    switchAccount(nextId: string, nextWs = WS_A) {
      token = "at-2"; refresh = "rt-2";
      member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "Admin" };
      nextSessionEpoch();
    },
  };
}

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("listAgentOwnerNotifications (#7829)", () => {
  it("keeps server default 50 when omitted, supports agentMemberId and limit 1..200, and sends 0 recipient params", async () => {
    setupHost();
    const urls: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      urls.push(new URL(String(input)));
      return jsonRes({ notifications: [] });
    }));
    expect(AGENT_OWNER_NOTIFICATION_DEFAULT_LIMIT).toBe(50);
    await listAgentOwnerNotifications(WS_A.toUpperCase());
    await listAgentOwnerNotifications(WS_A, { agentMemberId: AGENT_1.toUpperCase(), limit: 1 });
    await listAgentOwnerNotifications(WS_A, { limit: 200 });
    await listAgentOwnerNotifications(WS_A, { limit: 0 });
    await listAgentOwnerNotifications(WS_A, { limit: 999 });
    await listAgentOwnerNotifications(WS_A, {
      recipientMemberId: OWNER, recipientId: OWNER, ownerId: OWNER,
    } as ListAgentOwnerNotificationsOptions);

    expect(urls.map((u) => u.pathname + u.search)).toEqual([
      `/v1/workspaces/${WS_A}/agent-owner-notifications?include=invite`,
      `/v1/workspaces/${WS_A}/agent-owner-notifications?include=invite&agentMemberId=${AGENT_1}&limit=1`,
      `/v1/workspaces/${WS_A}/agent-owner-notifications?include=invite&limit=200`,
      `/v1/workspaces/${WS_A}/agent-owner-notifications?include=invite&limit=1`,
      `/v1/workspaces/${WS_A}/agent-owner-notifications?include=invite&limit=200`,
      `/v1/workspaces/${WS_A}/agent-owner-notifications?include=invite`,
    ]);
    for (const url of urls) expect([...url.searchParams.keys()].every((k) => k === "include" || k === "agentMemberId" || k === "limit")).toBe(true);
    await expect(listAgentOwnerNotifications(WS_A, { limit: Number.NaN })).rejects.toThrow(RangeError);
  });

  // #8079: a row with an unknown action is skipped, so this list may not fall behind the API document. The
  // server and the database are held to the same document by momo-server's `agent_invite_gates.rs`.
  it("knows exactly the actions the API document lists", () => {
    const schema = /\n {4}AgentOwnerNotification:\n([\s\S]*?)\n\n/.exec(readFileSync(OPENAPI, "utf8"));
    const listed = /enum: \[([^\]]+)\]/.exec(schema?.[1] ?? "")?.[1].split(",").map((word) => word.trim());
    expect([...AGENT_OWNER_NOTIFICATION_ACTIONS].sort()).toEqual(listed?.sort());
  });

  it("parses all 9 actions with/without readAtMs, dedupes identical ids, and keeps summaryLine verbatim", () => {
    const rawLine = "  관리자가 팀봇 프로필을 바꿨어요: 소개 수정  ";
    const items = AGENT_OWNER_NOTIFICATION_ACTIONS.map((action, i) =>
      row({
        id: `00000000-0000-7000-8000-0000000005a${i}`, action, summaryLine: rawLine,
        ...(i % 2 === 0 ? { readAtMs: 1734700000100 + i } : i === 1 ? { readAtMs: null } : {}),
      })
    );
    const dupUpper = row({ id: items[0].id.toUpperCase(), action: "profile_changed", summaryLine: "rewritten-ignored" });
    const parsed = agentOwnerNotificationsFromWire({ notifications: [...items, dupUpper] }, { workspaceId: WS_A });
    expect(parsed).toHaveLength(9);
    expect(parsed.map((n) => n.action)).toEqual([...AGENT_OWNER_NOTIFICATION_ACTIONS]);
    expect(parsed[0].readAtMs).toBe(1734700000100);
    expect("readAtMs" in parsed[1]).toBe(false);
    expect("readAtMs" in parsed[3]).toBe(false);
    expect(parsed[0].summaryLine).toBe(rawLine);

    // A newer server's action costs that one row; a broken row still refuses the whole list (ADR-0162 증보 18 IV7).
    expect(agentOwnerNotificationsFromWire({ notifications: [row({ action: "renamed", id: NOTE_OLD }), row()] }).map((n) => n.id)).toEqual([NOTE_1]);
    expect(() => agentOwnerNotificationsFromWire({ notifications: [row({ action: undefined })] })).toThrow(WireShapeError);
    expect(() => agentOwnerNotificationsFromWire({ notifications: [row({ readAtMs: "123" })] })).toThrow(WireShapeError);
    expect(() => agentOwnerNotificationsFromWire({ notifications: [row({ summaryLine: "" })] })).toThrow(WireShapeError);
    expect(() => agentOwnerNotificationsFromWire({})).toThrow(WireShapeError);
  });

  // ADR-0162 증보 18 IV7: the inbox row and the band can only go where the row says.
  it("carries the invite and channel of an invite row, and leaves them out when the server does", () => {
    const [entered, plain] = agentOwnerNotificationsFromWire({ notifications: [
      row({ id: NOTE_OLD, action: "invite_entered", inviteId: AUDIT.toUpperCase(), channelId: OWNER }), row(),
    ] });
    expect(entered).toMatchObject({ inviteId: AUDIT, channelId: OWNER });
    expect("inviteId" in plain || "channelId" in plain).toBe(false);
    expect(() => agentOwnerNotificationsFromWire({ notifications: [row({ inviteId: 3 })] })).toThrow(WireShapeError);
  });

  it("marks one of my notices read with an empty POST, and a refusal is thrown", async () => {
    setupHost();
    const calls: { path: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ path: new URL(String(input)).pathname, init });
      return calls.length === 1 ? new Response(null, { status: 204 }) : jsonRes({ error: { code: "not_found", message: "x" } }, 404);
    }));
    await markAgentOwnerNotificationRead(WS_A.toUpperCase(), NOTE_1.toUpperCase());
    expect(calls[0]).toMatchObject({ path: `/v1/workspaces/${WS_A}/agent-owner-notifications/${NOTE_1}/read`, init: { method: "POST" } });
    expect(calls[0]!.init.body ?? null).toBeNull();
    await expect(markAgentOwnerNotificationRead(WS_A, NOTE_1)).rejects.toMatchObject({ status: 404 });
  });

  it("returns owner rows cleanly, emits 0 rows for empty non-owner/guest/other-workspace replies, and blocks cross-workspace mix", async () => {
    setupHost(OWNER, WS_A);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ notifications: [row()] })));
    const ownerReader = createAgentOwnerNotificationsReader();
    await ownerReader.read(WS_A);
    expect(ownerReader.notifications()).toEqual([expect.objectContaining({ id: NOTE_1, action: "profile_changed", summaryLine: row().summaryLine })]);

    setupHost(ADMIN, WS_A);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ notifications: [] })));
    const emptyReader = createAgentOwnerNotificationsReader();
    await emptyReader.read(WS_A);
    expect(emptyReader.notifications()).toEqual([]);

    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ notifications: [row(), row({ id: "00000000-0000-7000-8000-000000000402", workspaceId: WS_B })] })));
    await expect(listAgentOwnerNotifications(WS_A)).rejects.toThrow(WireShapeError);
    expect(() => agentOwnerNotificationsFromWire({ notifications: [row({ workspaceId: WS_B })] }, { workspaceId: WS_A })).toThrow(WireShapeError);
    expect(() => agentOwnerNotificationsFromWire({ notifications: [row({ agentMemberId: AGENT_2 })] }, { workspaceId: WS_A, agentMemberId: AGENT_1 })).toThrow(WireShapeError);
  });

  it("blocks late 200s started before permission revocation, account switch, or workspace switch", async () => {
    const host = setupHost(OWNER, WS_A);
    let releaseStale!: (res: Response) => void, call = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1
      ? new Promise<Response>((resolve) => { releaseStale = resolve; })
      : Promise.resolve(jsonRes({ code: "forbidden", message: "revoked" }, 403)))));
    const reader = createAgentOwnerNotificationsReader();
    const staleRevoke = reader.read(WS_A);
    const denied = await reader.read(WS_A);
    expect(denied.state.status).toBe("denied");
    expect(denied.state.error).toBeInstanceOf(ApiError);
    expect(reader.notifications()).toEqual([]);
    releaseStale(jsonRes({ notifications: [row()] }));
    expect(await staleRevoke).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(reader.notifications()).toEqual([]);

    const switchReleases: Array<(res: Response) => void> = [];
    const switchReader = createAgentOwnerNotificationsReader();
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ notifications: [row()] })));
    await switchReader.read(WS_A);
    expect(switchReader.notifications()).toHaveLength(1);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { switchReleases.push(resolve); })));
    const pendingDirect = listAgentOwnerNotifications(WS_A);
    const pendingSwitch = switchReader.read(WS_A);
    host.switchAccount(ADMIN, WS_B);
    expect(switchReader.notifications()).toEqual([]);
    for (const release of switchReleases) release(jsonRes({ notifications: [row()] }));
    await expect(pendingDirect).rejects.toMatchObject({ name: "AbortError" });
    expect(await pendingSwitch).toMatchObject({ applied: false, discardReason: "session_mismatch" });
    expect(switchReader.notifications()).toEqual([]);

    let releaseWsA!: (res: Response) => void;
    let wsCalls = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++wsCalls === 1 ? new Promise<Response>((resolve) => { releaseWsA = resolve; }) : Promise.resolve(jsonRes({ notifications: [] })))));
    const wsReader = createAgentOwnerNotificationsReader();
    const pendingWsA = wsReader.read(WS_A);
    await wsReader.read(WS_B);
    releaseWsA(jsonRes({ notifications: [row()] }));
    expect(await pendingWsA).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(wsReader.notifications()).toEqual([]);
  });

  it("enforces live co-managing owner eligibility, selects single latest deduped profile_changed, and isolates viewer/archived/guest scopes (#7902)", async () => {
    const team = { id: AGENT_1, ownerHumanId: OWNER, classification: "team" as const, classificationStatus: "classified" as const };
    const liveOwner = { agentId: AGENT_1, classification: "team" as const, classificationStatus: "classified" as const, owner: { id: OWNER } };
    const transferred = { ...liveOwner, owner: undefined };
    expect(isTeamProfileNoticeCandidate({ id: OWNER, kind: "human", role: "member" }, team)).toBe(true);
    expect([
      canReadTeamProfileChangedNotice({ id: OWNER.toUpperCase(), kind: "human", role: "member" }, team, liveOwner),
      canReadTeamProfileChangedNotice({ id: ADMIN, kind: "human", role: "admin" }, { ...team, ownerHumanId: ADMIN }, { ...liveOwner, owner: { id: ADMIN } }),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, team, transferred),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, team, null),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, team, { ...liveOwner, owner: { id: ADMIN } }),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, team, { ...liveOwner, agentId: AGENT_2 }),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, team, { ...liveOwner, classification: "personal" }),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, team, { ...liveOwner, classificationStatus: "pending" }),
      canReadTeamProfileChangedNotice({ id: ADMIN, kind: "human", role: "admin" }, team, liveOwner),
      canReadTeamProfileChangedNotice({ id: ADMIN, kind: "human", role: "owner" }, team, liveOwner),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "guest" }, team, liveOwner),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: undefined }, team, liveOwner),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "agent", role: "member" }, team, liveOwner),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, { ...team, ownerHumanId: undefined }, liveOwner),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, { ...team, classification: "personal" }, liveOwner),
      canReadTeamProfileChangedNotice({ id: OWNER, kind: "human", role: "member" }, { ...team, classificationStatus: "pending" }, liveOwner),
    ]).toEqual([true, true, false, false, false, false, false, false, false, false, false, false, false, false, false, false]);
    expect(NOTE_1.toUpperCase()).not.toBe(NOTE_1);
    const parsed = agentOwnerNotificationsFromWire({ notifications: [
      row({ id: "00000000-0000-7000-8000-000000000499", action: "archived", summaryLine: "보관 알림", createdAtMs: 1734700009000 }),
      row({ id: "00000000-0000-7000-8000-000000000498", agentMemberId: AGENT_2, summaryLine: "타 에이전트", createdAtMs: 1734700008000 }),
      row({ id: "00000000-0000-7000-8000-000000000497", actorMemberId: OWNER, summaryLine: "자기 변경", createdAtMs: 1734700007000 }),
      row({ id: NOTE_OLD, summaryLine: "이전 변경", createdAtMs: 1734700000500 }),
      row({ id: NOTE_1, createdAtMs: 1734700001000 }), row({ id: NOTE_1.toUpperCase(), summaryLine: "중복-무시", createdAtMs: 1734700005000 }),
    ] }, { workspaceId: WS_A });
    expect(selectTeamProfileChangedNotification(parsed, AGENT_1, OWNER)).toMatchObject({ id: NOTE_1, action: "profile_changed", summaryLine: row().summaryLine });
    setupHost(OWNER, WS_A);
    let releaseFirst!: (res: Response) => void;
    let calls = 0;
    const urls: URL[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      urls.push(new URL(String(input)));
      return ++calls === 1 ? new Promise<Response>((r) => { releaseFirst = r; }) : Promise.resolve(jsonRes({ notifications: [row()] }));
    }));
    const reader = createAgentOwnerNotificationsReader();
    const pendingOwner = reader.read(WS_A, { agentMemberId: AGENT_1, viewerMemberId: OWNER });
    await reader.read(WS_A, { agentMemberId: AGENT_1, viewerMemberId: ADMIN });
    releaseFirst(jsonRes({ notifications: [row()] }));
    expect(await pendingOwner).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(urls.every((u) => ![...u.searchParams.keys()].some((k) => /viewer|recipient|owner/i.test(k)))).toBe(true);
    expect(reader.profileChangedNotice(AGENT_1, OWNER)).toMatchObject({ id: NOTE_1, summaryLine: row().summaryLine });
  });
});
