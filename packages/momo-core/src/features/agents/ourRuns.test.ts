import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import {
  agentRunProgressFromWire,
  fetchActiveAgentRuns,
  fetchAgentRunProgress,
  type AgentLiveness,
  type AgentRunProgress,
} from "../../lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { activityRail } from "./activityRail";
import { markOurRuns, resetOurRuns } from "./ourRuns";
import { requestCardStands } from "./requestCard";
import { nextUncollectedDeadlineMs, runException } from "./runException";
import { queuedAhead, runPhaseLabel, serverFactsOf, signalFromProgress } from "./runPhase";
import { runsByTriggerMessage } from "./runStatusLine";
import { isUncollected, queuedWaitCopy, UNCOLLECTED_AFTER_MS } from "./runWaiting";
import { callingSentence, triggerChip } from "./triggerChip";
import { agentTurnBadgeCopy, type AgentNameLookup } from "./turnCopy";
import { mergeAgentWorkingSignals, resolveAgentWorkingSignals, type AgentWorkingSignal } from "./workingSignal";

// =============================================================================
// 「앞에 N건」 (ADR-0245 CQ7, #8097). 우리 워커의 줄에서 기다리는 실행을 화면이 어떻게 말하는가: 수는 서버가 준 것만, 0이거나 없으면 그
// 자리의 지금 말 그대로, 바깥 에이전트의 순번은 전과 같다. 언제 다시 읽는가는 두 클라이언트의 스토어 시험이 잰다.
// =============================================================================

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const NOW = 1_800_000_000_000;
const SEC = 1000;
const MIN = 60 * SEC;
const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const HELPER = "00000000-0000-7000-8000-000000000301";
const OUTSIDE = "00000000-0000-7000-8000-000000000302";
const nameFor: AgentNameLookup = (id) => ({ name: id === HELPER ? "코메토" : "그록봇" });

/** 서버가 부탁한 본인에게 주는 줄(칸 6의 답 그대로). 순번도 `ahead`도 없다. */
const ASKER = {
  id: "0199AA11-2222-7000-8000-0000000000D1",
  channelId: CH,
  agentMemberId: HELPER,
  triggerMessageId: "0199AA11-2222-7000-8000-0000000000E1",
  triggerSummary: "@oort-helper 회의록을 정리해 줘",
  status: "queued",
  phase: "queued",
  leaseState: "none",
  stepCount: 0,
  hasWorkItem: false,
  turnsAhead: 2,
  createdAtMs: NOW - 95 * SEC,
  updatedAtMs: NOW - 95 * SEC,
};
/** 같은 줄을 읽은 동료의 답: 수만 없다. */
const { turnsAhead: _hidden, ...COLLEAGUE } = ASKER;
/** 바깥 에이전트의 순번(누구에게나 온다). */
const HOSTED = { ...COLLEAGUE, id: "0199AA11-2222-7000-8000-0000000000D9", agentMemberId: OUTSIDE, queuePosition: 3, aheadTotal: 2 };

