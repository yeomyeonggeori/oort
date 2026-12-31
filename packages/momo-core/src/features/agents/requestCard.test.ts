import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import type { AgentRunProgress } from "../../lib/api";
import type { ChannelAsk } from "../approvals/channelAsks";
import { requestCardAsk, requestCardEarned, requestCardModel, requestCardStands, requestCardTitle, type RequestCardContext } from "./requestCard";
import { UNCOLLECTED_AFTER_MS } from "./runWaiting";

// 부른 글 아래 한 장(#8075)이 언제 서고 무엇을 말하는가. 높이 · 0px · 읽기 요청 수는 `gates/gate-request-card.mjs`가 실제 앱에서 잰다.

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const ME = { id: "me", kind: "human" as const };
const QUESTION = "스테이징에 배포해서 확인할까요?";

type Run = AgentRunProgress & { planDone?: number; planTotal?: number };
const run = (over: Partial<Run> = {}): AgentRunProgress =>
  ({
    id: "run", channelId: "ch", agentMemberId: "agent", triggerMessageId: "call", status: "running", phase: "running", leaseState: "live",
    stepCount: 2, latestStage: "로그를 읽는 중", ahead: [], claimedAtMs: NOW - 12 * MIN, startedAtMs: NOW - 12 * MIN - 1000,
    createdAtMs: NOW - 13 * MIN, updatedAtMs: NOW, ...over,
  }) as AgentRunProgress;
const bundle = (over: Partial<NonNullable<AgentRunProgress["bundle"]>> = {}) => ({
  approvalId: "approval", status: "pending" as const, decisionMode: "inline" as const, canDecide: true, actionType: "tool_call", intent: QUESTION, ...over,
});
const asking = (over = {}) => run({ phase: "awaiting_approval", status: "awaiting_approval", bundle: bundle(over) });
const model = (r: AgentRunProgress, over: Partial<RequestCardContext> = {}) =>
  requestCardModel(r, { nowMs: NOW, formatMessage: ko, ask: null, exception: null, ...over });

describe("언제 서나", () => {
  it("수령의 시작 보고만 있는 짧은 답에는 도는 동안에도 끝난 뒤에도 서지 않는다", () => {
    for (const phase of ["claimed", "running", "succeeded", "cancelled"] as const) {
      expect(requestCardStands(run({ phase, stepCount: 1, latestStage: "시작: 요청 확인" }), NOW), phase).toBe(false);
    }
    // 오래 걸렸다는 이유만으로는 서지 않는다.
    expect(requestCardStands(run({ stepCount: 0, latestStage: undefined, startedAtMs: NOW - 60 * MIN }), NOW)).toBe(false);
  });

  it("시작 보고 다음의 단계, 걸음이 둘 이상인 계획, 사람에게 물은 것에 선다", () => {
    expect(requestCardEarned(run())).toBe(true);
    // 수령이 없는 팀 AI 작업은 시작 보고도 없다: 첫 단계부터 친다.
    expect(requestCardEarned(run({ claimedAtMs: undefined, stepCount: 1 }))).toBe(true);
    const quiet = { stepCount: 1, latestStage: "시작" };
    expect(requestCardEarned(run({ ...quiet, planDone: 0, planTotal: 2 }))).toBe(true);
    expect(requestCardEarned(run({ ...quiet, planDone: 0, planTotal: 1 }))).toBe(false);
    expect(requestCardEarned(run({ ...quiet, phase: "awaiting_approval" }))).toBe(true);
    // 결정이 끝나 이어지거나 끝난 뒤에도 신호는 남는다.
    expect(requestCardEarned(run({ ...quiet, phase: "succeeded", bundle: bundle({ status: "approved", canDecide: false }) }))).toBe(true);
  });

  it("사람이 움직여야 하는 예외에는 짧아도 선다", () => {
    const quiet = { stepCount: 0, latestStage: undefined };
    expect(requestCardStands(run({ ...quiet, phase: "failed" }), NOW)).toBe(true);
    expect(requestCardStands(run({ ...quiet, phase: "timed_out" }), NOW)).toBe(true);
    const waiting = run({ ...quiet, phase: "queued", claimedAtMs: undefined, startedAtMs: undefined, createdAtMs: NOW });
    expect(requestCardStands(waiting, NOW + UNCOLLECTED_AFTER_MS - 1)).toBe(false);
    expect(requestCardStands(waiting, NOW + UNCOLLECTED_AFTER_MS)).toBe(true);
  });
});

