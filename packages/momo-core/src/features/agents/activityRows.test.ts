import { describe, expect, it } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import type { AgentRunLedgerEvent } from "../../lib/api";
import type { RailAgent } from "./activityRail";
import { activityRows, finishedActivityRows } from "./activityRows";

const t = createMessageCopy({ messageLocale: "ko-KR", catalog });
const agent: RailAgent = {
  key: "m", memberId: "m", name: { name: "뮤즈" }, state: "working",
  phase: "claimed", word: "일하는 중", active: true, needsHuman: false,
};
const rows = (events: AgentRunLedgerEvent[]) => activityRows(agent, events, t);
const first: AgentRunLedgerEvent = {
  ordinal: 1, kind: "activity", createdAtMs: 1000,
  activity: { id: "a1", kind: "read", status: "in_progress", startedAtMs: 1000, label: "대화 읽는 중", n: 12 },
};

describe("작은 창의 한 일", () => {
  it("대기 중에는 가져감도 작업도 없다", () => {
    const waiting = { ...agent, active: false, word: "부르는 중" };
    expect(activityRows(waiting, [first], t).map(row => row.label)).toEqual(["부르는 중"]);
  });
  it("보고가 없으면 두 줄만 남긴다", () => {
    expect(rows([{ ordinal: 1, kind: "tool_call", tool: "oort_job_start", createdAtMs: 0 }])
      .map(row => row.label)).toEqual(["가져갔어요", "일하는 중"]);
  });
  it("같은 일의 끝 보고는 제자리에서 바꾸고 다음 일을 붙인다", () => {
    const next = rows([
      first,
      { ...first, createdAtMs: 3000, activity: { ...first.activity!, status: "completed" } },
      { ...first, createdAtMs: 4000, activity: { ...first.activity!, id: "a2", label: "정리하는 중", startedAtMs: 4000 } },
    ]);
    expect(next.map(row => row.label)).toEqual(["가져갔어요", "대화를 읽었어요", "정리하는 중"]);
    expect(next[1]).toMatchObject({ status: "done", duration: "2초", detail: expect.stringContaining("12건") });
    expect(next[2]?.status).toBe("running");
  });
  it("도구 이름과 입력, 결과 본문은 보여 주지 않는다", () => {
    const event = { ordinal: 1, kind: "tool_call", createdAtMs: 1, tool: "oort_unknown", args: "private", body: "private" } as const;
    const next = rows([event, { ...event, tool: "oort_conversation_read", durationMs: 2000 }]);
    expect(next[1]?.label).toBe("일하는 중");
    expect(rows([{ ...event, tool: "unknown_tool" }])[1]?.label).toBe("일하는 중");
    expect(next[2]).toMatchObject({ label: "대화를 읽었어요", duration: "2초" });
    expect(next.flatMap(row => [row.label, row.detail]).join()).not.toMatch(/oort_|private/);
    expect(rows([{ ...first, activity: { ...first.activity!, label: "oort_unknown" } }])[1]?.label).toBe("일하는 중");
    expect(rows([{ ...event, code: "unavailable" }])[1]?.status).toBe("failed");
  });
  it("단계만 오면 다음 단계가 온 때까지 센다", () => {
    const next = rows([
      { ordinal: 1, kind: "stage", stage: "메일 찾는 중", createdAtMs: 4000 },
      { ordinal: 2, kind: "stage", stage: "답 쓰는 중", createdAtMs: 13000 },
    ]);
    expect(next[1]).toMatchObject({ label: "메일 찾는 중", duration: "9초" });
    expect(next[2]).toMatchObject({ label: "답 쓰는 중", status: "running" });
  });
});

it("서버의 시작 단계만 읽는 때와 읽은 뒤로 나눈다", () => {
  const start: AgentRunLedgerEvent = { ordinal: 1, kind: "stage", stage: "시작: 요청 확인", createdAtMs: 0 };
  const own = { ...start, ordinal: 2, stage: "시작: 요청 확인 후 분류", createdAtMs: 3000 };
  expect(rows([start])[1]?.label).toBe("요청을 읽는 중");
  expect(rows([start, own]).slice(1).map(row => row.label)).toEqual(["요청을 읽었어요", own.stage]);
  expect(finishedActivityRows([start], t)[0]).toMatchObject({ label: "요청을 읽었어요", status: "done" });
  expect(finishedActivityRows([first], t)).toEqual([]);
});
