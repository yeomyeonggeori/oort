import { describe, expect, it } from "vitest";
import type { AgentRun, Approval, Message } from "../../lib/api";
import { EXPRESSION_SET_ACTION_ID } from "../expressions/set";
import { EXPRESSION_SET_PLAN_ACTION_ID } from "../expressions/setWire";
import {
  INBOX_OPEN_ONLY_ACTION_IDS,
  agentsFeedPartial,
  approvalActionLabel,
  approvalItem,
  approvalOpensOnCard,
  deadlineLabel,
  mentionItem,
  mentionMemberIds,
  mentionsMember,
  orderFeed,
  availableInboxFilters,
  parseFilter,
  relativeLabel,
  runItem,
  runTitle,
  type ActorNames,
} from "./model";

import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";
import { remainingTime } from "../timeline/requestBundle";

// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 예전과 같은 문장을 그대로 단정한다.
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

const NOW = 1_700_000_000_000;
const SELF = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000103";

function message(props: Record<string, unknown> | undefined): Message {
  return {
    id: "019F96A4-E717-7F82-9750-58B2D7D28225",
    channelId: "00000000-0000-7000-8000-000000000201",
    seq: 42,
    hlcTs: NOW,
    hlcCount: 0,
    authorMemberId: AGENT,
    type: "text",
    body: "이 건 김인턴한테 시켜볼까요?",
    props,
    createdAtMs: NOW - 3_600_000,
  };
}

const human: ActorNames = { name: "구민수", isAgent: false };
const agent: ActorNames = {
  name: "김인턴",
  handle: "kim-intern",
  isAgent: true,
  ownerName: "구민수",
};

function approval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "019F8338-025E-7873-93A3-C1FBA9149185",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    runId: "019F8338-0211-7A11-850C-D4E6229DDCA7",
    channelId: "00000000-0000-7000-8000-000000000201",
    requestedBy: AGENT,
    actionType: "work.spawn",
    status: "pending",
    ...overrides,
  };
}

function run(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: "019F94E3-0E04-79CD-9DEE-208F47EDD9A8",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    agentMemberId: AGENT,
    channelId: "00000000-0000-7000-8000-000000000202",
    status: "succeeded",
    stepCount: 7,
    maxSteps: 12,
    input: { type: "work", title: "릴레이 백프레셔 계측", brief: "..." },
    createdAtMs: NOW - 7_200_000,
    finishedAtMs: NOW - 3_600_000,
    updatedAtMs: NOW - 3_600_000,
    ...overrides,
  };
}

describe("mention decision", () => {
  it("reads the ids the server recorded at insert time", () => {
    expect(mentionMemberIds(message({ mention_member_ids: [SELF] }))).toEqual([
      SELF,
    ]);
  });

  it("ignores a missing, non-array or non-string props value", () => {
    expect(mentionMemberIds(message(undefined))).toEqual([]);
    expect(mentionMemberIds(message({}))).toEqual([]);
    expect(mentionMemberIds(message({ mention_member_ids: "nope" }))).toEqual([]);
    expect(mentionMemberIds(message({ mention_member_ids: [1, SELF] }))).toEqual(
      [SELF]
    );
  });

  it("compares ids case-insensitively, because the wire mixes cases", () => {
    const upper = message({ mention_member_ids: [SELF.toUpperCase()] });
    expect(mentionsMember(upper, SELF.toLowerCase())).toBe(true);
    expect(mentionsMember(upper, AGENT)).toBe(false);
  });
});

