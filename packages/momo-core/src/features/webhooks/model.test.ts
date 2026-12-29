import { describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import { ApiError } from "../../lib/api";
import { NetworkError, networkErrorMessage } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import {
  buildCreateWebhookPayload,
  buildUpdateWebhookPayload,
  listWebhookReceipts,
  sendTestWebhookSignal,
} from "./api";
import { fetchOutgoingNotificationDeliveries } from "./readonlyApi";
import {
  AUTOMATION_STAGES,
  buildConfirmationAuditEvents,
  buildWebhookRequestSnippet,
  canAcceptWebhookAssignment,
  canManageInboundWebhooks,
  classifyAgentExecutionRisk,
  effectiveExcludedPaths,
  eligibleAgentsForChannel,
  eligibleHumansForChannel,
  evaluatePrStageReadiness,
  formatDeliveryRejectionCode,
  formatRevealDetailRows,
  formatWebhookFailureMessage,
  formatWebhookModeName,
  formatWebhookStatusChip,
  hasExpandedAllowedRepos,
  INBOUND_WEBHOOK_AUTOMATION_PROVIDED,
  installationReceiveUrl,
  isExecutionRiskVerifiable,
  isInboundWebhookAutomationProvided,
  isSelectableWebhookChannel,
  overlapSecondsForChoice,
  parseInboundDeliveries,
  parseInstallations,
  parseRevealedCredential,
  parseRevokedInstallation,
  parseTestWebhookSignal,
  parseUpdatedInstallationWithAudit,
  requiredConfirmationsForSave,
  resolveAssigneeHuman,
  resolveReceiveUrl,
  revealDetailRows,
  revokeConfirmQuestion,
  rotateConfirmQuestion,
  SERVER_LOCKED_EXCLUDED_PATHS,
  SIGNAL_DEFAULT_LIMITS,
  UNRESOLVABLE_RECEIVE_URL_NOTICE,
  verifySavedWebhookAutomation,
  webhookCreatedLabel,
  WEBHOOK_DELIVERY_LOG_LIMIT,
  WEBHOOK_DELIVERY_RECORD_NOTE,
  webhookFailureMessage,
  webhookIngressNotes,
  webhookLabelIssue,
  webhookModeChoices,
  webhookRevokedLabel,
  WEBHOOK_LABEL_MAX,
  type WebhookInstallation,
  type WebhookRosterCandidate,
} from "./model";

// A value shaped like a real credential, so a leak in any direction is visible
// in an assertion rather than inferred.
const SECRET = ["whsec", "9f2c4a71b0e84d6fa3c1d5e7b28f0a46"].join("_");
const SLACK_URL_TOKEN = "/hooks/T0AB1CD2EF3GH4IJ5KL6MN7OP";

const BASE = "https://oort.momo.team";
const WORKSPACE = "019f9b10-0000-7000-8000-000000000001";

function installationWire(overrides: Record<string, unknown> = {}) {
  return {
    id: "019f9b10-0000-7000-8000-0000000009a1",
    channelId: "019f9b10-0000-7000-8000-000000000201",
    authorMemberId: "019f9b10-0000-7000-8000-000000000101",
    mode: "native",
    label: "배포 알림 (GitHub Actions)",
    status: "active",
    createdAtMs: 1_754_700_000_000,
    updatedAtMs: 1_754_700_000_000,
    ...overrides,
  };
}

function installation(
  overrides: Partial<WebhookInstallation> = {}
): WebhookInstallation {
  return parseInstallations({
    installations: [installationWire(overrides as Record<string, unknown>)],
  })[0];
}

describe("parseInstallations", () => {
  it("keeps a well-formed row", () => {
    const rows = parseInstallations({ installations: [installationWire()] });
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe("배포 알림 (GitHub Actions)");
    expect(rows[0].mode).toBe("native");
    expect(rows[0].status).toBe("active");
  });

  // RED PROOF 1 — the secret non-exposure assertion for the LIST.
  //
  // The server promises the list carries no secret and no URL token ("Secrets
  // and Slack URL tokens are never returned"). This asserts the client does not
  // DEPEND on that promise: a row is rebuilt from eight named fields, so a
  // server that regressed, a proxy that merged bodies, or a fixture written by
  // someone in a hurry still cannot put a credential on the list surface.
  //
  // A spread or a cast passes every other test in this file and fails this one.
  it("cannot carry a secret out of the list response", () => {
    const rows = parseInstallations({
      installations: [
        installationWire({
          secret: SECRET,
          url: SLACK_URL_TOKEN,
          signingKey: SECRET,
          rawResponse: { secret: SECRET },
        }),
      ],
    });

    expect(Object.keys(rows[0]).sort()).toEqual([
      "authorMemberId",
      "channelId",
      "createdAtMs",
      "id",
      "label",
      "mode",
      "status",
      "updatedAtMs",
    ]);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(rows)).not.toContain(SLACK_URL_TOKEN);
  });

  it("drops a row missing a required field instead of half-rendering it", () => {
    const rows = parseInstallations({
      installations: [
        installationWire(),
        installationWire({ id: undefined }),
        installationWire({ mode: "carrier_pigeon" }),
        installationWire({ createdAtMs: "yesterday" }),
        "not an object",
      ],
    });
    expect(rows).toHaveLength(1);
  });

  it("orders newest first and breaks ties by id", () => {
    const rows = parseInstallations({
      installations: [
        installationWire({ id: "aaa", createdAtMs: 1_000 }),
        installationWire({ id: "ccc", createdAtMs: 3_000 }),
        installationWire({ id: "bbb", createdAtMs: 3_000 }),
      ],
    });
    expect(rows.map((row) => row.id)).toEqual(["bbb", "ccc", "aaa"]);
  });

  it("answers empty for a body that is not a list", () => {
    expect(parseInstallations(null)).toEqual([]);
    expect(parseInstallations({ installations: "none" })).toEqual([]);
  });
});

