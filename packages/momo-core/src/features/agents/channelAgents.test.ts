import { describe, expect, it } from "vitest";
import type { Channel, RosterMember } from "../../lib/api";
import { makeDirectory } from "../workspace/directory";
import { canAddChannelAgent, channelAgents } from "./channelAgents";

// 이름은 모두 지어낸 것이다. 채널의 이름 옆 ＋가 서는 자리와 고르는 목록의 줄(#8126).
const row = (id: string, over: Partial<RosterMember> = {}) =>
  ({ id, workspaceId: "ws", kind: "human", status: "active", displayName: id, handle: id, role: "member", channelIds: ["ship"], channelCount: 1, capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over }) as RosterMember;
const agent = (id: string, over: Partial<RosterMember> = {}) => row(id, { kind: "agent", channelIds: [], ...over });
const outside = (id: string, over: Partial<RosterMember> = {}) => agent(id, { executionPlace: "external_connection", classification: "team", classificationStatus: "classified", ownerHumanId: "mun", ...over } as Partial<RosterMember>);
const ship = (over: Partial<Channel> = {}): Channel => ({ id: "ship", workspaceId: "ws", kind: "public", name: "배송", muted: false, ...over });

const AGENTS = [
  agent("server"),
  agent("com", { channelIds: ["ship"] }),
  outside("dots"),
  outside("mine", { classification: "personal", ownerHumanId: "me" } as Partial<RosterMember>),
];
const rowsOf = (role: RosterMember["role"], agents = AGENTS, room: Channel | null = ship(), over: Parameters<typeof channelAgents>[3] = {}) => {
  const found = channelAgents(room, makeDirectory([row("me", { role }), row("mun", { role: "admin" }), ...agents]), "me", over);
  return { rows: found.picks.map(({ member, state, way }) => [member.id, state, way]), adminOnly: found.adminOnly, door: canAddChannelAgent(found) };
};

describe("채널에서 고르는 목록", () => {
  it("관리자: 여기 있는 것이 먼저이고, 팀의 것은 바로 넣는다. 내 바깥 에이전트는 관리자도 요청이다", () => {
    for (const role of ["owner", "admin"] as const)
      expect(rowsOf(role)).toEqual({
        rows: [["com", "here", null], ["server", "open", "seat"], ["dots", "open", "outside"], ["mine", "open", "request"]],
        adminOnly: false,
        door: true,
      });
  });

  it("관리자가 아니면 팀 에이전트의 줄이 없고 관리자만 넣는다고 말한다. 내 바깥 에이전트의 요청은 남는다", () => {
    expect(rowsOf("member")).toEqual({ rows: [["com", "here", null], ["mine", "open", "request"]], adminOnly: true, door: true });
    expect(rowsOf("member", AGENTS, ship(), { waiting: new Set(["mine"]) }).rows).toEqual([["com", "here", null], ["mine", "waiting", "request"]]);
  });

  it("남의 개인 에이전트 · 내 컴퓨터의 개인 에이전트 · 누구의 것인지 모르는 연결 · 꺼진 에이전트는 서지 않는다", () => {
    const hidden = [
      outside("theirs", { classification: "personal", callableBy: "owner_only" } as Partial<RosterMember>),
      { ...agent("laptop", { ownerHumanId: "me" }), personalAgent: { ownerId: "me" } } as unknown as RosterMember,
      outside("unknown", { classificationStatus: "pending" } as Partial<RosterMember>),
      agent("gone", { status: "suspended" } as Partial<RosterMember>),
    ];
    for (const role of ["admin", "member"] as const) expect(rowsOf(role, hidden)).toEqual({ rows: [], adminOnly: false, door: false });
  });

  it("데려온 비서의 줄은 주인을 말한다. 서버가 팀을 위해 돌리는 것에는 붙지 않는다 (#8092)", () => {
    const said = channelAgents(ship(), makeDirectory([row("me", { role: "admin" }), row("mun", { role: "admin", displayName: "문태경" }), ...AGENTS]), "me").picks;
    expect(said.map(({ member, handle }) => [member.id, handle])).toEqual([["com", null], ["server", null], ["dots", "문태경"], ["mine", "me"]]);
  });

  it("넣는 중인 에이전트는 명부에 먼저 적혀도 아직 여기 있는 것이 아니다", () => {
    const seating = [outside("dots", { channelIds: ["ship"] })];
    expect(rowsOf("admin", seating, ship(), { adding: new Set(["dots"]) }).rows).toEqual([["dots", "open", "outside"]]);
    expect(rowsOf("admin", seating).rows).toEqual([["dots", "here", null]]);
  });

  it("더할 것이 없는 채널 · 게스트 · 보관된 채널 · 대화 · 들어가 있지 않은 채널에는 문이 없다", () => {
    expect(rowsOf("admin", [agent("com", { channelIds: ["ship"] })]).door).toBe(false);
    expect(rowsOf("admin", []).door).toBe(false);
    const none = { rows: [], adminOnly: false, door: false };
    expect(rowsOf("guest")).toEqual(none);
    for (const room of [ship({ archivedAtMs: 1 }), ship({ kind: "dm" }), ship({ id: "other" }), null]) expect(rowsOf("admin", AGENTS, room)).toEqual(none);
  });
});