describe("clock labels", () => {
  it("states elapsed time in the coarsest unit that still says something", () => {
    expect(relativeLabel(ko, NOW, NOW)).toBe("방금");
    expect(relativeLabel(ko, NOW - 12 * 60_000, NOW)).toBe("12분 전");
    expect(relativeLabel(ko, NOW - 3 * 3_600_000, NOW)).toBe("3시간 전");
    expect(relativeLabel(ko, NOW - 2 * 86_400_000, NOW)).toBe("2일 전");
  });

  it("states a deadline as time remaining, and says so once it is gone", () => {
    expect(deadlineLabel(ko, NOW + 3 * 60_000, NOW)).toBe("10분 안에 만료돼요");
    expect(deadlineLabel(ko, NOW + 2 * 3_600_000, NOW)).toBe("2시간 남음");
    expect(deadlineLabel(ko, NOW - 60_000, NOW)).toBe("기한 지남");
  });

  it("인박스와 카드가 같은 남은 시간을 말한다: 4시간 35분은 두 자리 모두 4시간이다 (#8126)", () => {
    for (const left of [4 * 3_600_000 + 35 * 60_000, 59 * 60_000 + 40_000, 26 * 3_600_000, 20_000]) {
      expect(deadlineLabel(ko, NOW + left, NOW)).toBe(remainingTime(NOW + left, NOW, ko));
    }
    expect(deadlineLabel(ko, NOW + 4 * 3_600_000 + 35 * 60_000, NOW)).toBe("4시간 남음");
  });
});

describe("agents tab half-ledger judgement", () => {
  it("is partial exactly while the run history cannot be read", () => {
    // 두 클라이언트가 같은 답을 해야 해서 core에 산다(M-AP1 3R N-B): 웹은
    // `features/inbox/approvalsPanel.ts`에서 이것을 다시 내보내고, 모바일
    // 인박스는 직접 부른다. 두 벌이 되면 한쪽만 고쳐지는 날이 온다.
    expect(agentsFeedPartial(() => false)).toBe(true);
    expect(agentsFeedPartial(() => true)).toBe(false);
    // 묻는 표면은 작업 실행 기록 하나다 — 승인 원장의 유무는 이 판정에 없다.
    const asked: string[] = [];
    agentsFeedPartial((surface) => {
      asked.push(surface);
      return false;
    });
    expect(asked).toEqual(["agentRunHistory"]);
  });
});

