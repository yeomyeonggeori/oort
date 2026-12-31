import { describe, expect, it } from "vitest";
import { grantPage } from "./agentGrantPage";
import { createMessageService } from "../../i18n/service";
import { catalog } from "../../i18n/generated/ko-KR";
import { ApiError } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import {
  AGENT_TEAM_MEMORY_AUTH_LOCATIONS,
  AGENT_TEAM_MEMORY_CALLABLE_BY,
  AGENT_TEAM_MEMORY_CLASSIFICATIONS,
  AGENT_TEAM_MEMORY_EXECUTION_PLACES,
  AGENT_TEAM_MEMORY_GRANT_ERROR_KINDS,
  AGENT_TEAM_MEMORY_GRANT_SCHEMA,
  AGENT_TEAM_MEMORY_GRANT_STATES,
  AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA,
  AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNERS,
  TEAM_MEMORY_ADMIN_GRANT_REQUIRED_CODE,
  agentClassificationDisplay,
  agentExecutionPlaceGroup,
  agentExecutionSide,
  canAdminGrantTeamMemory,
  canAdminRevokeTeamMemory,
  canOwnerResumeTeamMemory,
  canOwnerTurnOffTeamMemory,
  classifyAgentTeamMemoryGrantError,
  deriveAdminTeamMemoryGrantsEntry,
  deriveMemoryOperatorSwitchNotice,
  deriveOwnerTeamMemoryGrantEntry,
  isAgentTeamMemoryGrantsAbsent,
  isTeamMemoryAdminRole,
  parseAgentTeamMemoryGrant,
  parseAgentTeamMemoryGrantListResponse,
  parseAgentTeamMemoryGrantMutationResponse,
  parseAgentTeamMemoryGrantResponse,
  shouldShowTeamMemoryGrantEntry,
} from "./agentGrantsModel";

const AGENT_ID = "00000000-0000-7000-8000-000000000801";
const OWNER_ID = "00000000-0000-7000-8000-000000000802";
const ADMIN_ID = "00000000-0000-7000-8000-000000000803";

function grantWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId: AGENT_ID,
    handle: "helper-bot",
    displayName: "도움 에이전트",
    status: "active",
    classification: "team",
    classificationStatus: "classified",
    invocationScope: "workspace",
    callableBy: "teammates",
    executionPlace: "shared_runner",
    authLocation: "server_vault",
    modelLicenseOwner: "team",
    grantState: "not_granted",
    adminGranted: false,
    ownerOptedOut: false,
    canReadTeamMemory: false,
    ...overrides,
  };
}

