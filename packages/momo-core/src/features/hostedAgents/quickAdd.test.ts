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
  canRequestChannelPersonalAgent,
  canViewTeamQuickAdd,
  confirmPersonalSeatStatus,
  confirmTeamQuickAddSeated,
  describeQuickAddAuthMode,
  describeQuickAddChannel,
  describeQuickAddPermission,
  hasChannelGuests,
  hasKnownExistingReadGrant,
  hasOtherChannelAdmin,
  hasZeroExtraGrantsAndJobs,
  isQuickAddCandidateSafeToApprove,
  isQuickAddChannelEligible,
  parseQuickAddApprove,
  parseQuickAddList,
  QUICK_ADD_ERROR_CODES,
  quickAddIneligibleBannerRef,
  quickAddRefusalFeedback,
  resolvePersonalAgentCardState,
  resolveQuickAddRestrictedState,
  resolveVerifiedBrandBadge,
  type QuickAddCandidate,
  type QuickAddReadTier,
} from "./quickAdd";
import { createMessageService } from "../../i18n/service";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";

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
  agentDisplayName: "Team Agent 1",
  handle: "team-agent-1",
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
        channelName: "ops-room",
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

  it("fails closed on inconsistent channel responses and non-zero extra grants/jobs", () => {
    const baseChannel = {
      channelId: CH,
      channelName: "ops-room",
      kind: "public",
      browseListed: true,
      memberCount: 4,
      hasGuests: false,
      isConfidential: false,
      archived: false,
      eligibleForQuickAdd: true,
      ineligibleReason: null as "has_guests" | null,
    };

    // Restricted channel response containing candidates -> fail closed.
    expect(
      parseQuickAddList(
        200,
        {
          channel: {
            ...baseChannel,
            hasGuests: true,
            eligibleForQuickAdd: false,
            ineligibleReason: "has_guests",
          },
          maxApprovedChannels: 50,
          candidates: [SAMPLE_CANDIDATE],
        },
        CH
      )
    ).toEqual({ kind: "failed", status: 200 });

    // Contradictory channel flags -> fail closed.
    expect(
      parseQuickAddList(
        200,
        {
          channel: { ...baseChannel, hasGuests: true, eligibleForQuickAdd: true, ineligibleReason: null },
          maxApprovedChannels: 50,
          candidates: [],
        },
        CH
      )
    ).toEqual({ kind: "failed", status: 200 });
    expect(
      parseQuickAddList(
        200,
        {
          channel: { ...baseChannel, eligibleForQuickAdd: false, ineligibleReason: null },
          maxApprovedChannels: 50,
          candidates: [],
        },
        CH
      )
    ).toEqual({ kind: "failed", status: 200 });
    expect(
      parseQuickAddList(
        200,
        {
          channel: { ...baseChannel, eligibleForQuickAdd: true, ineligibleReason: "has_guests" },
          maxApprovedChannels: 50,
          candidates: [],
        },
        CH
      )
    ).toEqual({ kind: "failed", status: 200 });

    // Any non-zero extra grant or job count -> fail closed.
    const nonZeroFields = [
      { newlyGrantedScopesCount: 1 },
      { newlyGrantedTeamMemoryCount: 1 },
      { newlyGrantedReadTierUpgradesCount: 1 },
      { newlyGrantedTeammateCallCount: 1 },
      { jobsEnqueuedOnApprove: 1 },
    ] as const;
    for (const patch of nonZeroFields) {
      const tampered = { ...SAMPLE_CANDIDATE, ...patch };
      expect(hasZeroExtraGrantsAndJobs(tampered)).toBe(false);
      expect(isQuickAddCandidateSafeToApprove(tampered)).toBe(false);
      expect(
        parseQuickAddList(
          200,
          { channel: baseChannel, maxApprovedChannels: 50, candidates: [tampered] },
          CH
        )
      ).toEqual({ kind: "failed", status: 200 });
    }

    // Channel eligibility & restricted-state helper also fail closed if given inconsistent data directly.
    const restrictedWithCandidate = {
      channel: {
        ...baseChannel,
        hasGuests: true,
        eligibleForQuickAdd: false,
        ineligibleReason: "has_guests" as const,
      },
      maxApprovedChannels: 50,
      candidates: [SAMPLE_CANDIDATE],
    };
    expect(isQuickAddChannelEligible(restrictedWithCandidate.channel)).toBe(false);
    expect(resolveQuickAddRestrictedState(restrictedWithCandidate, "ops-room")?.reason).toBe(
      "has_guests"
    );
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

  it("allows personal seat requests ONLY for active non-guest human members of the channel (ADR-0229 R91)", () => {
    expect(canRequestChannelPersonalAgent(makeMember(ME, { role: "member", channelIds: [CH] }), CH)).toBe(true);
    expect(canRequestChannelPersonalAgent(makeMember(ME, { role: "owner", channelIds: [CH] }), CH)).toBe(true);
    expect(canRequestChannelPersonalAgent(undefined, CH)).toBe(false);
    expect(canRequestChannelPersonalAgent(makeMember(ME, { role: "guest", channelIds: [CH] }), CH)).toBe(false);
    expect(canRequestChannelPersonalAgent(makeMember(ME, { role: "member", status: "suspended", channelIds: [CH] }), CH)).toBe(false);
    expect(canRequestChannelPersonalAgent(makeMember(ME, { role: "member", channelIds: [OTHER_CH] }), CH)).toBe(false);
    expect(canRequestChannelPersonalAgent(makeMember(AGENT, { kind: "agent", channelIds: [CH] }), CH)).toBe(false);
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
    const myRosterOnlyAgent = makeMember("a4", {
      kind: "agent",
      displayName: "Roster Only Bot",
      handle: "roster-only-bot",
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
      roster: [mySeatedAgent, myRosterOnlyAgent, otherPersonal, myAgent],
      connections: [
        makeConnection("c1", "a1", "active"),
        { ...makeConnection("c2", "a2", "active"), approvedChannelIds: [CH] },
        makeConnection("c4", "a4", "active"),
      ],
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
    expect(rows.map((r) => r.agent.id)).toEqual(["a1", "a4", "a2"]);
    expect(rows[0]?.seatStatus).toBe("pending");
    // 명부에만 있고 채널 승인이 없는 개인 에이전트는 alreadySeated=false 여야 한다(r2 Medium).
    expect(rows[1]?.alreadySeated).toBe(false);
    expect(rows[2]?.alreadySeated).toBe(true);
  });

  it("prioritizes latest personal request status over stale local pending and preserves recheck when unconfirmed (r2 Medium)", () => {
    const myAgent = makeMember("a1", {
      kind: "agent",
      displayName: "My Bot",
      handle: "my-bot",
      executionPlace: "external_connection",
      ownerHumanId: ME,
      channelIds: [CH],
    });
    const declinedRow = {
      seatRequestId: "r1",
      channelId: CH,
      status: "declined" as const,
      requestedAt: "2026-12-16T00:00:00Z",
      decidedAt: "2026-12-16T00:02:00Z",
    };
    const [rowAfterDecline] = buildPersonalAgentInviteRows({
      roster: [myAgent],
      connections: [{ ...makeConnection("c1", "a1", "active"), approvedChannelIds: [CH] }],
      ownRequestsByConnection: { c1: [declinedRow] },
      channelId: CH,
      viewerId: ME,
      query: "",
    });
    expect(rowAfterDecline?.alreadySeated).toBe(false);
    const afterDeclineView = resolvePersonalAgentCardState(rowAfterDecline!, {
      kind: "pending",
      sentRequestId: "r1",
      priorRequestId: null,
    });
    expect(afterDeclineView.isWaiting).toBe(false);
    expect(afterDeclineView.isDeclined).toBe(true);

    // unconfirmed 상태는 명부+승인이 있어도 대화로 단추에 가려지지 않는다.
    const [seatedRow] = buildPersonalAgentInviteRows({
      roster: [myAgent],
      connections: [{ ...makeConnection("c1", "a1", "active"), approvedChannelIds: [CH] }],
      ownRequestsByConnection: { c1: [] },
      channelId: CH,
      viewerId: ME,
      query: "",
    });
    const unconfirmedView = resolvePersonalAgentCardState(seatedRow!, { kind: "unconfirmed" });
    expect(unconfirmedView.isUnconfirmed).toBe(true);
    expect(unconfirmedView.alreadySeated).toBe(false);

    // 요청은 승인됐으나 명부 참여가 확인되지 않은 경우도 재확인 상태를 유지한다.
    const [approvedWithoutRosterRow] = buildPersonalAgentInviteRows({
      roster: [{ ...myAgent, channelIds: [] }],
      connections: [makeConnection("c1", "a1", "active")],
      ownRequestsByConnection: {
        c1: [
          {
            seatRequestId: "r2",
            channelId: CH,
            status: "approved",
            requestedAt: "2026-12-16T00:00:00Z",
            decidedAt: "2026-12-16T00:02:00Z",
          },
        ],
      },
      channelId: CH,
      viewerId: ME,
      query: "",
    });
    const partialView = resolvePersonalAgentCardState(approvedWithoutRosterRow!, undefined);
    expect(partialView.isUnconfirmed).toBe(true);
    expect(partialView.alreadySeated).toBe(false);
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
  it("marks team quick-add seated ONLY when fresh connection approvedChannelIds AND active roster membership confirm", () => {
    const memberInChannel = [makeMember(AGENT, { kind: "agent", channelIds: [CH] })];
    const memberNotInChannel = [makeMember(AGENT, { kind: "agent", channelIds: [] })];
    const suspendedInChannel = [
      makeMember(AGENT, { kind: "agent", status: "suspended", channelIds: [CH] }),
    ];
    const foreignWorkspaceMember = [
      makeMember(AGENT, {
        workspaceId: "00000000-0000-4000-8000-000000000099",
        kind: "agent",
        channelIds: [CH],
      }),
    ];
    const approvedConn: HostedAgentConnection = {
      ...makeConnection(CONN, AGENT, "active"),
      approvedChannelIds: [CH],
    };
    const unapprovedConn: HostedAgentConnection = {
      ...makeConnection(CONN, AGENT, "active"),
      approvedChannelIds: [OTHER_CH],
    };

    expect(
      confirmTeamQuickAddSeated({
        connection: approvedConn,
        roster: memberInChannel,
        workspaceId: WS,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(true);

    // Agent is already a channel member, but connection does NOT approve CH -> false!
    expect(
      confirmTeamQuickAddSeated({
        connection: unapprovedConn,
        roster: memberInChannel,
        workspaceId: WS,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);

    // Approved on connection, but agent is not an active channel member -> false!
    expect(
      confirmTeamQuickAddSeated({
        connection: approvedConn,
        roster: memberNotInChannel,
        workspaceId: WS,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);
    expect(
      confirmTeamQuickAddSeated({
        connection: approvedConn,
        roster: suspendedInChannel,
        workspaceId: WS,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);
    expect(
      confirmTeamQuickAddSeated({
        connection: approvedConn,
        roster: foreignWorkspaceMember,
        workspaceId: WS,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);

    // Either fetch failed (null) -> false (no stale fallback)!
    expect(
      confirmTeamQuickAddSeated({
        connection: null,
        roster: memberInChannel,
        workspaceId: WS,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);
    expect(
      confirmTeamQuickAddSeated({
        connection: approvedConn,
        roster: null,
        workspaceId: WS,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);
    // Disconnected or mismatched connection -> false!
    expect(
      confirmTeamQuickAddSeated({
        connection: { ...approvedConn, status: "disconnected" },
        roster: memberInChannel,
        workspaceId: WS,
        channelId: CH,
        connectionId: CONN,
        agentMemberId: AGENT,
      })
    ).toBe(false);
  });

  it("marks personal seat request approved ONLY when both seat status and fresh active roster membership confirm", () => {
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
        workspaceId: WS,
        channelId: CH,
        agentMemberId: AGENT,
      })
    ).toBe("approved");
    expect(
      confirmPersonalSeatStatus({
        requests: approvedRow,
        roster: [makeMember(AGENT, { kind: "agent", channelIds: [] })],
        workspaceId: WS,
        channelId: CH,
        agentMemberId: AGENT,
      })
    ).toBe("unknown");
    expect(
      confirmPersonalSeatStatus({
        requests: approvedRow,
        roster: null,
        workspaceId: WS,
        channelId: CH,
        agentMemberId: AGENT,
      })
    ).toBe("unknown");
    expect(
      confirmPersonalSeatStatus({
        requests: [{ ...approvedRow[0]!, status: "declined" }],
        roster: [makeMember(AGENT, { kind: "agent", channelIds: [] })],
        workspaceId: WS,
        channelId: CH,
        agentMemberId: AGENT,
      })
    ).toBe("declined");
  });

  it("describes Allowed A, Allowed B across all four read tiers, requires existing read grant metadata for since_approved/history, and locks unexplainable combinations", () => {
    const tierExpectedKey: Record<QuickAddReadTier, string> = {
      none: "hostedAgents.quickAdd.permReadNone",
      mention_thread: "hostedAgents.quickAdd.permReadMentionThread",
      since_approved: "hostedAgents.quickAdd.permReadSinceApproved",
      history: "hostedAgents.quickAdd.permReadHistory",
    };
    const GRANT_ID = "00000000-0000-4000-8000-000000000701";
    const APPROVED_AT_1 = Date.UTC(2026, 2, 10, 9, 15, 0);
    const APPROVED_AT_2 = Date.UTC(2026, 8, 24, 18, 40, 0);

    // Allowed B (jobs:read + runs:callback, NO messages:write) x 4 read tiers x propose toggle:
    // Must NEVER be labeled read-only; must report actual read tier, receive, result publishing, and propose.
    for (const tier of ["none", "mention_thread", "since_approved", "history"] as const) {
      for (const propose of [false, true]) {
        const scopes = [
          "agent:port:connect",
          "agent:jobs:read",
          "agent:runs:callback",
          ...(tier === "none" ? [] : ["messages:read"]),
          ...(propose ? ["workspace:propose"] : []),
        ];
        const needsGrant = tier === "since_approved" || tier === "history";
        const desc = describeQuickAddPermission(
          {
            effectiveReadTier: tier,
            effectiveReadGrantId: needsGrant ? GRANT_ID : null,
            effectiveReadApprovedAtMs: needsGrant ? APPROVED_AT_1 : null,
            effectiveScopes: scopes,
            canWriteMessages: false,
            canReportRuns: true,
            canReceiveInbox: false,
            canClaimJobs: true,
            canProposeWorkspaceActions: propose,
          },
          "ops-room"
        );
        expect(desc.explainable).toBe(true);
        if (desc.explainable) {
          expect(desc.read.key).toBe(tierExpectedKey[tier]);
          expect(desc.receive.key).toBe("hostedAgents.quickAdd.permReceiveJobsOnly");
          expect(desc.write.key).toBe("hostedAgents.quickAdd.permReportRunsOnly");
          expect(desc.propose.key).toBe(
            propose ? "hostedAgents.quickAdd.permProposeAllowed" : "hostedAgents.quickAdd.permProposeNone"
          );
        }
      }
    }

    // High (r2): since_approved / history MUST reflect distinct prior read approval timestamps and fail closed when grant ID or timestamp is missing.
    const ko = createMessageService({ messageLocale: "ko-KR", timeZone: "UTC", catalog: koCatalog });
    const since1 = describeQuickAddPermission(
      {
        effectiveReadTier: "since_approved",
        effectiveReadGrantId: GRANT_ID,
        effectiveReadApprovedAtMs: APPROVED_AT_1,
        effectiveScopes: ["agent:port:connect", "agent:inbox:read", "messages:read", "messages:write"],
        canWriteMessages: true,
        canReportRuns: false,
        canReceiveInbox: true,
        canClaimJobs: false,
        canProposeWorkspaceActions: false,
      },
      "ops-room"
    );
    const since2 = describeQuickAddPermission(
      {
        effectiveReadTier: "since_approved",
        effectiveReadGrantId: GRANT_ID,
        effectiveReadApprovedAtMs: APPROVED_AT_2,
        effectiveScopes: ["agent:port:connect", "agent:inbox:read", "messages:read", "messages:write"],
        canWriteMessages: true,
        canReportRuns: false,
        canReceiveInbox: true,
        canClaimJobs: false,
        canProposeWorkspaceActions: false,
      },
      "ops-room"
    );
    expect(since1.explainable).toBe(true);
    expect(since2.explainable).toBe(true);
    if (since1.explainable && since2.explainable) {
      const text1 = ko.formatMessage(since1.read.key, since1.read.values as never);
      const text2 = ko.formatMessage(since2.read.key, since2.read.values as never);
      expect(text1).not.toBe(text2);
      expect(text1).toContain("지금 추가하기 전의 글도 읽어요");
      expect(text2).toContain("지금 추가하기 전의 글도 읽어요");
      // 긴 ID는 문장이 아니라 카드의 「자세히」 안에 선다(#8126 16번). 사실은 빠지지 않는다.
      expect(text1).not.toContain(GRANT_ID);
      expect(since1.readGrantId).toBe(GRANT_ID);
      expect(ko.formatMessage("hostedAgents.quickAdd.permReadGrantId", { grantId: since1.readGrantId! })).toContain(GRANT_ID);
    }

    for (const tier of ["since_approved", "history"] as const) {
      for (const badGrant of [
        { effectiveReadGrantId: null, effectiveReadApprovedAtMs: null },
        { effectiveReadGrantId: GRANT_ID, effectiveReadApprovedAtMs: null },
        { effectiveReadGrantId: null, effectiveReadApprovedAtMs: APPROVED_AT_1 },
        { effectiveReadGrantId: "   ", effectiveReadApprovedAtMs: APPROVED_AT_1 },
        { effectiveReadGrantId: GRANT_ID, effectiveReadApprovedAtMs: 0 },
      ]) {
        const candidate: QuickAddCandidate = {
          ...SAMPLE_CANDIDATE,
          effectiveScopes: ["agent:port:connect", "agent:inbox:read", "messages:read", "messages:write"],
          effectiveReadTier: tier,
          ...badGrant,
        };
        expect(hasKnownExistingReadGrant(candidate)).toBe(false);
        expect(describeQuickAddPermission(candidate, "ops-room")).toEqual({ explainable: false });
        expect(isQuickAddCandidateSafeToApprove(candidate)).toBe(false);
        expect(
          parseQuickAddList(
            200,
            {
              channel: {
                channelId: CH,
                channelName: "ops-room",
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
              candidates: [candidate],
            },
            CH
          )
        ).toEqual({ kind: "failed", status: 200 });
      }
    }

    // Auth mode & channel visibility helpers (Medium #1)
    expect(describeQuickAddAuthMode("static_bearer")).toEqual({
      key: "hostedAgents.quickAdd.authModeStaticBearer",
    });
    expect(describeQuickAddAuthMode("oauth")).toEqual({
      key: "hostedAgents.quickAdd.authModeOauth",
    });
    expect(describeQuickAddAuthMode("unknown_mode")).toBeNull();
    expect(isQuickAddCandidateSafeToApprove({ ...SAMPLE_CANDIDATE, authMode: "unknown_mode" })).toBe(
      false
    );
    expect(
      describeQuickAddChannel({
        channelId: CH,
        channelName: "ops-room",
        kind: "private",
        browseListed: false,
        memberCount: 5,
        hasGuests: false,
        isConfidential: false,
        archived: false,
        eligibleForQuickAdd: true,
        ineligibleReason: null,
      })
    ).toEqual({
      key: "hostedAgents.quickAdd.channelPrivate",
      values: { memberCount: 5 },
    });

    // Allowed A (write only) and Allowed A+B (write + report runs)
    const allowedA = describeQuickAddPermission(
      {
        effectiveReadTier: "none",
        effectiveReadGrantId: null,
        effectiveReadApprovedAtMs: null,
        effectiveScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
        canWriteMessages: true,
        canReportRuns: false,
        canReceiveInbox: true,
        canClaimJobs: false,
        canProposeWorkspaceActions: false,
      },
      "ops-room"
    );
    expect(allowedA).toEqual({
      explainable: true,
      read: { key: "hostedAgents.quickAdd.permReadNone", values: { channel: "ops-room" } },
      readGrantId: null,
      receive: { key: "hostedAgents.quickAdd.permReceiveInboxOnly" },
      write: { key: "hostedAgents.quickAdd.permWriteMessagesOnly" },
      propose: { key: "hostedAgents.quickAdd.permProposeNone" },
    });

    const allowedAB = describeQuickAddPermission(
      {
        effectiveReadTier: "history",
        effectiveReadGrantId: GRANT_ID,
        effectiveReadApprovedAtMs: APPROVED_AT_1,
        effectiveScopes: [
          "agent:port:connect",
          "agent:jobs:read",
          "agent:runs:callback",
          "messages:read",
          "messages:write",
          "workspace:propose",
        ],
        canWriteMessages: true,
        canReportRuns: true,
        canReceiveInbox: false,
        canClaimJobs: true,
        canProposeWorkspaceActions: true,
      },
      "ops-room"
    );
    expect(allowedAB).toEqual({
      explainable: true,
      read: {
        key: "hostedAgents.quickAdd.permReadHistory",
        values: { channel: "ops-room", approvedAt: APPROVED_AT_1 },
      },
      readGrantId: GRANT_ID,
      receive: { key: "hostedAgents.quickAdd.permReceiveJobsOnly" },
      write: { key: "hostedAgents.quickAdd.permWriteAndReportRuns" },
      propose: { key: "hostedAgents.quickAdd.permProposeAllowed" },
    });

    // Unexplainable / disallowed combinations MUST be locked (explainable: false):
    // 1. Read-only (no write, no report runs)
    expect(
      describeQuickAddPermission(
        {
          effectiveReadTier: "history",
          effectiveReadGrantId: GRANT_ID,
          effectiveReadApprovedAtMs: APPROVED_AT_1,
          effectiveScopes: ["agent:port:connect", "agent:inbox:read", "messages:read"],
          canWriteMessages: false,
          canReportRuns: false,
          canReceiveInbox: true,
          canClaimJobs: false,
          canProposeWorkspaceActions: false,
        },
        "ops-room"
      )
    ).toEqual({ explainable: false });

    // 2. runs:callback without jobs:read (fails Allowed B)
    expect(
      describeQuickAddPermission(
        {
          effectiveReadTier: "none",
          effectiveReadGrantId: null,
          effectiveReadApprovedAtMs: null,
          effectiveScopes: ["agent:port:connect", "agent:inbox:read", "agent:runs:callback"],
          canWriteMessages: false,
          canReportRuns: true,
          canReceiveInbox: true,
          canClaimJobs: false,
          canProposeWorkspaceActions: false,
        },
        "ops-room"
      )
    ).toEqual({ explainable: false });

    // 3. workspace:initiate included
    expect(
      describeQuickAddPermission(
        {
          effectiveReadTier: "none",
          effectiveReadGrantId: null,
          effectiveReadApprovedAtMs: null,
          effectiveScopes: [
            "agent:port:connect",
            "agent:inbox:read",
            "messages:write",
            "workspace:initiate",
          ],
          canWriteMessages: true,
          canReportRuns: false,
          canReceiveInbox: true,
          canClaimJobs: false,
          canProposeWorkspaceActions: false,
        },
        "ops-room"
      )
    ).toEqual({ explainable: false });

    // 4. Unknown scope or scope/tier contradiction
    expect(
      describeQuickAddPermission(
        {
          effectiveReadTier: "history",
          effectiveReadGrantId: GRANT_ID,
          effectiveReadApprovedAtMs: APPROVED_AT_1,
          effectiveScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
          canWriteMessages: true,
          canReportRuns: false,
          canReceiveInbox: true,
          canClaimJobs: false,
          canProposeWorkspaceActions: false,
        },
        "ops-room"
      )
    ).toEqual({ explainable: false });

    expect(quickAddIneligibleBannerRef("has_guests", "partner").key).toBe(
      "hostedAgents.quickAdd.restrictedGuests"
    );
    expect(quickAddIneligibleBannerRef("is_confidential", "comp").key).toBe(
      "hostedAgents.quickAdd.restrictedConfidential"
    );
  });
});
