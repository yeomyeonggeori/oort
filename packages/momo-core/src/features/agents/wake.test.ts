import { beforeAll, describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog } from "../../i18n";
import type { MessageService } from "../../i18n/types";
import { agentLivenessFromWire, agentRunProgressFromWire, type AgentLivenessState, type AgentWake } from "../../lib/api";
import { parseHostedConnectionDetail } from "../hostedAgents/disconnect";
import { hostedManagedDetail } from "../hostedAgents/managedWake";
import { hostedStatusDetail } from "../hostedAgents/model";
import { agentLivenessDot } from "../presence/statusDot";
import { canOfferWake, livenessView } from "./liveness";
import { runException } from "./runException";
import { runPhaseDetail, serverFactsOf } from "./runPhase";
import { silentRunFacts } from "./silentRun";
import { queuedWaitCopy, uncollectedReason, waitingLead } from "./runWaiting";
import { activityDetail } from "./turnCopy";

// =============================================================================
// 부를 때만 오는 비서의 말 (ADR-0162 증보 22 WK9). 지키는 것: ① 서버의 `wake`가 `error`를 뺀 일곱을 대신한다 ② 「응답 없음」과
// 「연결이 꺼져 있을 수 있어요」는 나가지 않는다 ③ 마지막으로 본 때는 멤버의 답에서 읽히지 않는다 ④ `wake`가 없으면 지금 그대로다.
// =============================================================================

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const AGENT = "00000000-0000-7000-8000-000000000301";
const EVERY: readonly AgentLivenessState[] = [
  "inactive", "error", "woken_not_collected", "work_waiting", "responsive", "alive_idle", "quiet", "unresponsive",
];
const REPLACED = EVERY.filter((state) => state !== "error");
const LOOK = { by: "look" } as const, SIGNAL = { by: "signal" } as const;

let ko: MessageService["formatMessage"];
beforeAll(async () => {
  ko = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
});

/** 두 시간 부름이 없던 에이전트의 답. */
const wire = (extra: Record<string, unknown> = {}, state: AgentLivenessState = "quiet") =>
  agentLivenessFromWire({ agentMemberId: AGENT, state, lastSignalAtMs: NOW - 2 * HOUR, ...extra });
const said = (state: AgentLivenessState, wake: AgentWake) => livenessView(wire({ wake }, state), NOW, ko);

describe("답 읽기", () => {
  it("멤버의 답에 본 때나 확인이 실려 와도 읽지 않는다", () => {
    const read = wire({ wake: { state: "ready", by: "look", lastLookAtMs: NOW - MIN, confirmed: true } });
    expect(read).toEqual({ agentMemberId: AGENT, state: "alive_idle", lastSignalAtMs: NOW - 2 * HOUR, wake: { state: "ready", by: "look", stopped: false } });
    expect(JSON.stringify(read)).not.toMatch(/lastLook|confirmed/);
  });

  it("못 읽는 `wake`는 버리고, 라벨은 `wake`가 없는 답과 글자까지 같다", () => {
    for (const wake of [undefined, null, "ready", {}, { state: "ready" }, { state: "asleep", by: "look" }, { state: "quiet", by: "bell" }, { state: "ready look", by: "look" }, { state: ["ready"], by: "look " }]) {
      for (const state of EVERY) {
        expect(wire({ wake }, state)).toEqual(wire({}, state));
        expect(livenessView(wire({ wake }, state), NOW, ko)).toEqual(livenessView(wire({}, state), NOW, ko));
      }
    }
    expect(livenessView(wire({}, "unresponsive"), NOW, ko).text).toBe("응답 없음 2시간");
  });

  it("셋은 상태로 가르는 곳이 묻지 않아도 맞는 자리에 앉는다: 바로 = 살아 있음, 조용함 = 조용함, 끊김 = 꺼짐", () => {
    for (const state of REPLACED) {
      const seat = (word: string) => wire({ wake: { state: word, by: "look" } }, state).state;
      expect([seat("ready"), seat("quiet"), seat("ended")], state).toEqual(["alive_idle", "quiet", "inactive"]);
    }
  });

  it("거절된 호출은 까닭을 말하는 상태라 먼저다: 셋을 싣지 않고, 말도 지금 그대로다", () => {
    expect(wire({ wake: { state: "ready", by: "look" } }, "error")).toEqual(wire({}, "error"));
  });
});

