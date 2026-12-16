import { afterEach, describe, expect, it, vi } from "vitest";
import { coreHost, installCoreHost, resetCoreHost } from "../../runtime/host";
import type { RosterMember } from "../../lib/api";
import {
  approveHostedTeamAgentQuickAdd,
  hostedTeamQuickAddQueryKey,
  listAddableHostedTeamAgents,
} from "./api";
import type { HostedAgentConnection } from "./model";
import {
  buildPersonalAgentInviteRows,
  canOpenChannelAgentInvite,
  canViewTeamQuickAdd,
  confirmPersonalSeatStatus,
  confirmTeamQuickAddSeated,
  describeQuickAddPermission,
  hasChannelGuests,
  hasOtherChannelAdmin,
  parseQuickAddApprove,
  parseQuickAddList,
  QUICK_ADD_ERROR_CODES,
  quickAddIneligibleBannerRef,
  quickAddRefusalFeedback,
  resolveVerifiedBrandBadge,
  type QuickAddCandidate,
} from "./quickAdd";

const WS = "00000000-0000-4000-8000-000000000001";
const CH = "00000000-0000-4000-8000-000000000101";
const OTHER_CH = "00000000-0000-4000-8000-000000000102";
const CONN = "00000000-0000-4000-8000-000000000201";
const AGENT = "00000000-0000-4000-8000-000000000301";
const ME = "00000000-0000-4000-8000-000000000401";
const OTHER_ADMIN = "00000000-0000-4000-8000-000000000402";
const OTHER_USER = "00000000-0000-4000-8000-000000000403";

const SAMPLE_CANDIDATE: QuickAddCandidate = {
  connectionId: CONN,
  agentMemberId: AGENT,
  agentDisplayName: "Grok Bot",
  handle: "release",
  classification: "team",
  executionPlace: "external_connection",
  verifiedBrandBadge: null,
  authMode: "static_bearer",
  approvedChannelCountBefore: 1,
  approvedChannelCountAfter: 2,
  maxApprovedChannels: 50,
  effectiveScopes: ["agent:inbox:read", "agent:port:connect", "messages:write"],
  effectiveReadTier: "none",
  effectiveReadGrantId: null,
  effectiveReadApprovedAtMs: null,
  canWriteMessages: true,
  canReportRuns: false,
  canReceiveInbox: true,
  canClaimJobs: false,
  canProposeWorkspaceActions: false,
  existingTeamMemoryGrant: false,
  newlyGrantedScopesCount: 0,
  newlyGrantedTeamMemoryCount: 0,
  newlyGrantedReadTierUpgradesCount: 0,
  newlyGrantedTeammateCallCount: 0,
  jobsEnqueuedOnApprove: 0,
  alreadyChannelMember: false,
  reSeat: false,
  previewToken: "qapv1.payload.mac",
  expiresAtMs: 1797345300000,
};

function makeMember(id: string, patch: Partial<RosterMember>): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "Member",
    handle: "member",
    role: "member",
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...patch,
  };
}

