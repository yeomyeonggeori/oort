import { describe, expect, it } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { ApiError, type Channel } from "../../lib/api";
import { createMessageCopy } from "../../testkit/i18n";
import { HOSTED_AGENT_SCOPES, type HostedAgentConnection } from "./model";
import {
  approvableChannelIds,
  approvalChannelInputs,
  approvalChannelsRefusedKey,
  buildConfirmApproval,
  channelApprovalChoices,
  DEFAULT_HOSTED_SCOPES,
  HOSTED_SCOPE_CHOICES,
  isApprovableChannel,
  missingAnswerScopeKeys,
  normalizeScopes,
  REQUIRED_HOSTED_SCOPE,
  scopeActionList,
  scopeGate,
  scopeSummaryKeys,
  startChannelState,
  type ApprovalChannelInput,
} from "./approval";

// =============================================================================
// #1360 HAP-UX1 — 사람이 내리는 보안 결정.
//
// RED PROOF 넷:
//
//   ① 자격 없는 채널은 전송 본문에 실리지 않는다. `approvableChannelIds` 의
//      `isApprovableChannel` 필터를 지우면 붉어진다.
//   ② 자격 없는 채널이 목록에서 사라지지 않는다. `channelApprovalChoices` 가
//      걸러 내기 시작하면 붉어진다.
//   ③ 접힌 권한 줄이 켠 권한을 빠뜨리지 않는다. 줄 하나를 빼면 붉어진다.
//   ④ 접속 권한은 꺼지지 않는다. `normalizeScopes` 의 필수 주입을 지우면 붉어진다.
// =============================================================================

// 권한 문장의 잠금은 두 화면(연결 창 · 주소 연결 승인)이 실제로 그리는 사전 글을 읽는다(#8037).
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

const CONNECTION = "00000000-0000-7000-8000-0000000000c1";
const AGENT = "00000000-0000-7000-8000-0000000000a1";
const GENERAL = "00000000-0000-7000-8000-000000000201";
const ENGINE = "00000000-0000-7000-8000-000000000202";
const ARCHIVED = "00000000-0000-7000-8000-000000000203";
const DM = "00000000-0000-7000-8000-0000000002d1";

function channels(): ApprovalChannelInput[] {
  return [
    { id: GENERAL, label: "#general", kind: "public" },
    { id: ENGINE, label: "#엔진", kind: "private" },
    { id: ARCHIVED, label: "#지난-스프린트", kind: "public", archivedAtMs: 1 },
    { id: DM, label: "민수", kind: "dm" },
  ];
}

function connection(
  overrides: Partial<HostedAgentConnection> = {}
): HostedAgentConnection {
  return {
    id: CONNECTION,
    agentMemberId: AGENT,
    status: "detected",
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: [],
    approvedScopes: [],
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

describe("RED PROOF ② 자격 없는 줄은 사유와 함께 선다", () => {
  it("DM 과 보관 채널이 목록에서 사라지지 않는다", () => {
    const rows = channelApprovalChoices(channels());
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.id)).toEqual([GENERAL, ENGINE, ARCHIVED, DM]);
  });

  it("고를 수 없는 줄은 잠기고 그 자리에서 이유를 말한다", () => {
    const rows = channelApprovalChoices(channels());
    const dm = rows.find((row) => row.id === DM);
    const archived = rows.find((row) => row.id === ARCHIVED);
    expect(dm?.disabled).toBe(true);
    expect(dm?.detailKey).toBe("hostedAgents.wizard.channelDm");
    expect(archived?.disabled).toBe(true);
    expect(archived?.detailKey).toBe("hostedAgents.wizard.channelArchived");
  });

  it("고를 수 있는 줄도 무엇이 일어나는지 상시로 말한다", () => {
    const rows = channelApprovalChoices(channels());
    expect(rows[0]?.detailKey).toBe("hostedAgents.wizard.channelPublic");
    expect(rows[1]?.detailKey).toBe("hostedAgents.wizard.channelPrivate");
  });

  it("자격 판정은 서버의 valid_channels 와 같은 규칙이다", () => {
    expect(isApprovableChannel({ id: GENERAL, label: "x", kind: "public" })).toBe(true);
    expect(isApprovableChannel({ id: DM, label: "x", kind: "dm" })).toBe(false);
    expect(
      isApprovableChannel({ id: ARCHIVED, label: "x", kind: "public", archivedAtMs: 1 })
    ).toBe(false);
  });
});