describe("approval rows", () => {
  it("leaves the outcome null while nothing has been decided", () => {
    const item = approvalItem(ko, 
      approval({ expiresAtMs: NOW + 5 * 60_000 }),
      agent,
      "엔진",
      NOW
    );
    expect(item.outcome).toBeNull();
    expect(item.pending).toBe(true);
    expect(item.actor).toBe("김인턴");
    expect(item.actorIsAgent).toBe(true);
    // 3R M4: 와이어 액션 타입은 사용자 어휘로 번역된다(actionTypeLabel).
    expect(item.predicate).toBe("작업 실행 승인을 요청했어요");
    // The projection carries no created_at, so a pending row shows the deadline.
    expect(item.timeLabel).toBe("10분 안에 만료돼요");
    expect(item.managedBy).toBe("구민수");
  });

  it("shows the ledger decision and when it was made", () => {
    const item = approvalItem(ko, 
      approval({
        status: "rejected",
        decidedAtMs: NOW - 30 * 60_000,
        decisionReason: "빌드 디렉터리를 지우는 건 승인 안 함",
      }),
      agent,
      "엔진",
      NOW
    );
    expect(item.outcome).toBe("거부");
    expect(item.outcomeTone).toBe("muted");
    expect(item.timeLabel).toBe("30분 전");
    expect(item.detail).toContain("승인 안 함");
  });

  it("frames an unanswered request as expiry, never as an error", () => {
    const item = approvalItem(ko, approval({ status: "expired" }), agent, "엔진", NOW);
    expect(item.outcome).toBe("만료");
    expect(item.outcomeTone).toBe("warn");
  });

  it("carries the server's decisionMode as it is, and leaves it absent when the server did not send one (#4763)", () => {
    for (const decisionMode of ["inline", "open"] as const) {
      expect(approvalItem(ko, approval({ decisionMode }), agent, "엔진", NOW).decisionMode).toBe(decisionMode);
    }
    // 옛 서버: 없음은 inline이 아니다. 행은 예전 그대로이고 값이 지어지지 않는다.
    expect("decisionMode" in approvalItem(ko, approval(), agent, "엔진", NOW)).toBe(false);
  });

  it("reads all five server statuses and keeps the decide control to pending only (#4763)", () => {
    const rows = (["pending", "approved", "rejected", "expired", "cancelled"] as const).map((status) =>
      approvalItem(ko, approval({ status }), agent, "엔진", NOW)
    );
    expect(rows.map((row) => row.outcome)).toEqual([null, "끝", "거부", "만료", "취소"]);
    expect(rows.map((row) => row.approvalId !== undefined)).toEqual([true, false, false, false, false]);

    const enRows = (["pending", "approved", "rejected", "expired", "cancelled"] as const).map((status) =>
      approvalItem(en, approval({ status }), agent, "engine", NOW)
    );
    expect(enRows.map((row) => row.outcome)).toEqual([null, "Done", "Declined", "Expired", "Cancelled"]);
    for (const row of enRows) {
      if (row.outcome !== null) expect(row.outcome).not.toMatch(/[가-힣]/);
    }
  });

  it("does not claim an outcome, nor offer a decide control, for a status it does not know (#4763)", () => {
    // 서버가 새 상태를 더해 모르는 낱말이 오면 닫힌 다섯 중 하나로 우기지 않는다: 「생각 중」도 「승인 대기」도 아니다.
    const item = approvalItem(ko, 
      approval({ status: "escalated" as unknown as Approval["status"] }),
      agent,
      "엔진",
      NOW
    );
    expect(item.pending).toBe(false);
    expect(item.approvalId).toBeUndefined();
    expect(item.outcome).toBeNull();
    expect(item.outcomeTone).toBe("muted");
  });

  it("flags an irreversible action", () => {
    const item = approvalItem(ko, 
      approval({ isReversible: false }),
      agent,
      "엔진",
      NOW
    );
    expect(item.note).toBe("되돌릴 수 없음");
    expect(item.reversible).toBe(false);
  });

  it("does not call an ABSENT reversibility flag reversible, and says nothing about it either (#8126)", () => {
    // 없음은 "모른다"이지 "되돌릴 수 있다"가 아니다(goal M-AP1 2R B1). 그렇다고 「되돌릴 수 없음」이라고 말하지도 않는다: 서버가 이 값을 보내지
    // 않아서 모든 줄에 같은 말이 섰고, 아무것도 가려 주지 않았다(agent-request-loop.md §7).
    const item = approvalItem(ko, approval(), agent, "엔진", NOW);
    expect(item.reversible).toBeUndefined();
    expect(item.note).toBeUndefined();
  });

  it("승인한 도구는 실행 소식이 있을 때만 「실행 중」이다. 없으면 「승인함」까지다 (#8126)", () => {
    const tool = approval({ status: "approved", actionType: "tool_call" });
    const outcome = (context?: Parameters<typeof approvalItem>[5]) => approvalItem(ko, tool, agent, "엔진", NOW, context).outcome;
    expect(outcome()).toBe("승인함");
    expect(outcome({ run: { phase: "running" } })).toBe("실행 중");
    expect(outcome({ run: { phase: "succeeded" } })).toBe("끝");
    expect(outcome({ result: { status: "executed" } })).toBe("끝");
  });

  it("calls it reversible only when the server said so in so many words", () => {
    const item = approvalItem(ko, 
      approval({ isReversible: true }),
      agent,
      "엔진",
      NOW
    );
    expect(item.reversible).toBe(true);
    expect(item.note).toBeUndefined();
  });

  it("marks a pending row whose deadline has already passed", () => {
    // 이 행에 결정을 보내면 서버는 승인이 아니라 **만료**로 확정한다
    // (`routes/approvals.rs:584` settle_expired). 화면이 "승인하면 …"이라고
    // 말하면 그것은 일어나지 않을 일이다.
    expect(
      approvalItem(ko, approval({ expiresAtMs: NOW - 60_000 }), agent, "엔진", NOW)
        .deadlinePassed
    ).toBe(true);
    expect(
      approvalItem(ko, approval({ expiresAtMs: NOW + 60_000 }), agent, "엔진", NOW)
        .deadlinePassed
    ).toBeUndefined();
    // 이미 끝난 결정에는 기한 이야기가 없다.
    expect(
      approvalItem(ko, 
        approval({ status: "approved", expiresAtMs: NOW - 60_000 }),
        agent,
        "엔진",
        NOW
      ).deadlinePassed
    ).toBeUndefined();
  });

  it("never puts the ledger's own class name in front of a person", () => {
    // goal M-AP1 2R B2. 이 서버가 쓰는 action_type은 언제나 `tool_call`이고
    // (`tools.rs:82`), 무엇을 허가하는지는 payload의 툴 이름에만 있다.
    const known = approvalItem(ko, 
      approval({ actionType: "tool_call", toolName: "work.session.end" }),
      agent,
      "엔진",
      NOW
    );
    expect(known.predicate).toBe("작업 세션 종료 승인을 요청했어요");

    // 모르는 툴: 지어내지 않고 원문 이름을 쓴다.
    expect(
      approvalItem(ko, 
        approval({ actionType: "tool_call", toolName: "repo.branch.delete" }),
        agent,
        "엔진",
        NOW
      ).predicate
    ).toBe("repo.branch.delete 승인을 요청했어요");

    // 이름조차 없으면 갈래를 우리말로. 어느 경우에도 `tool_call`은 안 나온다.
    const nameless = approvalItem(ko, 
      approval({ actionType: "tool_call" }),
      agent,
      "엔진",
      NOW
    );
    expect(nameless.predicate).toBe("에이전트 도구 실행 승인을 요청했어요");
    for (const item of [known, nameless]) {
      expect(item.predicate).not.toContain("tool_call");
    }
  });

  it("keeps the legacy Swift action vocabulary working", () => {
    expect(approvalActionLabel(ko, "work.spawn")).toBe("작업 실행");
    expect(approvalActionLabel(ko, "message.send")).toBe("메시지 전송");
    // 툴 이름이 실려 있으면 그것이 더 구체적인 진실이다.
    expect(approvalActionLabel(ko, "work.spawn", "work.session.end")).toBe(
      "작업 세션 종료"
    );
    // 아무것도 모르면 원문 유지(정직 폴백).
    expect(approvalActionLabel(ko, "deploy")).toBe("deploy");
  });

  it("has no timeline seq: the projection exposes a message id, not a seq", () => {
    expect(
      approvalItem(ko, approval({ requestMessageId: "abc" }), agent, "엔진", NOW).seq
    ).toBeUndefined();
  });
});

