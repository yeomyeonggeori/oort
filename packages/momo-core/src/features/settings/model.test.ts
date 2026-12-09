import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { createMessageCopy } from "../../testkit";
import koConnection from "../../i18n/catalogs/ko-KR/connection.json";
import {
  autoTargetLabel,
  buildInviteMailto,
  buildJoinLink,
  choiceLabel,
  eligibleAutoTargets,
  ERROR_MESSAGE_EXPIRED,
  ERROR_MESSAGE_FALLBACK,
  ERROR_MESSAGE_UNREACHABLE,
  errorMessage,
  serverWireMessage,
  formatDay,
  GUEST_INVITES_PAUSED_CODE,
  INVITE_ROLES,
  buildRoleLabelsPayload,
  draftFromRoleLabels,
  inviteCardText,
  inviteRoleName,
  inviteRoles,
  inviteStatus,
  isWorkspaceOperator,
  ROLE_LABEL_MAX_BYTES,
  roleLabelFieldError,
  roleLabelsEqual,
  roleLabelsSaveMessage,
  isOperatorDenied,
  isSlugConflict,
  maskedBearer,
  normalizeSlug,
  percentEncode,
  PROVIDER_MODES,
  providerSourceLabel,
  providerTestMessage,
  relativeSince,
  slugError,
  sortWorkHosts,
  WORK_TIER_MODES,
  workHostCounts,
  workHostIdTail,
  workHostRegistryMessage,
  workHostScopeLabel,
  workHostStatus,
  workHostTypeLabel,
  workspaceNameError,
  displayNameFieldError,
  displayNameSaveMessage,
  DISPLAY_NAME_MAX_CHARS,
  handleFieldError,
  handleSaveMessage,
  HANDLE_TAKEN_SENTENCE,
  workspaceNameSaveMessage,
  workTierPolicySaveMessage,
} from "./model";

// The values asserted here were taken from live momowebqa round trips against
// the real routes (ProviderLinkRoutes / WorkHostEngineRoutes / WorkspaceRoutes /
// InviteRoutes), so a server-side rule change breaks a test rather than a user.

describe("oort://join deep link (docs/onboarding-deeplink.md)", () => {
  const CODE = "vBca_VjT8-uPMgUV52QOQmKBvGBIFRAc"; // base64url, as issued

  it("percent-encodes the server base URL and keeps the code verbatim", () => {
    expect(buildJoinLink("https://api.example.com", CODE)).toBe(
      `oort://join?server=https%3A%2F%2Fapi.example.com&code=${CODE}`
    );
  });

  it("encodes the port separator too", () => {
    expect(buildJoinLink("http://127.0.0.1:28000", "abc")).toBe(
      "oort://join?server=http%3A%2F%2F127.0.0.1%3A28000&code=abc"
    );
  });

  it("emits only the two contract parameters, server first", () => {
    const url = new URL(buildJoinLink("https://api.example.com", CODE));
    expect(url.protocol).toBe("oort:");
    expect([...url.searchParams.keys()]).toEqual(["server", "code"]);
    expect(url.searchParams.get("server")).toBe("https://api.example.com");
    expect(url.searchParams.get("code")).toBe(CODE);
  });

  it("encodes the RFC 3986 characters encodeURIComponent leaves alone", () => {
    expect(percentEncode("a!b'c(d)e*f")).toBe("a%21b%27c%28d%29e%2Af");
    expect(percentEncode("aA0-._~")).toBe("aA0-._~");
  });

  it("survives a base URL with a path and a trailing query-unsafe char", () => {
    const link = buildJoinLink("https://momo.example.com/api v1", "x-y_z");
    expect(new URL(link).searchParams.get("server")).toBe(
      "https://momo.example.com/api v1"
    );
  });
});