describe("말 셋과 펼친 글", () => {
  const SAID: readonly [AgentWake, string, string][] = [
    [{ ...LOOK, state: "ready" }, "깨어 있으면 바로", "조금 전까지 신호를 보고 있었어요. 부르면 알아채요"],
    [{ ...SIGNAL, state: "ready" }, "깨어 있으면 바로", "부르면 신호를 보내요"],
    [{ ...LOOK, state: "quiet" }, "조용함", "지금은 신호를 보지 않아요. 부름은 하루 동안 남아요"],
    [{ ...SIGNAL, state: "quiet" }, "조용함", "마지막 신호가 닿지 않았어요. 부르면 다시 보내요"],
    [{ ...SIGNAL, state: "quiet", stopped: true }, "조용함", "신호가 멈췄어요. 그 비서에서 다시 이어 주세요"],
    [{ ...LOOK, state: "ended" }, "연결 끊김", "다시 데려와야 부를 수 있어요"],
    [{ ...SIGNAL, state: "ended", stopped: true }, "연결 끊김", "다시 데려와야 부를 수 있어요"],
  ];

  it("서버의 상태가 무엇이든(거절된 호출만 빼고) 같은 말이다: 두 시간 부름이 없어도 「응답 없음」이 없다", () => {
    for (const [wake, text, meaning] of SAID) {
      for (const state of REPLACED) {
        const view = said(state, wake);
        expect([view.text, view.short, view.meaning], `${state} ${wake.state}`).toEqual([text, text, meaning]);
      }
    }
  });

  it("점: 바로는 초록, 조용함과 끊김은 속 빈 고리다. 살아 있다던 서버의 상태가 조용함을 초록으로 칠하지 않는다", () => {
    for (const state of REPLACED) {
      for (const mayAct of [true, false]) {
        const tone = (wake: AgentWake) => agentLivenessDot(wire({ wake }, state), NOW, mayAct, ko).tone;
        expect([tone({ ...LOOK, state: "ready" }), tone({ ...LOOK, state: "quiet" }), tone({ ...LOOK, state: "ended" })], state)
          .toEqual(["ok", "muted", "muted"]);
      }
    }
  });

  it("일곱 언어에 모두 있고, 어디에도 숫자가 없다", async () => {
    for (const messageLocale of ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const) {
      const catalog = await loadMessageCatalog(messageLocale);
      const { formatMessage } = createMessageService({ messageLocale, catalog });
      const words = SAID.flatMap(([wake]) => {
        const view = livenessView(wire({ wake }, "unresponsive"), NOW, formatMessage);
        return [view.text, view.meaning];
      });
      expect(new Set(words).size, messageLocale).toBe(9);
      if (messageLocale !== "en-US") expect(words.join(), messageLocale).not.toContain("Right away");
      expect(words.join().replace("1日", ""), messageLocale).not.toMatch(/\d/);
    }
  });

  it("다시 깨우기: 끊긴 연결에는 권하지 않는다", () => {
    for (const state of REPLACED) {
      const offered = (word: AgentWake["state"]) => canOfferWake(wire({ wake: { ...SIGNAL, state: word } }, state).state);
      expect([offered("ready"), offered("quiet"), offered("ended")], state).toEqual([true, true, false]);
    }
  });
});

describe("연결을 관리하는 사람의 문장", () => {
  const detail = (liveness: unknown, status = "active") =>
    parseHostedConnectionDetail({
      connection: {
        id: "c1", agentMemberId: AGENT, status, authMode: "static_bearer", audience: "/v1/mcp/agent-port",
        approvedChannelIds: [], approvedScopes: [], createdAtMs: 1, updatedAtMs: 1, liveness,
      },
      cleanupArtifacts: [],
    });
  const told = (wake: Record<string, unknown>, state = "quiet", status?: string) =>
    hostedManagedDetail(detail({ state, wake }, status), NOW, ko);

  it("마지막으로 본 때를 붙이고, 하루가 넘으면 지웠을 수 있다고 말한다", () => {
    expect(told({ ...LOOK, state: "ready", lastLookAtMs: NOW - 20_000 })).toBe("조금 전까지 신호를 보고 있었어요. 부르면 알아채요 · 마지막으로 본 때 방금");
    expect(told({ ...LOOK, state: "quiet", lastLookAtMs: NOW - 3 * HOUR })).toBe("지금은 신호를 보지 않아요. 부름은 하루 동안 남아요 · 마지막으로 본 때 3시간 전");
    expect(told({ ...LOOK, state: "quiet", lastLookAtMs: NOW - 24 * HOUR })).toContain("지금은 신호를 보지 않아요");
    expect(told({ ...LOOK, state: "quiet", lastLookAtMs: NOW - 24 * HOUR - 1 })).toBe("하루 넘게 신호를 보지 않았어요. 비서에서 지웠다면 다시 데려와요 · 마지막으로 본 때 1일 전");
    expect(told({ ...LOOK, state: "ended", lastLookAtMs: NOW - 72 * HOUR })).toBe("다시 데려와야 부를 수 있어요 · 마지막으로 본 때 3일 전");
    expect(told({ ...SIGNAL, state: "ready" })).toBe("부르면 신호를 보내요");
    expect(told({ ...LOOK, state: "quiet" })).toBe("지금은 신호를 보지 않아요. 부름은 하루 동안 남아요");
  });

  it("`wake`가 없거나 · 호출이 거절됐거나 · 살아 있는 연결이 아니면 지금 문장 그대로다", () => {
    const old = detail({ state: "quiet" });
    const now = hostedStatusDetail(old.connection);
    expect([Object.keys(old), hostedManagedDetail(old, NOW, ko)]).toEqual([["connection", "artifacts"], now]);
    const wake = { ...LOOK, state: "quiet", lastLookAtMs: NOW };
    expect(told(wake, "error")).toBe(now);
    expect(told(wake, "quiet", "cleanup_pending")).toBe(hostedStatusDetail(detail(undefined, "cleanup_pending").connection));
  });
});