const parse = (wire: object) => agentRunProgressFromWire(wire);
const mine = (over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({ ...parse(ASKER), ours: "mine", ...over });
const theirs = (over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({ ...parse(COLLEAGUE), ours: "other", ...over });
const hosted = (over: Partial<AgentRunProgress> = {}): AgentRunProgress => ({ ...parse(HOSTED), ...over });
const signal = (run: AgentRunProgress): AgentWorkingSignal => {
  const made = signalFromProgress(run);
  if (made === null) throw new Error("열린 턴이 아니다");
  return made;
};
const railOf = (...runs: AgentRunProgress[]) =>
  activityRail(resolveAgentWorkingSignals(runs.map(signal), NOW), nameFor, NOW, { formatMessage: ko });
const chipOf = (run: AgentRunProgress) => triggerChip([run], nameFor, NOW, { formatMessage: ko });

describe("서버의 답을 읽는다", () => {
  it("부탁한 사람의 수는 0도 그대로 남고, 없으면 없다", () => {
    expect(parse(ASKER).turnsAhead).toBe(2);
    expect(parse({ ...ASKER, turnsAhead: 0 }).turnsAhead).toBe(0);
    expect(parse(COLLEAGUE)).not.toHaveProperty("turnsAhead");
    expect(serverFactsOf(parse(ASKER)).turnsAhead).toBe(2);
  });

  it("모양이 틀린 수는 그 칸만 비운다: 칸 하나가 채널의 진행을 통째로 비우지 않는다", () => {
    for (const bad of [-1, 1.5, "2", null, {}]) {
      expect(parse({ ...ASKER, turnsAhead: bad }), JSON.stringify(bad)).not.toHaveProperty("turnsAhead");
    }
  });

  describe("두 진행 읽기", () => {
    const asked = vi.fn(async (_url: string) => new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    beforeEach(() => {
      const session: SessionPort = {
        getAccessToken: () => "access", getRefreshToken: () => null, getPersistedSession: () => null,
        applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
      };
      installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
      asked.mockClear();
      vi.stubGlobal("fetch", asked);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      resetCoreHost();
    });

    it("늘 include=waiting을 붙인다", async () => {
      await fetchAgentRunProgress(WS, CH);
      await fetchActiveAgentRuns(WS, { scope: "mine" });
      const queries = asked.mock.calls.map(([url]) => new URL(url).searchParams);
      expect(queries.map((query) => query.get("include"))).toEqual(["waiting", "waiting"]);
      // 앞에서 묻던 것은 그대로다.
      expect(queries.map((query) => query.get("state"))).toEqual(["all", "active"]);
      expect(queries[1]!.get("scope")).toBe("mine");
    });
  });
});

describe("「앞에 N건」", () => {
  it("수가 있으면 낭독 · 사이드바가 같은 수를 말하고 내 글 옆에는 칩이 없다 (#8092)", () => {
    expect(railOf(mine())?.text).toBe("코메토 · 앞의 일을 하는 중");
    expect(chipOf(mine())).toBeNull();
    expect(agentTurnBadgeCopy([signal(mine())], nameFor, ko)?.text).toBe("앞에 2건");
    // 일하는 중이 아니다: 점이 돌지 않는다.
    expect(railOf(mine())?.active).toBe(false);
  });

  it("읽어 주는 말도 그 수다: 「아직 가져가지 않았어요」라고 하지 않는다", () => {
    expect(railOf(mine())?.label).toBe("코메토 · 앞의 일을 하는 중");
    expect(callingSentence([mine()], nameFor, ko)).toBe("코메토: 앞에 2건");
  });

  it("0이거나 없으면 숫자 없이 지금 말 그대로다", () => {
    for (const run of [mine({ turnsAhead: 0 }), mine({ turnsAhead: undefined }), theirs()]) {
      expect(railOf(run)?.text).toBe("코메토 · 부르는 중");
      expect(runPhaseLabel(serverFactsOf(run), ko)).toBe("대기 중");
    }
  });

  it("바깥 에이전트의 순번은 전과 같다", () => {
    expect(queuedAhead(serverFactsOf(hosted()))).toBe(2);
    expect(runPhaseLabel(serverFactsOf(hosted()), ko)).toBe("앞에 2건");
    expect(railOf(hosted())?.text).toBe("그록봇 · 앞의 일을 하는 중");
    expect(callingSentence([hosted()], nameFor, ko)).toMatch(/: 부르는 중$/);
  });

  it("같은 방에서 동료의 일이 함께 기다려도 내 수를 말한다", () => {
    const before = theirs({ id: "0199aa11-2222-7000-8000-0000000000d2" });
    for (const order of [[mine(), before], [before, mine()]]) {
      expect(railOf(...order)?.text).toBe("코메토 · 앞의 일을 하는 중");
    }
    // 내 일이 둘이면 먼저 시작할 쪽이다.
    const later = mine({ id: "0199aa11-2222-7000-8000-0000000000d3", turnsAhead: 5 });
    expect(mergeAgentWorkingSignals([signal(later), signal(mine())])?.server?.turnsAhead).toBe(2);
  });

  it("같은 방에서 다른 일을 하는 중이면 하는 일을 말한다", () => {
    const working = mine({ id: "0199aa11-2222-7000-8000-0000000000d4", phase: "running", status: "running", startedAtMs: NOW - MIN, turnsAhead: undefined });
    expect(railOf(mine(), working)?.text).toBe("코메토 · 일하는 중");
  });
});

describe("글 곁의 자리는 수가 있을 때만 말한다", () => {
  // 시작하면 줄이 목록에서 빠진다. 수 없이 낱말을 세우면 섰다가 지기만 하고, 요청이 사라진 것으로 읽힌다.
  it("수가 없는 우리 워커의 줄은 글 곁에 서지 않고, 바깥 에이전트의 줄은 그대로 선다", () => {
    const outside = hosted();
    const byMessage = runsByTriggerMessage([mine({ turnsAhead: 0 }), theirs(), outside]);
    expect([...byMessage.values()].flat()).toEqual([outside]);
    expect([...runsByTriggerMessage([mine()]).values()].flat()).toEqual([mine()]);
  });

  it("부른 글 아래 장은 우리 워커의 기다리는 줄로 서지 않는다", () => {
    const bundle = { approvalId: "a", status: "approved" as const, decisionMode: "inline" as const, canDecide: false, actionType: "tool_call" };
    expect(requestCardStands(mine({ bundle }), NOW)).toBe(false);
    expect(requestCardStands(mine({ createdAtMs: NOW - 6 * MIN }), NOW)).toBe(false);
  });
});

describe("「아직 못 봤어요」는 바깥 에이전트의 말이다 (CQ7-9)", () => {
  const old = { createdAtMs: NOW - 6 * MIN };

  it("우리 워커의 줄에는 누구에게도 서지 않고, 줄은 6분 뒤에도 남는다", () => {
    for (const run of [mine(old), mine({ ...old, turnsAhead: 0 }), theirs(old)]) {
      const facts = serverFactsOf(run);
      expect(isUncollected(facts, NOW)).toBe(false);
      expect(queuedWaitCopy(ko, { facts, nowMs: NOW })).toBeNull();
      expect(runException(ko, run, NOW, { liveness: null })).toBeNull();
      expect(nextUncollectedDeadlineMs([{ ...run, createdAtMs: NOW }], NOW)).toBeNull();
      expect(railOf(run)).not.toBeNull();
    }
  });

  it("바깥 에이전트에는 전처럼 선다", () => {
    expect(isUncollected(serverFactsOf(hosted(old)), NOW)).toBe(true);
    expect(nextUncollectedDeadlineMs([hosted({ createdAtMs: NOW })], NOW)).toBe(NOW + UNCOLLECTED_AFTER_MS);
  });
});

describe("우리 워커의 실행 가려내기", () => {
  const answer: AgentLiveness = { agentMemberId: OUTSIDE, state: "inactive" };
  beforeEach(resetOurRuns);

  it("수가 있으면 바로 안다. 동료의 줄은 생존 판정이 없음(null)이면 우리 것이다", async () => {
    const ask = vi.fn(async () => null);
    const [first] = await markOurRuns([parse(ASKER)], ask);
    expect(first).toMatchObject({ ours: "mine", turnsAhead: 2 });
    expect(ask).not.toHaveBeenCalled();

    resetOurRuns();
    const [colleague] = await markOurRuns([parse(COLLEAGUE)], ask);
    expect(colleague).toMatchObject({ ours: "other" });
    // 한 번 물은 에이전트는 다시 묻지 않는다.
    await markOurRuns([parse(COLLEAGUE)], ask);
    expect(ask.mock.calls).toEqual([[HELPER]]);
  });

  it("다시 하기를 기다리느라 수가 빠져도 내가 부탁한 일임을 기억한다", async () => {
    await markOurRuns([parse(ASKER)]);
    const [retrying] = await markOurRuns([parse(COLLEAGUE)]);
    expect(retrying).toMatchObject({ ours: "mine" });
    expect(retrying).not.toHaveProperty("turnsAhead");
  });

  it("바깥 에이전트는 순번이 없어도(연결이 꺼짐) 우리 것이 아니다", async () => {
    const { queuePosition: _p, aheadTotal: _t, ...off } = HOSTED;
    const [run] = await markOurRuns([parse(off)], async () => answer);
    expect(run).not.toHaveProperty("ours");
  });

  it("남의 개인 연결은 생존 판정이 같은 없음이어도 우리 것이 아니다", async () => {
    const { queuePosition: _p, aheadTotal: _t, ...off } = HOSTED;
    const ask = vi.fn(async () => null);
    const [placed, called] = await markOurRuns([parse(HOSTED), parse({ ...off, invokerRelation: "teammate" })], ask);
    expect(placed).not.toHaveProperty("ours");
    expect(called).not.toHaveProperty("ours");
    expect(ask).not.toHaveBeenCalled();
  });

  it("판정을 묻지 않는 읽기(공간)는 이미 아는 에이전트에만 표를 단다: 게이트웨이로 붙은 바깥 에이전트도 판정이 없다", async () => {
    expect((await markOurRuns([parse(COLLEAGUE)]))[0]).not.toHaveProperty("ours");
    await markOurRuns([parse(COLLEAGUE)], async () => null);
    expect((await markOurRuns([parse(COLLEAGUE)]))[0]).toMatchObject({ ours: "other" });
  });

  it("판정을 읽지 못하면 단정하지 않고 다음에 다시 묻는다", async () => {
    const ask = vi.fn<(id: string) => Promise<AgentLiveness | null>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(null);
    expect((await markOurRuns([parse(COLLEAGUE)], ask))[0]).not.toHaveProperty("ours");
    expect((await markOurRuns([parse(COLLEAGUE)], ask))[0]).toMatchObject({ ours: "other" });
  });
});