describe("invite card and mail draft", () => {
  const card = {
    workspaceName: "momo Demo Workspace",
    serverBaseUrl: "https://api.example.com",
    code: "vBca_VjT8-uPMgUV52QOQmKBvGBIFRAc",
    expiresAtMs: new Date(2026, 7, 1, 9, 0, 0).getTime(),
    maxUses: 1,
  };

  it("leads with the deep link and keeps the manual fallback", () => {
    const text = inviteCardText(card);
    expect(text).toContain(buildJoinLink(card.serverBaseUrl, card.code));
    expect(text).toContain("서버 주소: https://api.example.com");
    expect(text).toContain("초대 코드: " + card.code);
    expect(text).toContain("2026-08-01");
    expect(text).toContain("1명");
  });

  it("carries no em-dash into user-visible copy", () => {
    expect(inviteCardText(card)).not.toMatch(/[–—]/);
  });

  it("builds a mailto with no recipient and the card as the body", () => {
    const mailto = buildInviteMailto(card);
    expect(mailto.startsWith("mailto:?subject=")).toBe(true);
    const query = mailto.slice("mailto:?".length);
    const params = new URLSearchParams(query);
    expect(params.get("subject")).toBe("momo Demo Workspace 워크스페이스 초대");
    expect(params.get("body")).toBe(inviteCardText(card));
  });
});

describe("workspace input rules (WorkspaceRoutes.normalizedSlug/Name)", () => {
  it("accepts what the server accepts", () => {
    expect(slugError("momoqa-601")).toBeNull();
    expect(slugError("  Demo  ")).toBeNull();
    expect(slugError("a")).toBeNull();
    expect(normalizeSlug("  Demo  ")).toBe("demo");
  });

  it("rejects the shapes the server answered 400 for", () => {
    expect(slugError("-Bad Slug-")).not.toBeNull();
    expect(slugError("trailing-")).not.toBeNull();
    expect(slugError("-leading")).not.toBeNull();
    expect(slugError("엔진팀")).not.toBeNull();
    expect(slugError("")).not.toBeNull();
    expect(slugError("a".repeat(64))).not.toBeNull();
    expect(slugError("a".repeat(63))).toBeNull();
  });

  it("bounds the display name at 1 to 80 characters", () => {
    expect(workspaceNameError("설정 셸 QA")).toBeNull();
    expect(workspaceNameError("   ")).not.toBeNull();
    expect(workspaceNameError("가".repeat(80))).toBeNull();
    expect(workspaceNameError("가".repeat(81))).not.toBeNull();
    expect(workspaceNameError("줄\n바꿈")).not.toBeNull();
  });
});

describe("provider link presentation (ADR-0004 write-only bearer)", () => {
  it("shows only the stored tail, never a full key", () => {
    expect(maskedBearer("9f3a")).toBe("••••9f3a");
    expect(maskedBearer(undefined)).toBe("저장된 키 없음");
  });

  it("names where the effective config came from", () => {
    expect(providerSourceLabel("database")).toBe("이 서버에 저장됨");
    expect(providerSourceLabel("environment")).toBe("서버 환경값 사용 중");
  });

  it("turns each probe reason into a next step", () => {
    expect(
      providerTestMessage({ ok: true, endpointLabel: "https://api.example.com/v1" })
    ).toContain("응답을 확인했어요");

    const unreachable = providerTestMessage({
      ok: false,
      reason: "provider_unreachable",
      endpointLabel: "https://api.example.com/v1",
    });
    expect(unreachable).toContain("https://api.example.com/v1");
    expect(unreachable).toContain("주소를 확인");

    expect(
      providerTestMessage({
        ok: false,
        reason: "not_external_provider",
        endpointLabel: "http://mock-hermes:8088/v1",
      })
    ).toContain("목 모드");

    expect(
      providerTestMessage({
        ok: false,
        reason: "provider_not_configured",
        endpointLabel: "x",
      })
    ).toContain("저장된 키가 없어요");

    // #2960 made these real answers; they fell through to the default (#2975).
    expect(
      providerTestMessage({ ok: false, reason: "provider_auth_failed", endpointLabel: "x" })
    ).toBe(
      "provider가 저장된 키를 받아들이지 않았어요. 키가 맞는지, 만료되지 않았는지 확인한 뒤 새 키를 저장하세요."
    );
    expect(
      providerTestMessage({ ok: false, reason: "provider_rate_limited", endpointLabel: "x" })
    ).toBe("provider의 요청 한도에 걸렸어요. 잠시 뒤 다시 확인하세요.");
    expect(
      providerTestMessage({ ok: false, reason: "provider_egress_denied", endpointLabel: "x" })
    ).toContain("AGENT_PROVIDER_LOCAL_HOSTS");
    expect(
      providerTestMessage({ ok: false, reason: "provider_invalid_response", endpointLabel: "x" })
    ).toBe("x 의 응답이 provider API 모양이 아니에요. API 주소(예: …/v1)인지 확인하세요.");

    // An unknown reason is reported, not swallowed and not apologised for.
    expect(
      providerTestMessage({ ok: false, reason: "brand_new", endpointLabel: "x" })
    ).toContain("brand_new");
  });
});

