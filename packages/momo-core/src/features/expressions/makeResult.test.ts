import { describe, expect, it } from "vitest";
import type { AgentRunSummary, Message, RosterMember } from "../../lib/api";
import { fixtureGeneratedDraft, fixtureManualDraft } from "./fixtures";
import { expressionMakeAgents, preselectedMakeAgent } from "./makeAgents";
import { readMakeResult } from "./makeResult";

const ASK = { messageId: "M1", agentId: "A1" };
// 서버의 실행 요약에는 에이전트 id 가 없다(`GET …/agents/{agent}/runs`).
const run = (status: AgentRunSummary["status"], over: Partial<AgentRunSummary> = {}): AgentRunSummary => ({ id: "r1", channelId: "d1", triggerMessageId: "m1", status, createdAtMs: 0, updatedAtMs: 0, ...over });
const wrote = (type: Message["type"], props: Record<string, unknown>, body = "") => ({ id: "x", authorMemberId: "a1", type, body, props: { run_id: "r1", ...props } }) as unknown as Message;
const card = (candidates: unknown[], over: Record<string, unknown> = {}) =>
  wrote("approval_request", { approval_id: "p1", status: "pending", action: { id: "expression.create", expression: { v: 1, candidates } }, ...over });
const words = fixtureGeneratedDraft(1, { sourceAttachmentId: null });

describe("readMakeResult: 일어난 일만 말한다", () => {
  it("실행을 못 봤으면 보냈다까지, 도는 동안은 만드는 중이다", () => {
    expect(readMakeResult(ASK, [], [])).toEqual({ kind: "sent" });
    for (const status of ["queued", "running", "awaiting_approval", "paused"] as const) expect(readMakeResult(ASK, [run(status)], []).kind).toBe("making");
  });
  it("그림 한 장이 온 카드는 여기서 등록할 수 있고, 여러 장·얼굴·직접 올릴 후보는 대화에서 정한다", () => {
    expect(readMakeResult(ASK, [run("awaiting_approval")], [card([words])])).toMatchObject({ kind: "ready", approvalId: "p1", draft: { draftId: words.draftId } });
    const face = { ...words, subjectMemberId: "00000000-0000-4000-8000-000000000009" };
    for (const candidates of [[words, fixtureGeneratedDraft(2, { sourceAttachmentId: null })], [face], [fixtureManualDraft("assembly_output_too_large")], []]) {
      expect(readMakeResult(ASK, [run("awaiting_approval")], [card(candidates)]).kind).toBe("arrived");
    }
    expect(readMakeResult(ASK, [run("succeeded")], [card([words], { status: "approved" })]).kind).toBe("settled");
  });
  it("다른 부탁의 카드와 다른 사람의 글은 이 부탁의 결과가 아니다", () => {
    const other = { ...card([words]), props: { ...card([words]).props, run_id: "r2" } } as Message;
    expect(readMakeResult(ASK, [run("running"), run("awaiting_approval", { id: "r2", triggerMessageId: "m0" })], [other]).kind).toBe("making");
    expect(readMakeResult(ASK, [run("awaiting_approval")], [{ ...card([words]), authorMemberId: "someone" }]).kind).toBe("making");
  });
  it("실패 카드는 그 까닭으로, 글로만 답했으면 답했다고, 아무것도 없이 끝났으면 까닭 없이 말한다", () => {
    expect(readMakeResult(ASK, [run("succeeded")], [card([], { status: "cancelled", code: "generation_failed" })])).toEqual({ kind: "failed", reasonKey: "expressions.failure.generationFailed" });
    expect(readMakeResult(ASK, [run("succeeded")], [wrote("text", {}, "저는 그림을 만들 수 없어요")])).toEqual({ kind: "answered" });
    expect(readMakeResult(ASK, [run("failed")], [])).toEqual({ kind: "failed", reasonKey: null });
  });
});

describe("expressionMakeAgents: 못 하는 것이 확실한 에이전트만 뺀다", () => {
  const agent = (id: string, over: Partial<RosterMember> = {}) => ({ id, kind: "agent", status: "active", displayName: id, ...over }) as RosterMember;
  it("서버 작업기 · 기본 신원 · 남의 전용 · 멈춘 멤버 · 사람은 없고, 같은 서버의 Hermes 가 앞이다", () => {
    const members = [
      agent("outside", { executionPlace: "external_connection" }), agent("unknown"), agent("worker", { executionPlace: "shared_runner" }), agent("runner", { executionPlace: "dedicated_runner" }),
      agent("cometto", { defaultIdentity: true }), agent("theirs", { callableBy: "owner_only", ownerHumanId: "you" }), agent("mine", { callableBy: "owner_only", ownerHumanId: "ME" }),
      agent("off", { status: "suspended" }), agent("person", { kind: "human" }), agent("hermes", { executionPlace: "same_server" }),
    ];
    const able = expressionMakeAgents(members, "me");
    expect(able.map((member) => member.id)).toEqual(["hermes", "outside", "unknown", "mine"]);
    expect(preselectedMakeAgent(able)).toBe("hermes");
    expect(preselectedMakeAgent(able.slice(1))).toBe("");
    expect(preselectedMakeAgent(able.slice(1, 2))).toBe("outside");
  });
});
