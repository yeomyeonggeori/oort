import { describe, expect, it } from "vitest";
import type { Channel, Message, RosterMember } from "../../lib/api";
import {
  makeDirectory,
  dmPeer,
  dmAutoReplyAgent,
  channelLabelParts,
} from "../workspace/directory";
import { parseApprovalAction } from "../timeline/agentCardModel";
import { approvalCardNote as buildApprovalCardNote } from "../timeline/approvalNote";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const approvalCardNote = (input: Parameters<typeof buildApprovalCardNote>[0]) => buildApprovalCardNote(input, ko);
import {
  dmAdmissionCandidates,
  dmAdmissionHint,
  dmListedAgent,
  dmMembershipRevision,
  removableDmAgents,
} from "./dmAdmission";

const member = (
  id: string,
  kind: "human" | "agent",
  extra: Partial<RosterMember> = {}
): RosterMember => ({
  id,
  workspaceId: "ws",
  kind,
  displayName: id,
  handle: id,
  status: "active",
  channelIds: [],
  channelCount: 0,
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
  ...extra,
});
const self = member("me", "human"),
  peer = member("Peer", "human"),
  agent = member("grok", "agent");
const channel: Channel = {
  id: "dm",
  workspaceId: "ws",
  kind: "dm",
  muted: false,
  memberIds: [self.id, peer.id],
};
const directory = makeDirectory([self, peer, agent]);

describe("consented agent DM", () => {
  it("refreshes membership only for server membership notices", () => {
    const notice = (id: string, type: Message["type"], kind: string) =>
      ({ id, type, props: { kind } });
    expect(dmMembershipRevision([
      notice("joined", "system", "dm_agent_membership"),
      notice("ordinary", "text", "dm_agent_membership"),
      notice("other", "system", "another_notice"),
      notice("removed", "system", "dm_agent_membership"),
    ])).toBe("joined,removed");
    expect(dmMembershipRevision([])).toBe("");
  });
  it("explains the other person's consent and ongoing reading before sending", () => {
    expect(dmAdmissionHint("@grok help", channel, directory, self.id)).toBe(
      "Peer님이 허락하면 grok이 이 대화에 들어와요. 이후 대화를 봐요."
    );
    expect(
      dmAdmissionHint(
        "ordinary human conversation",
        channel,
        directory,
        self.id
      )
    ).toBeNull();
  });
  it("never offers another person's owner-only, paused or unavailable agent as an admission candidate", () => {
    const candidates = [
      agent,
      member("private", "agent", {
        callableBy: "owner_only",
        ownerHumanId: "someone",
      }),
      member("asleep", "agent", { paused: true }),
      member("gone", "agent", { status: "suspended" }),
    ];
    expect(dmAdmissionCandidates(channel, candidates, self.id)).toEqual([
      agent,
    ]);
    expect(
      dmAdmissionCandidates({ ...channel, kind: "public" }, candidates, self.id)
    ).toBe(candidates);
  });
  it("lists every team agent and my own personal ones, whatever they are doing, and nobody else's personal agent", () => {
    const personal = { classification: "personal", callableBy: "owner_only" } as const;
    const cases: [string, Partial<RosterMember>, boolean][] = [
      ["team", {}, true],
      ["someone else's team agent", { ownerHumanId: "someone", callableBy: "everyone" }, true],
      ["paused", { paused: true }, true],
      ["without a brain", { brainUnavailableReason: "no_key" } as Partial<RosterMember>, true],
      ["my personal", { ...personal, ownerHumanId: "ME" }, true],
      ["a colleague's personal", { ...personal, ownerHumanId: "someone" }, false],
      ["a colleague's personal, from a server that does not say who may call", { classification: "personal", ownerHumanId: "someone" }, false],
      ["a colleague's owner-only", { callableBy: "owner_only", ownerHumanId: "someone" }, false],
      ["an owner-only agent whose owner is unknown", { callableBy: "owner_only" }, false],
      ["gone", { status: "suspended" }, false],
    ];
    expect(cases.map(([name, extra]) => [name, dmListedAgent(member("one", "agent", extra), self.id)]))
      .toEqual(cases.map(([name, , listed]) => [name, listed]));
    expect(dmListedAgent(peer, self.id)).toBe(false);
  });
  it("keeps personal-agent calls on the existing owner-signed path", () => {
    const local = {
      ...agent,
      personalAgent: { ownerId: self.id, harness: "codex" },
    };
    expect(
      dmAdmissionHint(
        "@grok help",
        channel,
        makeDirectory([self, peer, local]),
        self.id
      )
    ).toBeNull();
  });
  it("stops promising an admission after the agent is seated", () => {
    expect(
      dmAdmissionHint(
        "@grok help",
        { ...channel, memberIds: [...channel.memberIds!, agent.id] },
        directory,
        self.id
      )
    ).toBeNull();
  });
  it("a group has a member summary and no arbitrary peer or implicit reply target", () => {
    const group = { ...channel, memberIds: [...channel.memberIds!, agent.id] };
    expect(dmPeer(group, directory, self.id)).toBeNull();
    expect(dmAutoReplyAgent(group, directory, self.id)).toBeNull();
    // 이름은 사람의 것이고 에이전트는 이름표다(#8126). 상대 · 자동 답장의 자격은 그래도 없다.
    expect(channelLabelParts(ko, group, directory, self.id)).toMatchObject({
      kind: "group",
      text: "Peer",
      isAgent: false,
      agents: [agent],
    });
    expect(
      dmAutoReplyAgent(
        { ...channel, memberIds: [self.id, agent.id] },
        directory,
        self.id
      )
    ).toBe(agent);
  });
  it("only the consented conversation exposes agent removal", () => {
    const group = { ...channel, memberIds: [...channel.memberIds!, agent.id] };
    expect(removableDmAgents(group, directory)).toEqual([]);
    expect(
      removableDmAgents({ ...group, dmKey: "admitted:dm" }, directory)
    ).toEqual([agent]);
  });
  it("keeps the server-pinned human on the reusable action card", () => {
    expect(
      parseApprovalAction({
        id: "dm.agent.admit",
        rows: [],
        required_role: "dm_participant",
        target_member_id: peer.id,
      })
    ).toMatchObject({
      targetMemberId: peer.id,
      requiredRole: "dm_participant",
    });
  });
  it("a participant waiting on someone else's card sees guidance instead of decision controls", () => {
    expect(
      approvalCardNote({
        settled: false,
        hasTarget: true,
        pendingHere: true,
        waitingForParticipant: true,
        offline: false,
        approvalsProvided: true,
      })
    ).toMatchObject({ kind: "participant", tone: "guidance" });
    expect(
      approvalCardNote({
        settled: true,
        hasTarget: true,
        pendingHere: false,
        waitingForParticipant: true,
        offline: false,
        approvalsProvided: true,
      })
    ).toBeNull();
  });
});