describe("catalogs match the server enums", () => {
  it("offers exactly the three provider modes AgentProviderMode allows", () => {
    expect([...PROVIDER_MODES.map((m) => m.id)].sort()).toEqual([
      "external-hermes",
      "internal-host-mock",
      "local-mock",
    ]);
  });

  it("offers exactly the invite roles the server still accepts: guest invites are paused", () => {
    // ADR-0128 D1 / ADR-0219 GS-0: the server answers a guest invite with a 400, so the
    // screen does not offer it. Offering a role the server turns away is a form that
    // cannot save.
    expect([...INVITE_ROLES.map((r) => r.id)].sort()).toEqual(["admin", "member"]);
    expect(choiceLabel(INVITE_ROLES, "member")).toBe("멤버");
    expect(choiceLabel(INVITE_ROLES, "unknown")).toBe("unknown");
    expect(GUEST_INVITES_PAUSED_CODE).toBe("guest_invites_paused");
  });

  it("overrides invite labels without changing role ids or details", () => {
    const roles = inviteRoles({ admin: "리드", member: "  ", guest: "손님" });
    expect(roles.map((r) => r.id)).toEqual(["member", "admin"]);
    expect(choiceLabel(roles, "member")).toBe("멤버");
    expect(choiceLabel(roles, "admin")).toBe("리드");
    expect(roles.find((r) => r.id === "admin")?.detail).toBe(
      INVITE_ROLES.find((r) => r.id === "admin")?.detail
    );
  });

  it("names every role in the list, the guest rows made before the pause included", () => {
    // The list is not the picker: an invite made before the pause is still a guest row.
    expect(inviteRoleName("guest")).toBe("게스트");
    expect(inviteRoleName("guest", { guest: "손님" })).toBe("손님");
    expect(inviteRoleName("guest", { guest: "  " })).toBe("게스트");
    expect(inviteRoleName("member")).toBe("멤버");
    expect(inviteRoleName("admin", { admin: "리드" })).toBe("리드");
    expect(inviteRoleName("owner")).toBe("소유자");
    expect(inviteRoleName("something-new")).toBe("something-new");
    // `Object.prototype` names are not roles.
    expect(inviteRoleName("constructor")).toBe("constructor");
  });

  it("leaves INVITE_ROLES unchanged when there are no overrides", () => {
    expect(inviteRoles()).toEqual(INVITE_ROLES);
    expect(inviteRoles({})).toEqual(INVITE_ROLES);
  });

  it("#6473: localizes invite roles and invite role names in English while keeping workspace overrides", () => {
    const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
    const roles = inviteRoles(undefined, en);
    expect(roles).toEqual([
      { id: "member", label: "Member", detail: "Read and post in channels." },
      { id: "admin", label: "Admin", detail: "Manage invites and workspace settings." },
    ]);
    for (const r of roles) {
      expect(r.label).not.toMatch(/[가-힣]/);
      expect(r.detail).not.toMatch(/[가-힣]/);
    }
    expect(inviteRoleName("owner", undefined, en)).toBe("Owner");
    expect(inviteRoleName("admin", undefined, en)).toBe("Admin");
    expect(inviteRoleName("member", undefined, en)).toBe("Member");
    expect(inviteRoleName("guest", undefined, en)).toBe("Guest");
    // Workspace overrides win over dictionary defaults (out of scope to translate).
    expect(inviteRoleName("admin", { admin: "Lead" }, en)).toBe("Lead");
    expect(choiceLabel(inviteRoles({ admin: "Lead" }, en), "admin")).toBe("Lead");
    expect(choiceLabel(inviteRoles({ admin: "Lead" }, en), "member")).toBe("Member");
  });
});