describe("agent team-memory grant model & wire parsing (#7390)", () => {
  it("supports exactly the four closed grant states and rejects out-of-scope or unknown states", () => {
    expect(AGENT_TEAM_MEMORY_GRANT_STATES).toEqual([
      "not_granted",
      "granted",
      "revoked",
      "owner_opted_out",
    ]);
    for (const grantState of AGENT_TEAM_MEMORY_GRANT_STATES) {
      const parsed = parseAgentTeamMemoryGrant(grantWire({ grantState }));
      expect(parsed.grantState).toBe(grantState);
    }
    for (const invalid of ["regrant_required", "pending", "allowed", "", 123]) {
      expect(() => parseAgentTeamMemoryGrant(grantWire({ grantState: invalid }))).toThrow(
        WireShapeError
      );
    }
  });

  it("maps every execution place into server-inside vs server-outside boundary", () => {
    expect(AGENT_TEAM_MEMORY_EXECUTION_PLACES).toHaveLength(5);
    expect(agentExecutionSide("same_server")).toBe("inside_server");
    expect(agentExecutionSide("shared_runner")).toBe("inside_server");
    expect(agentExecutionSide("dedicated_runner")).toBe("inside_server");
    expect(agentExecutionSide("local_machine")).toBe("outside_server");
    expect(agentExecutionSide("external_connection")).toBe("outside_server");

    for (const executionPlace of AGENT_TEAM_MEMORY_EXECUTION_PLACES) {
      expect(parseAgentTeamMemoryGrant(grantWire({ executionPlace })).executionPlace).toBe(
        executionPlace
      );
    }
    expect(() =>
      parseAgentTeamMemoryGrant(grantWire({ executionPlace: "cloud_unknown" }))
    ).toThrow(WireShapeError);
  });

  it("parses classification, callableBy, authLocation, and modelLicenseOwner faithfully", () => {
    for (const classification of AGENT_TEAM_MEMORY_CLASSIFICATIONS) {
      const g = parseAgentTeamMemoryGrant(grantWire({ classification }));
      expect(g.classification).toBe(classification);
      expect(agentClassificationDisplay(g)).toBe(classification);
    }
    for (const callableBy of AGENT_TEAM_MEMORY_CALLABLE_BY) {
      expect(parseAgentTeamMemoryGrant(grantWire({ callableBy })).callableBy).toBe(callableBy);
    }
    for (const authLocation of AGENT_TEAM_MEMORY_AUTH_LOCATIONS) {
      expect(parseAgentTeamMemoryGrant(grantWire({ authLocation })).authLocation).toBe(
        authLocation
      );
    }
    for (const modelLicenseOwner of AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNERS) {
      expect(
        parseAgentTeamMemoryGrant(grantWire({ modelLicenseOwner })).modelLicenseOwner
      ).toBe(modelLicenseOwner);
    }
  });

  it("carries the verified model name only when the server sends one, and rejects contradictory pairs (#8102)", () => {
    const model = (over: Record<string, unknown>) => parseAgentTeamMemoryGrant(grantWire(over));
    expect(model({ modelName: "claude-sonnet-4-6", modelUnknownReason: null }).modelName).toBe("claude-sonnet-4-6");
    for (const reason of [
      "hermes_default",
      "team_default_ai",
      "owner_only",
      "local_machine",
      "external_runtime",
      "unknown",
      "a_reason_from_a_newer_server",
    ]) {
      expect("modelName" in model({ modelName: null, modelUnknownReason: reason }), reason).toBe(false);
    }
    // 옛 서버: 두 필드가 아예 없다.
    expect("modelName" in model({})).toBe(false);
    // 서버의 자리 이름은 모델 이름이 아니다(#8126).
    expect("modelName" in model({ modelName: "hosted-agent", modelUnknownReason: null })).toBe(false);
    for (const broken of [
      { modelName: "claude-sonnet-4-6", modelUnknownReason: "unknown" },
      { modelName: "", modelUnknownReason: null },
      { modelName: 4, modelUnknownReason: null },
      { modelName: null, modelUnknownReason: 1 },
    ]) {
      expect(() => model(broken), JSON.stringify(broken)).toThrow(WireShapeError);
    }
  });

  it("never invents values the server omitted and drops unexpected extra keys", () => {
    const raw = grantWire({
      classificationStatus: "pending",
      owner: { id: OWNER_ID, displayName: "주인" },
      invocationScope: "owner_only",
      callableBy: "owner_only",
      // Extra fields that must never leak into the parsed model.
      memoryTitle: "secret title",
      memoryBody: "secret body",
      memoryCount: 42,
    });
    delete raw.classification;

    const parsed = parseAgentTeamMemoryGrant(raw);
    expect(parsed.classification).toBeUndefined();
    expect("classification" in parsed).toBe(false);
    // Even with owner + owner_only present, pending classification is never guessed as "personal".
    expect(agentClassificationDisplay(parsed)).toBe("pending");
    expect(parsed.grantedByMemberId).toBeUndefined();
    expect(parsed.grantedAtMs).toBeUndefined();
    expect(parsed.revokedByMemberId).toBeUndefined();
    expect(parsed.revokedAtMs).toBeUndefined();
    expect(parsed.ownerOptedOutAtMs).toBeUndefined();
    expect("memoryTitle" in parsed).toBe(false);
    expect("memoryBody" in parsed).toBe(false);
    expect("memoryCount" in parsed).toBe(false);

    // Team agent without owner keeps owner absent.
    const teamParsed = parseAgentTeamMemoryGrant(grantWire());
    expect(teamParsed.owner).toBeUndefined();
    expect("owner" in teamParsed).toBe(false);
  });

  it("preserves optional owner and timestamps when present and rejects malformed optional values", () => {
    const parsed = parseAgentTeamMemoryGrant(
      grantWire({
        classification: "personal",
        owner: { id: OWNER_ID, displayName: "에이전트 주인" },
        grantState: "owner_opted_out",
        adminGranted: true,
        grantedByMemberId: ADMIN_ID,
        grantedAtMs: 1_800_000_000_000,
        ownerOptedOut: true,
        ownerOptedOutAtMs: 1_800_000_005_000,
        canReadTeamMemory: false,
      })
    );
    expect(parsed.owner).toEqual({ id: OWNER_ID, displayName: "에이전트 주인" });
    expect(parsed.grantedByMemberId).toBe(ADMIN_ID);
    expect(parsed.grantedAtMs).toBe(1_800_000_000_000);
    expect(parsed.ownerOptedOutAtMs).toBe(1_800_000_005_000);

    expect(() => parseAgentTeamMemoryGrant(grantWire({ classification: "org" }))).toThrow(
      WireShapeError
    );
    expect(() => parseAgentTeamMemoryGrant(grantWire({ classification: null }))).toThrow(
      WireShapeError
    );
    expect(() => parseAgentTeamMemoryGrant(grantWire({ owner: { id: "", displayName: "a" } }))).toThrow(
      WireShapeError
    );
    expect(() => parseAgentTeamMemoryGrant(grantWire({ grantedAtMs: 12.5 }))).toThrow(
      WireShapeError
    );
    expect(() => parseAgentTeamMemoryGrant(grantWire({ grantedByMemberId: "" }))).toThrow(
      WireShapeError
    );
  });

  it("enforces schema tags and envelope shapes on list, single, and mutation responses", () => {
    expect(
      parseAgentTeamMemoryGrantListResponse({
        schema: AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA,
        agents: [grantWire()],
      }).agents
    ).toHaveLength(1);
    expect(() =>
      parseAgentTeamMemoryGrantListResponse({ schema: "wrong.v1", agents: [] })
    ).toThrow(WireShapeError);
    expect(() =>
      parseAgentTeamMemoryGrantListResponse({
        schema: AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA,
        agents: "nope",
      })
    ).toThrow(WireShapeError);

    expect(
      parseAgentTeamMemoryGrantResponse({
        schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
        grant: grantWire(),
      }).agentId
    ).toBe(AGENT_ID);
    expect(() =>
      parseAgentTeamMemoryGrantResponse({ schema: "wrong.v1", grant: grantWire() })
    ).toThrow(WireShapeError);

    expect(
      parseAgentTeamMemoryGrantMutationResponse({
        schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
        grant: grantWire({ grantState: "granted", adminGranted: true, canReadTeamMemory: true }),
        changed: true,
      })
    ).toMatchObject({ changed: true, grant: { grantState: "granted" } });
    expect(() =>
      parseAgentTeamMemoryGrantMutationResponse({
        schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
        grant: grantWire(),
      })
    ).toThrow(WireShapeError);
  });
});