describe("RED PROOF ① 고를 수 없는 것은 보내지 않는다", () => {
  it("DM 과 보관 채널을 골라도 본문에 실리지 않는다", () => {
    expect(approvableChannelIds(channels(), [GENERAL, DM, ARCHIVED])).toEqual([
      GENERAL,
    ]);
  });

  it("목록에 아예 없는 id 는 실리지 않는다", () => {
    expect(
      approvableChannelIds(channels(), ["00000000-0000-7000-8000-0000000009ff"])
    ).toEqual([]);
  });

  it("대소문자가 다른 같은 uuid 는 같은 채널이고 두 번 실리지 않는다", () => {
    expect(
      approvableChannelIds(channels(), [GENERAL.toUpperCase(), GENERAL])
    ).toEqual([GENERAL]);
  });

  it("전송 본문의 agentMemberId 는 커넥션이 들고 있는 값이다", () => {
    const body = buildConfirmApproval(
      connection(),
      channels(),
      [GENERAL, DM],
      ["messages:write", "admin:everything"]
    );
    expect(body).toEqual({
      agentMemberId: AGENT,
      audience: "/v1/mcp/agent-port",
      approvedChannelIds: [GENERAL],
      approvedScopes: ["agent:port:connect", "messages:write"],
      authMode: "static_bearer",
    });
  });
});