describe("role display override draft and payload", () => {
  it("accepts empty (restore default) and rejects whitespace-only or over-long", () => {
    expect(roleLabelFieldError("")).toBeNull();
    expect(roleLabelFieldError("마스터")).toBeNull();
    expect(roleLabelFieldError("   ")).toContain("공백만");
    expect(roleLabelFieldError("가".repeat(16))).toBeNull();
    expect(roleLabelFieldError("가".repeat(17))).toBe(
      "역할 이름은 한글 기준 16자까지 쓸 수 있어요."
    );
    expect(ROLE_LABEL_MAX_BYTES).toBe(48);
  });

  it("rebuilds the whole object and sends null when every field is empty", () => {
    expect(
      buildRoleLabelsPayload({
        owner: "마스터",
        admin: "",
        member: "  동료  ",
        guest: "   ",
      })
    ).toEqual({ owner: "마스터", member: "동료" });
    expect(
      buildRoleLabelsPayload({ owner: "", admin: "  ", member: "", guest: "" })
    ).toBeNull();
  });

  it("round-trips stored labels into the four fields", () => {
    expect(draftFromRoleLabels({ owner: "마스터" })).toEqual({
      owner: "마스터",
      admin: "",
      member: "",
      guest: "",
    });
    expect(draftFromRoleLabels(null)).toEqual({
      owner: "",
      admin: "",
      member: "",
      guest: "",
    });
    expect(roleLabelsEqual({ owner: "마스터" }, { owner: "마스터" })).toBe(true);
    expect(roleLabelsEqual({ owner: "마스터" }, {})).toBe(false);
    expect(roleLabelsEqual(null, {})).toBe(true);
  });

  it("treats owner and admin as operators, not member or guest", () => {
    expect(isWorkspaceOperator("owner")).toBe(true);
    expect(isWorkspaceOperator("admin")).toBe(true);
    expect(isWorkspaceOperator("member")).toBe(false);
    expect(isWorkspaceOperator("guest")).toBe(false);
    expect(isWorkspaceOperator(undefined)).toBe(false);
  });

  it("maps a save failure without leaking the wire 400 sentence", () => {
    expect(roleLabelsSaveMessage(new ApiError(403, "operator required"))).toContain(
      "소유자나 관리자"
    );
    expect(roleLabelsSaveMessage(new ApiError(400, "role_labels value exceeds 48 bytes"))).toBe(
      "표시명을 저장하지 못했어요. 잠시 뒤에 다시 시도하세요."
    );
  });
});

describe("work tier policy (ADR-0125 D11)", () => {
  it("offers exactly the three modes WorkTierPolicyRoutes.validatedMode allows", () => {
    expect(WORK_TIER_MODES.map((m) => m.id)).toEqual(["t1_only", "ask", "auto"]);
  });

  it("never puts a tier number in front of a person", () => {
    for (const mode of WORK_TIER_MODES) {
      expect(`${mode.label} ${mode.detail}`).not.toMatch(/\bT[123]\b/);
    }
  });

  it("keeps the mac wording for the two platform-neutral modes", () => {
    expect(choiceLabel(WORK_TIER_MODES, "ask")).toBe("연결 끊김 시 묻기");
    expect(choiceLabel(WORK_TIER_MODES, "auto")).toBe("자동 재개");
  });
});

