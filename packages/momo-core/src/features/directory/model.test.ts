import { describe, expect, it } from "vitest";
import { ApiError, uuidEq, type Channel, type RosterMember } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import {
  assignableWorkspaceRoles,
  canChangeWorkspaceRole,
  canManageWorkspaceMembership,
  canRemoveWorkspaceMember,
  memberLifecycleFailure,
  suspensionAction,
  canIssuePasswordReset,
  canSeeMemberManagement,
  profileEmail,
  roleChangeKind,
  workspaceRoleLock,
  changeWorkspaceRoleErrorMessage,
  countLabel,
  dmAvailability,
  groupDirectory,
  hasOtherMembers,
  matchesQuery,
  memberRowLabel,
  normalizeQuery,
  openDmErrorMessage,
  parseRoleLabels,
  roleKeyLabel,
  roleLabel,
  statusLabelKey,
  switcherPeople,
  upsertChannel,
} from "./model";

import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";

// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 예전과 같은 문장을 그대로 단정한다.
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

// Real momowebqa shapes, including the pair this workspace actually has: two
// members displayed as 김인턴, one human and one agent, told apart only by the
// handle. Ids are the demo workspace's, in the case the server sends them.
const WS = "00000000-0000-7000-8000-000000000001";

function member(over: Partial<RosterMember> & { id: string }): RosterMember {
  return {
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "이름",
    handle: "handle",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const DEMO = member({
  id: "00000000-0000-7000-8000-000000000101",
  displayName: "데모 사용자",
  handle: "demo",
  role: "owner",
});
const MINSU = member({
  id: "00000000-0000-7000-8000-0000000005d1",
  displayName: "구민수",
  handle: "minsu",
  role: "admin",
});
const INTERN_HUMAN = member({
  id: "00000000-0000-7000-8000-0000000005d2",
  displayName: "김인턴",
  handle: "intern-kim",
  role: "member",
});
const INTERN_AGENT = member({
  id: "00000000-0000-7000-8000-000000000102",
  displayName: "김인턴",
  handle: "kim-intern",
  kind: "agent",
  role: "member",
  ownerHumanId: DEMO.id,
});
const HERMES = member({
  id: "00000000-0000-7000-8000-000000000103",
  displayName: "Hermes",
  handle: "hermes",
  kind: "agent",
  role: "member",
  ownerHumanId: DEMO.id,
});

const ROSTER = [HERMES, INTERN_AGENT, DEMO, INTERN_HUMAN, MINSU];

describe("roleLabel", () => {
  it("names the human workspace role in Korean", () => {
    expect(roleLabel(DEMO)).toBe("소유자");
    expect(roleLabel(MINSU)).toBe("관리자");
    expect(roleLabel(INTERN_HUMAN)).toBe("멤버");
    expect(roleLabel(member({ id: "g", role: "guest" }))).toBe("게스트");
  });

  it("says nothing when the roster row carries no role", () => {
    expect(roleLabel(member({ id: "x" }))).toBeNull();
  });

  it("leaves agents unlabelled: the 에이전트 section already says it", () => {
    expect(roleLabel(HERMES)).toBeNull();
    expect(roleLabel(INTERN_AGENT)).toBeNull();
  });

  it("prefers a workspace override and ignores empty or whitespace values", () => {
    const labels = { owner: "마스터", admin: " 리드 ", member: "", guest: "   " };
    expect(roleLabel(DEMO, labels)).toBe("마스터");
    expect(roleLabel(MINSU, labels)).toBe("리드");
    expect(roleLabel(INTERN_HUMAN, labels)).toBe("멤버");
    expect(roleLabel(member({ id: "g", role: "guest" }), labels)).toBe("게스트");
  });

  it("keeps the Korean default when the workspace has no overrides", () => {
    expect(roleLabel(DEMO, {})).toBe("소유자");
    expect(roleLabel(DEMO, undefined)).toBe("소유자");
    expect(roleLabel(DEMO, null)).toBe("소유자");
  });

  it("never labels an agent even when a member override is stored", () => {
    expect(roleLabel(HERMES, { member: "동료" })).toBeNull();
    expect(roleLabel(INTERN_AGENT, { member: "동료" })).toBeNull();
  });

  it("localizes default role names when formatMessage is provided (#5800)", () => {
    expect(roleLabel(DEMO, {}, en)).toBe("Owner");
    expect(roleLabel(MINSU, {}, en)).toBe("Admin");
    expect(roleLabel(INTERN_HUMAN, {}, en)).toBe("Member");
    expect(roleLabel(member({ id: "g", role: "guest" }), {}, en)).toBe("Guest");
    expect(roleLabel(DEMO, { owner: "Lead" }, en)).toBe("Lead");
  });

  it("shows no role chip for a role value the client does not know, with or without formatMessage (#5800)", () => {
    // 명부의 role은 파싱에서 네 값으로 걸러지지 않는다. 모르는 값에 사전의 「내용 없음」 문장이 칩으로 서면 안 된다.
    const unknown = member({ id: "u", role: "auditor" as unknown as RosterMember["role"] });
    expect(roleLabel(unknown)).toBeNull();
    expect(roleLabel(unknown, {}, en)).toBeNull();
  });
});

describe("roleKeyLabel", () => {
  it("uses the Korean default and prefers a workspace override", () => {
    expect(roleKeyLabel("owner")).toBe("소유자");
    expect(roleKeyLabel("admin", { admin: "리드" })).toBe("리드");
    expect(roleKeyLabel("member", { member: "  " })).toBe("멤버");
    expect(roleKeyLabel("guest", { guest: "방문" })).toBe("방문");
  });

  it("uses the English catalog when formatMessage is passed and keeps overrides first (#5800)", () => {
    expect(roleKeyLabel("owner", null, en)).toBe("Owner");
    expect(roleKeyLabel("admin", null, en)).toBe("Admin");
    expect(roleKeyLabel("member", null, en)).toBe("Member");
    expect(roleKeyLabel("guest", null, en)).toBe("Guest");
    expect(roleKeyLabel("admin", { admin: "Maintainer" }, en)).toBe("Maintainer");
  });

  it("memberRowLabel leaves no Hangul when rendered with en-US formatMessage (#5800)", () => {
    const human = member({
      id: "en-human",
      displayName: "Alex Park",
      handle: "alex",
      role: "admin",
      online: true,
    });
    const label = memberRowLabel(en, human, null, {});
    expect(label).toBe("Alex Park @alex, Admin, Online, open direct message");
    expect(label).not.toMatch(/[가-힣]/);
  });
});

describe("canChangeWorkspaceRole", () => {
  it("hides the control from non-operators and from self", () => {
    expect(canChangeWorkspaceRole("member", DEMO.id, INTERN_HUMAN)).toBe(false);
    expect(canChangeWorkspaceRole("guest", DEMO.id, INTERN_HUMAN)).toBe(false);
    expect(canChangeWorkspaceRole(undefined, DEMO.id, INTERN_HUMAN)).toBe(
      false
    );
    expect(canChangeWorkspaceRole("owner", DEMO.id, DEMO)).toBe(false);
    expect(
      canChangeWorkspaceRole("admin", DEMO.id, {
        ...DEMO,
        id: DEMO.id.toUpperCase(),
      })
    ).toBe(false);
  });

  it("offers the control to an operator looking at a human who is not self", () => {
    expect(canChangeWorkspaceRole("owner", DEMO.id, INTERN_HUMAN)).toBe(true);
    expect(canChangeWorkspaceRole("admin", MINSU.id, INTERN_HUMAN)).toBe(
      true
    );
  });

  it("hides the control when the target is an agent", () => {
    expect(canChangeWorkspaceRole("admin", MINSU.id, INTERN_AGENT)).toBe(
      false
    );
    expect(canChangeWorkspaceRole("owner", DEMO.id, HERMES)).toBe(false);
  });
});

// #5780: 역할 고르개의 선택지는 서버 사다리의 거울이다(`membership_lifecycle.rs` `require_can_manage`,
// `workspace_authorization.rs` `can_change_role_of`·`can_grant_role`, 시험
// `membership_lifecycle_conformance_pg.rs` 의 칸별 표). 보는 사람 × 대상 16칸을 서버가 쓰는 대로 적는다.
describe("assignableWorkspaceRoles", () => {
  const VIEWER_ID = "00000000-0000-7000-8000-0000000000a1";
  const TARGET_ID = "00000000-0000-7000-8000-0000000000b2";
  const target = (role: RosterMember["role"], over: Partial<RosterMember> = {}) =>
    member({ id: TARGET_ID, role, ...over });
  type Role = "owner" | "admin" | "member" | "guest";
  const ALL: Role[] = ["owner", "admin", "member", "guest"];
  const LADDER: ReadonlyArray<readonly [Role, Role, readonly Role[]]> = [
    ["owner", "owner", []],
    ["owner", "admin", ALL],
    ["owner", "member", ALL],
    ["owner", "guest", ALL],
    ["admin", "owner", []],
    ["admin", "admin", []],
    ["admin", "member", ["member", "guest"]],
    ["admin", "guest", ["member", "guest"]],
    ["member", "owner", []],
    ["member", "admin", []],
    ["member", "member", []],
    ["member", "guest", []],
    ["guest", "owner", []],
    ["guest", "admin", []],
    ["guest", "member", []],
    ["guest", "guest", []],
  ];

  it.each(LADDER)("%s 가 %s 를 보면 %j", (viewer, targetRole, expected) => {
    expect(assignableWorkspaceRoles(viewer, VIEWER_ID, target(targetRole))).toEqual(expected);
    expect(canChangeWorkspaceRole(viewer, VIEWER_ID, target(targetRole))).toBe(expected.length > 0);
  });

  it("자기 자신·에이전트·역할 모르는 보는 사람에게는 비어 있다", () => {
    expect(assignableWorkspaceRoles("owner", TARGET_ID, target("member"))).toEqual([]);
    // UUID 대소문자가 달라도 자기 자신이다.
    expect(assignableWorkspaceRoles("owner", TARGET_ID.toUpperCase(), target("member"))).toEqual([]);
    expect(assignableWorkspaceRoles("owner", VIEWER_ID, target("member", { kind: "agent" }))).toEqual([]);
    expect(assignableWorkspaceRoles(undefined, VIEWER_ID, target("member"))).toEqual([]);
  });

  it("역할을 모르는 대상은 소유자에게만 열린다(관리자에게 모름이 열림이 되지 않는다)", () => {
    expect(assignableWorkspaceRoles("owner", VIEWER_ID, target(undefined))).toEqual(ALL);
    expect(assignableWorkspaceRoles("admin", VIEWER_ID, target(undefined))).toEqual([]);
  });
});

// #5781: 정지·내보내기 줄은 서버 사다리(`workspace_authorization.rs` 의 `can_suspend`·`can_remove` 와
// `lifecycle_ladders_match_swift_require_can_manage`)의 거울이다. 표는 서버 시험의 칸과 같다.
describe("canManageWorkspaceMembership · suspensionAction · canRemoveWorkspaceMember", () => {
  const VIEWER_ID = "00000000-0000-7000-8000-0000000000a1";
  const TARGET_ID = "00000000-0000-7000-8000-0000000000b2";
  const target = (role: RosterMember["role"], over: Partial<RosterMember> = {}) =>
    member({ id: TARGET_ID, role, status: "active", ...over });
  type Role = "owner" | "admin" | "member" | "guest";
  const LADDER: ReadonlyArray<readonly [Role, Role, boolean]> = [
    ["owner", "owner", false],
    ["owner", "admin", true],
    ["owner", "member", true],
    ["owner", "guest", true],
    ["admin", "owner", false],
    ["admin", "admin", false],
    ["admin", "member", true],
    ["admin", "guest", true],
    ["member", "owner", false],
    ["member", "admin", false],
    ["member", "member", false],
    ["member", "guest", false],
    ["guest", "owner", false],
    ["guest", "admin", false],
    ["guest", "member", false],
    ["guest", "guest", false],
  ];

  it.each(LADDER)("%s 가 활성 %s 를 보면 %s", (viewer, targetRole, allowed) => {
    expect(canManageWorkspaceMembership(viewer, VIEWER_ID, target(targetRole))).toBe(allowed);
    expect(suspensionAction(viewer, VIEWER_ID, target(targetRole))).toBe(allowed ? "suspend" : null);
    expect(canRemoveWorkspaceMember(viewer, VIEWER_ID, target(targetRole))).toBe(allowed);
  });

  it("정지된 멤버에게는 「정지 풀기」, 초대 대기·삭제된 멤버에게는 줄이 없다", () => {
    expect(suspensionAction("owner", VIEWER_ID, target("member", { status: "suspended" }))).toBe("reinstate");
    expect(canRemoveWorkspaceMember("owner", VIEWER_ID, target("member", { status: "suspended" }))).toBe(true);
    for (const status of ["invited", "deleted"] as const) {
      expect(suspensionAction("owner", VIEWER_ID, target("member", { status }))).toBeNull();
      expect(canRemoveWorkspaceMember("owner", VIEWER_ID, target("member", { status }))).toBe(false);
    }
    // 정지된 소유자·관리자도 서열이 먼저다: 관리자는 정지된 관리자를 풀지 못한다.
    expect(suspensionAction("admin", VIEWER_ID, target("admin", { status: "suspended" }))).toBeNull();
  });

  it("자기 자신·에이전트·역할 모르는 대상·역할 모르는 보는 사람에게는 열리지 않는다", () => {
    expect(canManageWorkspaceMembership("owner", TARGET_ID, target("member"))).toBe(false);
    expect(canManageWorkspaceMembership("owner", TARGET_ID.toUpperCase(), target("member"))).toBe(false);
    expect(canManageWorkspaceMembership("owner", VIEWER_ID, target("member", { kind: "agent" }))).toBe(false);
    expect(canManageWorkspaceMembership("owner", VIEWER_ID, target(undefined))).toBe(false);
    expect(canManageWorkspaceMembership(undefined, VIEWER_ID, target("guest"))).toBe(false);
  });
});

describe("memberLifecycleFailure", () => {
  // 문장은 서버 `MembershipLifecycleError::as_swift_message` 그대로다.
  it.each([
    [409, "member status must be active", "notActive"],
    [409, "member status must be suspended", "notSuspended"],
    [409, "workspace must retain at least one owner", "lastOwner"],
    [403, "cannot manage an equal or higher role", "rank"],
    [403, "members cannot manage themselves", "self"],
    [403, "workspace admin required", "forbidden"],
    [403, "membership management requires a human member", "forbidden"],
    [404, "workspace member not found", "notFound"],
    [429, "slow down", "rateLimited"],
    [500, "boom", "unknown"],
  ] as const)("%i %s → %s", (status, wire, kind) => {
    expect(memberLifecycleFailure(new ApiError(status, wire))).toBe(kind);
  });

  it("전송이 닿지 않으면 network, 모르는 것은 unknown", () => {
    expect(memberLifecycleFailure(new NetworkError("unreachable", 15_000))).toBe("network");
    expect(memberLifecycleFailure(new Error("x"))).toBe("unknown");
  });
});

describe("canSeeMemberManagement · workspaceRoleLock", () => {
  const VIEWER_ID = "00000000-0000-7000-8000-0000000000a1";
  const TARGET_ID = "00000000-0000-7000-8000-0000000000b2";
  const target = (role: RosterMember["role"], over: Partial<RosterMember> = {}) =>
    member({ id: TARGET_ID, role, ...over });

  it("관리 묶음은 운영자가 자기 아닌 사람을 볼 때만 선다", () => {
    expect(canSeeMemberManagement("owner", VIEWER_ID, target("owner"))).toBe(true);
    expect(canSeeMemberManagement("admin", VIEWER_ID, target("owner"))).toBe(true);
    expect(canSeeMemberManagement("member", VIEWER_ID, target("guest"))).toBe(false);
    expect(canSeeMemberManagement("guest", VIEWER_ID, target("guest"))).toBe(false);
    expect(canSeeMemberManagement("owner", TARGET_ID, target("owner"))).toBe(false);
    expect(canSeeMemberManagement("owner", VIEWER_ID, target("member", { kind: "agent" }))).toBe(false);
  });

  it("글로만 보이는 역할에는 까닭이 있고, 고를 수 있으면 까닭이 없다", () => {
    expect(workspaceRoleLock("owner", VIEWER_ID, target("owner"))).toBe("ownerPeer");
    expect(workspaceRoleLock("admin", VIEWER_ID, target("owner"))).toBe("adminCeiling");
    expect(workspaceRoleLock("admin", VIEWER_ID, target("admin"))).toBe("adminCeiling");
    expect(workspaceRoleLock("owner", VIEWER_ID, target("admin"))).toBeNull();
    expect(workspaceRoleLock("admin", VIEWER_ID, target("member"))).toBeNull();
    expect(workspaceRoleLock("member", VIEWER_ID, target("owner"))).toBeNull();
    // 역할을 모르면 까닭을 지어내지 않는다.
    expect(workspaceRoleLock("admin", VIEWER_ID, target(undefined))).toBeNull();
  });
});

describe("roleChangeKind", () => {
  it("소유자 승격·관리자 부여·관리자 회수·그 밖을 가른다", () => {
    expect(roleChangeKind("admin", "owner")).toBe("promoteOwner");
    expect(roleChangeKind("member", "owner")).toBe("promoteOwner");
    expect(roleChangeKind("member", "admin")).toBe("grantAdmin");
    expect(roleChangeKind("admin", "member")).toBe("revokeAdmin");
    expect(roleChangeKind("admin", "guest")).toBe("revokeAdmin");
    expect(roleChangeKind("member", "guest")).toBe("plain");
    expect(roleChangeKind("guest", "member")).toBe("plain");
    expect(roleChangeKind(undefined, "member")).toBe("plain");
  });
});

describe("profileEmail", () => {
  const person = member({ id: "00000000-0000-7000-8000-0000000000c3", email: " seoyeon@example.com " });

  it("게스트가 아닌 사람이 보면 사람의 이메일이 보인다", () => {
    for (const viewer of ["owner", "admin", "member"] as const) {
      expect(profileEmail(viewer, person)).toBe("seoyeon@example.com");
    }
  });

  it("게스트·역할 모르는 보는 사람·에이전트·빈 값에는 없다", () => {
    expect(profileEmail("guest", person)).toBeNull();
    expect(profileEmail(undefined, person)).toBeNull();
    expect(profileEmail("owner", { ...person, kind: "agent" })).toBeNull();
    expect(profileEmail("owner", { ...person, email: "  " })).toBeNull();
    expect(profileEmail("owner", { ...person, email: undefined })).toBeNull();
  });
});

// ADR-0215 D6 (#4603): the UX mirror of the server's 16-cell ladder
// (`workspace_authorization.rs` `password_reset_ladder_matches_adr_0128_d2`).
// Viewer and target ids differ in every cell; self is its own describe.
describe("canIssuePasswordReset", () => {
  const VIEWER_ID = "00000000-0000-7000-8000-0000000000a1";
  const TARGET_ID = "00000000-0000-7000-8000-0000000000b2";
  const target = (role: RosterMember["role"], over: Partial<RosterMember> = {}) =>
    member({ id: TARGET_ID, role, ...over });

  // viewer × target, written as the server writes it.
  const LADDER: ReadonlyArray<
    readonly ["owner" | "admin" | "member" | "guest", "owner" | "admin" | "member" | "guest", boolean]
  > = [
    ["owner", "owner", true],
    ["owner", "admin", true],
    ["owner", "member", true],
    ["owner", "guest", true],
    ["admin", "owner", false],
    ["admin", "admin", false],
    ["admin", "member", true],
    ["admin", "guest", true],
    ["member", "owner", false],
    ["member", "admin", false],
    ["member", "member", false],
    ["member", "guest", false],
    ["guest", "owner", false],
    ["guest", "admin", false],
    ["guest", "member", false],
    ["guest", "guest", false],
  ];

  it.each(LADDER)("viewer %s looking at a %s member: %s", (viewer, role, expected) => {
    expect(canIssuePasswordReset(viewer, VIEWER_ID, target(role))).toBe(expected);
  });

  it("never offers the link for oneself, in any letter case", () => {
    expect(canIssuePasswordReset("owner", VIEWER_ID, member({ id: VIEWER_ID, role: "admin" }))).toBe(false);
    expect(canIssuePasswordReset("admin", VIEWER_ID, member({ id: VIEWER_ID.toUpperCase(), role: "member" }))).toBe(false);
  });

  it("offers it for people only, never for an agent", () => {
    expect(canIssuePasswordReset("owner", VIEWER_ID, target("member", { kind: "agent" }))).toBe(false);
    expect(canIssuePasswordReset("admin", VIEWER_ID, target("member", { kind: "agent" }))).toBe(false);
  });

  it("offers it for an active member only (invited, suspended and deleted answer 409)", () => {
    for (const status of ["invited", "suspended", "deleted"] as const) {
      expect(canIssuePasswordReset("owner", VIEWER_ID, target("member", { status }))).toBe(false);
    }
    expect(canIssuePasswordReset("owner", VIEWER_ID, target("member", { status: "active" }))).toBe(true);
  });

  it("does not turn an unknown viewer role into an operator", () => {
    expect(canIssuePasswordReset(undefined, VIEWER_ID, target("member"))).toBe(false);
  });

  it("opens an unknown target role to an owner only, never to an admin", () => {
    expect(canIssuePasswordReset("owner", VIEWER_ID, target(undefined))).toBe(true);
    expect(canIssuePasswordReset("admin", VIEWER_ID, target(undefined))).toBe(false);
  });
});

describe("parseRoleLabels", () => {
  it("returns {} when the projection is missing or not an object", () => {
    expect(parseRoleLabels(undefined)).toEqual({});
    expect(parseRoleLabels(null)).toEqual({});
    expect(parseRoleLabels("마스터")).toEqual({});
    expect(parseRoleLabels(["owner"])).toEqual({});
  });

  it("keeps known non-empty keys and drops the rest", () => {
    expect(
      parseRoleLabels({
        owner: "마스터",
        admin: "  ",
        member: "동료",
        guest: 1,
        hermes: "에이전트",
      })
    ).toEqual({ owner: "마스터", member: "동료" });
  });
});

const statusText = (m: RosterMember): string | null => {
  const key = statusLabelKey(m);
  return key === null ? null : ko(key);
};

describe("statusLabel", () => {
  it("labels only the statuses worth saying", () => {
    expect(statusText(DEMO)).toBeNull();
    expect(statusText(member({ id: "a", status: "invited" }))).toBe("초대됨");
    expect(statusText(member({ id: "b", status: "suspended" }))).toBe("이용 정지됨");
    expect(statusText(member({ id: "c", status: "deleted" }))).toBe("삭제됨");
  });
});

describe("normalizeQuery / matchesQuery", () => {
  it("trims and lowercases once", () => {
    expect(normalizeQuery("  Hermes  ")).toBe("hermes");
    expect(normalizeQuery("   ")).toBe("");
  });

  it("matches everything on an empty query", () => {
    expect(matchesQuery(DEMO, "")).toBe(true);
  });

  it("matches a partial display name", () => {
    expect(matchesQuery(MINSU, "민수")).toBe(true);
    expect(matchesQuery(MINSU, "구")).toBe(true);
    expect(matchesQuery(MINSU, "인턴")).toBe(false);
  });

  it("matches the handle case-insensitively, which is what separates the two 김인턴", () => {
    expect(matchesQuery(INTERN_HUMAN, "intern-kim")).toBe(true);
    expect(matchesQuery(INTERN_AGENT, "intern-kim")).toBe(false);
    expect(matchesQuery(INTERN_AGENT, "KIM-INTERN")).toBe(true);
    expect(matchesQuery(HERMES, "HERM")).toBe(true);
  });
});

describe("groupDirectory", () => {
  it("splits humans from agents and orders each by name", () => {
    const groups = groupDirectory(ROSTER, "");
    // 구 → 김 → 데, Korean collation, not code points.
    expect(groups.people.map((m) => m.handle)).toEqual([
      "minsu",
      "intern-kim",
      "demo",
    ]);
    // `ko` collation puts Hangul ahead of Latin, so 김인턴 precedes Hermes.
    expect(groups.agents.map((m) => m.handle)).toEqual([
      "kim-intern",
      "hermes",
    ]);
    expect(groups.matched).toBe(5);
    expect(groups.total).toBe(5);
  });

  it("keeps both 김인턴 rows and separates them by kind", () => {
    const groups = groupDirectory(ROSTER, "김인턴");
    expect(groups.people.map((m) => m.handle)).toEqual(["intern-kim"]);
    expect(groups.agents.map((m) => m.handle)).toEqual(["kim-intern"]);
    expect(groups.matched).toBe(2);
    expect(groups.total).toBe(5);
  });

  it("reports a miss without losing the roster size", () => {
    const groups = groupDirectory(ROSTER, "없는사람");
    expect(groups.matched).toBe(0);
    expect(groups.total).toBe(5);
    expect(groups.people).toEqual([]);
    expect(groups.agents).toEqual([]);
  });

  it("does not mutate the roster it was handed", () => {
    const input = [...ROSTER];
    groupDirectory(input, "");
    expect(input).toEqual(ROSTER);
  });
});

describe("countLabel", () => {
  const LOADED = { pending: false, failed: false };

  it("reports the roster split, not an invented metric", () => {
    expect(countLabel(ko, groupDirectory(ROSTER, ""), LOADED)).toBe(
      "사람 3 · 에이전트 2"
    );
    expect(countLabel(ko, groupDirectory([], ""), LOADED)).toBe(
      "사람 0 · 에이전트 0"
    );
  });

  it("counts what the search left on screen, not the roster behind it", () => {
    expect(countLabel(ko, groupDirectory(ROSTER, "김인턴"), LOADED)).toBe(
      "사람 1 · 에이전트 1"
    );
  });

  it("says nothing while the roster is still being fetched", () => {
    // The list is a skeleton at this moment; a header counting to zero beside
    // it would be the screen answering a question it has not heard back on.
    expect(
      countLabel(ko, groupDirectory([], ""), { pending: true, failed: false })
    ).toBeNull();
  });

  it("says nothing when the roster failed to load", () => {
    // The list says 명부를 불러오지 못했습니다. "사람 0 · 에이전트 0" beside it
    // is not a smaller truth, it is a contradicting claim.
    expect(
      countLabel(ko, groupDirectory([], ""), { pending: false, failed: true })
    ).toBeNull();
  });

  it("keeps counting a roster already in hand through a refresh or its failure", () => {
    // Cached members keep rendering (P15), so the number beside them is still
    // the number on screen.
    for (const state of [
      { pending: true, failed: false },
      { pending: false, failed: true },
    ]) {
      expect(countLabel(ko, groupDirectory(ROSTER, ""), state)).toBe(
        "사람 3 · 에이전트 2"
      );
    }
  });
});

describe("memberRowLabel", () => {
  it("names the human, the handle and the workspace role before the action", () => {
    expect(memberRowLabel(ko, MINSU, null)).toBe(
      "구민수 @minsu, 관리자, 다이렉트 메시지 열기"
    );
    expect(memberRowLabel(ko, MINSU, null, { admin: "리드" })).toBe(
      "구민수 @minsu, 리드, 다이렉트 메시지 열기"
    );
  });

  it("gives the two 김인턴 two different accessible names", () => {
    // The whole point: aria-label replaces the subtree, so a label of the
    // display name alone would offer a screen reader the same action twice.
    const human = memberRowLabel(ko, INTERN_HUMAN, null);
    const agent = memberRowLabel(ko, INTERN_AGENT, DEMO.displayName);
    expect(human).not.toBe(agent);
    expect(human).toContain("@intern-kim");
    expect(agent).toContain("@kim-intern");
  });

  it("says an agent is an agent and who it is attributed to", () => {
    // Colour (--agent) reaches no screen reader, and "데모 사용자 님이 관리" is
    // on screen, so both are in the name (WCAG 2.5.3).
    expect(memberRowLabel(ko, INTERN_AGENT, DEMO.displayName)).toBe(
      "김인턴 @kim-intern, 에이전트, 데모 사용자 님이 관리, 다이렉트 메시지 열기"
    );
  });

  it("still says 에이전트 when the roster has no row for the owner", () => {
    expect(memberRowLabel(ko, HERMES, null)).toBe(
      "Hermes @hermes, 에이전트, 다이렉트 메시지 열기"
    );
  });

  it("carries a status the row shows beside the name", () => {
    const invited = member({
      id: "00000000-0000-7000-8000-0000000009a3",
      displayName: "이서연",
      handle: "seoyeon",
      role: "member",
      status: "invited",
    });
    expect(memberRowLabel(ko, invited, null)).toBe(
      "이서연 @seoyeon, 멤버, 초대됨, 다이렉트 메시지 열기"
    );
  });

  it("says what the avatar-corner dot says: availability and declared status, humans only (#4692)", () => {
    // The dot is shape and colour; the accessible name is where it becomes a word.
    const NOW = 1_800_000_000_000;
    const person = (over: Partial<RosterMember>) =>
      member({
        id: "00000000-0000-7000-8000-0000000009a4",
        displayName: "박서연",
        handle: "seoyeon",
        role: "admin",
        ...over,
      });
    expect(memberRowLabel(ko, person({ online: true }), null, undefined, NOW)).toBe(
      "박서연 @seoyeon, 관리자, 온라인, 다이렉트 메시지 열기"
    );
    expect(memberRowLabel(ko, person({ online: false }), null, undefined, NOW)).toBe(
      "박서연 @seoyeon, 관리자, 오프라인, 다이렉트 메시지 열기"
    );
    // A declared status wins over connection, exactly as the dot does.
    expect(
      memberRowLabel(ko, person({ online: true, presenceStatus: "away" }), null, undefined, NOW)
    ).toBe("박서연 @seoyeon, 관리자, 자리 비움, 다이렉트 메시지 열기");
    // Unknown availability says nothing: absence is not 오프라인.
    expect(memberRowLabel(ko, person({}), null, undefined, NOW)).toBe(
      "박서연 @seoyeon, 관리자, 다이렉트 메시지 열기"
    );
    // An agent's liveness is its own chip; `online` is never read for it.
    expect(
      memberRowLabel(ko, { ...INTERN_AGENT, online: true } as RosterMember, DEMO.displayName)
    ).toBe("김인턴 @kim-intern, 에이전트, 데모 사용자 님이 관리, 다이렉트 메시지 열기");
  });

  it("includes custom status text and not the emoji when both are present", () => {
    const working = member({
      id: MINSU.id,
      displayName: MINSU.displayName,
      handle: MINSU.handle,
      role: "admin",
      statusEmoji: "📅",
      statusText: "회의 중",
    });
    expect(memberRowLabel(ko, working, null, undefined, 1_800_000_000_000)).toBe(
      "구민수 @minsu, 관리자, 회의 중, 다이렉트 메시지 열기"
    );
    expect(memberRowLabel(ko, working, null, undefined, 1_800_000_000_000)).not.toContain(
      "📅"
    );
  });

  it("includes the emoji in the accessible name when that is the only fact", () => {
    const emojiOnly = member({
      id: MINSU.id,
      displayName: MINSU.displayName,
      handle: MINSU.handle,
      role: "admin",
      statusEmoji: "🤒",
    });
    expect(memberRowLabel(ko, emojiOnly, null, undefined, 1_800_000_000_000)).toBe(
      "구민수 @minsu, 관리자, 🤒, 다이렉트 메시지 열기"
    );
  });

  it("omits an expired custom status from the accessible name", () => {
    const expired = member({
      id: MINSU.id,
      displayName: MINSU.displayName,
      handle: MINSU.handle,
      role: "admin",
      statusEmoji: "📅",
      statusText: "회의 중",
      statusExpiresAtMs: 1,
    });
    expect(memberRowLabel(ko, expired, null, undefined, 1_800_000_000_000)).toBe(
      "구민수 @minsu, 관리자, 다이렉트 메시지 열기"
    );
  });

  it("ends with the action, so the row reads as a thing then a verb", () => {
    for (const m of ROSTER) {
      expect(memberRowLabel(ko, m, DEMO.displayName)).toMatch(
        /, 다이렉트 메시지 열기$/
      );
    }
  });
});

describe("hasOtherMembers", () => {
  it("is false for an empty roster and for a roster of only me", () => {
    expect(hasOtherMembers([], DEMO.id)).toBe(false);
    expect(hasOtherMembers([DEMO], DEMO.id)).toBe(false);
  });

  it("ignores uuid case when deciding who is me", () => {
    expect(hasOtherMembers([member({ id: DEMO.id.toUpperCase() })], DEMO.id)).toBe(
      false
    );
  });

  it("is true as soon as anyone else is listed, agents included", () => {
    expect(hasOtherMembers([DEMO, HERMES], DEMO.id)).toBe(true);
  });
});

describe("dmAvailability", () => {
  it("refuses a DM with yourself", () => {
    expect(dmAvailability(DEMO, DEMO.id)).toEqual({ kind: "self" });
  });

  it("recognises yourself through mixed-case uuids", () => {
    expect(dmAvailability(DEMO, DEMO.id.toUpperCase())).toEqual({
      kind: "self",
    });
    expect(
      dmAvailability(member({ ...DEMO, id: DEMO.id.toUpperCase() }), DEMO.id)
    ).toEqual({ kind: "self" });
  });

  it("offers a DM to any other active member, agent or human", () => {
    expect(dmAvailability(HERMES, DEMO.id)).toEqual({ kind: "ready" });
    expect(dmAvailability(MINSU, DEMO.id)).toEqual({ kind: "ready" });
  });

  it("states why an inactive member cannot be a DM target", () => {
    expect(
      dmAvailability(member({ id: "z", status: "invited" }), DEMO.id)
    ).toEqual({ kind: "inactive", labelKey: "directory.status.invited" });
  });
});

describe("switcherPeople", () => {
  const INVITED = member({
    id: "00000000-0000-7000-8000-0000000009a1",
    displayName: "이서연",
    handle: "seoyeon",
    role: "member",
    status: "invited",
  });
  const SUSPENDED = member({
    id: "00000000-0000-7000-8000-0000000009a2",
    displayName: "최민우",
    handle: "minwoo",
    role: "member",
    status: "suspended",
  });

  it("drops only yourself, ignoring uuid case", () => {
    const rows = switcherPeople(ROSTER, DEMO.id.toUpperCase());
    expect(rows.map((r) => r.member.handle)).toEqual([
      "hermes",
      "kim-intern",
      "intern-kim",
      "minsu",
    ]);
  });

  it("offers every active member, agents included", () => {
    const rows = switcherPeople([HERMES, MINSU], DEMO.id);
    expect(rows.every((r) => r.selectable)).toBe(true);
    expect(rows.every((r) => r.reasonKey === null)).toBe(true);
  });

  it("drops a member the palette already lists as a DM row, uuid case aside", () => {
    // The DM row above IS this conversation, so a second row under 사람 would
    // offer one destination twice (and pay a POST to learn what it knew).
    const rows = switcherPeople(ROSTER, DEMO.id, [
      INTERN_AGENT.id.toUpperCase(),
      MINSU.id,
    ]);
    expect(rows.map((r) => r.member.handle)).toEqual(["hermes", "intern-kim"]);
  });

  it("keeps an inactive member visible but unselectable, with the reason", () => {
    const rows = switcherPeople([INVITED, SUSPENDED], DEMO.id);
    expect(rows).toEqual([
      { member: INVITED, selectable: false, reasonKey: "directory.status.invited" },
      { member: SUSPENDED, selectable: false, reasonKey: "directory.status.suspended" },
    ]);
  });

  it("agrees with the directory row on every member of the roster", () => {
    // The whole point of this helper: one rule, two surfaces. Whatever the row
    // renders as a plain non-button, the palette must render unselectable.
    const roster = [...ROSTER, INVITED, SUSPENDED];
    for (const m of roster) {
      const availability = dmAvailability(m, DEMO.id);
      const row = switcherPeople(roster, DEMO.id).find((r) =>
        uuidEq(r.member.id, m.id)
      );
      if (availability.kind === "self") {
        expect(row).toBeUndefined();
        continue;
      }
      expect(row?.selectable).toBe(availability.kind === "ready");
    }
  });

  it("does not mutate or reorder the roster it was handed", () => {
    const input = [...ROSTER];
    switcherPeople(input, DEMO.id);
    expect(input).toEqual(ROSTER);
  });
});

describe("upsertChannel", () => {
  const dm: Channel = {
    id: "019f984d-b4a8-76fd-8fba-3b6e3390072d",
    workspaceId: WS,
    kind: "dm",
    memberIds: [DEMO.id, INTERN_AGENT.id],
    muted: false,
  };

  it("appends a channel the cache has never seen", () => {
    expect(upsertChannel([], dm)).toEqual([dm]);
  });

  it("replaces the existing row when the server answers in another case", () => {
    const cached: Channel = { ...dm, id: dm.id.toUpperCase(), muted: true };
    const merged = upsertChannel([cached], dm);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual(dm);
  });

  it("leaves the other channels alone and does not mutate the input", () => {
    const general: Channel = {
      id: "00000000-0000-7000-8000-000000000201",
      workspaceId: WS,
      kind: "public",
      name: "general",
      muted: false,
    };
    const input = [general];
    const merged = upsertChannel(input, dm);
    expect(merged).toEqual([general, dm]);
    expect(input).toEqual([general]);
  });
});

describe("openDmErrorMessage", () => {
  it("says who is missing and what to do about it", () => {
    expect(openDmErrorMessage(ko, new ApiError(404, "not found"), "구민수")).toBe(
      "구민수님은 이 워크스페이스의 활성 멤버가 아닙니다. 명부를 새로 고친 뒤 다시 시도하세요."
    );
  });

  it("separates a refusal from a rate limit", () => {
    expect(openDmErrorMessage(ko, new ApiError(403, "no"), "구민수")).toContain(
      "권한이 없습니다"
    );
    expect(openDmErrorMessage(ko, new ApiError(429, "slow"), "구민수")).toContain(
      "잠시 뒤에 다시 시도"
    );
    expect(openDmErrorMessage(ko, new ApiError(400, "self"), "구민수")).toContain(
      "자기 자신과는"
    );
  });

  it("does not report a dead network as a server refusal", () => {
    const message = openDmErrorMessage(ko, 
      new NetworkError("timeout", 15_000),
      "Hermes"
    );
    expect(message).toContain("Hermes님과의 대화를 열지 못했습니다");
    // The transport's own measured copy, deadline included, not a second one.
    expect(message).toContain("15초 안에 응답하지 않았어요");
  });

  it("still says what failed and what to do for an unknown error", () => {
    expect(openDmErrorMessage(ko, new Error("boom"), "Hermes")).toBe(
      "Hermes님과의 다이렉트 메시지를 열지 못했습니다. 다시 시도하세요."
    );
  });

  it("never apologises and never says 알 수 없는", () => {
    for (const error of [
      new ApiError(500, "x"),
      new NetworkError("unreachable", 15_000),
      new Error("x"),
    ]) {
      const message = openDmErrorMessage(ko, error, "구민수");
      expect(message).not.toContain("죄송");
      expect(message).not.toContain("알 수 없");
    }
  });
});

describe("changeWorkspaceRoleErrorMessage", () => {
  it("turns last-owner 409 into a next-step sentence", () => {
    expect(
      changeWorkspaceRoleErrorMessage(ko, 
        new ApiError(409, "workspace must retain at least one owner")
      )
    ).toBe(
      "마지막 소유자의 역할은 내릴 수 없습니다. 다른 멤버를 소유자로 지정한 뒤 다시 시도하세요."
    );
  });

  it("surfaces 403 hierarchy refusals without inventing extra gates", () => {
    expect(
      changeWorkspaceRoleErrorMessage(ko, 
        new ApiError(403, "cannot manage an equal or higher role")
      )
    ).toBe("같거나 높은 역할의 멤버는 바꿀 수 없습니다.");
    expect(
      changeWorkspaceRoleErrorMessage(ko, 
        new ApiError(403, "admins cannot grant admin or owner")
      )
    ).toBe("관리자는 관리자나 소유자 역할을 부여할 수 없습니다.");
    expect(
      changeWorkspaceRoleErrorMessage(ko, new ApiError(403, "workspace admin required"))
    ).toBe("이 워크스페이스에서 역할을 바꿀 권한이 없습니다.");
  });

  it("keeps 400 as a retryable form refusal", () => {
    expect(
      changeWorkspaceRoleErrorMessage(ko, new ApiError(400, "role must be owner, admin, member, or guest"))
    ).toBe("역할을 바꿀 수 없습니다. 다른 역할을 고른 뒤 다시 시도하세요.");
  });

  it("never apologises and never says 알 수 없는", () => {
    for (const error of [
      new ApiError(500, "x"),
      new NetworkError("unreachable", 15_000),
      new Error("x"),
    ]) {
      const message = changeWorkspaceRoleErrorMessage(ko, error);
      expect(message).not.toContain("죄송");
      expect(message).not.toContain("알 수 없");
    }
  });
});
