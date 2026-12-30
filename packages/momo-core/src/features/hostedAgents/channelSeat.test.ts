import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { isTeamOutsideAgent, seatableOutsideAgents, seatChannelMember, seatedLine, seatReadsLine } from "./channelSeat";
import { HOSTED_AGENT_SCOPES, toHostedConnection, type HostedAgentConnection } from "./model";

const WS = "00000000-0000-7000-8000-000000000001", CHANNEL = "00000000-0000-7000-8000-0000000002a1";
const MUSE = "0199aaaa-0000-7000-8000-0000000000a1", HERMES = "0199aaaa-0000-7000-8000-0000000000a2";
const FIVE = ["agent:port:connect", "agent:inbox:read", "messages:write", "agent:jobs:read", "agent:runs:callback"];

const agent = (over: Partial<RosterMember> = {}): RosterMember => ({
  id: MUSE, workspaceId: WS, kind: "agent", status: "active", displayName: "Muse", handle: "muse", channelCount: 0, channelIds: [],
  createdAtMs: 0, updatedAtMs: 0, capabilities: [], executionPlace: "external_connection", classification: "team", classificationStatus: "classified", ...over,
});
const connection = (agentMemberId: string, over: Record<string, unknown> = {}) => toHostedConnection({
  id: `c-${agentMemberId}`, agentMemberId, status: "active", authMode: "static_bearer", audience: "/v1/mcp/agent-port",
  approvedChannelIds: [], approvedScopes: HOSTED_AGENT_SCOPES, createdAtMs: 1, updatedAtMs: 1, ...over,
}) as HostedAgentConnection;

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("앉히기 전의 한 줄 (#8092)", () => {
  const read = (rows: HostedAgentConnection[] | null) => seatReadsLine(rows, MUSE.toUpperCase(), "배송");

  it("지난 대화 읽기가 있는 연결은 그 채널의 지난 대화까지, 없으면 부른 글과 이어진 답만", () => {
    const history = { key: "hostedAgents.quickAdd.readsHistory", values: { channel: "배송" } };
    expect(read([connection(MUSE)])).toEqual(history);
    expect(read([connection(MUSE, { approvedScopes: [...FIVE, "messages:read"] })])).toEqual(history);
    expect(read([connection(MUSE, { approvedScopes: FIVE })])).toEqual({ key: "hostedAgents.invite.accessBaseReads" });
  });

  it("연결을 읽지 못했으면 범위를 짐작하지 않고, 이어져 있지 않은 연결에는 말이 없다", () => {
    expect(read(null)).toEqual({ key: "hostedAgents.quickAdd.unknownScopeTitle" });
    expect(read([connection(HERMES)])).toBeNull();
    for (const status of ["pairing_pending", "detected", "expired", "disconnected"]) expect(read([connection(MUSE, { status })]), status).toBeNull();
  });

  it("앉힌 뒤에는 서버가 허락됐다고 했을 때만 들어왔다고 말한다", () => {
    expect(seatedLine(true, "배송")).toEqual({ key: "hostedAgents.quickAdd.addedToChannel", values: { channel: "배송" } });
    expect(seatedLine(false, "배송")).toEqual({ key: "hostedAgents.quickAdd.seatedAsks" });
  });
});