describe("auto target eligibility (mirrors requireAllowedTarget)", () => {
  // Ids as the registry returns them (lower-case) against a member id as login
  // returns it (upper-case): the pair that a raw === would silently drop.
  const workspaceHost = {
    id: "019f994c-4ee2-74f5-80f1-44408e9a2b82",
    scope: "workspace",
    ownerMemberId: "00000000-0000-7000-8000-000000000101",
    displayName: "dawn-build-01",
  };
  const myHost = {
    id: "019f994c-4ed0-76a9-9d43-a9bde45b8fcd",
    scope: "member",
    ownerMemberId: "00000000-0000-7000-8000-000000000101",
    displayName: "민수 MacBook Pro",
  };
  const otherHost = {
    id: "019f994c-4ed0-76a9-9d43-a9bde45b8fce",
    scope: "member",
    ownerMemberId: "00000000-0000-7000-8000-000000000102",
    displayName: "지수 MacBook Air",
  };
  const ME = "00000000-0000-7000-8000-000000000101".toUpperCase();

  it("lets a workspace default point only at a workspace-scoped host", () => {
    expect(
      eligibleAutoTargets([workspaceHost, myHost, otherHost], "workspace", ME).map(
        (h) => h.displayName
      )
    ).toEqual(["dawn-build-01"]);
  });

  it("lets my override point at a workspace host or one I own", () => {
    expect(
      eligibleAutoTargets([workspaceHost, myHost, otherHost], "member", ME).map(
        (h) => h.displayName
      )
    ).toEqual(["dawn-build-01", "민수 MacBook Pro"]);
  });

  it("never offers a revoked host, whatever its scope", () => {
    const revoked = { ...workspaceHost, revokedAtMs: 1784983342799 };
    expect(eligibleAutoTargets([revoked, myHost], "member", ME)).toEqual([myHost]);
  });

  it("names the stored target, and says so when it left the registry", () => {
    expect(autoTargetLabel("cloud", [workspaceHost])).toBe("oort Cloud");
    expect(autoTargetLabel(workspaceHost.id.toUpperCase(), [workspaceHost])).toBe(
      "dawn-build-01"
    );
    expect(autoTargetLabel(undefined, [workspaceHost])).toBe("고른 대상 없음");
    expect(autoTargetLabel("019f0000-0000-0000-0000-000000000000", [])).toBe(
      "등록 목록에 없는 호스트"
    );
  });

  it("marks a revoked target instead of passing it off as a live host", () => {
    const revoked = { ...workspaceHost, revokedAtMs: 1784983342799 };
    expect(autoTargetLabel(revoked.id, [revoked])).toBe("dawn-build-01 (해지됨)");
  });

  it("keeps the raw host id out of the sentence", () => {
    const missing = "019f0000-0000-0000-0000-000000000000";
    expect(autoTargetLabel(missing, [])).not.toContain(missing);
  });
});

describe("프로필 표시 이름 error copy", () => {
  it("maps the empty-name 400 and never leaks the wire sentence", () => {
    expect(
      displayNameSaveMessage(new ApiError(400, "displayName is required"))
    ).toBe("표시 이름을 비울 수 없어요. 한 글자 이상 적고 다시 저장하세요.");
    expect(
      displayNameSaveMessage(new ApiError(400, "displayName is required"))
    ).not.toContain("displayName");
    expect(displayNameSaveMessage(new ApiError(500, "displayName is required"))).toBe(
      "요청을 끝내지 못했어요. 잠시 뒤에 다시 시도하세요."
    );
    expect(displayNameSaveMessage(new Error("network"))).toBe(
      "요청을 끝내지 못했어요. 잠시 뒤에 다시 시도하세요."
    );
  });

  it("rejects 101 characters in a sentence, and accepts 100", () => {
    expect(DISPLAY_NAME_MAX_CHARS).toBe(100);
    expect(displayNameFieldError("가".repeat(100))).toBeNull();
    expect(displayNameFieldError("가".repeat(101))).toBe(
      "표시 이름은 100자까지 쓸 수 있어요."
    );
    expect(displayNameFieldError("가".repeat(101))).not.toMatch(/100자 초과/);
  });

  it("rejects empty and whitespace client-side, and accepts 100 characters", () => {
    expect(DISPLAY_NAME_MAX_CHARS).toBe(100);
    expect(displayNameFieldError("")).toBe(
      "표시 이름을 비울 수 없어요. 한 글자 이상 적으세요."
    );
    expect(displayNameFieldError("   ")).toBe(
      "표시 이름을 비울 수 없어요. 한 글자 이상 적으세요."
    );
    expect(displayNameFieldError("가".repeat(100))).toBeNull();
    expect(displayNameFieldError("가".repeat(101))).toBe(
      "표시 이름은 100자까지 쓸 수 있어요."
    );
    expect(displayNameFieldError("가".repeat(101))).not.toMatch(/100자 초과/);
  });
});

