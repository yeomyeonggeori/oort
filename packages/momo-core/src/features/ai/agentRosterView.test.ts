import { describe, expect, it } from "vitest";
import type { RosterMember } from "../../lib/api";
import type { HostedAgentConnection } from "../hostedAgents/model";
import {
  ROSTER_AGENT_SECTIONS,
  ROSTER_OVERVIEW_MAX_CARDS,
  projectAgentRosterView,
  redactForeignPersonalConnection,
} from "./agentRosterView";

const WS_A = "00000000-0000-7000-8000-000000000001";
const WS_B = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-000000000101";
const MATE = "00000000-0000-7000-8000-000000000102";

function agent(id: string, extra: Partial<RosterMember> = {}): RosterMember {
  return {
    id,
    workspaceId: WS_A,
    kind: "agent",
    status: "active",
    displayName: id,
    handle: id,
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...extra,
  };
}

describe("projectAgentRosterView (#7482)", () => {
  it("허용된 대상 0 · 1 · 4명에서 개요 항목이 0 · 1 · 3명이고 내 것 → 팀 것 → 팀원의 것 순서를 따른다", () => {
    const zero = projectAgentRosterView({ members: [], workspaceId: WS_A, viewerHumanId: ME });
    expect(zero.overview.totalCount).toBe(0);
    expect(zero.overview.items).toHaveLength(0);
    expect(zero.overview.maxCards).toBe(ROSTER_OVERVIEW_MAX_CARDS);

    const one = projectAgentRosterView({
      members: [agent("team-1", { brain: "team_key", callableBy: "everyone" })],
      workspaceId: WS_A,
      viewerHumanId: ME,
    });
    expect(one.overview.totalCount).toBe(1);
    expect(one.overview.items.map((i) => [i.agent.id, i.group])).toEqual([["team-1", "team"]]);

    const four = projectAgentRosterView({
      members: [
        agent("mate-1", { brain: "subscription", callableBy: "owner_only", ownerHumanId: MATE, owner: { id: MATE, displayName: "서연" } }),
        agent("team-1", { brain: "team_key", callableBy: "everyone" }),
        agent("my-local", { brain: "subscription", callableBy: "owner_only", executionPlace: "local_machine", ownerHumanId: ME, owner: { id: ME, displayName: "지후" } }),
        agent("my-space", { brain: "personal_key", callableBy: "owner_only", executionPlace: "shared_runner", ownerHumanId: ME, owner: { id: ME, displayName: "지후" } }),
      ],
      workspaceId: WS_A,
      viewerHumanId: ME,
    });
    expect(four.overview.totalCount).toBe(4);
    expect(four.overview.items).toHaveLength(3);
    expect(four.overview.items.map((i) => [i.agent.id, i.group])).toEqual([
      ["my-local", "mine"],
      ["my-space", "mine"],
      ["team-1", "team"],
    ]);
  });

  it("다섯 갈래에 같은 id가 두 번 나오지 않으며 서버가 중복 id를 줘도 한 번만 남긴다", () => {
    const members = [
      agent("a-local", { brain: "subscription", callableBy: "owner_only", executionPlace: "local_machine", hostOnline: false, ownerHumanId: ME }),
      agent("a-local", { brain: "subscription", callableBy: "owner_only", executionPlace: "local_machine", hostOnline: false, ownerHumanId: ME }),
      agent("a-space", { brain: "personal_key", callableBy: "owner_only", executionPlace: "shared_runner", ownerHumanId: ME }),
      agent("a-mate", { brain: "subscription", callableBy: "owner_only", executionPlace: "local_machine", ownerHumanId: MATE, owner: { id: MATE, displayName: "서연" } }),
      agent("a-team", { brain: "team_key", callableBy: "everyone", executionPlace: "same_server" }),
      agent("a-ext", { brain: "external", callableBy: "everyone", executionPlace: "external_connection" }),
    ];

    const fallback = projectAgentRosterView({ members, workspaceId: WS_A, viewerHumanId: ME });
    expect(fallback.sections.map((s) => s.section)).toEqual(ROSTER_AGENT_SECTIONS);
    expect(fallback.sections.map((s) => s.agents.map((a) => a.id))).toEqual([
      ["a-local"],
      ["a-space"],
      ["a-mate"],
      ["a-team"],
      ["a-ext"],
    ]);
    // 꺼진 내 컴퓨터 줄도 이름과 이용권이 그대로 남는다.
    expect(fallback.sections[0]!.agents[0]!.displayName).toBe("a-local");
    expect(fallback.sections[0]!.agents[0]!.brain).toBe("subscription");
    expect(fallback.sections[0]!.agents[0]!.hostOnline).toBe(false);

    // 서버 응답에 중복 id가 섞여도 다섯 갈래 전체에서 한 번만 나온다.
    const fromServer = projectAgentRosterView({
      members,
      workspaceId: WS_A,
      viewerHumanId: ME,
      serverMeta: {
        agentSections: [
          { section: "local_machine", status: "ok", count: 1, agentMemberIds: ["a-local"] },
          { section: "our_space", status: "ok", count: 2, agentMemberIds: ["a-local", "a-space"] },
          { section: "teammate_agents", status: "ok", count: 1, agentMemberIds: ["a-mate"] },
          { section: "team_agents", status: "ok", count: 1, agentMemberIds: ["a-team"] },
          { section: "external", status: "ok", count: 1, agentMemberIds: ["a-ext"] },
        ],
      },
    });
    const allIds = fromServer.sections.flatMap((s) => s.agents.map((a) => a.id.toLowerCase()));
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(allIds).toHaveLength(5);
  });

  it("직전 공간의 행은 workspaceId가 다르면 0개이고, 게스트는 개인 갈래가 권한 부족(forbidden)으로 구별된다", () => {
    const stale = projectAgentRosterView({
      members: [agent("old-ws-agent", { workspaceId: WS_A, brain: "team_key" })],
      workspaceId: WS_B,
      viewerHumanId: ME,
      viewerRole: "guest",
    });
    expect(stale.agents).toHaveLength(0);
    expect(stale.overview.totalCount).toBe(0);
    expect(stale.sections.map((s) => [s.section, s.status, s.count])).toEqual([
      ["local_machine", "forbidden", 0],
      ["our_space", "forbidden", 0],
      ["teammate_agents", "ok", 0],
      ["team_agents", "ok", 0],
      ["external", "ok", 0],
    ]);
  });

  it("남의 개인 에이전트 연결 정보는 redactForeignPersonalConnection이 제거하고 본인·팀 연결만 남긴다", () => {
    const foreignPersonal = agent("mate-local", { brain: "subscription", callableBy: "owner_only", ownerHumanId: MATE });
    const myPersonal = agent("my-local", { brain: "subscription", callableBy: "owner_only", ownerHumanId: ME });
    const teamExternal = agent("team-ext", { brain: "external", callableBy: "everyone" });

    const personalConn = { id: "c1", agentMemberId: "mate-local", invocationScope: "owner_only", subscriptionHarness: "codex" } as HostedAgentConnection;
    const myConn = { id: "c2", agentMemberId: "my-local", invocationScope: "owner_only", subscriptionHarness: "codex" } as HostedAgentConnection;
    const extConn = { id: "c3", agentMemberId: "team-ext", invocationScope: "workspace" } as HostedAgentConnection;

    const redacted = redactForeignPersonalConnection(foreignPersonal, ME, personalConn);
    expect(redacted?.subscriptionHarness).toBeUndefined();
    expect(redacted?.invocationScope).toBe("owner_only");
    expect(redactForeignPersonalConnection(myPersonal, ME, myConn)).toBe(myConn);
    expect(redactForeignPersonalConnection(teamExternal, ME, extConn)).toBe(extConn);
  });
});