describe("parseRevealedCredential", () => {
  const wire = {
    installation: installationWire(),
    keyId: "019f9b10-0000-7000-8000-0000000009b1",
    secret: SECRET,
    url: "/v1/webhooks/019f9b10-0000-7000-8000-000000000001/019f9b10-0000-7000-8000-0000000009a1",
    signatureVersion: "v1",
    algorithm: "HMAC-SHA256",
  };

  it("reads the one-time response", () => {
    const credential = parseRevealedCredential(wire);
    expect(credential.secret).toBe(SECRET);
    expect(credential.keyId).toBe("019f9b10-0000-7000-8000-0000000009b1");
    expect(credential.installation.mode).toBe("native");
  });

  it("refuses a response describing a different installation than was asked for", () => {
    expect(() =>
      parseRevealedCredential(wire, { channelId: "some-other-channel" })
    ).toThrow(WireShapeError);
    expect(() =>
      parseRevealedCredential(wire, { mode: "slack_compatible" })
    ).toThrow(WireShapeError);
    expect(() =>
      parseRevealedCredential(wire, { installationId: "some-other-id" })
    ).toThrow(WireShapeError);
  });

  it("refuses a body with no usable credential in it", () => {
    expect(() => parseRevealedCredential({ ...wire, keyId: undefined })).toThrow(
      WireShapeError
    );
    expect(() => parseRevealedCredential({ ...wire, url: undefined })).toThrow(
      WireShapeError
    );
    expect(() =>
      parseRevealedCredential({
        ...wire,
        installation: installationWire({ status: "revoked" }),
      })
    ).toThrow(WireShapeError);
  });

  it("leaves the secret absent in Slack-compatible mode", () => {
    const credential = parseRevealedCredential({
      installation: installationWire({ mode: "slack_compatible" }),
      keyId: "019f9b10-0000-7000-8000-0000000009b2",
      url: SLACK_URL_TOKEN,
    });
    expect(credential.secret).toBeUndefined();
    expect(credential.url).toBe(SLACK_URL_TOKEN);
  });
});

describe("parseRevokedInstallation", () => {
  const id = "019f9b10-0000-7000-8000-0000000009a1";

  it("accepts the revoked row", () => {
    const row = parseRevokedInstallation(
      { installation: installationWire({ status: "revoked" }), revoked: true },
      id
    );
    expect(row.status).toBe("revoked");
  });

  it("refuses a 200 that says it did not revoke", () => {
    expect(() =>
      parseRevokedInstallation(
        {
          installation: installationWire({ status: "revoked" }),
          revoked: false,
        },
        id
      )
    ).toThrow(WireShapeError);
  });

  it("refuses a row that is still active or is a different installation", () => {
    expect(() =>
      parseRevokedInstallation(
        { installation: installationWire(), revoked: true },
        id
      )
    ).toThrow(WireShapeError);
    expect(() =>
      parseRevokedInstallation(
        { installation: installationWire({ status: "revoked" }), revoked: true },
        "another-id"
      )
    ).toThrow(WireShapeError);
  });
});

describe("webhookFailureMessage", () => {
  const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
  // RED PROOF 2 — the secret non-exposure assertion for FAILURES.
  //
  // A settings panel that renders `error.message` paints whatever the server
  // put in the body. That is the one path by which a value the operator just
  // submitted (or a credential the server echoed while failing) reaches the
  // screen after the reveal panel is gone. Copy is keyed by status instead, so
  // the wire string has no route to a pixel.
  it("never echoes the wire message", () => {
    const leaky = new ApiError(500, `store failed for secret ${SECRET}`);
    for (const action of ["list", "create", "rotate", "revoke"] as const) {
      const message = webhookFailureMessage(ko, action, leaky);
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain("store failed");
    }
  });

  it("says who can act on a 403 rather than blaming the reader", () => {
    const message = webhookFailureMessage(ko, "create", new ApiError(403, "forbidden"));
    expect(message).toContain("소유자나 관리자");
    expect(message).not.toContain("forbidden");
  });

  it("distinguishes the 404 a create means from the one a revoke means", () => {
    expect(webhookFailureMessage(ko, "create", new ApiError(404, ""))).toContain(
      "채널"
    );
    expect(webhookFailureMessage(ko, "revoke", new ApiError(404, ""))).toContain(
      "목록을 다시 불러오세요"
    );
  });

  it("carries the network copy this package wrote, which holds no wire text", () => {
    const offline = new NetworkError("unreachable", 15_000);
    const message = webhookFailureMessage(ko, "list", offline);
    expect(message).toContain("들어오는 웹훅을 불러오지 못했어요");
    expect(message).toContain(networkErrorMessage(ko, offline));
  });

  it("names the action in every branch", () => {
    expect(webhookFailureMessage(ko, "rotate", new WireShapeError())).toContain(
      "비밀값을 회전하지 못했어요"
    );
    expect(webhookFailureMessage(ko, "revoke", new Error("boom"))).toContain(
      "주소를 폐기하지 못했어요"
    );
    expect(webhookFailureMessage(ko, "revoke", new Error("boom"))).not.toContain(
      "boom"
    );
  });
});

describe("resolveReceiveUrl", () => {
  it("resolves a bare same-origin path", () => {
    expect(resolveReceiveUrl("/hooks/abc", BASE)).toBe(`${BASE}/hooks/abc`);
  });

  // RED PROOF 3 — the credential cannot be addressed at another origin.
  //
  // Slack-compatible mode puts the secret IN the URL, so "which host does this
  // copy button hand it to" is a security question, not a formatting one. A
  // protocol-relative value looks like a path and is not one: `new URL()`
  // resolves "//evil.example/hooks/tok" to that host, and the operator would
  // paste their own secret into someone else's ingress.
  it("refuses a value that is really another origin", () => {
    expect(resolveReceiveUrl(SLACK_URL_TOKEN, BASE)).toBe(
      `${BASE}${SLACK_URL_TOKEN}`
    );
    expect(resolveReceiveUrl("//evil.example.com/hooks/tok", BASE)).toBeNull();
    expect(resolveReceiveUrl("https://evil.example.com/hooks/tok", BASE)).toBeNull();
    expect(resolveReceiveUrl("hooks/tok", BASE)).toBeNull();
    expect(resolveReceiveUrl("/hooks/tok", "https://oort.momo.team:8443")).toBe(
      "https://oort.momo.team:8443/hooks/tok"
    );
    expect(resolveReceiveUrl("/hooks/tok", "")).toBeNull();
    expect(resolveReceiveUrl("/hooks/tok", "not a url")).toBeNull();
  });

  it("refuses userinfo, query and fragment", () => {
    expect(resolveReceiveUrl("/hooks/tok", "https://user:pw@oort.momo.team")).toBeNull();
    expect(resolveReceiveUrl("/hooks/tok?token=x", BASE)).toBeNull();
    expect(resolveReceiveUrl("/hooks/tok#x", BASE)).toBeNull();
  });
});

describe("installationReceiveUrl", () => {
  it("gives a native row its recoverable receive URL", () => {
    const row = installation();
    expect(installationReceiveUrl(row, WORKSPACE, BASE)).toBe(
      `${BASE}/v1/webhooks/${WORKSPACE}/${row.id}`
    );
  });

  it("has nothing to offer for a Slack-compatible row", () => {
    const row = installation({ mode: "slack_compatible" });
    expect(installationReceiveUrl(row, WORKSPACE, BASE)).toBeNull();
  });

  it("has nothing to offer for a revoked row", () => {
    const row = installation({ status: "revoked" });
    expect(installationReceiveUrl(row, WORKSPACE, BASE)).toBeNull();
  });
});