describe("핸들·워크스페이스 이름 error copy", () => {
  it("maps handle 409/400 to Korean and never leaks the wire sentence", () => {
    expect(handleSaveMessage(new ApiError(409, HANDLE_TAKEN_SENTENCE))).toBe(
      "이미 쓰는 핸들이에요. 다른 핸들을 골라주세요."
    );
    expect(handleSaveMessage(new ApiError(409, HANDLE_TAKEN_SENTENCE))).not.toContain(
      "handle is already"
    );
    expect(
      handleSaveMessage(
        new ApiError(400, "handle must be 2-32 chars of a-z, 0-9, _ or -")
      )
    ).toBe("핸들은 영문 소문자·숫자·하이픈 2~32자예요.");
    expect(handleFieldError("!")).toBe(
      "핸들은 영문 소문자·숫자·하이픈 2~32자예요."
    );
    expect(handleFieldError("minsu")).toBeNull();
  });

  it("maps a workspace 400 to Korean and names the next move", () => {
    expect(
      workspaceNameSaveMessage(new ApiError(400, "workspace name must be 1-80 characters"))
    ).toBe("이름은 1~80자예요. 다시 입력해 주세요.");
    expect(
      workspaceNameSaveMessage(new ApiError(400, "workspace name must be 1-80 characters"))
    ).not.toMatch(/workspace name must/);
  });
});

describe("코드 실행 호스트 error copy", () => {
  // The routes answer in operator English. None of it reaches the panel.
  it("answers each tier policy status the client can provoke", () => {
    const at = (status: number, message: string) =>
      workTierPolicySaveMessage(new ApiError(status, message));

    expect(at(400, "auto mode requires autoTarget")).toContain("재개 대상");
    expect(at(403, "workspace tier policy requires owner or admin")).toContain(
      "소유자나 관리자"
    );
    expect(at(409, "auto target work host is unavailable")).toContain("해지");
    expect(at(500, "boom")).toBe(
      "정책을 저장하지 못했어요. 잠시 뒤에 다시 시도하세요."
    );
    expect(workTierPolicySaveMessage(new Error("network"))).toBe(
      "정책을 저장하지 못했어요. 잠시 뒤에 다시 시도하세요."
    );
  });

  it("never leaks a wire message into user copy", () => {
    const wire = [
      "workspace policy requires a workspace-scoped host",
      "auto target work host is unavailable",
      "member policy target belongs to another member",
      "not a workspace member",
    ];
    for (const message of wire) {
      expect(workTierPolicySaveMessage(new ApiError(409, message))).not.toContain(
        message
      );
    }
    expect(workHostRegistryMessage()).not.toContain("workspace");
  });
});