describe("old-server folding and entry visibility (#7390)", () => {
  it("folds only 404/405/501 into absent and never folds permission, conflict, 5xx, or network errors", () => {
    for (const status of [404, 405, 501]) {
      expect(isAgentTeamMemoryGrantsAbsent(new ApiError(status, "absent"))).toBe(true);
    }
    for (const status of [400, 401, 403, 409, 422, 429, 500, 502, 503]) {
      expect(isAgentTeamMemoryGrantsAbsent(new ApiError(status, "err"))).toBe(false);
    }
    expect(isAgentTeamMemoryGrantsAbsent(new NetworkError("timeout", 10_000))).toBe(false);
    expect(isAgentTeamMemoryGrantsAbsent(new WireShapeError())).toBe(false);
    expect(isAgentTeamMemoryGrantsAbsent(null)).toBe(false);
  });

  it("hides admin entry quietly on old servers and for non-admins, while keeping it open for admins", () => {
    const sample = [parseAgentTeamMemoryGrant(grantWire())];

    // Positive control: workspace owner and admin see the entry.
    for (const role of ["owner", "admin"] as const) {
      expect(isTeamMemoryAdminRole(role)).toBe(true);
      const ready = deriveAdminTeamMemoryGrantsEntry({
        teamMemoryProvided: true,
        role,
        query: { status: "success", data: sample },
      });
      expect(ready).toEqual({ kind: "ready", showEntry: true, agents: sample });
      expect(shouldShowTeamMemoryGrantEntry(ready)).toBe(true);

      const loading = deriveAdminTeamMemoryGrantsEntry({
        teamMemoryProvided: true,
        role,
        query: { status: "pending" },
      });
      expect(loading).toEqual({ kind: "loading", showEntry: true });
      expect(shouldShowTeamMemoryGrantEntry(loading)).toBe(true);
    }

    // Negative control: old server (404 / 405 / 501) folds quietly to not_provided.
    for (const status of [404, 405, 501]) {
      const folded = deriveAdminTeamMemoryGrantsEntry({
        teamMemoryProvided: true,
        role: "admin",
        query: { status: "error", error: new ApiError(status, "not found") },
      });
      expect(folded).toEqual({ kind: "not_provided", showEntry: false });
      expect(shouldShowTeamMemoryGrantEntry(folded)).toBe(false);
    }

    // Negative control: static teamMemory surface off folds before any request.
    const staticOff = deriveAdminTeamMemoryGrantsEntry({
      teamMemoryProvided: false,
      role: "owner",
      query: { status: "success", data: sample },
    });
    expect(staticOff).toEqual({ kind: "not_provided", showEntry: false });
    expect(shouldShowTeamMemoryGrantEntry(staticOff)).toBe(false);

    // Negative control: non-admin roles and server 403 hide the entry.
    for (const role of ["member", "guest", undefined] as const) {
      expect(isTeamMemoryAdminRole(role)).toBe(false);
      const hidden = deriveAdminTeamMemoryGrantsEntry({
        teamMemoryProvided: true,
        role,
        query: { status: "success", data: sample },
      });
      expect(hidden).toEqual({ kind: "hidden", showEntry: false });
      expect(shouldShowTeamMemoryGrantEntry(hidden)).toBe(false);
    }
    const serverForbidden = deriveAdminTeamMemoryGrantsEntry({
      teamMemoryProvided: true,
      role: "admin",
      query: { status: "error", error: new ApiError(403, "workspace admin required") },
    });
    expect(serverForbidden).toEqual({ kind: "hidden", showEntry: false });

    // Transient server/network fault stays visible as an error rather than "not provided".
    const transient = deriveAdminTeamMemoryGrantsEntry({
      teamMemoryProvided: true,
      role: "admin",
      query: { status: "error", error: new ApiError(503, "busy") },
    });
    expect(transient).toEqual({ kind: "error", showEntry: true, errorKind: "failed" });
    expect(shouldShowTeamMemoryGrantEntry(transient)).toBe(true);

    const offline = deriveAdminTeamMemoryGrantsEntry({
      teamMemoryProvided: true,
      role: "admin",
      query: { status: "error", error: new NetworkError("unreachable", 5_000) },
    });
    expect(offline).toEqual({ kind: "error", showEntry: true, errorKind: "offline" });
  });

  it("hides owner entry quietly on old servers and for non-owners or guests", () => {
    const sample = parseAgentTeamMemoryGrant(
      grantWire({
        classification: "personal",
        owner: { id: OWNER_ID, displayName: "주인" },
      })
    );

    // Positive control: active non-guest owner sees the entry.
    const ready = deriveOwnerTeamMemoryGrantEntry({
      teamMemoryProvided: true,
      isAgentOwner: true,
      isGuest: false,
      query: { status: "success", data: sample },
    });
    expect(ready).toEqual({ kind: "ready", showEntry: true, grant: sample });
    expect(shouldShowTeamMemoryGrantEntry(ready)).toBe(true);

    // Negative control: old server folds quietly.
    for (const status of [404, 405, 501]) {
      const folded = deriveOwnerTeamMemoryGrantEntry({
        teamMemoryProvided: true,
        isAgentOwner: true,
        query: { status: "error", error: new ApiError(status, "absent") },
      });
      expect(folded).toEqual({ kind: "not_provided", showEntry: false });
      expect(shouldShowTeamMemoryGrantEntry(folded)).toBe(false);
    }

    // Negative control: non-owner (even a workspace admin who does not own the agent) or guest.
    expect(
      deriveOwnerTeamMemoryGrantEntry({
        teamMemoryProvided: true,
        isAgentOwner: false,
        query: { status: "success", data: sample },
      })
    ).toEqual({ kind: "hidden", showEntry: false });
    expect(
      deriveOwnerTeamMemoryGrantEntry({
        teamMemoryProvided: true,
        isAgentOwner: true,
        isGuest: true,
        query: { status: "success", data: sample },
      })
    ).toEqual({ kind: "hidden", showEntry: false });
    expect(
      deriveOwnerTeamMemoryGrantEntry({
        teamMemoryProvided: true,
        isAgentOwner: true,
        query: { status: "error", error: new ApiError(403, "agent owner required") },
      })
    ).toEqual({ kind: "hidden", showEntry: false });

    // Transient fault stays error, not folded.
    expect(
      deriveOwnerTeamMemoryGrantEntry({
        teamMemoryProvided: true,
        isAgentOwner: true,
        query: { status: "error", error: new ApiError(429, "slow down", undefined, 30) },
      })
    ).toEqual({ kind: "error", showEntry: true, errorKind: "rate_limited" });
  });
});