describe("RED PROOF ④ 접속 권한은 꺼지지 않는다", () => {
  it("고르지 않아도 들어간다", () => {
    expect(normalizeScopes(["messages:read"])).toEqual([
      REQUIRED_HOSTED_SCOPE,
      "messages:read",
    ]);
  });

  it("아무것도 안 골라도 접속 하나는 남는다", () => {
    expect(normalizeScopes([])).toEqual([REQUIRED_HOSTED_SCOPE]);
    expect(scopeGate(normalizeScopes([])).allowed).toBe(true);
  });

  it("이 빌드가 모르는 권한은 버린다", () => {
    expect(normalizeScopes(["admin:everything"])).toEqual([REQUIRED_HOSTED_SCOPE]);
  });

  it("목록 순서를 지키고 중복을 없앤다", () => {
    expect(
      normalizeScopes(["messages:write", "agent:inbox:read", "messages:write"])
    ).toEqual(["agent:port:connect", "agent:inbox:read", "messages:write"]);
  });

  it("접속 줄은 잠겨 있고 왜 잠겼는지 적혀 있다", () => {
    const connect = HOSTED_SCOPE_CHOICES[0];
    expect(connect?.id).toBe(REQUIRED_HOSTED_SCOPE);
    expect(connect?.required).toBe(true);
    expect(ko(connect!.detailKey)).toContain("항상 포함돼요");
    expect(en(connect!.detailKey)).toContain("Always included");
  });

  it("기본값은 부르면 읽고 답하는 최소 조합이다", () => {
    // 부른 글의 본문은 일감에만 실리고 답은 일감 보고로 나간다(#8068). 이 목록으로 정말 답까지 가는지는
    // 서버 시험(`grok_like_agent_flow_pg`)이 이 파일을 읽어 잰다. 지난 대화 읽기는 끄고 시작한다.
    expect([...DEFAULT_HOSTED_SCOPES]).toEqual([
      "agent:port:connect",
      "agent:inbox:read",
      "messages:write",
      "agent:jobs:read",
      "agent:runs:callback",
    ]);
    expect(missingAnswerScopeKeys(DEFAULT_HOSTED_SCOPES)).toEqual([]);
  });

  it("부르면 읽고 답하는 데 모자란 권한만 이름으로 말한다 (#8068)", () => {
    // 전에 기본값으로 연결된 에이전트가 가진 셋.
    expect(
      missingAnswerScopeKeys(["agent:port:connect", "agent:inbox:read", "messages:write"])
    ).toEqual(["hostedAgents.scope.jobsRead", "hostedAgents.scope.runsCallback"]);
    // 받은함 없이 일감만 받는 연결도 답까지 간다. 되는 연결에 새로 연결하라고 하지 않는다.
    expect(
      missingAnswerScopeKeys(["agent:port:connect", "agent:jobs:read", "agent:runs:callback"])
    ).toEqual([]);
  });

  it("알림 권한은 글 내용을 준다고 말하지 않는다 (#8068)", () => {
    // 받은함은 글의 번호만 준다. 본문을 읽는다고 적으면 이 줄만 켠 사람이 반대로 안다.
    expect(ko("hostedAgents.scope.inboxReadDetail")).toContain("내용은 보지 못해요");
    expect(en("hostedAgents.scope.inboxReadDetail")).toContain("can’t see what they say");
  });

  it("모든 권한 줄이 자기 결과 문장을 갖는다", () => {
    for (const choice of HOSTED_SCOPE_CHOICES) {
      expect(ko(choice.detailKey).length).toBeGreaterThan(10);
      expect(ko(choice.labelKey).length).toBeGreaterThan(0);
    }
  });

  // ---- ADR-0186 D2 ---------------------------------------------------------

  it("동의 화면은 서버의 일곱 스코프를 같은 순서로 그린다", () => {
    // **이 시험이 재는 것과 못 재는 것.**
    //
    // 재는 것: 목록(`HOSTED_AGENT_SCOPES`)과 선택지(`HOSTED_SCOPE_CHOICES`)가
    // 같은 값·같은 순서라는 것. 권한 목록에 있는데 선택지가 없으면 사람은 승인할
    // 방법이 없고, 선택지에 있는데 목록에 없으면 `normalizeScopes` 가 조용히
    // 버린다 — 둘 다 화면에서만 드러나는 결함이다.
    //
    // **못 재는 것**: 이 배열이 서버·openapi 와 같다는 것. 이 패키지는
    // `node:fs`·`import.meta` 가 금지(`purity.mjs`)라 vitest 가 openapi.yaml 을
    // 읽을 수 없어서, 아래는 리터럴 단정이다 — 개수 변화와 마지막 항목 개명은
    // 잡지만 중간 항목의 개명·재정렬은 통과한다. 서버 쪽 정본 대조는
    // `routes::actions::the_hosted_scope_vocabulary_is_one_list_everywhere`.
    expect([...HOSTED_AGENT_SCOPES]).toEqual(
      HOSTED_SCOPE_CHOICES.map((choice) => choice.id)
    );
    expect([...HOSTED_AGENT_SCOPES]).toEqual([
      "agent:port:connect",
      "agent:inbox:read",
      "messages:read",
      "messages:write",
      "agent:jobs:read",
      "agent:runs:callback",
      "workspace:propose",
      "workspace:initiate",
    ]);
  });

  it("먼저 제안 권한도 기본으로 요청하지 않고, 문장이 「부르지 않아도」와 「사람 승인」을 말한다", () => {
    // ADR-0186 증보 v5 U-b: 아무도 부르지 않았는데 카드를 올리는 권한이라 기본값에 섞이면
    // 사람이 승인한 줄도 모른 채 열린다. 그리고 한 문장에 두 가지가 다 있어야 한다:
    // 「먼저」(제안과 다른 점)와 「실행은 사람 승인」(그래도 사람이 정한다는 점).
    expect(DEFAULT_HOSTED_SCOPES).not.toContain("workspace:initiate");
    const initiative = HOSTED_SCOPE_CHOICES.find(
      (choice) => choice.id === "workspace:initiate"
    );
    expect(initiative?.required).toBe(false);
    const sentence = ko(initiative!.detailKey);
    expect(sentence).toContain("부르지 않아도");
    expect(sentence).toContain("소유자와의 대화");
    expect(sentence).toContain("사람 승인 뒤에만");
    expect(en(initiative!.detailKey)).toMatch(/without being called.*until a person approves/s);
    expect(normalizeScopes(["workspace:initiate"])).toEqual([
      "agent:port:connect",
      "workspace:initiate",
    ]);
    expect(
      scopeActionList(["agent:port:connect", "workspace:initiate"])
    ).toEqual(["부르지 않아도 먼저 제안(실행은 사람 승인)"]);
  });

  it("제안 권한은 기본으로 요청하지 않고, 껐다 켤 수 있다", () => {
    // ADR-0186 D2: 「기본 페어링은 요청하지 않는다」. 워크스페이스를 건드리는
    // 유일한 줄이 기본값에 섞여 있으면 사람은 그것을 승인한 줄도 모른다.
    expect(DEFAULT_HOSTED_SCOPES).not.toContain("workspace:propose");
    const proposal = HOSTED_SCOPE_CHOICES.find(
      (choice) => choice.id === "workspace:propose"
    );
    expect(proposal?.required).toBe(false);
    expect(normalizeScopes(["workspace:propose"])).toEqual([
      "agent:port:connect",
      "workspace:propose",
    ]);
  });

  it("제안 권한의 문장은 실행 주체를 말한다", () => {
    // 이 줄만 읽고 넘기는 사람이 「초대·웹훅이 에이전트 손에 들어간다」로 읽으면
    // 정확히 반대다. 두 문장 모두 필요하다: 무엇을 할 수 있는가(제안), 그리고
    // 실제로 실행하는 것이 누구인가(승인한 사람).
    const proposal = HOSTED_SCOPE_CHOICES.find(
      (choice) => choice.id === "workspace:propose"
    );
    expect(ko(proposal!.detailKey)).toContain("제안만 해요(실행은 사람 승인)");
    expect(ko(proposal!.detailKey)).toContain("승인한 사람의 권한으로 실행");
    expect(en(proposal!.detailKey)).toMatch(/Only proposes.*with the approver’s permissions/s);
    // 접힌 줄에 서는 짧은 이름에서도 「제안」이 떨어지지 않는다.
    expect(ko(proposal!.labelKey)).toContain("제안");
    expect(en(proposal!.labelKey)).toMatch(/propose/i);
    // 결과 문장에서도 「제안」이 떨어지지 않는다 — 여러 줄이 이어 붙어 한 문장이
    // 되므로 여기서 줄이면 요약이 권한을 과장한다.
    expect(scopeActionList(["agent:port:connect", "workspace:propose"])).toEqual([
      "워크스페이스 변경 제안(실행은 사람 승인)",
    ]);
  });
});