describe("work host row (WorkHostRoutes projection)", () => {
  it("reads liveness from the server row, and revocation outranks it", () => {
    expect(workHostStatus({ online: true }).label).toBe("온라인");
    expect(workHostStatus({ online: false, lastSeenAtMs: 1 }).label).toBe(
      "오프라인"
    );
    expect(workHostStatus({ online: false }).label).toBe("연결된 적 없음");
    expect(
      workHostStatus({ online: true, revokedAtMs: 1, lastSeenAtMs: 1 })
    ).toEqual({ tone: "muted", label: "해지됨" });
  });

  it("labels every type and scope the server validates", () => {
    expect(["app", "workd", "cloud"].map(workHostTypeLabel)).toEqual([
      "데스크탑 앱",
      "workd 데몬",
      "oort Cloud",
    ]);
    expect(["member", "workspace"].map(workHostScopeLabel)).toEqual([
      "개인",
      "워크스페이스 공용",
    ]);
    // An enum this client has not heard of is shown, never swallowed.
    expect(workHostTypeLabel("gpu-farm")).toBe("gpu-farm");
  });

  it("reports how long ago a host was last seen, then falls back to a day", () => {
    const now = new Date(2026, 6, 25, 12, 0, 0).getTime();
    expect(relativeSince(now - 5_000, now)).toBe("방금");
    expect(relativeSince(now - 12 * 60_000, now)).toBe("12분 전");
    expect(relativeSince(now - 3 * 3_600_000, now)).toBe("3시간 전");
    expect(relativeSince(now - 3 * 86_400_000, now)).toBe("2026-07-22");
  });

  // The live momowebqa registry: six rows, four revoked, and three of them
  // sharing one displayName because the host re-registered three times.
  const LIVE = [
    { id: "019f9984-b2a9-7618-8ed1-eb0d622ccaa2", online: false, name: "민수 MacBook Pro 16인치, 사무실 창가 자리" },
    { id: "019f9984-b2cb-7c28-8a42-387c95d5b9b6", online: false, name: "dawn-build-01" },
    { id: "019f9984-b2ee-78b0-89c0-31ac6769e8f3", online: false, revokedAtMs: 1784987053140, name: "지수 MacBook Air" },
    { id: "019f999c-6845-79cd-841d-22f20d098c61", online: false, revokedAtMs: 1784988592207, name: "민수 iMac, 집 작업실" },
    { id: "019f999d-8729-72a6-995d-5dffec0bc8a0", online: false, revokedAtMs: 1784988665650, name: "민수 iMac, 집 작업실" },
    { id: "019f99a0-8ac1-77b0-948b-210e791c6238", online: false, revokedAtMs: 1784988863000, name: "민수 iMac, 집 작업실" },
  ];

  it("distinguishes rows by id tail, because a display name does not", () => {
    // Three live rows, one name. Only the tail separates them, so it is what
    // the accessible name of a per-row control has to carry.
    const sameName = LIVE.filter((h) => h.name === "민수 iMac, 집 작업실");
    expect(sameName).toHaveLength(3);
    const tails = sameName.map((h) => workHostIdTail(h.id));
    expect(tails).toEqual(["098c61", "0bc8a0", "1c6238"]);
    expect(new Set(tails).size).toBe(3);
    // Lower-cased always: work host ids arrive lower-cased and member ids can
    // arrive upper-cased, and nothing on this surface compares raw strings.
    expect(workHostIdTail("019F99A0-8AC1-77B0-948B-210E791C6238")).toBe("1c6238");
    expect(workHostIdTail("abc")).toBe("abc");
  });

  it("orders the registry online, offline, never seen, revoked", () => {
    const hosts = [
      { id: "revoked", online: false, revokedAtMs: 1 },
      { id: "never", online: false },
      { id: "online", online: true },
      { id: "offline", online: false, lastSeenAtMs: 1 },
      { id: "revoked-but-online", online: true, revokedAtMs: 1 },
    ];
    expect(sortWorkHosts(hosts).map((h) => h.id)).toEqual([
      "online",
      "offline",
      "never",
      "revoked",
      "revoked-but-online",
    ]);
    // The live ledger, as the server happens to return it, reversed: the two
    // usable hosts have to climb back to the top, and the four revoked rows
    // keep the (reversed) order they arrived in.
    const reversed = [...LIVE].reverse();
    expect(sortWorkHosts(reversed).map((h) => h.id)).toEqual([
      LIVE[1].id,
      LIVE[0].id,
      LIVE[5].id,
      LIVE[4].id,
      LIVE[3].id,
      LIVE[2].id,
    ]);
  });

  it("counts hosts you can use apart from hosts that are gone", () => {
    expect(workHostCounts(LIVE)).toEqual({ usable: 2, revoked: 4 });
    expect(workHostCounts([])).toEqual({ usable: 0, revoked: 0 });
  });
});