describe("mention rows", () => {
  it("anchors on the seq of the message that named you", () => {
    const item = mentionItem(ko, 
      message({ mention_member_ids: [SELF] }),
      human,
      "general",
      NOW
    );
    expect(item.seq).toBe(42);
    expect(item.channelLabel).toBe("general");
    expect(item.actor).toBe("구민수");
    expect(item.actorIsAgent).toBe(false);
    expect(item.predicate).toBe("나를 불렀어요");
    expect(item.detail).toBe("이 건 김인턴한테 시켜볼까요?");
    expect(item.timeLabel).toBe("1시간 전");
  });
});

describe("work run rows", () => {
  it("reads the validated work title, and nothing else from input", () => {
    expect(runTitle(run())).toBe("릴레이 백프레셔 계측");
    expect(runTitle(run({ input: {} }))).toBeUndefined();
    expect(runTitle(run({ input: undefined }))).toBeUndefined();
  });

  it("says what the agent did and how it came out", () => {
    const item = runItem(ko, run(), agent, "agent-lab", NOW);
    expect(item.predicate).toBe('"릴레이 백프레셔 계측" 작업을 실행했어요');
    expect(item.outcome).toBe("완료");
    expect(item.outcomeTone).toBe("ok");
    expect(item.detail).toBe("7/12 단계");
    expect(item.pending).toBe(false);
  });

  it("calls silence stalled, not failed (ADR-0132)", () => {
    const item = runItem(ko, run({ status: "timed_out" }), agent, "agent-lab", NOW);
    expect(item.outcome).toBe("응답 없음");
    expect(item.outcomeTone).toBe("warn");
  });

  it("keeps a live run pending so it sorts to the top", () => {
    expect(runItem(ko, run({ status: "running" }), agent, "a", NOW).pending).toBe(
      true
    );
    expect(runItem(ko, run({ status: "running" }), agent, "a", NOW).outcome).toBeNull();
  });

  it("translates awaiting_approval and cancelled run outcomes without mixing Korean into English", () => {
    expect(runItem(ko, run({ status: "awaiting_approval" }), agent, "a", NOW).outcome).toBe("승인 필요");
    expect(runItem(ko, run({ status: "cancelled" }), agent, "a", NOW).outcome).toBe("취소");
    const enAwaiting = runItem(en, run({ status: "awaiting_approval" }), agent, "a", NOW);
    const enCancelled = runItem(en, run({ status: "cancelled" }), agent, "a", NOW);
    expect(enAwaiting.outcome).toBe("Approval needed");
    expect(enCancelled.outcome).toBe("Cancelled");
    expect(enAwaiting.outcome).not.toMatch(/[가-힣]/);
    expect(enCancelled.outcome).not.toMatch(/[가-힣]/);
  });
});