describe("RED PROOF ③ 접힌 권한 줄은 켠 것을 빠뜨리지 않는다 (#8037)", () => {
  it("켠 권한의 이름만 목록 순서로 서고 접속은 빠진다", () => {
    expect(scopeSummaryKeys(DEFAULT_HOSTED_SCOPES)).toEqual([
      "hostedAgents.scope.inboxRead",
      "hostedAgents.scope.messagesWrite",
      "hostedAgents.scope.jobsRead",
      "hostedAgents.scope.runsCallback",
    ]);
    expect(scopeSummaryKeys(["agent:port:connect"])).toEqual([]);
    // 접속을 뺀 모든 권한은 켜면 접힌 줄에 나온다.
    expect(scopeSummaryKeys(HOSTED_AGENT_SCOPES)).toHaveLength(HOSTED_AGENT_SCOPES.length - 1);
  });

  it("동의 화면의 요약에서도 접속은 행동 목록에 들어가지 않는다", () => {
    expect(scopeActionList(["agent:port:connect"])).toEqual([]);
    expect(scopeActionList(["agent:port:connect", "agent:jobs:read"])).toEqual([
      "자기에게 온 글 읽기",
    ]);
  });
});

describe("연결을 시작한 채널 (#8037)", () => {
  it("고를 수 있으면 그대로, 고를 수 없으면 까닭과 함께 답한다", () => {
    expect(startChannelState(channels(), GENERAL.toUpperCase())).toMatchObject({
      kind: "approvable",
      channel: { id: GENERAL },
    });
    expect(startChannelState(channels(), ARCHIVED)).toMatchObject({
      kind: "blocked",
      reasonKey: "hostedAgents.wizard.channelArchived",
    });
    const hidden: ApprovalChannelInput = { id: ENGINE, label: "#엔진", kind: "private", browseListed: false };
    expect(startChannelState([hidden], ENGINE)).toMatchObject({
      kind: "blocked",
      reasonKey: "timeline.approval.channelNeedsMember",
    });
  });

  it("목록에 없는 채널의 까닭은 지어내지 않는다", () => {
    expect(startChannelState(channels(), CONNECTION)).toEqual({ kind: "unknown" });
  });
});