describe("closed error classification (#7390)", () => {
  it("collapses 403 forbidden and 404 not found into one closed error kind", () => {
    const forbidden = classifyAgentTeamMemoryGrantError(
      new ApiError(403, "workspace admin required")
    );
    const notFound = classifyAgentTeamMemoryGrantError(new ApiError(404, "agent not found"));
    expect(forbidden).toBe("unavailable_or_forbidden");
    expect(notFound).toBe("unavailable_or_forbidden");
    expect(forbidden).toBe(notFound);
  });

  it("maps R56 409 team_memory_admin_grant_required specifically and keeps other 409 as failed", () => {
    expect(
      classifyAgentTeamMemoryGrantError(
        new ApiError(409, "admin grant required", TEAM_MEMORY_ADMIN_GRANT_REQUIRED_CODE)
      )
    ).toBe("admin_grant_required");
    expect(classifyAgentTeamMemoryGrantError(new ApiError(409, "other conflict", "other"))).toBe(
      "failed"
    );
    expect(classifyAgentTeamMemoryGrantError(new ApiError(409, "no code"))).toBe("failed");
  });

  it("maps every other transport or HTTP failure into the closed kind set without leaking text", () => {
    const samples: Array<[unknown, (typeof AGENT_TEAM_MEMORY_GRANT_ERROR_KINDS)[number]]> = [
      [new ApiError(401, "expired"), "unauthorized"],
      [new ApiError(405, "method not allowed"), "not_provided"],
      [new ApiError(501, "not implemented"), "not_provided"],
      [new ApiError(429, "rate limited", undefined, 10), "rate_limited"],
      [new NetworkError("timeout", 15_000), "offline"],
      [new ApiError(400, "invalid agent id"), "failed"],
      [new ApiError(422, "unknown field"), "failed"],
      [new ApiError(500, "internal"), "failed"],
      [new WireShapeError(), "failed"],
      [new Error("raw server detail"), "failed"],
      [null, "failed"],
    ];
    for (const [err, expected] of samples) {
      const kind = classifyAgentTeamMemoryGrantError(err);
      expect(kind).toBe(expected);
      expect(AGENT_TEAM_MEMORY_GRANT_ERROR_KINDS).toContain(kind);
    }
  });
});