function makeConnection(id: string, agentMemberId: string, status: HostedAgentConnection["status"] = "active"): HostedAgentConnection {
  return {
    id,
    agentMemberId,
    status,
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: [],
    approvedScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function serve(status: number, body: unknown) {
  installCoreHost({ ...coreHost(), apiBase: () => "https://api.test", buildMode: () => "test" });
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetCoreHost();
});

describe("resolveVerifiedBrandBadge (#7506 AC #2)", () => {
  it("accepts only the four closed verified brand identifiers", () => {
    expect(resolveVerifiedBrandBadge("grokbot")).toBe("grokbot");
    expect(resolveVerifiedBrandBadge("muse")).toBe("muse");
    expect(resolveVerifiedBrandBadge("dots")).toBe("dots");
    expect(resolveVerifiedBrandBadge("pickle")).toBe("pickle");
  });

  it("rejects display names, handles, detection guesses, and unknown values", () => {
    for (const raw of ["Grok Bot", "grok", "@grok", "Muse", "Dots", "claude", "", null, undefined, 42]) {
      expect(resolveVerifiedBrandBadge(raw)).toBeNull();
    }
  });
});

describe("quick-add REST wire contract & secret hygiene (#7506)", () => {
  it("lists addable team agents with no-store, strips unknown fields, and logs nothing", async () => {
    const logs = (["log", "info", "debug", "warn", "error"] as const).map((k) =>
      vi.spyOn(console, k).mockImplementation(() => {})
    );
    const fetch = serve(200, {
      channel: {
        channelId: CH,
        channelName: "release",
        kind: "public",
        browseListed: true,
        memberCount: 4,
        hasGuests: false,
        isConfidential: false,
        archived: false,
        eligibleForQuickAdd: true,
        ineligibleReason: null,
      },
      maxApprovedChannels: 50,
      candidates: [{ ...SAMPLE_CANDIDATE, secretLeak: "must-not-pass" }],
    });

    const res = await listAddableHostedTeamAgents(WS, CH);
    expect(res.kind).toBe("ok");
    if (res.kind === "ok") {
      expect(res.data.candidates).toHaveLength(1);
      expect(res.data.candidates[0]?.verifiedBrandBadge).toBeNull();
      expect("secretLeak" in res.data.candidates[0]!).toBe(false);
    }
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.test/v1/workspaces/${WS}/channels/${CH}/hosted-team-agents/addable`);
    expect(init).toMatchObject({ method: "GET", cache: "no-store" });
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("posts strictly {previewToken} with no-store and rejects jobsEnqueued !== 0", async () => {
    const fetch = serve(200, {
      connectionId: CONN,
      channelId: CH,
      agentMemberId: AGENT,
      approvedChannelCount: 2,
      effectiveReadTier: "none",
      effectiveReadGrantId: null,
      effectiveReadApprovedAtMs: null,
      reSeated: false,
      jobsEnqueued: 0,
    });

    const ok = await approveHostedTeamAgentQuickAdd(WS, CH, CONN, "qapv1.p.m");
    expect(ok.kind).toBe("ok");
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init).toMatchObject({ method: "POST", cache: "no-store" });
    expect(JSON.parse(String(init.body))).toEqual({ previewToken: "qapv1.p.m" });

    // Non-zero jobsEnqueued must fail closed.
    const bad = parseQuickAddApprove(
      200,
      {
        connectionId: CONN,
        channelId: CH,
        agentMemberId: AGENT,
        approvedChannelCount: 2,
        effectiveReadTier: "none",
        effectiveReadGrantId: null,
        effectiveReadApprovedAtMs: null,
        reSeated: false,
        jobsEnqueued: 1,
      },
      CH,
      CONN
    );
    expect(bad).toEqual({ kind: "failed", status: 200 });
  });

  it("discards mismatched channelId responses and detects unsupported legacy servers", () => {
    const wrongChannel = parseQuickAddList(
      200,
      {
        channel: {
          channelId: OTHER_CH,
          channelName: "other",
          kind: "public",
          browseListed: true,
          memberCount: 2,
          hasGuests: false,
          isConfidential: false,
          archived: false,
          eligibleForQuickAdd: true,
          ineligibleReason: null,
        },
        maxApprovedChannels: 50,
        candidates: [],
      },
      CH
    );
    expect(wrongChannel).toEqual({ kind: "failed", status: 200 });

    // Legacy 404 without closed error.code -> unsupported; 404 with not_found -> notFound.
    expect(parseQuickAddList(404, null, CH)).toEqual({ kind: "unsupported" });
    expect(parseQuickAddList(404, { error: { code: "not_found" } }, CH)).toEqual({
      kind: "notFound",
    });
    expect(parseQuickAddList(405, null, CH)).toEqual({ kind: "unsupported" });
    expect(parseQuickAddList(409, { error: { code: "hosted_delivery_disabled" } }, CH)).toEqual({
      kind: "disabled",
    });
    expect(parseQuickAddList(403, { error: { code: "forbidden" } }, CH)).toEqual({
      kind: "forbidden",
    });
  });

  it("maps every closed server error code to a defined recovery action", () => {
    for (const code of QUICK_ADD_ERROR_CODES) {
      const parsed = parseQuickAddApprove(409, { error: { code, message: "raw-en" } }, CH, CONN);
      expect(parsed).toEqual({ kind: "refused", code, status: 409 });
      const fb = quickAddRefusalFeedback(code);
      expect(fb.messageKey.startsWith("hostedAgents.quickAdd.")).toBe(true);
    }
  });

  it("includes channelId in the query key so switching rooms never reuses stale cache", () => {
    expect(hostedTeamQuickAddQueryKey(WS, CH)).not.toEqual(
      hostedTeamQuickAddQueryKey(WS, OTHER_CH)
    );
  });
});

describe("role & channel boundaries (positive + negative controls)", () => {
  it("allows team quick-add only for owner/admin and blocks member/guest/undefined", () => {
    expect(canViewTeamQuickAdd("owner")).toBe(true);
    expect(canViewTeamQuickAdd("admin")).toBe(true);
    expect(canViewTeamQuickAdd("member")).toBe(false);
    expect(canViewTeamQuickAdd("guest")).toBe(false);
    expect(canViewTeamQuickAdd(undefined)).toBe(false);
  });

  it("blocks channel agent invite entry for guests, DMs, and archived channels", () => {
    expect(canOpenChannelAgentInvite("owner", "public")).toBe(true);
    expect(canOpenChannelAgentInvite("member", "private")).toBe(true);
    expect(canOpenChannelAgentInvite("guest", "public")).toBe(false);
    expect(canOpenChannelAgentInvite("owner", "dm")).toBe(false);
    expect(canOpenChannelAgentInvite("owner", "public", true)).toBe(false);
    expect(canOpenChannelAgentInvite(undefined, "public")).toBe(false);
  });

  it("shows only viewer's own external personal agents and never leaks other members' agents", () => {
    const myAgent = makeMember("a1", {
      kind: "agent",
      displayName: "My Bot",
      handle: "my-bot",
      executionPlace: "external_connection",
      ownerHumanId: ME,
      channelIds: [],
    });
    const mySeatedAgent = makeMember("a2", {
      kind: "agent",
      displayName: "Already Here",
      handle: "here-bot",
      executionPlace: "external_connection",
      ownerHumanId: ME,
      channelIds: [CH],
    });
    const otherPersonal = makeMember("a3", {
      kind: "agent",
      displayName: "Other Personal",
      handle: "other-bot",
      executionPlace: "external_connection",
      ownerHumanId: OTHER_USER,
      channelIds: [],
    });
    const rows = buildPersonalAgentInviteRows({
      roster: [mySeatedAgent, otherPersonal, myAgent],
      connections: [makeConnection("c1", "a1", "active"), makeConnection("c2", "a2", "active")],
      ownRequestsByConnection: {
        c1: [
          {
            seatRequestId: "r1",
            channelId: CH,
            status: "pending",
            requestedAt: "2026-12-16T00:00:00Z",
            decidedAt: null,
          },
        ],
      },
      channelId: CH,
      viewerId: ME,
      query: "",
    });
    expect(rows.map((r) => r.agent.id)).toEqual(["a1", "a2"]);
    expect(rows[0]?.seatStatus).toBe("pending");
    expect(rows[1]?.alreadySeated).toBe(true);
  });

  it("detects presence of another workspace admin and guests in channel", () => {
    const soleAdminRoster = [
      makeMember(ME, { role: "owner", channelIds: [CH] }),
      makeMember(OTHER_USER, { role: "member", channelIds: [CH] }),
    ];
    expect(hasOtherChannelAdmin(soleAdminRoster, CH, ME)).toBe(false);
    expect(hasChannelGuests(soleAdminRoster, CH)).toBe(false);

    const withOtherAdminAndGuest = [
      ...soleAdminRoster,
      makeMember(OTHER_ADMIN, { role: "admin", channelIds: [CH] }),
      makeMember("g1", { role: "guest", channelIds: [CH] }),
    ];
    expect(hasOtherChannelAdmin(withOtherAdminAndGuest, CH, ME)).toBe(true);
    expect(hasChannelGuests(withOtherAdminAndGuest, CH)).toBe(true);
  });
});

describe("re-read confirmation & permission description", () => {
  it("marks team quick-add seated ONLY when both server approval and roster membership confirm", () => {
    const memberInChannel = [makeMember(AGENT, { kind: "agent", channelIds: [CH] })];
    const memberNotInChannel = [makeMember(AGENT, { kind: "agent", channelIds: [] })];
    const okEmpty = {
      kind: "ok" as const,
      data: {
        channel: {
          channelId: CH,
          channelName: "release",
          kind: "public",
          browseListed: true,
          memberCount: 3,
          hasGuests: false,
          isConfidential: false,
          archived: false,
          eligibleForQuickAdd: true,
          ineligibleReason: null,
        },
        maxApprovedChannels: 50,
        candidates: [],
      },
    };
    const okStillCandidate = {
      kind: "ok" as const,
      data: { ...okEmpty.data, candidates: [SAMPLE_CANDIDATE] },
    };

    expect(
      confirmTeamQuickAddSeated({
        listResult: okEmpty,
        roster: memberInChannel,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(true);
    // Missing membership -> false
    expect(
      confirmTeamQuickAddSeated({
        listResult: okEmpty,
        roster: memberNotInChannel,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);
    // Still unapproved candidate -> false
    expect(
      confirmTeamQuickAddSeated({
        listResult: okStillCandidate,
        roster: memberInChannel,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);
    // Failed re-read -> false
    expect(
      confirmTeamQuickAddSeated({
        listResult: { kind: "failed" },
        roster: memberInChannel,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);
  });

  it("marks personal seat request approved ONLY when both seat status and roster membership confirm", () => {
    const approvedRow = [
      {
        seatRequestId: "r1",
        channelId: CH,
        status: "approved" as const,
        requestedAt: "2026-12-16T00:00:00Z",
        decidedAt: "2026-12-16T00:01:00Z",
      },
    ];
    expect(
      confirmPersonalSeatStatus({
        requests: approvedRow,
        roster: [makeMember(AGENT, { kind: "agent", channelIds: [CH] })],
        channelId: CH,
        agentMemberId: AGENT,
      })
    ).toBe("approved");
    expect(
      confirmPersonalSeatStatus({
        requests: approvedRow,
        roster: [makeMember(AGENT, { kind: "agent", channelIds: [] })],
        channelId: CH,
        agentMemberId: AGENT,
      })
    ).toBe("pending");
  });

  it("describes all four read tiers and read-only mode truthfully", () => {
    expect(describeQuickAddPermission({ effectiveReadTier: "none", canWriteMessages: true }, "release").key).toBe(
      "hostedAgents.quickAdd.permMentionOnly"
    );
    expect(describeQuickAddPermission({ effectiveReadTier: "mention_thread", canWriteMessages: true }, "release").key).toBe(
      "hostedAgents.quickAdd.permMentionThread"
    );
    expect(describeQuickAddPermission({ effectiveReadTier: "since_approved", canWriteMessages: true }, "release").key).toBe(
      "hostedAgents.quickAdd.permSinceApproved"
    );
    expect(describeQuickAddPermission({ effectiveReadTier: "history", canWriteMessages: true }, "release").key).toBe(
      "hostedAgents.quickAdd.permHistory"
    );
    expect(describeQuickAddPermission({ effectiveReadTier: "none", canWriteMessages: false }, "release").key).toBe(
      "hostedAgents.quickAdd.permReadOnly"
    );
    expect(quickAddIneligibleBannerRef("has_guests", "partner").key).toBe(
      "hostedAgents.quickAdd.restrictedGuests"
    );
    expect(quickAddIneligibleBannerRef("is_confidential", "comp").key).toBe(
      "hostedAgents.quickAdd.restrictedConfidential"
    );
  });
});
