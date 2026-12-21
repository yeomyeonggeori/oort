import { afterEach, describe, expect, it, vi } from "vitest";
import { createTeamAgentRestWakeController } from "../features/agents/teamRestWake";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  ApiError, isTeamAgentHigherStopError, putAgentPause, restTeamAgent, TEAM_AGENT_ARCHIVED_CODE,
  TEAM_AGENT_HIGHER_STOP_ACTIVE_CODE, TEAM_AGENT_REQUIRED_CODE, teamAgentLifecycleFromWire, wakeTeamAgent,
} from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const AGENT_1 = "00000000-0000-7000-8000-000000000101", AGENT_2 = "00000000-0000-7000-8000-000000000102";
const CO_OWNER = "00000000-0000-7000-8000-000000000201", ADMIN = "00000000-0000-7000-8000-000000000202";
const GUEST = "00000000-0000-7000-8000-000000000203";

const lifecycle = (overrides: Record<string, unknown> = {}) => ({
  agentMemberId: AGENT_1, lifecycleStatus: "resting", paused: true, pausedByAdmin: false, archivedAtMs: null, restoredAtMs: null, changed: true, ...overrides,
});
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);

function setupHost(initialMemberId = CO_OWNER, initialWorkspaceId = WS_A) {
  let token: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null =
    { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "u1", displayName: "CoOwner" };
  const session: SessionPort = {
    getAccessToken: () => token, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {},
    clearSession: () => { token = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_A) { token = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "Admin" }; nextSessionEpoch(); } };
}

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("restTeamAgent & wakeTeamAgent (#7885)", () => {
  it("sends one POST to rest/wake without bypassing via personal pause and separates active/resting & paused/pausedByAdmin", async () => {
    setupHost(CO_OWNER, WS_A);
    const calls: Array<{ url: string; method?: string; body?: unknown; cache?: RequestCache }> = [];
    const replies = [
      jsonRes(lifecycle({ agentMemberId: AGENT_1.toUpperCase(), lifecycleStatus: "resting", paused: true, pausedByAdmin: false })),
      jsonRes(lifecycle({ lifecycleStatus: "resting", paused: true, pausedByAdmin: true })),
      jsonRes(lifecycle({ lifecycleStatus: "active", paused: false, pausedByAdmin: false, restoredAtMs: 1734700000100 })),
      jsonRes({ profile: { agentMemberId: AGENT_2, workspaceId: WS_A, instructions: "", enabledTools: [], triggers: { mention: true }, paused: true, version: 2, updatedBy: CO_OWNER, updatedAtMs: 1734700000200 } }),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: new URL(String(input)).pathname, method: init?.method, body: init?.body, cache: init?.cache });
      return replies[calls.length - 1];
    }));
    expect(await restTeamAgent(WS_A.toUpperCase(), AGENT_1.toUpperCase())).toEqual(lifecycle({ pausedByAdmin: false }));
    expect(await restTeamAgent(WS_A, AGENT_1)).toEqual(lifecycle({ pausedByAdmin: true }));
    expect(await wakeTeamAgent(WS_A.toUpperCase(), AGENT_1.toUpperCase())).toEqual(lifecycle({ lifecycleStatus: "active", paused: false, pausedByAdmin: false, restoredAtMs: 1734700000100 }));
    expect((await putAgentPause(WS_A, AGENT_2, true)).paused).toBe(true);
    expect(calls.slice(0, 3)).toEqual([
      { url: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/rest`, method: "POST", body: undefined, cache: "no-store" },
      { url: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/rest`, method: "POST", body: undefined, cache: "no-store" },
      { url: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/wake`, method: "POST", body: undefined, cache: "no-store" },
    ]);
    expect(calls[3]).toMatchObject({ url: `/v1/workspaces/${WS_A}/agents/${AGENT_2}/pause`, method: "PUT", body: JSON.stringify({ paused: true }) });
    await expect(restTeamAgent("   ", AGENT_1)).rejects.toThrow(WireShapeError);
    await expect(wakeTeamAgent(WS_A, "")).rejects.toThrow(WireShapeError);
    expect(() => teamAgentLifecycleFromWire(lifecycle({ lifecycleStatus: "active", paused: false }), { action: "rest" })).toThrow(WireShapeError);
    expect(() => teamAgentLifecycleFromWire(lifecycle({ lifecycleStatus: "resting", paused: true }), { action: "wake" })).toThrow(WireShapeError);
    expect(() => teamAgentLifecycleFromWire(lifecycle({ lifecycleStatus: "archived", archivedAtMs: 1734700000300 }), { action: "rest" })).toThrow(WireShapeError);
    expect(() => teamAgentLifecycleFromWire(lifecycle({ lifecycleStatus: "active", paused: false, pausedByAdmin: true }))).toThrow(WireShapeError);
    expect(() => teamAgentLifecycleFromWire({ agentMemberId: AGENT_1, lifecycleStatus: "resting", paused: true, pausedByAdmin: false, changed: true })).toThrow(WireShapeError);
    expect(() => teamAgentLifecycleFromWire(lifecycle({ agentMemberId: AGENT_2 }), { agentMemberId: AGENT_1 })).toThrow(WireShapeError);
  });

  it("keeps stop active on co-owner 409 team_agent_higher_stop_active and contrasts with admin lift success", async () => {
    const host = setupHost(ADMIN, WS_A);
    const urls: string[] = [];
    const replies = [
      jsonRes(lifecycle({ lifecycleStatus: "resting", paused: true, pausedByAdmin: true, changed: true })),
      errRes(409, TEAM_AGENT_HIGHER_STOP_ACTIVE_CODE, "a higher-level stop is active on this team agent"),
      errRes(409, TEAM_AGENT_HIGHER_STOP_ACTIVE_CODE, "a higher-level stop is active on this team agent"),
      jsonRes(lifecycle({ lifecycleStatus: "active", paused: false, pausedByAdmin: false, changed: true })),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => { urls.push(new URL(String(input)).pathname); return replies[urls.length - 1]; }));
    const changes: string[] = [];
    const ctrl = createTeamAgentRestWakeController({ onChange: (r) => changes.push(`${r.lifecycleStatus}:${r.pausedByAdmin}`) });
    expect((await ctrl.rest(WS_A, AGENT_1)).notifiedChange).toBe(true);
    expect([ctrl.lifecycleStatus(), ctrl.paused(), ctrl.pausedByAdmin()]).toEqual(["resting", true, true]);
    const blockedSame = await ctrl.wake(WS_A, AGENT_1);
    expect(blockedSame).toMatchObject({ notifiedChange: false, state: { status: "error" } });
    expect(isTeamAgentHigherStopError(blockedSame.state.error)).toBe(true);
    expect([ctrl.higherStopBlocked(), ctrl.lifecycleStatus(), ctrl.paused(), ctrl.pausedByAdmin(), ctrl.result()]).toEqual([true, "resting", true, true, null]);
    host.switchAccount(CO_OWNER, WS_A);
    const freshCtrl = createTeamAgentRestWakeController();
    const blockedFresh = await freshCtrl.wake(WS_A, AGENT_1);
    expect(isTeamAgentHigherStopError(blockedFresh.state.error)).toBe(true);
    expect([freshCtrl.higherStopBlocked(), freshCtrl.lifecycleStatus(), freshCtrl.paused(), freshCtrl.pausedByAdmin()]).toEqual([true, "resting", true, null]);
    host.switchAccount(ADMIN, WS_A);
    const lifted = await ctrl.wake(WS_A, AGENT_1);
    expect(lifted).toMatchObject({ notifiedChange: true, state: { status: "granted" } });
    expect([ctrl.higherStopBlocked(), ctrl.lifecycleStatus(), ctrl.paused(), ctrl.pausedByAdmin()]).toEqual([false, "active", false, false]);
    expect(changes).toEqual(["resting:true", "active:false"]);
    expect(urls.every((u) => !u.endsWith("/pause"))).toBe(true);
  });

  it("propagates guest, archived, personal, and revoked failures and does not double-notify when changed is false", async () => {
    setupHost(GUEST, WS_A);
    vi.stubGlobal("fetch", vi.fn(async () => errRes(403, "forbidden", "workspace admin or active co-managing owner required")));
    await expect(restTeamAgent(WS_A, AGENT_1)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    const guestCtrl = createTeamAgentRestWakeController();
    expect((await guestCtrl.wake(WS_A, AGENT_1)).state.status).toBe("denied");
    expect([guestCtrl.lifecycleStatus(), guestCtrl.paused(), guestCtrl.higherStopBlocked()]).toEqual([null, null, false]);
    setupHost(CO_OWNER, WS_A);
    const onChange = vi.fn(), ctrl = createTeamAgentRestWakeController({ onChange });
    const seq = [
      jsonRes(lifecycle({ lifecycleStatus: "resting", paused: true, pausedByAdmin: false, changed: true })),
      jsonRes(lifecycle({ lifecycleStatus: "resting", paused: true, pausedByAdmin: false, changed: false })),
      jsonRes(lifecycle({ lifecycleStatus: "active", paused: false, pausedByAdmin: false, changed: false })),
      errRes(409, TEAM_AGENT_ARCHIVED_CODE, "team agent is archived; restore it first"),
      errRes(409, TEAM_AGENT_REQUIRED_CODE, "this action applies to classified team agents only"),
      errRes(403, "forbidden", "workspace admin or active co-managing owner required"),
    ];
    let idx = 0;
    vi.stubGlobal("fetch", vi.fn(async () => seq[idx++]));
    expect((await ctrl.rest(WS_A, AGENT_1)).notifiedChange).toBe(true);
    expect((await ctrl.rest(WS_A, AGENT_1)).notifiedChange).toBe(false);
    expect((await ctrl.wake(WS_A, AGENT_1)).notifiedChange).toBe(false);
    expect([ctrl.changeCount(), onChange.mock.calls.length, ctrl.result()?.changed, ctrl.lifecycleStatus()]).toEqual([1, 1, false, "active"]);
    const archivedErr = await ctrl.wake(WS_A, AGENT_1);
    expect(archivedErr.state).toMatchObject({ status: "error", error: { status: 409, code: TEAM_AGENT_ARCHIVED_CODE } });
    expect([ctrl.higherStopBlocked(), ctrl.lifecycleStatus(), ctrl.result()]).toEqual([false, null, null]);
    expect((await ctrl.rest(WS_A, AGENT_1)).state.error).toMatchObject({ status: 409, code: TEAM_AGENT_REQUIRED_CODE });
    const revoked = await ctrl.wake(WS_A, AGENT_1);
    expect(revoked.state.status).toBe("denied"); expect(revoked.state.error).toBeInstanceOf(ApiError);
    expect([ctrl.lifecycleStatus(), ctrl.changeCount(), onChange.mock.calls.length]).toEqual([null, 1, 1]);
  });

  it("blocks late 200 after revocation, contrasts identical repeat calls, enforces scope/session isolation, and strips extra channel fields", async () => {
    const host = setupHost(CO_OWNER, WS_A);
    let releaseStale!: (res: Response) => void, raceCalls = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++raceCalls === 1
      ? new Promise<Response>((resolve) => { releaseStale = resolve; })
      : Promise.resolve(raceCalls === 2 ? errRes(403, "forbidden", "revoked") : errRes(500, "internal_error", "temporary")))));
    const raceOnChange = vi.fn(), raceCtrl = createTeamAgentRestWakeController({ onChange: raceOnChange });
    const staleReq = raceCtrl.rest(WS_A, AGENT_1);
    expect((await raceCtrl.rest(WS_A, AGENT_1)).state.status).toBe("denied");
    releaseStale(jsonRes(lifecycle({ changed: true })));
    expect(await staleReq).toMatchObject({ applied: false, discardReason: "denied_lock", notifiedChange: false });
    expect(await raceCtrl.rest(WS_A, AGENT_1)).toMatchObject({ applied: false, discardReason: "denied_lock", notifiedChange: false });
    expect([raceCtrl.result(), raceCtrl.lifecycleStatus(), raceOnChange.mock.calls.length]).toEqual([null, null, 0]);
    const repeatSeq = [
      jsonRes({ ...lifecycle({ lifecycleStatus: "active", paused: false, pausedByAdmin: false, changed: true }), channelIds: [WS_A], archivedChannelIds: [WS_B], privateChannelNames: ["private-room"] }),
      errRes(403, "forbidden", "revoked"),
    ];
    let repeatCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => repeatSeq[repeatCalls++]));
    const repeatCtrl = createTeamAgentRestWakeController();
    expect((await repeatCtrl.wake(WS_A, AGENT_1)).notifiedChange).toBe(true);
    expect(Object.keys(repeatCtrl.result() ?? {}).sort()).toEqual(["agentMemberId", "archivedAtMs", "changed", "lifecycleStatus", "paused", "pausedByAdmin", "restoredAtMs"]);
    expect((await repeatCtrl.wake(WS_A, AGENT_1)).state.status).toBe("denied");
    expect([repeatCalls, repeatCtrl.result(), repeatCtrl.lifecycleStatus()]).toEqual([2, null, null]);
    const pendingReleases: Array<(res: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { pendingReleases.push(resolve); })));
    const scopeCtrl = createTeamAgentRestWakeController();
    const pendingAgent1 = scopeCtrl.rest(WS_A, AGENT_1), pendingDirect = restTeamAgent(WS_A, AGENT_1), pendingAgent2 = scopeCtrl.rest(WS_A, AGENT_2);
    pendingReleases[0](jsonRes(lifecycle({ agentMemberId: AGENT_1, changed: true })));
    expect(await pendingAgent1).toMatchObject({ applied: false, discardReason: "scope_mismatch", notifiedChange: false });
    host.switchAccount(ADMIN, WS_B);
    pendingReleases[1](jsonRes(lifecycle({ agentMemberId: AGENT_1, changed: true }))); pendingReleases[2](jsonRes(lifecycle({ agentMemberId: AGENT_2, changed: true })));
    await expect(pendingDirect).rejects.toMatchObject({ name: "AbortError" });
    expect(await pendingAgent2).toMatchObject({ applied: false, discardReason: "session_mismatch", notifiedChange: false });
    expect(scopeCtrl.result()).toBeNull();
  });
});