describe("action capability predicates (R55 · R56)", () => {
  it("distinguishes admin grant/revoke and owner turn-off/resume rules", () => {
    const notGranted = { adminGranted: false, ownerOptedOut: false };
    expect(canAdminGrantTeamMemory(notGranted)).toBe(true);
    expect(canAdminRevokeTeamMemory(notGranted)).toBe(false);
    expect(canOwnerTurnOffTeamMemory(notGranted)).toBe(true);
    expect(canOwnerResumeTeamMemory(notGranted)).toBe(false);

    const granted = { adminGranted: true, ownerOptedOut: false };
    expect(canAdminGrantTeamMemory(granted)).toBe(false);
    expect(canAdminRevokeTeamMemory(granted)).toBe(true);
    expect(canOwnerTurnOffTeamMemory(granted)).toBe(true);
    expect(canOwnerResumeTeamMemory(granted)).toBe(false);

    const optedOutWithLiveGrant = { adminGranted: true, ownerOptedOut: true };
    expect(canOwnerTurnOffTeamMemory(optedOutWithLiveGrant)).toBe(false);
    expect(canOwnerResumeTeamMemory(optedOutWithLiveGrant)).toBe(true);

    // Negative control (R56): owner cannot resume without a live admin grant.
    const optedOutWithoutGrant = { adminGranted: false, ownerOptedOut: true };
    expect(canOwnerTurnOffTeamMemory(optedOutWithoutGrant)).toBe(false);
    expect(canOwnerResumeTeamMemory(optedOutWithoutGrant)).toBe(false);
  });
});