describe("ordering", () => {
  it("puts live rows first by soonest deadline, then settled rows newest first", () => {
    const soon = approvalItem(ko, 
      approval({ id: "a", expiresAtMs: NOW + 60_000 }),
      agent,
      "엔진",
      NOW
    );
    const later = approvalItem(ko, 
      approval({ id: "b", expiresAtMs: NOW + 600_000 }),
      agent,
      "엔진",
      NOW
    );
    const old = approvalItem(ko, 
      approval({ id: "c", status: "approved", decidedAtMs: NOW - 86_400_000 }),
      agent,
      "엔진",
      NOW
    );
    const recent = approvalItem(ko, 
      approval({ id: "d", status: "approved", decidedAtMs: NOW - 60_000 }),
      agent,
      "엔진",
      NOW
    );
    expect(orderFeed([old, later, recent, soon]).map((i) => i.key)).toEqual([
      "approval:a",
      "approval:b",
      "approval:d",
      "approval:c",
    ]);
  });

  it("sorts a pending row with no recorded deadline last among pending rows", () => {
    const noDeadline = approvalItem(ko, approval({ id: "a" }), agent, "엔진", NOW);
    const withDeadline = approvalItem(ko, 
      approval({ id: "b", expiresAtMs: NOW + 600_000 }),
      agent,
      "엔진",
      NOW
    );
    expect(orderFeed([noDeadline, withDeadline]).map((i) => i.key)).toEqual([
      "approval:b",
      "approval:a",
    ]);
  });

  it("is a total order, so equal timestamps cannot shuffle between renders", () => {
    const a = runItem(ko, run({ id: "a" }), agent, "x", NOW);
    const b = runItem(ko, run({ id: "b" }), agent, "x", NOW);
    expect(orderFeed([b, a]).map((i) => i.key)).toEqual(["run:a", "run:b"]);
    expect(orderFeed([a, b]).map((i) => i.key)).toEqual(["run:a", "run:b"]);
  });
});

describe("filter parsing", () => {
  it("defaults to the action-first tab and rejects anything unknown", () => {
    expect(parseFilter(null)).toBe("needs-action");
    expect(parseFilter("nope")).toBe("needs-action");
    expect(parseFilter("mentions")).toBe("mentions");
    expect(parseFilter("agents")).toBe("agents");
  });
});

