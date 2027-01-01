import { describe, expect, it } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import { assistantStatus } from "./assistantStatus";
import type { ServerRunFacts } from "./workingSignal";

const t = createMessageCopy({ messageLocale: "ko-KR", catalog });
const queued: ServerRunFacts = { phase: "queued", queuedAtMs: 0, leaseState: "none" };

describe("비서의 한 마디 #8092", () => {
  it.each([
    ["쉬는 때", undefined, 0, "unresponsive", null],
    ["방금 부름", queued, 0, "quiet", "부르는 중"],
    ["2분 59초", queued, 179_000, "unresponsive", "부르는 중"],
    ["3분", queued, 180_000, "unresponsive", "아직 못 봤어요"],
    ["가져감", {...queued, phase: "claimed"}, 180_000, "quiet", "일하는 중"],
    ["답함", {...queued, phase: "succeeded"}, 200_000, "responsive", null],
    ["끊김", queued, 200_000, "inactive", "연결 안 됨"],
    ["앞의 일", {...queued, turnsAhead: 1}, 200_000, "quiet", "앞의 일을 하는 중"],
    ["순번 0", {...queued, turnsAhead: 0}, 0, "error", "부르는 중"],
    ["이전 작업 확인", {...queued, waitingReason: "earlier_work"}, 180_000, "quiet", "앞의 일을 하는 중"],
  ] as const)("%s", (_, server, now, state, expected) => {
    const status = assistantStatus(server && {state: "queued", server}, {state}, now, t);
    expect(status?.label ?? null).toBe(expected);
  });
  it("자격이 끝난 경우에만 끊김을 말한다", () => {
    expect(assistantStatus(null, {state: "quiet", wake: {state: "ended", by: "look"}}, 0, t)?.tone).toBe("danger");
    expect(assistantStatus({state: "queued", server: queued}, {state: "error"}, 180_000, t)?.tone).toBe("muted");
  });
});