describe("「팀 에이전트」 묶음에 서는 줄", () => {
  const rows = (over: Partial<Parameters<typeof seatableOutsideAgents>[0]> = {}) =>
    seatableOutsideAgents({
      members: [agent(), agent({ id: HERMES, displayName: "Hermes", handle: "hermes" })],
      connections: [connection(MUSE), connection(HERMES)], channelId: CHANNEL, quickAdds: [], held: () => false, query: "", ...over,
    }).map((member) => member.handle);

  it("팀의 바깥 에이전트만 선다: 사람 · 서버가 돌리는 것 · 개인 것 · 분류가 끝나지 않은 것 · 꺼진 것은 아니다", () => {
    expect(isTeamOutsideAgent(agent())).toBe(true);
    // 분류 상태를 주지 않는 서버도 있다.
    expect(isTeamOutsideAgent(agent({ classificationStatus: undefined }))).toBe(true);
    for (const over of [
      { kind: "human" }, { status: "suspended" }, { executionPlace: "same_server" }, { executionPlace: undefined },
      { classification: "personal" }, { classification: undefined }, { classificationStatus: "pending" },
    ] as Partial<RosterMember>[]) {
      expect(isTeamOutsideAgent(agent(over)), JSON.stringify(over)).toBe(false);
    }
  });

  it("바로 넣기 카드가 있는 것과 이미 채널에 있는 것, 이어져 있지 않은 것은 빼고 이름 순으로 선다", () => {
    expect(rows()).toEqual(["hermes", "muse"]);
    expect(rows({ quickAdds: [{ agentMemberId: HERMES.toUpperCase() }] })).toEqual(["muse"]);
    expect(rows({ members: [agent({ channelIds: [CHANNEL.toUpperCase()] })] })).toEqual([]);
    expect(rows({ connections: [connection(MUSE, { status: "pairing_pending" }), connection(HERMES, { status: "disconnected" })] })).toEqual([]);
    expect(rows({ connections: [connection(MUSE)] })).toEqual(["muse"]);
  });

  it("연결을 읽지 못해도 줄은 서고, 이 창에서 앉힌 것은 채널에 들어간 뒤에도 남는다", () => {
    expect(rows({ connections: null })).toEqual(["hermes", "muse"]);
    expect(rows({ members: [agent({ channelIds: [CHANNEL] })], held: (id) => id === MUSE })).toEqual(["muse"]);
  });

  it("검색은 이름과 @핸들로 거른다", () => {
    expect(rows({ query: " mUs " })).toEqual(["muse"]);
    expect(rows({ query: "@HER" })).toEqual(["hermes"]);
    expect(rows({ query: "없음" })).toEqual([]);
  });
});

describe("앉히기 요청과 답", () => {
  const membership = { id: "m1", workspaceId: WS, channelId: CHANNEL, memberId: MUSE, role: "member", joinedAtMs: 1 };
  const answering = (status: number, body: unknown) => {
    const session: SessionPort = {
      getAccessToken: () => "at", getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
    };
    installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
    const fetching = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal("fetch", fetching);
    return fetching;
  };

  it("보내는 것은 멤버 추가와 같고, 답이 허락됐다고 할 때만 참이다", async () => {
    const fetching = answering(200, { membership, hostedApproval: { approved: true, effectiveReadTier: "history" } });
    expect(await seatChannelMember(WS, CHANNEL, MUSE, agent())).toBe(true);
    const [url, init] = fetching.mock.calls[0]!;
    expect(new URL(String(url)).pathname).toBe(`/v1/workspaces/${WS}/channels/${CHANNEL}/members`);
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ memberId: MUSE, role: "member" }) });
  });

  it.each([
    ["거절", { approved: false, reason: "channel_not_eligible" }],
    ["칸이 없는 옛 서버", undefined],
    ["모르는 모양", { approved: "yes" }],
    ["null", null],
  ])("허락되지 않은 답(%s)은 앉기만 한 것이다", async (_what, hostedApproval) => {
    answering(200, { membership, hostedApproval });
    expect(await seatChannelMember(WS, CHANNEL, MUSE, agent())).toBe(false);
  });

  it.each([
    ["사람", agent({ kind: "human", classification: undefined, executionPlace: undefined })],
    ["이 서버가 돌리는 에이전트", agent({ executionPlace: "same_server" })],
    ["명부에 아직 없는 멤버", null],
  ])("%s: 같은 요청을 보내고, 허락에 대해서는 말하지 않는다", async (_who, member) => {
    const fetching = answering(200, { membership });
    expect(await seatChannelMember(WS, CHANNEL, MUSE, member)).toBeNull();
    const [url, init] = fetching.mock.calls[0]!;
    expect(new URL(String(url)).pathname).toBe(`/v1/workspaces/${WS}/channels/${CHANNEL}/members`);
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ memberId: MUSE, role: "member" }) });
  });

  it("앉히지 못한 것은 멤버 추가와 같은 오류다", async () => {
    answering(403, { error: { message: "workspace owner or admin role required" } });
    await expect(seatChannelMember(WS, CHANNEL, MUSE, agent())).rejects.toMatchObject({ status: 403 });
    await expect(seatChannelMember(WS, CHANNEL, MUSE, agent())).rejects.toBeInstanceOf(ApiError);
    answering(200, { hostedApproval: { approved: true } });
    await expect(seatChannelMember(WS, CHANNEL, MUSE, agent())).rejects.toBeInstanceOf(WireShapeError);
  });
});