// goal B12: 승인 원장이 없는 서버에서 인박스가 무엇을 보여야 하는가.
describe("이 서버가 답할 수 있는 탭만", () => {
  const nothing = () => false;
  const everything = () => true;

  it("승인도 실행 기록도 없으면 멘션만 남는다", () => {
    expect(availableInboxFilters(nothing)).toEqual(["mentions"]);
  });

  it("둘 다 있으면 세 탭 그대로다", () => {
    expect(availableInboxFilters(everything)).toEqual([
      "needs-action",
      "mentions",
      "agents",
    ]);
  });

  it("에이전트 탭은 두 원천 중 하나만 있어도 선다", () => {
    // 그 탭은 승인 원장 위에 작업 실행 기록을 얹은 것이라, 한쪽만 있어도
    // 보여줄 행이 존재한다.
    expect(availableInboxFilters((s) => s === "agentRunHistory")).toEqual([
      "mentions",
      "agents",
    ]);
    expect(availableInboxFilters((s) => s === "approvals")).toEqual([
      "needs-action",
      "mentions",
      "agents",
    ]);
  });

  it("기본 탭은 남은 탭의 첫 번째다: 죽은 탭에 착지하지 않는다", () => {
    // 이것이 goal B12가 고친 것이다: 예전 기본값은 상수 needs-action이었고,
    // 그 탭이 죽은 서버에서 인박스는 열자마자 영영 비어 있는 목록에 앉았다.
    const onlyMentions = availableInboxFilters(nothing);
    expect(parseFilter(null, onlyMentions)).toBe("mentions");
    expect(parseFilter("needs-action", onlyMentions)).toBe("mentions");
    expect(parseFilter("agents", onlyMentions)).toBe("mentions");
  });

  it("주소로 온 값이 살아 있는 탭이면 그대로 존중한다", () => {
    const all = availableInboxFilters(everything);
    expect(parseFilter("agents", all)).toBe("agents");
  });
});

describe("워크스페이스 행동 승인 행 (#3729 · #3738)", () => {
  it("행동 id 를 우리말로 말한다 — 원장의 갈래 이름(workspace_action)이 화면에 닿지 않는다", () => {
    for (const [id, label] of [
      ["invite.create", "초대 링크 만들기"],
      ["channel.create", "채널 만들기"],
      ["channel.member.add", "채널에 멤버 추가"],
      ["agent.rename", "에이전트 이름 바꾸기"],
      ["hosted.channels.grant", "승인 채널 늘리기"],
      ["workspace.settings.update", "워크스페이스 설정 바꾸기"],
      // ADR-0201 v2 H6-1·H7 (#3893)
      ["workspace.unfurl.update", "링크 미리보기 설정 바꾸기"],
      ["workspace.memory.update", "팀 기억 설정 바꾸기"],
      ["workspace.work_tier.update", "호스트 연결이 끊겼을 때의 워크스페이스 기본값 바꾸기"],
      ["plugin.install", "앱 설치"],
      // ADR-0201 증보 v3 B3-T (#4964)
      ["team_ai.roles.set", "역할 켜고 끄기"],
    ] as const) {
      const item = approvalItem(ko, 
        approval({ actionType: "workspace_action", workspaceActionId: id }),
        agent,
        "엔진",
        NOW
      );
      expect(item.predicate).toBe(`${label} 승인을 요청했어요`);
      expect(item.predicate).not.toContain("workspace_action");
    }
  });

  it("팀 기억 행동은 방향을 말하지 않는다 — 같은 id 가 멈춤과 재개를 둘 다 싣는다(ADR-0201 v2 H6-1)", () => {
    const item = approvalItem(ko, 
      approval({ actionType: "workspace_action", workspaceActionId: "workspace.memory.update" }),
      agent,
      "엔진",
      NOW
    );
    for (const direction of ["끄기", "멈추기", "멈춤", "켜기", "재개"]) {
      expect(item.predicate).not.toContain(direction);
    }
  });

  it("모르는 행동 id 는 지어내지 않고 갈래의 우리말로 떨어진다", () => {
    const item = approvalItem(ko, 
      approval({ actionType: "workspace_action", workspaceActionId: "constructor" }),
      agent,
      "엔진",
      NOW
    );
    expect(item.predicate).toBe("워크스페이스 변경 승인을 요청했어요");
    const none = approvalItem(ko, 
      approval({ actionType: "workspace_action" }),
      agent,
      "엔진",
      NOW
    );
    expect(none.predicate).toBe("워크스페이스 변경 승인을 요청했어요");
  });

  it("카드 메시지 id 를 행에 싣는다 — 인박스 행이 그 카드로 간다", () => {
    const item = approvalItem(ko, 
      approval({ requestMessageId: "0199aa11-2222-7000-8000-0000000000d1" }),
      agent,
      "엔진",
      NOW
    );
    expect(item.messageId).toBe("0199aa11-2222-7000-8000-0000000000d1");
    expect(approvalItem(ko, approval(), agent, "엔진", NOW).messageId).toBeUndefined();
  });
});