// =============================================================================
// #5919 — 승인 후보는 서버 판정(ADR-0224 D13)과 같은 뜻이다: 둘러보기에 보이는 공개 채널이거나
// 그 에이전트가 이미 든 채널. 하나라도 어긋나면 서버가 요청 전체를 400 으로 돌려준다.
// =============================================================================
describe("D13 서버 판정과 같은 후보", () => {
  const wire = (id: string, kind: Channel["kind"], browseListed?: boolean): Channel => ({
    id,
    workspaceId: "ws",
    kind,
    name: id,
    muted: false,
    ...(browseListed === undefined ? {} : { browseListed }),
  });
  const label = (channel: Channel) => channel.name ?? "";
  const rows = [
    wire("listed", "public", true),
    wire("hidden-public", "public", false),
    wire("private-in", "private", false),
    wire("private-out", "private", false),
    wire("hidden-public-in", "public", false),
  ];
  const ids = (agent: string[] | null) =>
    channelApprovalChoices(approvalChannelInputs(rows, label, agent)).map((row) => [
      row.id,
      row.disabled,
    ]);

  it("꺼진 공개 · 에이전트 없는 비공개는 잠기고 든 채널은 열린다", () => {
    expect(ids(["private-in", "hidden-public-in"])).toEqual([
      ["listed", false],
      ["private-in", false],
      ["hidden-public-in", false],
      ["hidden-public", true],
      ["private-out", true],
    ]);
  });

  it("에이전트의 멤버십을 모르면(명부 전) 켜진 공개 채널만 열린다", () => {
    expect(ids(null).filter(([, locked]) => !locked)).toEqual([["listed", false]]);
  });

  it("잠긴 줄은 까닭 키를 단다", () => {
    const locked = channelApprovalChoices(approvalChannelInputs(rows, label, null)).filter(
      (row) => row.disabled
    );
    expect(locked).toHaveLength(4);
    for (const row of locked) {
      expect(row.detailKey).toBe("timeline.approval.channelNeedsMember");
    }
  });

  it("에이전트가 이미 든 채널은 멤버가 된다고 말하지 않고 이미 들어가 있다고 말한다", () => {
    const choices = channelApprovalChoices(approvalChannelInputs(rows, label, ["private-in"]));
    const byId = (id: string) => choices.find((row) => row.id === id);
    expect(byId("private-in")?.detailKey).toBe("timeline.approval.channelAgentIn");
    expect(byId("listed")?.detailKey).toBe("hostedAgents.wizard.channelPublic");
  });

  it("명부 읽기가 실패하면 잠긴 줄은 「확인하지 못함」을 말하고, 잠금과 보내지 않음은 그대로다 (#5966)", () => {
    const inputs = approvalChannelInputs(rows, label, null, true);
    const choices = channelApprovalChoices(inputs);
    // 잠금은 명부 전과 같다(fail-closed): 켜진 공개 채널만 열린다.
    expect(choices.filter((row) => !row.disabled).map((row) => row.id)).toEqual(["listed"]);
    const locked = choices.filter((row) => row.disabled);
    expect(locked).toHaveLength(4);
    for (const row of locked) {
      expect(row.detailKey).toBe("timeline.approval.channelRosterUnread");
    }
    // 음성 대조: 잠긴 줄을 골라도 본문에 실리지 않는다.
    expect(approvableChannelIds(inputs, ["listed", "hidden-public", "private-in", "private-out", "hidden-public-in"])).toEqual(["listed"]);
    // 양성 대조: 명부를 읽었으면(실패 표지 없음) 든 채널은 열리고 까닭은 그대로다.
    const read = channelApprovalChoices(approvalChannelInputs(rows, label, ["private-in"], false));
    expect(read.find((row) => row.id === "private-in")).toMatchObject({ disabled: false, detailKey: "timeline.approval.channelAgentIn" });
    expect(read.find((row) => row.id === "private-out")?.detailKey).toBe("timeline.approval.channelNeedsMember");
  });

  it("잠긴 채널은 골라도 본문에 실리지 않는다", () => {
    const inputs = approvalChannelInputs(rows, label, ["private-in"]);
    expect(
      approvableChannelIds(inputs, ["listed", "hidden-public", "private-in", "private-out"])
    ).toEqual(["listed", "private-in"]);
  });

  it("옛 서버(어느 줄도 표시를 싣지 않음)는 지금 규칙 그대로 모두 열린다", () => {
    const legacy = [wire("a", "public"), wire("b", "private")];
    expect(
      channelApprovalChoices(approvalChannelInputs(legacy, label, null)).map((row) => row.disabled)
    ).toEqual([false, false]);
  });

  it("새 서버인데 표시가 빠진 줄은 꺼짐으로 읽어 잠근다", () => {
    const mixed = [wire("a", "public", true), wire("b", "public")];
    expect(
      channelApprovalChoices(approvalChannelInputs(mixed, label, null)).map((row) => [row.id, row.disabled])
    ).toEqual([["a", false], ["b", true]]);
  });

  it("보관 · DM 은 표시와 상관없이 닫힌다", () => {
    expect(isApprovableChannel({ id: "x", label: "x", kind: "public", browseListed: true, archivedAtMs: 1 })).toBe(false);
    expect(isApprovableChannel({ id: "x", label: "x", kind: "dm", browseListed: true, agentIsMember: true })).toBe(false);
  });

  it("서버의 400 은 사전 문장으로, 다른 상태는 그대로 둔다", () => {
    expect(approvalChannelsRefusedKey(new ApiError(400, "approved channels are not eligible"))).toBe(
      "timeline.approval.channelsRefused"
    );
    expect(approvalChannelsRefusedKey(new ApiError(409, "x"))).toBeNull();
    expect(approvalChannelsRefusedKey(new Error("x"))).toBeNull();
  });
});
