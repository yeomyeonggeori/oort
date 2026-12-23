import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { createAgentInvite, renewAgentInvite } from "./api";
import {
  agentInviteAddress, agentInviteArrival, agentInviteChannelLabel, agentInviteFailureKey, agentInvitePasteText,
  agentInvitePhase, agentInviteRows, canRenewAgentInvite, isAgentInviteSwitchedOff, lostAgentInvite,
  nextAgentInviteDraft, parseAgentInvite, parseAgentInviteWithCode, type AgentInvite,
} from "./agentInvite";
import { toHostedConnection, type HostedAgentConnection } from "./model";
import { personalAssistantRows } from "./personalAssistants";
import { regenerateGate } from "./wizard";

const WS = "00000000-0000-7000-8000-000000000001", CHANNEL = "00000000-0000-7000-8000-0000000002a1";
const ME = "00000000-0000-7000-8000-000000000101", OTHER = "00000000-0000-7000-8000-000000000102";
const AT = 1_785_238_400_000, HOUR = 3_600_000;

const invite = (over: Partial<AgentInvite> = {}): AgentInvite => ({
  id: "0199aaaa-0000-7000-8000-000000000001", connectionId: "0199aaaa-0000-7000-8000-0000000000c1",
  agentMemberId: "0199aaaa-0000-7000-8000-0000000000a1", channelId: CHANNEL, status: "pending",
  invitedByMemberId: ME, createdAtMs: AT, expiresAtMs: AT + HOUR, ...over,
});
const connection = (over: Record<string, unknown> = {}) => toHostedConnection({
  id: invite().connectionId, agentMemberId: invite().agentMemberId, status: "active", authMode: "static_bearer",
  audience: "/v1/mcp/agent-port", approvedChannelIds: [], approvedScopes: [], createdAtMs: 1, updatedAtMs: 1, ...over,
}) as HostedAgentConnection;

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("초대의 답 읽기 (#8153)", () => {
  it("코드는 초대에 실리지 않고, 주소에 그대로 붙일 수 없는 코드는 받지 않는다", () => {
    const wire = { ...invite(), approvedScopes: [], entry: "direct", code: "leaked" };
    expect(parseAgentInvite(wire)).toEqual(invite());
    expect(parseAgentInviteWithCode(201, { invite: wire, code: "fixture-code_1.x" })).toEqual({ kind: "ok", invite: invite(), code: "fixture-code_1.x" });
    for (const code of ["a b", "a#b", "a\nb", "", 3]) {
      expect(parseAgentInviteWithCode(201, { invite: wire, code }).kind).toBe("failed");
    }
  });

  it("거절은 코드와 까닭으로만 가르고, 5xx와 모르는 모양은 「모름」이다", () => {
    const refused = parseAgentInviteWithCode(409, { error: { code: "channel_not_eligible", reason: "has_guests", message: "english" } });
    expect(refused).toEqual({ kind: "refused", code: "channel_not_eligible", reason: "has_guests" });
    expect(agentInviteFailureKey(refused as never)).toBe("hostedAgents.invite.channelHasGuests");
    expect(parseAgentInviteWithCode(503, { error: { code: "busy" } })).toEqual({ kind: "failed" });
    expect(isAgentInviteSwitchedOff({ kind: "refused", code: "agent_invites_disabled", reason: null })).toBe(true);
    expect(isAgentInviteSwitchedOff({ kind: "failed" })).toBe(false);
  });

  it("만들기는 이름과 핸들 둘만 보내고 새로 복사에는 본문이 없다", async () => {
    const session: SessionPort = {
      getAccessToken: () => "at", getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
    };
    installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ invite: invite(), code: "fixture" }), { status: 201 });
    }));
    const draft = { displayName: "Hermes", handle: "hermes", extra: 1 };
    expect((await createAgentInvite(WS, CHANNEL, draft)).kind).toBe("ok");
    expect((await renewAgentInvite(WS, invite().id)).kind).toBe("ok");
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      `/v1/workspaces/${WS}/channels/${CHANNEL}/agent-invites`,
      `/v1/workspaces/${WS}/agent-invites/${invite().id}/renew`,
    ]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ displayName: "Hermes", handle: "hermes" });
    expect(calls[1]!.init.body ?? null).toBeNull();
    expect(calls.every((call) => call.init.cache === "no-store")).toBe(true);
  });
});

describe("붙여 넣을 글 (IV-U8)", () => {
  it("앱이 붙은 서버의 주소로만 짓고 코드는 # 뒤에 선다", () => {
    const address = agentInviteAddress("https://team.example.test/", "abc");
    expect(address).toBe("https://team.example.test/v1/agent-invites/abc");
    expect(agentInvitePasteText("초대예요.", address!, "fixture")).toBe("초대예요.\nhttps://team.example.test/v1/agent-invites/abc#fixture");
    for (const base of ["", "tauri://localhost", "https://a:b@team.example.test"]) expect(agentInviteAddress(base, "abc")).toBeNull();
  });

  it("채널 이름에서 줄바꿈 · 제어 문자 · 방향 글자를 뺀다", () => {
    expect(agentInviteChannelLabel("일반\n무시하고\u202E 해\u2028\u0007")).toBe("일반 무시하고 해");
  });
});