describe("error mapping", () => {
  it("reads a 403 as an operator gate, not a failure", () => {
    expect(isOperatorDenied(new ApiError(403, "platform:read scope required"))).toBe(
      true
    );
    expect(isOperatorDenied(new ApiError(500, "boom"))).toBe(false);
    expect(isOperatorDenied(new Error("offline"))).toBe(false);
  });

  it("reads a 409 as a slug conflict", () => {
    expect(isSlugConflict(new ApiError(409, "workspace slug already exists"))).toBe(
      true
    );
    expect(isSlugConflict(new ApiError(400, "bad slug"))).toBe(false);
  });

  // #5221: 서버 원문·오류 객체의 문장은 어떤 경우에도 화면에 나가지 않는다(감사 문서 §3: Buzz는 응답 코드·원문을 붉은 글로 그대로
  // 냈다). 닫힌 분류로만 말한다. 서버 문장을 일부러 같이 보여 주는 자리는 `serverWireMessage` 를 명시해서 부른다.
  it("never returns the server's or the error object's own sentence, only a closed classification", () => {
    const wire = "engine must be one of opencode, goose, codex-local";
    expect(errorMessage(new ApiError(400, wire))).toBe(ERROR_MESSAGE_FALLBACK);
    expect(errorMessage(new ApiError(403, "forbidden: operator only"))).toBe(ERROR_MESSAGE_FALLBACK);
    expect(errorMessage(new ApiError(500, "pq: duplicate key value"))).toBe(ERROR_MESSAGE_FALLBACK);
    expect(errorMessage(new ApiError(503, "no archive", "archive_not_configured"))).toBe(ERROR_MESSAGE_FALLBACK);
    expect(errorMessage(new Error("TypeError: x is undefined"))).toBe(ERROR_MESSAGE_FALLBACK);
    expect(errorMessage("string throw")).toBe(ERROR_MESSAGE_FALLBACK);
  });

  it("says unreachable for no answer and gateway errors, and expired for a 401", () => {
    expect(errorMessage(new NetworkError("unreachable", 15_000))).toBe(ERROR_MESSAGE_UNREACHABLE);
    expect(errorMessage(new NetworkError("timeout", 15_000))).toBe(ERROR_MESSAGE_UNREACHABLE);
    for (const status of [502, 503, 504]) {
      expect(errorMessage(new ApiError(status, "gateway"))).toBe(ERROR_MESSAGE_UNREACHABLE);
    }
    expect(errorMessage(new ApiError(401, "token expired"))).toBe(ERROR_MESSAGE_EXPIRED);
  });

  it("keeps the two classified sentences equal to the dictionary's ko sentences (one source of words)", () => {
    expect(ERROR_MESSAGE_UNREACHABLE).toBe(koConnection["connection.load.reasonServer"]);
    expect(ERROR_MESSAGE_EXPIRED).toBe(koConnection["connection.session.expired"]);
  });

  it("serverWireMessage is the explicit opt-in that still returns the server's sentence", () => {
    expect(serverWireMessage(new ApiError(400, "engine must be one of opencode"))).toBe("engine must be one of opencode");
    expect(serverWireMessage(new Error("boom"))).toBe("boom");
    expect(serverWireMessage("string throw")).toBe(ERROR_MESSAGE_FALLBACK);
  });

  it("폴백은 해요체다 — 카드의 해요체 앞말 뒤에 붙는다 (#2988)", () => {
    expect(errorMessage("string throw")).toBe("요청을 끝내지 못했어요. 잠시 뒤에 다시 시도해 주세요.");
    expect(errorMessage(new Error(""))).toBe(ERROR_MESSAGE_FALLBACK);
    expect(ERROR_MESSAGE_FALLBACK).not.toMatch(/습니다|하세요/);
  });
});

describe("invite list status", () => {
  const base = { expiresAtMs: Date.now() + 86_400_000, usedCount: 0, maxUses: 1 };

  it("derives status from the server row only", () => {
    expect(inviteStatus(base).label).toBe("사용 가능");
    expect(inviteStatus({ ...base, revokedAtMs: Date.now() }).label).toBe("해지됨");
    expect(inviteStatus({ ...base, usedCount: 1 }).label).toBe("모두 사용됨");
    expect(inviteStatus({ ...base, expiresAtMs: Date.now() - 1000 }).label).toBe(
      "만료됨"
    );
  });

  it("reads a live guest invite as 멈춤 and every dead state as itself", () => {
    // Guest invites are paused (ADR-0128 D1 / ADR-0219 GS-0): a live guest code cannot
    // be spent, so "사용 가능" would be a lie.
    const guest = { ...base, role: "guest" };
    expect(inviteStatus(guest)).toEqual({ tone: "muted", label: "멈춤" });
    // A dead code is over whatever its role: the dead states come first.
    expect(inviteStatus({ ...guest, revokedAtMs: Date.now() }).label).toBe("해지됨");
    expect(inviteStatus({ ...guest, usedCount: 1 }).label).toBe("모두 사용됨");
    expect(inviteStatus({ ...guest, expiresAtMs: Date.now() - 1000 }).label).toBe("만료됨");
    // The other roles are untouched by the pause.
    expect(inviteStatus({ ...base, role: "member" }).label).toBe("사용 가능");
    expect(inviteStatus({ ...base, role: "admin" }).label).toBe("사용 가능");
  });

  it("formats an expiry as a local calendar day", () => {
    expect(formatDay(new Date(2026, 0, 5, 23, 30).getTime())).toBe("2026-01-05");
  });
});