// ---- 받은함은 어떤 승인을 카드로 보내는가 (#5462) --------------------------------

/** 서버 승인 목록의 한 행: 행동 승인(`workspace_action`)과 서버가 찍은 결정 자리. 전부 진짜 `approvalItem`을 태운다. */
function actionRow(workspaceActionId: string | undefined, decisionMode?: "inline" | "open") {
  return approvalItem(ko, 
    approval({
      actionType: "workspace_action",
      ...(workspaceActionId === undefined ? {} : { workspaceActionId }),
      ...(decisionMode === undefined ? {} : { decisionMode }),
    }),
    agent,
    "엔진",
    NOW
  );
}

describe("approvalOpensOnCard (#5462)", () => {
  it("행에 행동 id 를 싣는다 — 서버 행이 이름 지어 준 것만, 지어내지 않는다", () => {
    expect(actionRow("expression.set.plan").workspaceActionId).toBe("expression.set.plan");
    // 행동 id 가 없는 승인(도구·스폰)에는 키 자체가 없다.
    expect("workspaceActionId" in approvalItem(ko, approval(), agent, "엔진", NOW)).toBe(false);
  });

  it("닫힌 목록은 세트 행동 둘이고, 코어가 아는 두 상수와 글자까지 같다", () => {
    // 목록이 문자열 리터럴이라 상수가 바뀌면 조용히 갈라진다: 이 단정이 그 갈라짐을 이름으로 잡는다.
    expect([...INBOX_OPEN_ONLY_ACTION_IDS].sort()).toEqual(
      [EXPRESSION_SET_ACTION_ID, EXPRESSION_SET_PLAN_ACTION_ID].sort()
    );
  });

  it.each([
    ["계획 카드", EXPRESSION_SET_PLAN_ACTION_ID],
    ["세트 카드", EXPRESSION_SET_ACTION_ID],
  ])("%s는 서버가 값을 안 싣든 inline 을 찍든 open 을 찍든 카드로 보낸다", (_name, id) => {
    expect(approvalOpensOnCard(actionRow(id))).toBe(true);
    // 서버 값은 목록의 행을 닫을 수 없다(둘 중 하나라도 open 이면 연다).
    expect(approvalOpensOnCard(actionRow(id, "inline"))).toBe(true);
    expect(approvalOpensOnCard(actionRow(id, "open"))).toBe(true);
  });

  it("목록 밖 행동은 서버가 open 을 찍어도 카드로 보내지 않는다 — 기존 승인의 받은함 모습은 그대로다 (planner 11-07)", () => {
    for (const id of ["channel.create", "expression.create", "member.avatar.set", "member.display_name.set", "message.pin", undefined]) {
      for (const mode of [undefined, "inline", "open"] as const) {
        expect(approvalOpensOnCard(actionRow(id, mode)), `${id ?? "행동 id 없음"} (서버 ${mode ?? "값 없음"})`).toBe(false);
      }
    }
    // 도구·스폰 승인(행동 id 없음, 서버가 호스트 고르기를 open 으로 찍는 `work.spawn`)도 같다.
    for (const mode of [undefined, "inline", "open"] as const) {
      const spawn = approvalItem(ko, approval({ ...(mode === undefined ? {} : { decisionMode: mode }) }), agent, "엔진", NOW);
      expect(approvalOpensOnCard(spawn), `work.spawn (서버 ${mode ?? "값 없음"})`).toBe(false);
    }
  });

  it("목록은 정확히 일치만 센다 — 비슷한 이름·대소문자·객체 프로토타입 이름은 열지 않는다", () => {
    for (const id of [
      "expression.set",
      "expression.set.plan.extra",
      "Expression.Set.Plan",
      " expression.set.plan",
      "expression.set.plan ",
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
    ]) {
      expect(approvalOpensOnCard(actionRow(id)), id).toBe(false);
    }
  });
});
