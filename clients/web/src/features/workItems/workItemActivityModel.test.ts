import { describe, expect, it } from "vitest";
import type { WorkItemEvent } from "@momo/core/features/workItems/model";
import {
  activityCount, activityLines, approvalIdOf, eventTagKey, eventText, joinEventPages, readShowIntermediate, rememberShowIntermediate,
} from "./workItemActivityModel";

// #7269: 활동 한 줄기의 판정 — 접기 · 꼬리표 · 승인 줄 · 쪽 잇기 · 업무마다 기억.

const AGENT = "00000000-0000-7000-8000-000000000301";
function ev(over: Partial<WorkItemEvent>): WorkItemEvent {
  return {
    source: "work_item", seq: null, supersedesSeq: null, runEventKind: null, refApprovalId: null, kind: "action",
    origin: "agent", resultOrigin: null, isIntermediate: false, actorMemberId: null, runId: null, body: "글", createdAtMs: 1, ...over,
  };
}

describe("접기", () => {
  const events = [
    ev({ kind: "prompt", origin: "human", body: "사람의 말" }),
    ev({ isIntermediate: true, body: "단계 하나" }),
    ev({ kind: "thought", isIntermediate: false, body: "생각 글" }),
    ev({ isIntermediate: true, body: "단계 둘" }),
    ev({ kind: "error", origin: "server", body: "오류" }),
  ];
  it("남기는 기록은 늘 보이고, 이어진 중간 과정은 한 접힘 줄 — 생각 줄은 세지도 그리지도 않는다", () => {
    const lines = activityLines(events, false);
    expect(lines.map((l) => l.kind)).toEqual(["event", "fold", "event"]);
    expect(lines[1]!.kind === "fold" && lines[1]!.events.map((e) => e.body)).toEqual(["단계 하나", "단계 둘"]);
    expect(activityCount(events)).toBe(4);
  });
  it("「중간 과정 보이기」를 켜면 접힘 줄이 없다(생각 줄은 여전히 없다)", () => {
    const lines = activityLines(events, true);
    expect(lines.every((l) => l.kind === "event")).toBe(true);
    expect(lines).toHaveLength(4);
  });
  it("쪽을 이어 붙여도 앞 접힘 줄의 열쇠는 그대로다", () => {
    const before = activityLines(events, false).map((l) => l.key);
    const after = activityLines([...events, ev({ isIntermediate: true, body: "새 단계" })], false).map((l) => l.key);
    expect(after.slice(0, before.length)).toEqual(before);
  });
});

describe("꼬리표(D3)", () => {
  it("서버 · 사람은 없음, GitHub은 GitHub 기준, 에이전트 · 없음은 에이전트 보고", () => {
    expect(eventTagKey(ev({ origin: "server" }))).toBeNull();
    expect(eventTagKey(ev({ origin: "human" }))).toBeNull();
    expect(eventTagKey(ev({ origin: "external" }))).toBe("workItems.origin.github");
    expect(eventTagKey(ev({ origin: "agent" }))).toBe("workItems.origin.agentReport");
    expect(eventTagKey(ev({ origin: null }))).toBe("workItems.origin.agentReport");
  });
  it("끝난 작업 줄은 결과 출처로 단다(끝남은 서버 사실)", () => {
    const done = ev({ source: "agent_run", runEventKind: "succeeded", origin: "server", resultOrigin: "agent", actorMemberId: AGENT, body: "결과" });
    expect(eventTagKey(done)).toBe("workItems.origin.agentReport");
    expect(eventText(done)).toEqual({ kind: "finished", agentId: AGENT, result: "결과" });
    expect(eventTagKey({ ...done, resultOrigin: null })).toBe("workItems.origin.agentReport");
    // 서버는 run 줄에 글을 싣지 않는다: 결과 글이 없으면 끝남(서버 사실)만, 꼬리표 없이.
    expect(eventTagKey({ ...done, body: null })).toBeNull();
    expect(eventText({ ...done, body: null })).toEqual({ kind: "run", runKind: "succeeded" });
  });
});

describe("글 없는 줄", () => {
  it("남기는 기록은 글이 없어도 버리지 않는다 — 실패 · 결정 · 모르는 종류도 한 줄", () => {
    const failed = ev({ source: "agent_run", runEventKind: "failed", kind: "error", origin: "server", body: null });
    expect(eventText(failed)).toEqual({ kind: "run", runKind: "failed" });
    expect(eventText(ev({ source: "agent_run", runEventKind: "approval_decided", kind: "prompt", origin: "server", body: null }))).toEqual({ kind: "run", runKind: "approval_decided" });
    expect(eventText(ev({ kind: "action", origin: "server", body: null }))).toEqual({ kind: "run", runKind: "unknown" });
    expect(activityCount([failed])).toBe(1);
  });
  it("그릴 낱말이 없는 중간 과정(도구 호출)만 빠진다", () => {
    expect(eventText(ev({ source: "agent_run", runEventKind: "tool_call", origin: "server", isIntermediate: true, body: null }))).toBeNull();
  });
});

describe("승인 줄", () => {
  it("run 원장의 승인 요청만 카드 — 업무 원장의 질문은 카드가 아니다(카드-1 전)", () => {
    expect(approvalIdOf(ev({ source: "agent_run", runEventKind: "approval_requested", kind: "elicitation", refApprovalId: "ap-1" }))).toBe("ap-1");
    expect(approvalIdOf(ev({ source: "work_item", kind: "elicitation", refApprovalId: "ap-1" }))).toBeNull();
    expect(approvalIdOf(ev({ source: "agent_run", runEventKind: "approval_decided", refApprovalId: "ap-1" }))).toBeNull();
  });
  it("승인 줄은 중간 과정이라도 접히지 않는다", () => {
    const card = ev({ source: "agent_run", runEventKind: "approval_requested", kind: "elicitation", refApprovalId: "ap-1", isIntermediate: true, body: null });
    expect(activityLines([card], false)).toEqual([{ kind: "event", key: "e-0", event: card, approvalId: "ap-1" }]);
  });
});

describe("쪽 · 기억", () => {
  it("쪽을 이을 때 거르지 않고, 뒤 쪽의 이른 줄은 시각으로 앞에 세우며 같은 시각은 받은 순서를 지킨다", () => {
    const a = ev({ body: "a", createdAtMs: 5 });
    const b = ev({ body: "b", createdAtMs: 3 });
    const c = ev({ body: "c", createdAtMs: 5 });
    expect(joinEventPages([{ events: [a] }, { events: [b, c] }]).map((e) => e.body)).toEqual(["b", "a", "c"]);
    expect(joinEventPages(undefined)).toEqual([]);
  });
  it("「중간 과정 보이기」는 업무마다 따로 — 7번을 켜도 8번 · 다른 공간의 7번은 꺼져 있고, 끄면 잊는다", () => {
    expect(readShowIntermediate("w", 7)).toBe(false);
    rememberShowIntermediate("w", 7, true);
    expect(readShowIntermediate("w", 7)).toBe(true);
    expect(readShowIntermediate("w", 8)).toBe(false);
    expect(readShowIntermediate("v", 7)).toBe(false);
    rememberShowIntermediate("w", 7, false);
    expect(readShowIntermediate("w", 7)).toBe(false);
  });
});
