// run 진행과 작업 화면이 싣는 계획 수 · 결과 · 업무(ADR-0222 증보 2026-12-22 K6, #8072)의 와이어 읽기.
import { describe, expect, it } from "vitest";
import { agentRunProgressFromWire, agentRunProgressPageFromWire, sharedWorkSessionFromWire } from "./api";

const RUN = "11111111-1111-7111-8111-111111111111";
const MESSAGE = "66666666-6666-7666-8666-666666666666";

/** 새 칸이 없는 줄: 옛 서버(v0.1.48까지)가 보내는 모양이다. */
const OLD = {
  id: RUN,
  channelId: "44444444-4444-7444-8444-444444444444",
  agentMemberId: "33333333-3333-7333-8333-333333333333",
  triggerMessageId: "55555555-5555-7555-8555-555555555555",
  status: "succeeded",
  phase: "succeeded",
  leaseState: "none",
  stepCount: 4,
  createdAtMs: 1,
  updatedAtMs: 2,
};
const REPORTED = {
  resultKind: "pr_opened",
  tests: { passed: 24, failed: 0, notRun: 0 },
  nextAction: "merge_ok",
  commitSha: null,
  toolCounts: null,
};
/** 서버 `AgentRunProgressDto`가 내는 새 칸 그대로. */
const NEW = {
  planDone: 3,
  planTotal: 5,
  result: {
    agentReported: REPORTED,
    prUrl: "https://github.com/acme/app/pull/418",
    branch: "fix/restart",
    messageId: MESSAGE.toUpperCase(),
  },
  hasWorkItem: true,
  workItemNumber: 142,
};
const NEW_KEYS = ["planDone", "planTotal", "result", "hasWorkItem", "workItemNumber"];
const progress = (extra: Record<string, unknown> = {}) => agentRunProgressFromWire({ ...OLD, ...extra });

describe("run 진행의 계획 수 · 결과 · 업무", () => {
  it("서버 모양을 그대로 읽는다", () => {
    expect(progress(NEW)).toMatchObject({
      planDone: 3,
      planTotal: 5,
      result: {
        agentReported: REPORTED,
        prUrl: "https://github.com/acme/app/pull/418",
        branch: "fix/restart",
        messageId: MESSAGE,
      },
      hasWorkItem: true,
      workItemNumber: 142,
    });
  });

  it("옛 서버 줄은 새 칸이 하나도 없다: 「업무 없음」이라고 지어내지 않는다", () => {
    const parsed = progress();
    for (const key of NEW_KEYS) expect(key in parsed, key).toBe(false);
  });

  it("끝났지만 알린 것이 없는 실행은 빈 결과다. 결과를 모르는 옛 서버와 다르다", () => {
    expect(progress({ result: {}, hasWorkItem: false })).toMatchObject({ result: {}, hasWorkItem: false });
  });

  it("업무 번호 없이 있다는 사실만 올 수 있다(그 업무를 못 보는 사람)", () => {
    const parsed = progress({ hasWorkItem: true });
    expect(parsed.hasWorkItem).toBe(true);
    expect("workItemNumber" in parsed).toBe(false);
  });

  it("모양이 어긋난 칸은 그 칸만 비우고 쪽 전체를 살린다", () => {
    const bad: Record<string, unknown>[] = [
      { planDone: 3 },
      { planTotal: 5 },
      { planDone: 6, planTotal: 5 },
      { planDone: -1, planTotal: 5 },
      { planDone: 0, planTotal: 0 },
      { planDone: "3", planTotal: "5" },
      { result: "done" },
      { result: null },
      { hasWorkItem: "yes" },
      { hasWorkItem: false, workItemNumber: 142 },
      { workItemNumber: 142 },
      { hasWorkItem: 1, workItemNumber: 0 },
    ];
    const page = agentRunProgressPageFromWire({ runs: bad.map((extra) => ({ ...OLD, ...extra })) });
    page.forEach((parsed, index) => {
      const label = JSON.stringify(bad[index]);
      expect(parsed.id, label).toBe(RUN);
      for (const key of ["planDone", "planTotal", "result", "workItemNumber"]) {
        expect(key in parsed, `${label} ${key}`).toBe(false);
      }
    });
    const result = progress({
      result: { agentReported: { resultKind: "moon" }, prUrl: "http://x", branch: "", messageId: 7 },
    }).result;
    expect(result).toEqual({});
  });
});

describe("작업 화면 줄의 업무", () => {
  const base = {
    owner: { memberId: "m1", displayName: "그록봇" },
    homeChannel: { id: "c1", name: "general" },
    state: "done",
  };
  const run = (extra: Record<string, unknown> = {}) =>
    sharedWorkSessionFromWire({ ...base, source: "run", runId: RUN, ...extra });

  it("실행 줄에서 업무가 있는지와 번호를 읽는다", () => {
    expect(run({ hasWorkItem: true, workItemNumber: 142 })).toMatchObject({ hasWorkItem: true, workItemNumber: 142 });
    expect(run({ hasWorkItem: true })).toMatchObject({ hasWorkItem: true, workItemNumber: null });
    expect(run({ hasWorkItem: false })).toMatchObject({ hasWorkItem: false, workItemNumber: null });
  });

  it("옛 서버와 세션 줄은 null이다(모름)", () => {
    expect(run()).toMatchObject({ hasWorkItem: null, workItemNumber: null });
    expect(
      sharedWorkSessionFromWire({ ...base, source: "session", sessionId: RUN, hasWorkItem: true, workItemNumber: 9 })
    ).toMatchObject({ hasWorkItem: null, workItemNumber: null });
  });
});