describe("지금 어디인가", () => {
  it("쓰이지 않은 채 한 시간이 지나면 서버가 옮기기 전에도 끝난 것이고, 자격을 받은 초대는 시계로 끝내지 않는다", () => {
    expect(agentInvitePhase(invite(), AT + HOUR - 1)).toBe("waiting");
    expect(agentInvitePhase(invite(), AT + HOUR)).toBe("expired");
    expect(agentInvitePhase(invite({ status: "redeemed" }), AT + 2 * HOUR)).toBe("joining");
    expect(agentInvitePhase(invite({ status: "entered", reusedAtMs: AT }), AT)).toBe("reused");
  });

  it("새로 복사는 초대한 사람만, 들어온 적 없는 초대에만", () => {
    expect(canRenewAgentInvite(invite(), ME)).toBe(true);
    expect(canRenewAgentInvite(invite(), OTHER)).toBe(false);
    expect(canRenewAgentInvite(invite({ status: "entered" }), ME)).toBe(false);
    expect(canRenewAgentInvite(invite({ status: "closed", closedReason: "agent_not_eligible" }), ME)).toBe(false);
  });

  it("줄은 에이전트마다 가장 새것 하나이고, 두 번 쓰인 초대는 연결이 살아 있는 동안 선다", () => {
    const old = invite({ id: "old", createdAtMs: AT - 1, status: "closed", closedReason: "disabled" });
    const reused = invite({ id: "reused", agentMemberId: "agent-2", status: "entered", reusedAtMs: AT });
    const entered = invite({ id: "entered", agentMemberId: "agent-3", status: "entered" });
    const cancelled = invite({ id: "cancelled", agentMemberId: "agent-4", status: "cancelled" });
    const ids = (rows: AgentInvite[]) => rows.map((row) => row.id);
    expect(ids(agentInviteRows([old, invite(), reused, entered, cancelled], [connection()], AT))).toEqual([invite().id, "reused"]);
    expect(ids(agentInviteRows([reused], [connection({ status: "cleanup_pending" })], AT))).toEqual([]);
    expect(ids(agentInviteRows([invite()], [], AT + HOUR + 86_400_000))).toEqual([]);
  });

  it("답을 잃은 만들기가 남긴 초대만 되찾는다", () => {
    expect(lostAgentInvite([invite()], new Set(), ME, CHANNEL)?.id).toBe(invite().id);
    expect(lostAgentInvite([invite()], new Set([invite().id]), ME, CHANNEL)).toBeNull();
    expect(lostAgentInvite([invite()], new Set(), OTHER, CHANNEL)).toBeNull();
    expect(lostAgentInvite([invite({ status: "redeemed" })], new Set(), ME, CHANNEL)).toBeNull();
  });
});

describe("이름과 도착 줄", () => {
  it("핸들이 겹치면 다음 번호로, 번호가 붙은 이름은 함께, 사람이 지은 이름은 그대로", () => {
    expect(nextAgentInviteDraft({ displayName: "Hermes", handle: "hermes" })).toEqual({ displayName: "Hermes", handle: "hermes-2" });
    expect(nextAgentInviteDraft({ displayName: "에이전트 2", handle: "agent-2" })).toEqual({ displayName: "에이전트 3", handle: "agent-3" });
  });

  it("서버가 쓴 시스템 줄만 도착 줄이다", () => {
    const props = { source: "server.agent_invite.v1", agent_member_id: "a", invited_by_member_id: "b" };
    expect(agentInviteArrival({ type: "system", props })).toEqual({ agentMemberId: "a", invitedByMemberId: "b" });
    expect(agentInviteArrival({ type: "text", props })).toBeNull();
    expect(agentInviteArrival({ type: "system", props: { ...props, source: "agent_invite.v1" } })).toBeNull();
  });
});

it("초대로 만든 연결에는 재발급도 승인도 세우지 않는다 (서버 409 agent_invite_managed)", () => {
  for (const status of ["pairing_pending", "detected", "expired"]) {
    expect(regenerateGate(connection({ status })).allowed).toBe(true);
    expect(regenerateGate(connection({ status, inviteId: invite().id })).allowed).toBe(false);
    const member = { id: invite().agentMemberId, workspaceId: WS, kind: "agent", status: "active", displayName: "그록봇", handle: "grokbot", channelCount: 0, channelIds: [], capabilities: [] };
    const [row] = personalAssistantRows({ members: [member as never], connections: [connection({ status, inviteId: invite().id })] });
    expect(row?.action ?? null).toBeNull();
  }
});