describe("부름 하나의 까닭", () => {
  const run = (extra: Record<string, unknown> = {}) =>
    agentRunProgressFromWire({
      id: "00000000-0000-7000-8000-000000000901", channelId: "00000000-0000-7000-8000-000000000201", agentMemberId: AGENT,
      triggerMessageId: "00000000-0000-7000-8000-000000000801", status: "queued", phase: "queued", leaseState: "none", stepCount: 0,
      queuePosition: 1, createdAtMs: NOW - 6 * MIN, updatedAtMs: NOW - 6 * MIN, ...extra,
    });
  const WHY = [["resting", "쉬고 있을 수 있어요"], ["earlier_work", "앞의 일을 하고 있을 수 있어요"], ["asking", "묻고 있을 수 있어요"]] as const;
  const quiet = wire({ wake: { ...LOOK, state: "quiet" } }, "unresponsive");

  it.each(WHY)("서버가 준 까닭(%s)을 예외 줄과 카드가 같은 말로 옮긴다", (waitingReason, text) => {
    const progress = run({ waitingReason });
    expect(runException(ko, progress, NOW, { liveness: quiet })?.reason).toBe(text);
    const card = queuedWaitCopy(ko, { facts: serverFactsOf(progress), nowMs: NOW, liveness: quiet });
    expect([card?.word, card?.reason]).toEqual(["아직 받지 않았어요", text]);
    // 5분이 안 됐으면 까닭도 없다.
    expect(queuedWaitCopy(ko, { facts: serverFactsOf(run({ waitingReason, createdAtMs: NOW - MIN })), nowMs: NOW, liveness: quiet })?.reason).toBeUndefined();
  });

  it("까닭이 오지 않는 사람(멤버)에게는 아무 까닭도 없다: 연결 탓도 하지 않고 「응답 없음」도 앞에 세우지 않는다", () => {
    for (const state of REPLACED) {
      for (const word of ["ready", "quiet"] as const) {
        const liveness = wire({ wake: { ...LOOK, state: word } }, state);
        expect(runException(ko, run(), NOW, { liveness })).toMatchObject({ headline: "아직 받지 않았어요" });
        expect(runException(ko, run(), NOW, { liveness })?.reason).toBeUndefined();
        expect([uncollectedReason(liveness, ko), waitingLead(liveness, NOW, "text", ko)]).toEqual([undefined, undefined]);
      }
    }
    // 끊긴 연결은 왜 안 가져가는지의 답이라 앞에 선다.
    expect(waitingLead(wire({ wake: { ...LOOK, state: "ended" } }), NOW, "text", ko)).toBe("연결 끊김");
  });

  it("모르는 까닭은 버리고, `wake`가 없는 에이전트의 말은 그대로다", () => {
    expect(runException(ko, run({ waitingReason: "sleeping" }), NOW, { liveness: quiet })?.reason).toBeUndefined();
    expect(runException(ko, run(), NOW, { liveness: { state: "unresponsive" } })?.reason).toBe("연결이 꺼져 있을 수 있어요");
    expect(waitingLead({ state: "unresponsive", lastSignalAtMs: NOW - 2 * HOUR }, NOW, "text", ko)).toBe("응답 없음 2시간");
  });

  it("가져간 뒤 맡은 시간이 답 없이 끝나면 작업 중이던 것도 「가져간 뒤 n분째 소식이 없어요」, 다른 에이전트는 그대로다", () => {
    const facts = serverFactsOf(run({
      status: "running", phase: "running", leaseState: "stale", queuePosition: undefined,
      claimedAtMs: NOW - 34 * MIN, startedAtMs: NOW - 34 * MIN, lastEventAtMs: NOW - 34 * MIN,
    }));
    const line = { key: AGENT, memberId: AGENT, name: { name: "뮤즈" }, state: "working", server: facts } as const;
    expect(activityDetail(ko, { ...line, liveness: quiet }, NOW)).toBe("가져간 뒤 34분째 소식이 없어요");
    expect(activityDetail(ko, line, NOW)).toBe(runPhaseDetail(facts, NOW, ko));
    expect(runPhaseDetail(facts, NOW, ko)).toBe("34분째 · 마지막 보고 34분 전");
    const live = { ...facts, leaseState: "live" } as const;
    expect(silentRunFacts(live, quiet)).toBe(live);
    for (const other of [null, undefined, wire()]) expect(silentRunFacts(facts, other)).toBe(facts);
  });
});
