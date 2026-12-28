import { describe, expect, it } from "vitest";
import { approvalsFromWire, type AgentRunProgress, type Approval } from "../../lib/api";
import { channelAsks, decidesInLine, leadAsk } from "./channelAsks";

const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const AGENT = "00000000-0000-7000-8000-000000000301";
const NOW = 1_800_000_000_000;
const QUESTION = "스테이징에 배포해서 확인할까요?";

function approval(id: string, over: Partial<Approval> = {}): Approval {
  return {
    id,
    workspaceId: "ws",
    runId: `run-${id}`,
    channelId: CH,
    requestedBy: AGENT,
    actionType: "tool_call",
    status: "pending",
    createdAtMs: NOW - 60_000,
    ...over,
  };
}
function run(id: string, bundle: Partial<NonNullable<AgentRunProgress["bundle"]>> = {}): AgentRunProgress {
  return {
    id: `run-${id}`,
    channelId: CH,
    agentMemberId: AGENT,
    status: "awaiting_approval",
    phase: "awaiting_approval",
    leaseState: "live",
    stepCount: 1,
    ahead: [],
    createdAtMs: NOW,
    updatedAtMs: NOW,
    bundle: { approvalId: id, status: "pending", decisionMode: "inline", canDecide: true, actionType: "tool_call", intent: QUESTION, ...bundle },
  };
}
const asks = (approvals: Approval[], runs: AgentRunProgress[], over: Partial<Parameters<typeof channelAsks>[0]> = {}) =>
  channelAsks({ channelId: CH.toUpperCase(), approvals, runs, viewer: { id: ME, kind: "human" }, nowMs: NOW, ...over });

describe("한 대화의 물음 (#8066)", () => {
  it("서버가 inline · 할 수 있음 · 묻는 문장을 모두 준 물음만 그 자리에서 결정한다", () => {
    expect(asks([approval("a")], [run("a")])[0]).toMatchObject({ mine: true, inline: true, question: QUESTION });
    expect(asks([approval("a")], [run("a", { decisionMode: "open" })])[0]).toMatchObject({ mine: true, inline: false });
    expect(asks([approval("a")], [run("a", { intent: "배포 준비가 끝났어요" })])[0]?.inline).toBe(false);
    // 카드에서만 결정하는 행동은 서버가 inline이라고 해도 단추를 얻지 못한다(#5462).
    expect(asks([approval("a", { workspaceActionId: "expression.set.create" })], [run("a")])[0]?.inline).toBe(false);
  });

  it("서버가 「못 한다」고 한 물음은 내 것이 아니고, 모르는 물음은 카드로 보낸다", () => {
    expect(asks([approval("a")], [run("a", { canDecide: false })])[0]).toMatchObject({ mine: false, inline: false });
    // 진행을 모르거나 bundle이 다른 승인의 것이면 자격을 지어내지 않는다.
    expect(asks([approval("a")], [])[0]).toMatchObject({ mine: true, inline: false, question: null, unread: true });
    expect(asks([approval("a")], [run("a")])[0]?.unread).toBe(false);
    expect(asks([approval("a")], [run("a", { approvalId: "other", canDecide: false })])[0]).toMatchObject({ mine: true, inline: false });
  });

  it("사람이 아닌 세션에는 답할 물음이 없다", () => {
    expect(asks([approval("a")], [run("a")], { viewer: { id: ME, kind: "agent" } })[0]).toMatchObject({ mine: false, inline: false });
  });

  it("카드에 못 박힌 사람만 결정하는 행동은 그 사람을 말한다. 다른 행동의 대상은 결정자가 아니다", () => {
    const pinned = { workspaceActionId: "member.avatar.set", pinnedTargetId: PEER };
    expect(asks([approval("a", pinned)], [])[0]).toMatchObject({ mine: false, deciderMemberId: PEER });
    expect(asks([approval("a", { ...pinned, pinnedTargetId: ME })], [])[0]?.mine).toBe(true);
    expect(asks([approval("a", { workspaceActionId: "channel.member.add", pinnedTargetId: PEER })], [])[0]?.deciderMemberId).toBeUndefined();
  });

  it("에이전트를 부르는 요청은 표시가 붙고, 답할 사람에게만 내 것이다(#8126)", () => {
    const call = { workspaceActionId: "dm.agent.admit", pinnedTargetId: ME };
    expect(asks([approval("a", call)], [])[0]).toMatchObject({ agentCall: true, mine: true });
    expect(asks([approval("a", { ...call, pinnedTargetId: PEER })], [])[0]).toMatchObject({ agentCall: true, mine: false });
    expect(asks([approval("a")], [])[0]).not.toHaveProperty("agentCall");
  });

  it("끝난 것은 빠진다: 기한이 지남 · 이 화면에서 결정함 · 진행이 끝났다고 함 · 다른 대화", () => {
    expect(asks([approval("a", { expiresAtMs: NOW })], [run("a")])).toEqual([]);
    expect(asks([approval("a")], [run("a")], { settled: (id) => id === "a" })).toEqual([]);
    expect(asks([approval("a")], [run("a", { status: "approved", canDecide: false })])).toEqual([]);
    expect(asks([approval("a", { channelId: PEER })], [run("a")])).toEqual([]);
  });

  it("오래된 물음이 먼저이고 내가 답할 것만 센다. 서 있던 물음은 자리를 지킨다", () => {
    const list = asks(
      [approval("new", { createdAtMs: NOW - 1 }), approval("theirs", { createdAtMs: NOW - 90 }), approval("old", { createdAtMs: NOW - 50 })],
      [run("new"), run("theirs", { canDecide: false }), run("old")]
    );
    expect(list.map((ask) => ask.approvalId)).toEqual(["theirs", "old", "new"]);
    expect(leadAsk(list, null)).toMatchObject({ ask: { approvalId: "old" }, more: 1 });
    expect(leadAsk(list, "new")).toMatchObject({ ask: { approvalId: "new" }, more: 1 });
    expect(leadAsk(list, "gone")?.ask.approvalId).toBe("old");
    expect(leadAsk(list.filter((ask) => !ask.mine), null)).toBeNull();
  });

  it("와이어의 `payload.action.pins.target`을 읽는다", () => {
    const [row] = approvalsFromWire({
      approvals: [
        { ...approval("a"), payload: { action: { id: "member.avatar.set", pins: { target: PEER } } } },
      ],
    });
    expect(row?.pinnedTargetId).toBe(PEER);
  });

  it("줄 안 결정 판정은 넷이 모두 있을 때만 참이다", () => {
    const full = { approvalId: "a", canDecide: true, decisionMode: "inline", intent: QUESTION } as const;
    expect(decidesInLine(full)).toBe(true);
    expect(decidesInLine({ ...full, intent: "소개를 바꿔도 될까요? · 「알림 시험」" })).toBe(true);
    expect(decidesInLine({ ...full, canDecide: undefined })).toBe(false);
    expect(decidesInLine({ ...full, approvalId: undefined })).toBe(false);
    expect(decidesInLine(undefined)).toBe(false);
  });
});