describe("revealDetailRows", () => {
  // RED PROOF 4 — the reveal panel's generic rows hold no credential.
  //
  // The signature metadata is the part of a reveal that is safe to read aloud,
  // screenshot into a bug report, or put behind a raw disclosure later. The
  // secret and the secret-bearing URL each get their own labelled block with
  // their own warning instead, so nothing can be added to this list by habit.
  it("carries neither the secret nor the URL", () => {
    const rows = revealDetailRows({
      installation: installation(),
      keyId: "019f9b10-0000-7000-8000-0000000009b1",
      secret: SECRET,
      url: SLACK_URL_TOKEN,
      signatureVersion: "v1",
      algorithm: "HMAC-SHA256",
      overlapSeconds: 86_400,
    });
    const flat = JSON.stringify(rows);
    expect(flat).not.toContain(SECRET);
    expect(flat).not.toContain(SLACK_URL_TOKEN);
    expect(rows.map((row) => row.key)).toEqual([
      "키 ID",
      "알고리즘",
      "서명 버전",
      "이전 비밀값",
    ]);
    expect(rows[3].value).toBe("24시간 뒤 만료");
  });

  it("omits the fields a create response does not carry", () => {
    const rows = revealDetailRows({
      installation: installation({ mode: "slack_compatible" }),
      keyId: "019f9b10-0000-7000-8000-0000000009b2",
      url: SLACK_URL_TOKEN,
    });
    expect(rows.map((row) => row.key)).toEqual(["키 ID"]);
  });
});

describe("webhookLabelIssue", () => {
  it("accepts a normal label", () => {
    expect(webhookLabelIssue("  배포 알림  ")).toBeNull();
  });

  it("rejects empty, over-long and control-character labels", () => {
    expect(webhookLabelIssue("   ")).toBe("empty");
    expect(webhookLabelIssue("가".repeat(WEBHOOK_LABEL_MAX + 1))).toBe("tooLong");
    expect(webhookLabelIssue("배포\u0000알림")).toBe("controlCharacter");
    expect(webhookLabelIssue("배포\u001b알림")).toBe("controlCharacter");
    expect(webhookLabelIssue("배포\u007f알림")).toBe("controlCharacter");
    expect(webhookLabelIssue("배포\n알림")).toBe("controlCharacter");
  });

  it("accepts exactly the documented maximum", () => {
    expect(webhookLabelIssue("가".repeat(WEBHOOK_LABEL_MAX))).toBeNull();
  });
});

describe("confirmation copy", () => {
  it("names the webhook and says the effect cannot be undone", () => {
    const question = revokeConfirmQuestion("배포 알림");
    expect(question).toContain("배포 알림");
    expect(question).toContain("되돌릴 수 없어요");
  });

  // #1205 리뷰 M1: 이름 없는 질문은 두 행이 동시에 물을 때 서로 구별되지 않는다.
  it("names the webhook in the rotate question too", () => {
    const question = rotateConfirmQuestion("Sentry 이슈 알림");
    expect(question).toContain("Sentry 이슈 알림");
    expect(question).toContain("24시간 뒤 만료");
  });
});

describe("row date", () => {
  // #1205 리뷰 N3: 폐기된 줄이 답해야 하는 것은 언제 죽었는가다.
  it("dates a revoked row by when it was revoked", () => {
    expect(webhookCreatedLabel(1_754_700_000_000)).toContain("생성");
    expect(webhookRevokedLabel(1_754_700_000_000)).toContain("폐기");
  });
});

describe("honesty copy", () => {
  // #1205 리뷰 H4: 이 표면에 전송 기록이 없다는 사실은 접힌 자리에 두지 않는다.
  it("says plainly that no delivery record lives here, with a next step for a dead URL", () => {
    expect(WEBHOOK_DELIVERY_RECORD_NOTE).toContain("기록이 남지 않아요");
    expect(UNRESOLVABLE_RECEIVE_URL_NOTICE).toContain("폐기하고 다시 만드세요");
  });
});

describe("webhookIngressNotes", () => {
  it("states the rejection codes a sender will have seen, per mode", () => {
    expect(webhookIngressNotes("native").join(" ")).toContain("401");
    expect(webhookIngressNotes("native").join(" ")).toContain("413");
    expect(webhookIngressNotes("slack_compatible").join(" ")).toContain("blocks");
    expect(webhookIngressNotes("slack_compatible").join(" ")).toContain("429");
  });
});

// =============================================================================
// #7469 (wh-U2, ADR-0115 증보 1, ADR-0235 D2~D3 · D6~D10)
// =============================================================================

describe("canManageInboundWebhooks (owner/admin only)", () => {
  it("allows active human owner and admin, rejects member, guest, suspended, and agent", () => {
    expect(canManageInboundWebhooks({ kind: "human", role: "owner", status: "active" })).toBe(true);
    expect(canManageInboundWebhooks({ kind: "human", role: "admin", status: "active" })).toBe(true);
    expect(canManageInboundWebhooks({ kind: "human", role: "member", status: "active" })).toBe(false);
    expect(canManageInboundWebhooks({ kind: "human", role: "guest", status: "active" })).toBe(false);
    expect(canManageInboundWebhooks({ kind: "human", role: "admin", status: "suspended" })).toBe(false);
    expect(canManageInboundWebhooks({ kind: "agent", role: "admin", status: "active" })).toBe(false);
  });
});

