import { afterEach, describe, expect, it, vi } from "vitest";
import { createTeamAgentArchiveController } from "../features/agents/teamArchive";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  ApiError, archiveTeamAgent, classifyTeamAgentArchiveFailure, isTeamAgentArchived,
  putAgentPause, restoreTeamAgent, teamAgentArchiveLifecycleFromWire,
} from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const AGENT_1 = "00000000-0000-7000-8000-00000000a101", AGENT_2 = "00000000-0000-7000-8000-00000000a102";
const OWNER = "00000000-0000-7000-8000-000000000201", ADMIN = "00000000-0000-7000-8000-000000000202";
const T_ARCHIVED = 1734700001000, T_RESTORED = 1734700009000;
const wire = (overrides: Record<string, unknown> = {}) => ({ agentMemberId: AGENT_1, lifecycleStatus: "archived", paused: false, pausedByAdmin: false, archivedAtMs: T_ARCHIVED, restoredAtMs: null, changed: true, ...overrides });
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);

function setupHost(initialMemberId = ADMIN, initialWorkspaceId = WS_A) {
  let access: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null =
    { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "u1", displayName: "Admin" };
  const session: SessionPort = {
    getAccessToken: () => access, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {},
    clearSession: () => { access = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_B) { access = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "CoOwner" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("team agent archive and restore (#7886)", () => {
  it("verifies same member id, archivedAtMs/restoredAtMs value vs null, never derives archive from paused alone, and keeps putAgentPause intact", async () => {
    setupHost();
    const calls: Array<{ path: string; method: string; cache: unknown; body: unknown }> = [];
    const replies = [
      jsonRes(wire({ agentMemberId: AGENT_1.toUpperCase(), paused: false, archivedAtMs: T_ARCHIVED, restoredAtMs: null, channelIds: ["ch-priv-1"] })),
      jsonRes(wire({ agentMemberId: AGENT_1.toUpperCase(), lifecycleStatus: "active", paused: false, archivedAtMs: null, restoredAtMs: T_RESTORED })),
      jsonRes({ profile: { agentMemberId: AGENT_1, paused: true } }),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { calls.push({ path: new URL(String(input)).pathname, method: String(init?.method), cache: init?.cache, body: init?.body ?? undefined }); return replies.shift()!; }));
    const archived = await archiveTeamAgent(WS_A.toUpperCase(), AGENT_1.toUpperCase());
    const restored = await restoreTeamAgent(WS_A, AGENT_1);
    const pausedProfile = await putAgentPause(WS_A.toUpperCase(), AGENT_1.toUpperCase(), true);
    expect(calls).toEqual([
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/archive`, method: "POST", cache: "no-store", body: undefined },
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/restore`, method: "POST", cache: "no-store", body: undefined },
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/pause`, method: "PUT", cache: undefined, body: JSON.stringify({ paused: true }) },
    ]);
    expect(archived).toEqual({ agentMemberId: AGENT_1, lifecycleStatus: "archived", paused: false, pausedByAdmin: false, archivedAtMs: T_ARCHIVED, restoredAtMs: null, changed: true });
    expect(restored).toEqual({ agentMemberId: AGENT_1, lifecycleStatus: "active", paused: false, pausedByAdmin: false, archivedAtMs: null, restoredAtMs: T_RESTORED, changed: true });
    expect([archived.agentMemberId, isTeamAgentArchived(archived), isTeamAgentArchived(restored), isTeamAgentArchived({ lifecycleStatus: "resting", archivedAtMs: null })]).toEqual([restored.agentMemberId, true, false, false]);
    expect(pausedProfile).toEqual({ agentMemberId: AGENT_1, paused: true });
    for (const [payload, exp] of [
      [wire({ agentMemberId: AGENT_2 }), { agentMemberId: AGENT_1, action: "archive" as const }],
      [wire({ archivedAtMs: null }), { agentMemberId: AGENT_1, action: "archive" as const }],
      [wire({ lifecycleStatus: "resting", paused: true, archivedAtMs: null }), { agentMemberId: AGENT_1, action: "archive" as const }],
      [wire({ lifecycleStatus: "active", paused: false, archivedAtMs: null, restoredAtMs: null, changed: true }), { agentMemberId: AGENT_1, action: "restore" as const }],
      [wire({ lifecycleStatus: "active", paused: false, archivedAtMs: T_ARCHIVED, restoredAtMs: T_RESTORED }), { agentMemberId: AGENT_1, action: "restore" as const }],
      [wire({ lifecycleStatus: "archived", paused: false, pausedByAdmin: true }), undefined],
      [{ agentMemberId: AGENT_1, lifecycleStatus: "archived", paused: false, pausedByAdmin: false, changed: true }, undefined],
    ] as const) expect(() => teamAgentArchiveLifecycleFromWire(payload, exp)).toThrow(WireShapeError);
    await expect(archiveTeamAgent(" ", AGENT_1)).rejects.toThrow(WireShapeError);
  });

  it("uses server response state after restore (active or resting) and sends 0 requests to reopen revoked keys, approvals, or subscriptions", async () => {
    setupHost(OWNER, WS_A);
    const paths: string[] = [];
    const replies = [
      jsonRes(wire({ paused: true, pausedByAdmin: true, archivedAtMs: T_ARCHIVED, restoredAtMs: null, changed: true })),
      jsonRes(wire({ lifecycleStatus: "resting", paused: true, pausedByAdmin: true, archivedAtMs: null, restoredAtMs: T_RESTORED, changed: true })),
      jsonRes(wire({ lifecycleStatus: "active", paused: false, pausedByAdmin: false, archivedAtMs: null, restoredAtMs: T_RESTORED + 5000, changed: true })),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => { paths.push(new URL(String(input)).pathname); return replies.shift()!; }));
    const controller = createTeamAgentArchiveController();
    await controller.archive(WS_A, AGENT_1);
    expect(controller.isArchived()).toBe(true);
    expect(await controller.restore(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "changed", notifiedChange: true });
    expect(controller.result()).toEqual({ agentMemberId: AGENT_1, lifecycleStatus: "resting", paused: true, pausedByAdmin: true, archivedAtMs: null, restoredAtMs: T_RESTORED, changed: true });
    expect([controller.lifecycleStatus(), controller.isArchived()]).toEqual(["resting", false]);
    expect(await controller.restore(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "changed", notifiedChange: true });
    expect([controller.lifecycleStatus(), controller.isArchived()]).toEqual(["active", false]);
    expect(paths).toEqual([`/v1/workspaces/${WS_A}/agents/${AGENT_1}/archive`, `/v1/workspaces/${WS_A}/agents/${AGENT_1}/restore`, `/v1/workspaces/${WS_A}/agents/${AGENT_1}/restore`]);
    expect(paths.some((p) => /key|approval|subscription|connection|plugin|member|pause|wake/i.test(p))).toBe(false);
  });

  it("distinguishes changed=false repeat from authority revocation, guest refusal, and feature-disabled 404 with 0 member deletes/creates", async () => {
    setupHost();
    const methods: Array<{ method: string; path: string }> = [];
    const replies = [
      jsonRes(wire({ changed: true })), jsonRes(wire({ changed: false })),
      jsonRes(wire({ lifecycleStatus: "active", paused: false, archivedAtMs: null, restoredAtMs: T_RESTORED, changed: true })),
      jsonRes(wire({ lifecycleStatus: "active", paused: false, archivedAtMs: null, restoredAtMs: null, changed: false })),
      errRes(403, "forbidden", "workspace admin or active co-managing owner required"),
      errRes(403, "forbidden", "workspace admin or active co-managing owner required"),
      errRes(404, "not_found", "not found"),
      errRes(409, "team_agent_required", "this action applies to classified team agents only"),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { methods.push({ method: String(init?.method), path: new URL(String(input)).pathname }); return replies.shift()!; }));
    const onChange = vi.fn(), ctrl = createTeamAgentArchiveController({ onChange });
    expect(await ctrl.archive(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "changed", notifiedChange: true });
    expect(await ctrl.archive(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "unchanged", notifiedChange: false });
    expect(await ctrl.restore(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "changed", notifiedChange: true });
    expect(await ctrl.restore(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "unchanged", notifiedChange: false });
    expect([ctrl.changeCount(), onChange.mock.calls.length, ctrl.failureKind()]).toEqual([2, 2, null]);
    const revoked = createTeamAgentArchiveController(), guest = createTeamAgentArchiveController();
    const disabled = createTeamAgentArchiveController(), personal = createTeamAgentArchiveController();
    expect(await revoked.archive(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "forbidden", notifiedChange: false, state: { status: "denied", deniedStatus: 403 } });
    expect(await guest.restore(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "forbidden", notifiedChange: false, state: { status: "denied", deniedStatus: 403 } });
    expect(await disabled.archive(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "unavailable", notifiedChange: false, state: { status: "denied", deniedStatus: 404 } });
    expect(await personal.archive(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "conflict", notifiedChange: false, state: { status: "error" } });
    expect([revoked.failureKind(), guest.failureKind(), disabled.failureKind(), personal.failureKind()]).toEqual(["forbidden", "forbidden", "unavailable", "conflict"]);
    expect(revoked.result()).toBeNull();
    expect(guest.getState().error).toBeInstanceOf(ApiError);
    expect(classifyTeamAgentArchiveFailure(new Error("offline"))).toBe("error");
    expect(methods.every((m) => m.method === "POST" && /\/agents\/[^/]+\/(archive|restore)$/.test(m.path))).toBe(true);
  });

  it("blocks late 200 after prior 403 revocation, checks repeat requests with 0 retries, isolates target/session switches, and strips non-OpenAPI channel fields", async () => {
    const host = setupHost();
    let releaseSlow!: (r: Response) => void, call = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1 ? new Promise<Response>((r) => { releaseSlow = r; }) : call === 2 ? Promise.resolve(errRes(403, "forbidden", "workspace admin or active co-managing owner required")) : Promise.resolve(errRes(500, "internal_error", "transient")))));
    const onChange = vi.fn(), raceCtrl = createTeamAgentArchiveController({ onChange });
    const slowArchive = raceCtrl.archive(WS_A, AGENT_1);
    expect(await raceCtrl.restore(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "forbidden", state: { status: "denied", deniedStatus: 403 } });
    releaseSlow(jsonRes(wire({ changed: true })));
    expect(await slowArchive).toMatchObject({ applied: false, discardReason: "denied_lock", outcome: "discarded", notifiedChange: false });
    expect(await raceCtrl.archive(WS_A, AGENT_1)).toMatchObject({ applied: false, discardReason: "denied_lock", outcome: "discarded" });
    expect([raceCtrl.result(), raceCtrl.isArchived(), onChange.mock.calls.length]).toEqual([null, null, 0]);

    const seqReplies = [jsonRes(wire({ changed: true })), errRes(403, "forbidden", "revoked before repeat")];
    const seqFetch = vi.fn(async () => seqReplies.shift()!);
    vi.stubGlobal("fetch", seqFetch);
    const repeatCtrl = createTeamAgentArchiveController();
    expect(await repeatCtrl.archive(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "changed" });
    expect(await repeatCtrl.archive(WS_A, AGENT_1)).toMatchObject({ applied: true, outcome: "forbidden", state: { status: "denied", deniedStatus: 403 } });
    expect(repeatCtrl.result()).toBeNull();
    expect(seqFetch).toHaveBeenCalledTimes(2);

    const parsed = teamAgentArchiveLifecycleFromWire(wire({ restoredAtMs: T_RESTORED, channelIds: ["ch-priv-1"], archivedChannelIds: ["ch-arch-1"], privateChannelNames: ["private-room"], revokedConnections: ["conn-1"], subscriptions: ["sub-1"] }), { agentMemberId: AGENT_1, action: "archive" });
    expect(Object.keys(parsed).sort()).toEqual(["agentMemberId", "archivedAtMs", "changed", "lifecycleStatus", "paused", "pausedByAdmin", "restoredAtMs"]);
    expect(parsed.restoredAtMs).toBe(T_RESTORED);
    expect(JSON.stringify(parsed)).not.toMatch(/ch-priv-1|ch-arch-1|private-room|conn-1|sub-1/);

    let releaseAgent1!: (r: Response) => void, targetCall = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++targetCall === 1 ? new Promise<Response>((r) => { releaseAgent1 = r; }) : Promise.resolve(jsonRes(wire({ agentMemberId: AGENT_2 }))))));
    const scopeCtrl = createTeamAgentArchiveController();
    const pendingA1 = scopeCtrl.archive(WS_A, AGENT_1);
    await scopeCtrl.archive(WS_A, AGENT_2);
    releaseAgent1(jsonRes(wire({ agentMemberId: AGENT_1 })));
    expect(await pendingA1).toMatchObject({ applied: false, discardReason: "scope_mismatch", outcome: "discarded" });
    expect(scopeCtrl.result()?.agentMemberId).toBe(AGENT_2);

    const sessionReleases: Array<(r: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { sessionReleases.push(r); })));
    const directPending = archiveTeamAgent(WS_A, AGENT_1), ctrlPending = scopeCtrl.restore(WS_A, AGENT_2);
    host.switchAccount(OWNER, WS_B);
    for (const release of sessionReleases) release(jsonRes(wire({ agentMemberId: AGENT_2, lifecycleStatus: "active", archivedAtMs: null, restoredAtMs: T_RESTORED })));
    await expect(directPending).rejects.toMatchObject({ name: "AbortError" });
    expect(await ctrlPending).toMatchObject({ applied: false, discardReason: "session_mismatch", outcome: "discarded" });
    expect(scopeCtrl.result()).toBeNull();
  });
});