describe("three-way execution place display grouping and operator switches notice (#7410)", () => {
  it("groups all server-hosted places into inside_server while separating local_machine and external_connection", () => {
    expect(agentExecutionPlaceGroup("same_server")).toBe("inside_server");
    expect(agentExecutionPlaceGroup("shared_runner")).toBe("inside_server");
    expect(agentExecutionPlaceGroup("dedicated_runner")).toBe("inside_server");
    expect(agentExecutionPlaceGroup("local_machine")).toBe("local_machine");
    expect(agentExecutionPlaceGroup("external_connection")).toBe("external_connection");
  });

  it("derives the operator notice kind for all four boolean states and returns null when absent", () => {
    expect(deriveMemoryOperatorSwitchNotice(undefined)).toBeNull();
    expect(
      deriveMemoryOperatorSwitchNotice({ readToolsEnabled: false, offServerDeliveryEnabled: false })
    ).toBe("both_off");
    expect(
      deriveMemoryOperatorSwitchNotice({ readToolsEnabled: false, offServerDeliveryEnabled: true })
    ).toBe("read_tools_off");
    expect(
      deriveMemoryOperatorSwitchNotice({ readToolsEnabled: true, offServerDeliveryEnabled: false })
    ).toBe("off_server_off");
    expect(
      deriveMemoryOperatorSwitchNotice({ readToolsEnabled: true, offServerDeliveryEnabled: true })
    ).toBeNull();
  });
});

describe("팀 기억 한 장", () => {
  const format = createMessageService({ messageLocale: "ko-KR", catalog }).formatMessage;
  const defaults = { seq: 3, defaultOn: true, operatorEnabled: true, keptOffCount: 0, eligibleCount: 2 };
  const switches = { readToolsEnabled: true, offServerDeliveryEnabled: true };
  const grant = (reason: string, rest = {}) => parseAgentTeamMemoryGrant(grantWire({
    defaultEligible: true, reason, ...rest,
  }));

  it.each([
    ["direct_grant", true, false], ["workspace_default", true, false],
    ["workspace_default_owner_calls", true, false], ["owner_off", false, true],
    ["admin_off", false, false], ["needs_grant", false, false], ["agent_inactive", false, true],
    ["grant_site_changed", false, false], ["confidential_channel", false, false],
    ["dedicated_cometto", false, true], ["future_reason", false, true],
  ] as const)("판정 %s", (reason, checked, locked) => {
    const agents = [grant(reason, { canReadTeamMemory: checked || reason === "future_reason" })];
    const page = grantPage({ agents, agentDefault: defaults }, switches, format);
    expect(page.inside[0]).toMatchObject({ checked, locked });
    expect(page.all === undefined).toBe(reason === "confidential_channel");
    expect(page.confidential).toBe(reason === "confidential_channel");
  });

  it("직접 끈 줄은 모두 켜도 남고 직접 허용된 줄은 모두 끄면 꺼진다", () => {
    const agents = [grant("admin_off"), grant("owner_off"), grant("needs_grant"),
      grant("direct_grant", { executionPlace: "external_connection", canReadTeamMemory: true })];
    const list = { agents, agentDefault: { ...defaults, keptOffCount: 2 } };
    const change = { kind: "default" as const, seq: 3, on: true, place: "settings" as const };
    const page = grantPage(list, switches, format, change);
    expect(page.all?.detail).toBe("도움 에이전트 외 1명 빼고");
    expect(page.inside.map(row => row.checked)).toEqual([false, false, true]);
    expect(grantPage(list, switches, format, { ...change, on: false }).outside[0].checked).toBe(false);
  });

  it("알 수 없는 보내는 곳과 막힌 전송, 옛 서버를 구별한다", () => {
    const agents = [null, "openai-codex", "unrecognized"].map(modelProvider =>
      grant("needs_grant", { modelProvider, executionPlace: "external_connection", modelName: "hidden-model" }));
    const page = grantPage({ agents }, switches, format);
    expect(page.all).toBeUndefined();
    expect(page.outside.map(row => row.detail)).toEqual(["밖으로 보내요", "ChatGPT로 보내요", "밖으로 보내요"]);
    expect(JSON.stringify(page)).not.toContain("hidden-model");
    const blocked = grantPage({ agents, agentDefault: { ...defaults, operatorEnabled: false } },
      { ...switches, offServerDeliveryEnabled: false }, format);
    expect(blocked.all).toMatchObject({ checked: false, locked: true, detail: "아직 못 보내요" });
    expect(blocked.outside[0]).toMatchObject({ locked: true, detail: "아직 못 보내요" });
  });
});