describe("raw_json mode & URL-secret discipline", () => {
  it("parses raw_json installations and never exposes a recoverable list URL", () => {
    const rows = parseInstallations({
      installations: [
        installationWire({
          mode: "raw_json",
          status: "paused",
          automationPaused: true,
          automationPausedReason: "consecutive_failures",
          lastReceivedAtMs: 1_754_700_123_000,
          todayCount: 14,
          automationStage: "pull_request",
        }),
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].mode).toBe("raw_json");
    expect(rows[0].status).toBe("paused");
    expect(rows[0].automationPaused).toBe(true);
    expect(rows[0].automationPausedReason).toBe("consecutive_failures");
    expect(rows[0].todayCount).toBe(14);
    expect(installationReceiveUrl(rows[0], WORKSPACE, BASE)).toBeNull();

    const activeRaw = installation({ mode: "raw_json", status: "active" });
    expect(installationReceiveUrl(activeRaw, WORKSPACE, BASE)).toBeNull();

    const revealed = parseRevealedCredential({
      installation: installationWire({ mode: "raw_json" }),
      keyId: "019f9b10-0000-7000-8000-0000000009b9",
      url: SLACK_URL_TOKEN,
    });
    expect(revealed.secret).toBeUndefined();
    expect(revealed.installation.mode).toBe("raw_json");
  });

  it("drops invalid auto_merge stage values from wire", () => {
    const rows = parseInstallations({
      installations: [installationWire({ automationStage: "auto_merge" })],
    });
    expect(rows[0].automationStage).toBeUndefined();
    expect(AUTOMATION_STAGES).toEqual(["notify_only", "open_work", "pull_request"]);
  });
});

describe("isSelectableWebhookChannel (0 DMs, 0 confidential, 0 non-member private)", () => {
  const ME = "mem-admin-1";
  it("excludes DMs, group DMs, confidential, archived, and unjoined private channels", () => {
    expect(isSelectableWebhookChannel({ id: "c1", kind: "public", name: "qa" }, ME)).toBe(true);
    expect(
      isSelectableWebhookChannel({ id: "c2", kind: "private", name: "ops", memberIds: [ME] }, ME)
    ).toBe(true);
    expect(
      isSelectableWebhookChannel({ id: "c3", kind: "private", name: "secret-ops", memberIds: ["other"] }, ME)
    ).toBe(false);
    expect(isSelectableWebhookChannel({ id: "c4", kind: "dm", name: "dm-1" }, ME)).toBe(false);
    expect(
      isSelectableWebhookChannel({ id: "c5", kind: "group_dm" as unknown as "dm", name: "gdm" }, ME)
    ).toBe(false);
    expect(
      isSelectableWebhookChannel({ id: "c6", kind: "public", name: "conf", confidential: true }, ME)
    ).toBe(false);
    expect(
      isSelectableWebhookChannel({ id: "c7", kind: "private", name: "conf-priv", confidential: true, memberIds: [ME] }, ME)
    ).toBe(false);
    expect(
      isSelectableWebhookChannel({ id: "c8", kind: "public", name: "old", archivedAtMs: 1_000 }, ME)
    ).toBe(false);
  });
});

describe("assignee human fallback chain & nominee-only acceptance", () => {
  const admin: WebhookRosterCandidate = {
    id: "human-admin",
    kind: "human",
    status: "active",
    displayName: "관리자",
    handle: "admin",
    role: "admin",
    channelIds: ["ch-qa"],
    capabilities: [],
  };
  const owner: WebhookRosterCandidate = {
    id: "human-owner",
    kind: "human",
    status: "active",
    displayName: "에이전트 주인",
    handle: "agentowner",
    role: "member",
    channelIds: ["ch-qa"],
    capabilities: [],
  };
  const guest: WebhookRosterCandidate = {
    id: "human-guest",
    kind: "human",
    status: "active",
    displayName: "외부 손님",
    handle: "guest1",
    role: "guest",
    channelIds: ["ch-qa"],
    capabilities: [],
  };
  const outsideOwner: WebhookRosterCandidate = {
    id: "human-outside",
    kind: "human",
    status: "active",
    displayName: "다른 채널 주인",
    handle: "outside",
    role: "member",
    channelIds: ["ch-other"],
    capabilities: [],
  };
  const agentWithOwner: WebhookRosterCandidate = {
    id: "agent-1",
    kind: "agent",
    status: "active",
    displayName: "트리아지 봇",
    handle: "triage",
    channelIds: ["ch-qa"],
    capabilities: [],
    ownerHumanId: owner.id,
    brain: "team_key",
  };
  const agentWithOutsideOwner: WebhookRosterCandidate = {
    ...agentWithOwner,
    id: "agent-2",
    ownerHumanId: outsideOwner.id,
  };

  it("filters channel agents and non-guest humans", () => {
    const roster = [admin, owner, guest, outsideOwner, agentWithOwner];
    expect(eligibleAgentsForChannel(roster, "ch-qa").map((a) => a.id)).toEqual(["agent-1"]);
    expect(eligibleHumansForChannel(roster, "ch-qa").map((h) => h.id)).toEqual([
      "human-admin",
      "human-owner",
    ]);
  });

  it("falls back blank -> agent owner (needs owner acceptance) -> admin when owner unavailable", () => {
    const humans = eligibleHumansForChannel([admin, owner, guest, outsideOwner], "ch-qa");

    const viaOwner = resolveAssigneeHuman({
      selectedHumanId: "",
      assignedAgent: agentWithOwner,
      eligibleHumans: humans,
      actorMemberId: admin.id,
    });
    expect(viaOwner.humanId).toBe(owner.id);
    expect(viaOwner.source).toBe("agent_owner");
    expect(viaOwner.needsAcceptance).toBe(true);
    expect(viaOwner.temporaryAdminId).toBe(admin.id);

    const viaAdminFallback = resolveAssigneeHuman({
      selectedHumanId: "",
      assignedAgent: agentWithOutsideOwner,
      eligibleHumans: humans,
      actorMemberId: admin.id,
    });
    expect(viaAdminFallback.humanId).toBe(admin.id);
    expect(viaAdminFallback.source).toBe("admin_fallback");
    expect(viaAdminFallback.needsAcceptance).toBe(false);

    const explicitSelf = resolveAssigneeHuman({
      selectedHumanId: admin.id,
      assignedAgent: agentWithOwner,
      eligibleHumans: humans,
      actorMemberId: admin.id,
    });
    expect(explicitSelf.source).toBe("explicit");
    expect(explicitSelf.needsAcceptance).toBe(false);
  });

  it("allows only the nominated human to accept (blocks admin proxy acceptance)", () => {
    const pendingRow = {
      assignedHumanId: owner.id,
      assignedHumanStatus: "pending" as const,
      status: "active" as const,
    };
    expect(canAcceptWebhookAssignment(pendingRow, owner.id)).toBe(true);
    expect(canAcceptWebhookAssignment(pendingRow, admin.id)).toBe(false);
    expect(canAcceptWebhookAssignment({ ...pendingRow, status: "revoked" }, owner.id)).toBe(false);
  });
});

describe("execution risk classification, S7 confirmations & audit events", () => {
  it("separates external host, same-server tool-unrestricted runner, and server-controlled agent", () => {
    const externalAgent: WebhookRosterCandidate = {
      id: "a-ext",
      kind: "agent",
      status: "active",
      displayName: "외부 에이전트",
      handle: "ext",
      channelIds: ["ch-1"],
      capabilities: [],
      brain: "external",
      executionPlace: "external_connection",
    };
    const sameServerHermes: WebhookRosterCandidate = {
      id: "a-hermes",
      kind: "agent",
      status: "active",
      displayName: "기본 헤르메스",
      handle: "hermes",
      channelIds: ["ch-1"],
      capabilities: [],
      brain: "team_key",
      executionPlace: "same_server",
    };
    const controlledAgent: WebhookRosterCandidate = {
      id: "a-team",
      kind: "agent",
      status: "active",
      displayName: "팀 키 에이전트",
      handle: "team",
      channelIds: ["ch-1"],
      capabilities: [],
      brain: "team_key",
      executionPlace: "shared_runner",
    };

    expect(classifyAgentExecutionRisk(externalAgent)).toBe("external_host");
    expect(classifyAgentExecutionRisk(sameServerHermes)).toBe("same_server_tool_unrestricted");
    expect(classifyAgentExecutionRisk(controlledAgent)).toBe("server_controlled");

    // Same-server unrestricted runner does NOT trigger external-host confirmation
    expect(
      requiredConfirmationsForSave({
        assignedAgent: sameServerHermes,
        automationStage: "open_work",
      })
    ).toEqual({ needsExternalConfirm: false, needsPrConfirm: false });

    // External host + PR triggers BOTH distinct confirmations
    expect(
      requiredConfirmationsForSave({
        assignedAgent: externalAgent,
        automationStage: "pull_request",
      })
    ).toEqual({ needsExternalConfirm: true, needsPrConfirm: true });

    // Audit events: 0 on cancel, 1 each on confirm
    expect(buildConfirmationAuditEvents({ confirmedExternal: false, confirmedPr: false })).toEqual([]);
    expect(buildConfirmationAuditEvents({ confirmedExternal: true, confirmedPr: false })).toEqual([
      "webhook.execution_site.confirmed",
    ]);
    expect(buildConfirmationAuditEvents({ confirmedExternal: false, confirmedPr: true })).toEqual([
      "webhook.pr_stage.confirmed",
    ]);
    expect(buildConfirmationAuditEvents({ confirmedExternal: true, confirmedPr: true })).toEqual([
      "webhook.execution_site.confirmed",
      "webhook.pr_stage.confirmed",
    ]);
  });
});

describe("defaults, PR guards, payloads (no auto-merge) & overlap", () => {
  it("holds default limits 6/30/5, locks .github/**, and checks write permission + branch protection", () => {
    expect(SIGNAL_DEFAULT_LIMITS).toEqual({ hourlyRuns: 6, dailyRuns: 30, dailyPrs: 5 });
    expect(SERVER_LOCKED_EXCLUDED_PATHS).toEqual([".github/**"]);
    expect(effectiveExcludedPaths(["infra/prod/**", ".github/**", "secrets/**", "infra/prod/**"])).toEqual([
      ".github/**",
      "infra/prod/**",
      "secrets/**",
    ]);

    const ready = evaluatePrStageReadiness({
      selectedRepoIds: [1],
      repos: [
        {
          repoId: 1,
          fullName: "org/app",
          private: true,
          writePermissionsAccepted: true,
          branchProtectionVerified: true,
        },
      ],
    });
    expect(ready).toEqual({
      writePermissionApproved: true,
      allSelectedReposProtected: true,
      hasSelectedRepos: true,
      missingRepoIds: [],
      canEnablePrStage: true,
    });

    const missingWrite = evaluatePrStageReadiness({
      selectedRepoIds: [1],
      repos: [
        {
          repoId: 1,
          fullName: "org/app",
          private: true,
          writePermissionsAccepted: false,
          branchProtectionVerified: false,
        },
      ],
    });
    expect(missingWrite.writePermissionApproved).toBe(false);
    expect(missingWrite.allSelectedReposProtected).toBe(false);
    expect(missingWrite.canEnablePrStage).toBe(false);
  });

  it("keeps manual create minimal and never emits autoMerge in PR payloads", () => {
    const manual = buildCreateWebhookPayload({
      channelId: "ch-1",
      mode: "raw_json",
      label: "수동 알림",
    });
    expect(Object.keys(manual).sort()).toEqual(["channelId", "label", "mode"]);

    const prCreate = buildCreateWebhookPayload({
      channelId: "ch-1",
      mode: "raw_json",
      label: "QA 자동 PR",
      assignedAgentId: "agent-1",
      automationStage: "pull_request",
      allowedRepoIds: [101],
      excludedPaths: ["secrets/**"],
      confirmations: {
        prStageConfirmed: true,
        prWorkflowSecretsConfirmed: true,
        auditEvents: ["webhook.pr_stage.confirmed"],
      },
    });
    expect(JSON.stringify(prCreate)).not.toContain("autoMerge");
    expect(prCreate.automationStage).toBe("pull_request");

    const prUpdate = buildUpdateWebhookPayload({
      automationStage: "pull_request",
      automationPaused: false,
      ingressStatus: "active",
    });
    expect(JSON.stringify(prUpdate)).not.toContain("autoMerge");
  });

  it("distinguishes 24h overlap (86400) from immediate cutoff (0)", () => {
    expect(overlapSecondsForChoice("overlap_24h")).toBe(86_400);
    expect(overlapSecondsForChoice("immediate")).toBe(0);
  });
});

describe("parseInboundDeliveries (max 50, receipts contract, 0 body) & test signal (0 jobs, 0 PRs)", () => {
  it("reads OpenAPI receipts 0/1/50, preserves same-timestamp rows without id, distinguishes test/rejections, and strips body/url/headers", () => {
    expect(parseInboundDeliveries({ receipts: [] })).toEqual([]);
    expect(parseInboundDeliveries({
      receipts: [{ receivedAtMs: 1_754_700_000_123, outcome: "accepted", bodyBytes: 42, redactedCount: 1, signalId: "00000000-0000-7000-8000-000000000501" }],
    })).toEqual([
      { id: "receipt-1754700000123-0", receivedAtMs: 1_754_700_000_123, outcome: "accepted", bodyBytes: 42, redactedCount: 1, signalId: "00000000-0000-7000-8000-000000000501", isTest: false },
    ]);
    const outcomes = ["paused", "body_too_large", "rate_limited", "duplicate", "invalid_payload"] as const;
    const sameTs = parseInboundDeliveries({
      receipts: [
        { receivedAtMs: 1_754_700_000_555, outcome: "accepted", bodyBytes: 120, redactedCount: 2, signalId: "sig-a" },
        { receivedAtMs: 1_754_700_000_555, outcome: "test", bodyBytes: 80, redactedCount: 0 },
        ...outcomes.map((outcome, i) => ({ receivedAtMs: 1_754_700_000_554 - i, outcome, bodyBytes: 10 + i, redactedCount: 0 })),
        { receivedAtMs: 1_754_700_000_540, outcome: "unknown_code", bodyBytes: 15, redactedCount: 0 },
      ],
    });
    expect(sameTs).toHaveLength(7);
    expect(sameTs[0].id).not.toBe(sameTs[1].id);
    expect(sameTs[0]).toMatchObject({ outcome: "accepted", isTest: false, signalId: "sig-a" });
    expect(sameTs[1]).toMatchObject({ outcome: "test", isTest: true });
    expect(sameTs[1].signalId).toBeUndefined();
    expect(sameTs.filter((r) => r.outcome === "accepted")).toHaveLength(1);
    expect(sameTs.slice(2).map((r) => [r.outcome, r.rejectionCode])).toEqual(outcomes.map((c) => ["rejected", c]));

    const rawReceipts = Array.from({ length: 60 }, (_, idx) => ({
      receivedAtMs: 1_754_700_000_000 + idx * 1_000,
      outcome: idx === 59 ? "test" : idx % 3 === 0 ? "body_too_large" : "accepted",
      bodyBytes: 512 + idx, redactedCount: 2,
      ...(idx % 3 === 0 ? {} : { signalId: `sig-${idx}` }),
      body: `CANARY_BODY_${idx}`, payload: { secret: SECRET },
      headers: { authorization: `Bearer ${SECRET}` }, url: SLACK_URL_TOKEN,
    }));
    const parsed = parseInboundDeliveries({ receipts: rawReceipts });
    expect(parsed).toHaveLength(WEBHOOK_DELIVERY_LOG_LIMIT);
    expect(parsed[0]).toMatchObject({ receivedAtMs: 1_754_700_059_000, outcome: "test", isTest: true, bodyBytes: 571 });
    expect(parsed.some((row) => row.outcome === "rejected" && row.rejectionCode === "body_too_large")).toBe(true);
    const flat = JSON.stringify(parsed);
    for (const bad of ["CANARY_BODY", SECRET, SLACK_URL_TOKEN, "authorization"]) expect(flat).not.toContain(bad);
  });

  it("calls /webhooks/{id}/receipts while keeping outgoing subscription /deliveries unchanged", async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) =>
      new Response(JSON.stringify({ receipts: [], deliveries: [] }), { status: 200 })
    );
    installCoreHost({
      apiBase: () => BASE, absoluteApiBase: () => BASE, buildMode: () => "test",
      session: { getAccessToken: () => "at-unit", getRefreshToken: () => null, getPersistedSession: () => null, applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {}, accountOrigin: () => BASE },
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await listWebhookReceipts(WORKSPACE, "inst-1");
      await fetchOutgoingNotificationDeliveries(WORKSPACE, "sub-1");
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${BASE}/v1/workspaces/${WORKSPACE}/webhooks/inst-1/receipts`);
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store" });
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(`${BASE}/v1/workspaces/${WORKSPACE}/event-subscriptions/sub-1/deliveries`);
    } finally {
      vi.unstubAllGlobals();
      resetCoreHost();
    }
  });

  it("validates WebhookTestResponse (201, test=true, target ids, messageId/seq) and never copies requestExample", async () => {
    const [INST_ID, CH_ID, MSG_ID] = ["9a1", "201", "501"].map((n) => `019f9b10-0000-7000-8000-000000000${n}`);
    const target = { installationId: INST_ID, channelId: CH_ID };
    const ex = {
      method: "POST", path: `/v1/webhooks/${WORKSPACE}/${INST_ID}`,
      headers: { "Content-Type": "application/json", "X-Probe": "HDR_NO_COPY" },
      body: { text: "Test signal from oort", event_type: "test", probe: "BODY_NO_COPY" },
    };
    const valid = { installationId: INST_ID, channelId: CH_ID, messageId: MSG_ID, seq: 12, test: true, requestExample: ex };
    const parsed = parseTestWebhookSignal(valid, target);
    expect(parsed).toEqual({
      installationId: INST_ID, channelId: CH_ID, messageId: MSG_ID, seq: 12, test: true, requestExampleSource: "server_example",
    });
    const flat = JSON.stringify(parsed);
    expect(flat).not.toContain(ex.path);
    expect(flat).not.toContain("HDR_NO_COPY");
    expect(flat).not.toContain("BODY_NO_COPY");
    expect(flat).not.toContain("jobsCreated");
    expect(parseTestWebhookSignal({
      ...valid,
      requestExample: { method: "POST", path: "/hooks/<webhook-token>", headers: { "Content-Type": "application/json" }, body: { text: "Test signal from oort" } },
    }, target).requestExampleSource).toBe("server_example");

    const badPayloads = [
      {}, { testMarker: true, jobsCreated: 0, prsCreated: 0, messageId: MSG_ID },
      { ...valid, test: false }, { ...valid, test: undefined },
      { ...valid, installationId: "019f9b10-0000-7000-8000-0000000009ff" }, { ...valid, channelId: "019f9b10-0000-7000-8000-0000000002ff" },
      { ...valid, messageId: "" }, { ...valid, seq: 0 }, { ...valid, seq: 1.5 },
      { ...valid, requestExample: undefined }, { ...valid, requestExample: { ...ex, method: "GET" } },
    ];
    for (const bad of badPayloads) expect(() => parseTestWebhookSignal(bad, target)).toThrow(WireShapeError);

    const noop = () => {};
    const session: SessionPort = {
      getAccessToken: () => "bearer-1", getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin: noop, applyRotation: noop, markAuthExpired: noop, clearSession: noop,
    };
    installCoreHost({ apiBase: () => BASE, absoluteApiBase: () => BASE, buildMode: () => "test", session });
    const logSpy = vi.spyOn(console, "log").mockImplementation(noop);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(noop);
    try {
      const okFetch = vi.fn(async () => new Response(JSON.stringify(valid), { status: 201 }));
      vi.stubGlobal("fetch", okFetch);
      expect(parseTestWebhookSignal(await sendTestWebhookSignal(WORKSPACE, INST_ID), target).seq).toBe(12);
      expect(okFetch).toHaveBeenCalledTimes(1);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(valid), { status: 200 })));
      await expect(sendTestWebhookSignal(WORKSPACE, INST_ID)).rejects.toBeInstanceOf(WireShapeError);
      for (const status of [403, 404, 409]) {
        vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
        await expect(sendTestWebhookSignal(WORKSPACE, INST_ID)).rejects.toMatchObject({ status });
      }
      const dropFetch = vi.fn(async () => { throw new TypeError("connection lost"); });
      vi.stubGlobal("fetch", dropFetch);
      await expect(sendTestWebhookSignal(WORKSPACE, INST_ID)).rejects.toBeInstanceOf(NetworkError);
      expect(dropFetch).toHaveBeenCalledTimes(1);
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally { logSpy.mockRestore(); warnSpy.mockRestore(); vi.unstubAllGlobals(); resetCoreHost(); }
  });
});

describe("English locale copy contains 0 Hangul characters", () => {
  const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
  const HANGUL_RE = /[가-힣]/;

  it("renders all localized webhook helpers in en-US with 0 Hangul", () => {
    for (const mode of ["native", "slack_compatible", "raw_json"] as const) {
      expect(formatWebhookModeName(en, mode)).not.toMatch(HANGUL_RE);
      expect(buildWebhookRequestSnippet(mode, `${BASE}/v1/webhooks/ws/id`)).not.toMatch(HANGUL_RE);
    }
    for (const choice of webhookModeChoices(en)) {
      expect(choice.label).not.toMatch(HANGUL_RE);
      expect(choice.detail).not.toMatch(HANGUL_RE);
    }
    for (const status of ["active", "paused", "revoked"] as const) {
      expect(formatWebhookStatusChip(en, status).label).not.toMatch(HANGUL_RE);
    }
    expect(formatDeliveryRejectionCode(en, "body_too_large")).not.toMatch(HANGUL_RE);
    expect(formatDeliveryRejectionCode(en, "invalid_payload")).not.toMatch(HANGUL_RE);
    expect(formatDeliveryRejectionCode(en, "payload_too_large")).not.toMatch(HANGUL_RE);
    expect(formatWebhookFailureMessage(en, "create", new ApiError(403, "nope"))).not.toMatch(HANGUL_RE);
    const rows = formatRevealDetailRows(en, {
      installation: installation(),
      keyId: "key-1",
      url: "/v1/webhooks/ws/id",
      algorithm: "HMAC-SHA256",
      signatureVersion: "v1",
      overlapSeconds: 0,
    });
    expect(JSON.stringify(rows)).not.toMatch(HANGUL_RE);
  });
});

describe("security review High #1~#5 core regressions", () => {
  it("High #1: real server channel memberIds: [] uses roster viewerChannelIds/channelIds, workspace match, and external approvedChannelIds", () => {
    const ME = "mem-admin-1";
    // Real server sends memberIds: [] for all non-DM channels
    expect(
      isSelectableWebhookChannel(
        { id: "ch-priv-joined", workspaceId: WORKSPACE, kind: "private", name: "ops", memberIds: [] },
        ME,
        { workspaceId: WORKSPACE, viewerChannelIds: ["ch-priv-joined"] }
      )
    ).toBe(true);
    expect(
      isSelectableWebhookChannel(
        { id: "ch-priv-outside", workspaceId: WORKSPACE, kind: "private", name: "secret", memberIds: [] },
        ME,
        { workspaceId: WORKSPACE, viewerChannelIds: ["ch-priv-joined"] }
      )
    ).toBe(false);
    // Missing/empty membership fails closed (never assumes joined)
    expect(
      isSelectableWebhookChannel(
        { id: "ch-priv-empty", workspaceId: WORKSPACE, kind: "private", name: "secret", memberIds: [] },
        ME
      )
    ).toBe(false);
    // Cross-workspace channel rejected
    expect(
      isSelectableWebhookChannel(
        { id: "ch-other-ws", workspaceId: "other-ws", kind: "public", name: "other", memberIds: [] },
        ME,
        { workspaceId: WORKSPACE, viewerChannelIds: ["ch-other-ws"] }
      )
    ).toBe(false);

    const unjoinedAgent: WebhookRosterCandidate = {
      id: "agent-unjoined",
      workspaceId: WORKSPACE,
      kind: "agent",
      status: "active",
      displayName: "Unjoined Bot",
      handle: "unjoined",
      channelIds: [],
      capabilities: [],
      brain: "team_key",
      executionPlace: "shared_runner",
    };
    const unjoinedHuman: WebhookRosterCandidate = {
      id: "human-unjoined",
      workspaceId: WORKSPACE,
      kind: "human",
      status: "active",
      displayName: "Unjoined Human",
      handle: "unjoinedh",
      role: "member",
      channelIds: [],
      capabilities: [],
    };
    const foreignAgent: WebhookRosterCandidate = {
      ...unjoinedAgent,
      id: "agent-foreign",
      workspaceId: "other-ws",
      channelIds: ["ch-qa"],
    };
    const externalAgent: WebhookRosterCandidate = {
      ...unjoinedAgent,
      id: "agent-ext",
      channelIds: ["ch-qa"],
      brain: "external",
      executionPlace: "external_connection",
    };

    expect(eligibleAgentsForChannel([unjoinedAgent, foreignAgent], "ch-qa", { workspaceId: WORKSPACE })).toEqual([]);
    expect(eligibleHumansForChannel([unjoinedHuman], "ch-qa", { workspaceId: WORKSPACE })).toEqual([]);

    // External connection without approvedChannelIds or non-active connection -> excluded
    expect(
      eligibleAgentsForChannel([externalAgent], "ch-qa", {
        workspaceId: WORKSPACE,
        hostedConnections: [],
      })
    ).toEqual([]);
    expect(
      eligibleAgentsForChannel([externalAgent], "ch-qa", {
        workspaceId: WORKSPACE,
        hostedConnections: [
          { agentMemberId: "agent-ext", status: "detected", approvedChannelIds: ["ch-qa"] },
        ],
      })
    ).toEqual([]);
    // External connection with active approvedChannelIds containing channel -> included
    expect(
      eligibleAgentsForChannel([externalAgent], "ch-qa", {
        workspaceId: WORKSPACE,
        hostedConnections: [
          { agentMemberId: "agent-ext", status: "active", approvedChannelIds: ["ch-qa"] },
        ],
      }).map((a) => a.id)
    ).toEqual(["agent-ext"]);
  });

  it("High #2: classifies real server executionPlace values and blocks unknown/missing/legacy names", () => {
    expect(
      classifyAgentExecutionRisk({ brain: "team_key", executionPlace: "same_server" })
    ).toBe("same_server_tool_unrestricted");
    expect(
      classifyAgentExecutionRisk({ brain: "subscription", executionPlace: "local_machine" })
    ).toBe("external_host");
    expect(
      classifyAgentExecutionRisk({ brain: "external", executionPlace: "external_connection" })
    ).toBe("external_host");
    expect(
      classifyAgentExecutionRisk({ brain: "team_key", executionPlace: "shared_runner" })
    ).toBe("server_controlled");
    expect(
      classifyAgentExecutionRisk({ brain: "team_key", executionPlace: "dedicated_runner" })
    ).toBe("server_controlled");
    expect(
      classifyAgentExecutionRisk({ brain: "team_key", executionPlace: "shared_runner", toolRestricted: false })
    ).toBe("same_server_tool_unrestricted");
    expect(
      classifyAgentExecutionRisk({ brain: "team_key", executionPlace: "shared_runner", authLocation: "hermes" })
    ).toBe("same_server_tool_unrestricted");
    expect(
      classifyAgentExecutionRisk({ brain: "team_key", executionPlace: "cohosted_hermes" })
    ).toBe("unknown");
    expect(
      classifyAgentExecutionRisk({ brain: "team_key" })
    ).toBe("unknown");
    expect(isExecutionRiskVerifiable({ brain: "team_key", executionPlace: "cohosted_hermes" })).toBe(false);
    expect(isExecutionRiskVerifiable({ brain: "team_key" })).toBe(false);
    expect(isExecutionRiskVerifiable({ brain: "team_key", executionPlace: "same_server" })).toBe(true);
  });

  it("High #3: enforces per-installation writePermissionsAccepted, missing repos, allowlist expansion re-confirm, and non-PR allowlist stripping", () => {
    // Missing repo in allowlist fails readiness
    const missingReadiness = evaluatePrStageReadiness({
      selectedRepoIds: [1, 999],
      repos: [
        {
          repoId: 1,
          fullName: "org/app",
          private: true,
          writePermissionsAccepted: true,
          branchProtectionVerified: true,
        },
      ],
    });
    expect(missingReadiness.missingRepoIds).toEqual([999]);
    expect(missingReadiness.allSelectedReposProtected).toBe(false);
    expect(missingReadiness.canEnablePrStage).toBe(false);

    // Per-installation writePermissionsAccepted: one false blocks readiness even if another is true
    const mixedInstallations = evaluatePrStageReadiness({
      selectedRepoIds: [1, 2],
      repos: [
        {
          repoId: 1,
          fullName: "org-a/app",
          private: true,
          installationId: 10,
          writePermissionsAccepted: true,
          branchProtectionVerified: true,
        },
        {
          repoId: 2,
          fullName: "org-b/app",
          private: true,
          installationId: 11,
          writePermissionsAccepted: false,
          branchProtectionVerified: true,
        },
      ],
    });
    expect(mixedInstallations.writePermissionApproved).toBe(false);
    expect(mixedInstallations.canEnablePrStage).toBe(false);

    // Expanding allowlist requires fresh PR confirmation even when alreadyConfirmedPr is true
    expect(hasExpandedAllowedRepos([1], [1])).toBe(false);
    expect(hasExpandedAllowedRepos([1], [1, 2])).toBe(true);
    const expandedConfirm = requiredConfirmationsForSave({
      assignedAgent: {
        id: "a1",
        kind: "agent",
        status: "active",
        displayName: "Bot",
        handle: "bot",
        channelIds: ["ch-1"],
        capabilities: [],
        brain: "team_key",
        executionPlace: "shared_runner",
      },
      automationStage: "pull_request",
      alreadyConfirmedPr: true,
      previousAllowedRepoIds: [1],
      allowedRepoIds: [1, 2],
    });
    expect(expandedConfirm.needsPrConfirm).toBe(true);

    // Non-PR stages never emit allowedRepoIds
    const openWorkPayload = buildCreateWebhookPayload({
      channelId: "ch-1",
      mode: "raw_json",
      label: "Open Work",
      assignedAgentId: "agent-1",
      automationStage: "open_work",
      allowedRepoIds: [101],
    });
    expect(openWorkPayload.allowedRepoIds).toBeUndefined();

    const notifyPayload = buildUpdateWebhookPayload({
      automationStage: "notify_only",
      allowedRepoIds: [101],
    });
    expect(notifyPayload.allowedRepoIds).toEqual([]);
  });

  it("High #5: defaults automation surface to disabled and verifies server-persisted automation + 1 audit per confirmation", () => {
    expect(INBOUND_WEBHOOK_AUTOMATION_PROVIDED).toBe(false);
    expect(isInboundWebhookAutomationProvided()).toBe(false);

    // Server dropped automation fields on POST -> mismatch detected
    const dropped = parseRevealedCredential({
      installation: installationWire(),
      keyId: "key-1",
      secret: SECRET,
      url: `/v1/webhooks/${WORKSPACE}/019f9b10-0000-7000-8000-0000000009a1`,
    });
    const mismatches = verifySavedWebhookAutomation({
      requested: {
        assignedAgentId: "agent-1",
        assignedHumanId: "human-1",
        automationStage: "pull_request",
        allowedRepoIds: [501],
        confirmations: {
          externalExecutionConfirmed: true,
          prStageConfirmed: true,
        },
      },
      saved: dropped.installation,
      recordedAuditEvents: dropped.recordedAuditEvents,
    });
    expect(mismatches).toContain("assigned_agent_mismatch");
    expect(mismatches).toContain("automation_stage_mismatch");
    expect(mismatches).toContain("allowed_repos_mismatch");
    expect(mismatches).toContain("external_confirm_unrecorded");
    expect(mismatches).toContain("pr_confirm_unrecorded");

    // Server echoed all fields and 1 audit event each -> 0 mismatches
    const verified = parseRevealedCredential({
      installation: installationWire({
        assignedAgentId: "agent-1",
        assignedHumanId: "human-1",
        automationStage: "pull_request",
        allowedRepoIds: [501],
        executionSiteConfirmedAtMs: 1_754_700_000_000,
        prStageConfirmedAtMs: 1_754_700_000_000,
      }),
      keyId: "key-2",
      secret: SECRET,
      url: `/v1/webhooks/${WORKSPACE}/019f9b10-0000-7000-8000-0000000009a1`,
      confirmations: {
        auditEvents: [
          "webhook.execution_site.confirmed",
          "webhook.pr_stage.confirmed",
        ],
      },
    });
    expect(
      verifySavedWebhookAutomation({
        requested: {
          assignedAgentId: "agent-1",
          assignedHumanId: "human-1",
          automationStage: "pull_request",
          allowedRepoIds: [501],
          confirmations: {
            externalExecutionConfirmed: true,
            prStageConfirmed: true,
          },
        },
        saved: verified.installation,
        recordedAuditEvents: verified.recordedAuditEvents,
      })
    ).toEqual([]);

    // PATCH parser preserves audit events and catches duplicate/missing audit
    const updated = parseUpdatedInstallationWithAudit(
      {
        installation: installationWire({
          assignedAgentId: "agent-1",
          automationStage: "pull_request",
          allowedRepoIds: [501],
          prStageConfirmedAtMs: 1_754_700_000_000,
        }),
        confirmations: {
          auditEvents: ["webhook.pr_stage.confirmed", "webhook.pr_stage.confirmed"],
        },
      },
      "019f9b10-0000-7000-8000-0000000009a1"
    );
    expect(
      verifySavedWebhookAutomation({
        requested: {
          assignedAgentId: "agent-1",
          automationStage: "pull_request",
          allowedRepoIds: [501],
          confirmations: { prStageConfirmed: true },
        },
        saved: updated.installation,
        recordedAuditEvents: updated.recordedAuditEvents,
      })
    ).toEqual(["pr_confirm_unrecorded"]);
  });
});