describe("이름", () => {
  it("앞머리 멘션만 떼고 첫 줄을 쓴다. 조사가 붙은 멘션과 남는 글이 없는 글은 건드리지 않는다", () => {
    expect(requestCardTitle("\n@hermes 502 원인 찾아 줘\n자세한 것은 아래")).toBe("502 원인 찾아 줘");
    expect(requestCardTitle("@hermes, @grok 같이 봐 줘")).toBe("같이 봐 줘");
    expect(requestCardTitle("@hermes에게 맡길게요")).toBe("@hermes에게 맡길게요");
    expect(requestCardTitle("@hermes")).toBeUndefined();
    expect(requestCardTitle(null)).toBeUndefined();
  });
});

describe("지금", () => {
  it("단계는 에이전트가 알린 말이고, 진행 수와 경과는 아는 것만 말한다", () => {
    expect(model(run({ planDone: 2, planTotal: 4 }))).toMatchObject({
      state: "working", word: "진행 중", line: "로그를 읽는 중", reported: true, plan: { done: 2, total: 4 }, elapsed: "12분", open: true,
    });
    const start = { latestStage: "시작: 요청 확인" };
    expect(model(run(start)).line).toBe("요청을 읽는 중");
    expect(model(run({ ...start, phase: "succeeded", finishedAtMs: NOW })).line).toContain("요청을 읽었어요");
    const unknown = model(run({ latestStage: undefined, startedAtMs: undefined }));
    expect([unknown.line, unknown.plan, unknown.elapsed]).toEqual([undefined, undefined, undefined]);
    // 끝난 일의 마지막 단계는 「지금」이 아니다.
    expect(model(run({ phase: "succeeded", finishedAtMs: NOW }))).toMatchObject({ state: "done", word: "완료", line: "마지막 단계: 로그를 읽는 중", open: false });
  });

  it("사람이 멈춘 것 · 거부한 것 · 그 밖의 취소를 가른다", () => {
    expect(model(run({ phase: "cancelled", endReason: "human_cancelled" }))).toMatchObject({ state: "stopped", word: "멈춤" });
    expect(model(run({ phase: "cancelled", endReason: "approval_rejected" }))).toMatchObject({ state: "declined", word: "거부" });
    expect(model(run({ phase: "cancelled" }))).toMatchObject({ state: "cancelled", word: "취소됨" });
    // 방금 한 결정은 서버의 진행보다 먼저 보인다.
    expect(model(asking(), { settled: "approved" }).state).toBe("working");
    expect(model(asking(), { settled: "rejected" }).state).toBe("declined");
  });
});

describe("정할 것", () => {
  const ask = (r: AgentRunProgress, asks: ChannelAsk[] = [], viewer: Parameters<typeof requestCardAsk>[2] = ME, nowMs = NOW) =>
    requestCardAsk(r, asks, viewer, nowMs, ko);

  it("서버가 할 수 있다 · 그 자리에서 · 묻는 문장을 모두 준 사람에게만 바로 결정하게 한다", () => {
    expect(ask(asking())).toMatchObject({ question: QUESTION, mine: true, inline: true });
    expect(ask(asking({ decisionMode: "open" }))).toMatchObject({ mine: true, inline: false });
    expect(ask(asking({ intent: undefined }))).toMatchObject({ mine: true, inline: false });
    expect(ask(asking({ canDecide: false }))).toMatchObject({ mine: false, inline: false });
    expect(ask(asking(), [], { id: "bot", kind: "agent" })).toMatchObject({ mine: false, inline: false });
    expect(ask(asking(), [], null)).toMatchObject({ mine: false, inline: false });
  });

  it("입력창 위 줄의 판정이 있으면 그 답을 그대로 읽는다", () => {
    const known: ChannelAsk = { approvalId: "APPROVAL", channelId: "ch", agentMemberId: "agent", question: QUESTION, mine: false, inline: false, unread: false, deciderMemberId: "peer" };
    expect(ask(asking(), [known])).toMatchObject({ mine: false, inline: false, deciderMemberId: "peer" });
  });

  it("끝난 승인과 기한이 지난 승인은 더 묻지 않는다", () => {
    expect(ask(asking({ status: "approved" }))).toBeNull();
    const late = { ...asking(), approvalExpiresAtMs: NOW + 1000 };
    expect(ask(late)).not.toBeNull();
    expect(ask(late, [], ME, NOW + 1001)).toBeNull();
  });
});
