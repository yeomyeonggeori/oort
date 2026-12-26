import { describe, expect, it } from "vitest";
import {
  COMETTO_LONG_AFTER_MS,
  comettoDoingOf,
  comettoEndOf,
  comettoHanded,
  comettoPlan,
  comettoPlanTurnsIn,
  type ComettoDoing,
  type ComettoFacts,
} from "./doing";
import { COMETTO_LAP_MS } from "./motion";
import type { ServerRunFacts } from "../agents/workingSignal";

// 일하는 코메토의 규칙 (#8097). 지시서의 표에서 줄마다 하나씩 잰다.

const facts = (doing: ComettoDoing, more: Partial<ComettoFacts> = {}): ComettoFacts => ({ doing, forMs: 0, handed: false, ...more });
/** 「톡톡 1 · 굴리기 4 → 0」처럼 읽는다. */
const told = (given: ComettoFacts) => {
  const { steps, then } = comettoPlan(given);
  return [...steps.map(({ move, laps }) => [move, laps] as const), then];
};
const server = (more: Partial<ServerRunFacts> = {}): ServerRunFacts => ({ phase: "running", leaseState: "none", queuedAtMs: 0, ...more });

describe("일하는 코메토의 규칙", () => {
  it("말로 답하는 중에는 20초까지 톡톡만 되풀이한다", () => {
    expect(told(facts("working"))).toEqual([["tap", 1], 0]);
    expect(told(facts("working", { forMs: COMETTO_LONG_AFTER_MS - 1 }))).toEqual([["tap", 1], 0]);
  });

  it("20초를 넘긴 답은 굴린다. 네 바퀴에 한 번 톡톡이 섞이고 끝없이 되풀이한다", () => {
    expect(COMETTO_LONG_AFTER_MS).toBe(20_000);
    expect(told(facts("working", { forMs: 20_000 }))).toEqual([["tap", 1], ["roll", 4], 0]);
  });

  it("맡긴 일은 처음부터 굴리기이고, 톡톡으로 시작해 자세가 튀지 않는다", () => {
    const plan = comettoPlan(facts("working", { handed: true }));
    expect(plan).toBe(comettoPlan(facts("working", { forMs: 90_000 })));
    expect(plan.steps[0]?.move).toBe("tap");
  });

  it("승인을 기다리면 궁금 한 번 다음에 쉬고, 30초쯤 뒤에 멈춰 선다", () => {
    expect(told(facts("asking"))).toEqual([["curious", 1], ["idle", 22], "stay"]);
    expect(COMETTO_LAP_MS.idle * 22).toBeGreaterThan(30_000);
    expect(COMETTO_LAP_MS.idle * 22).toBeLessThan(32_000);
  });

  it("앞에 남은 일이 있으면 일하는 것이 아니다: 쉬기로 선다", () => {
    expect(told(facts("waiting"))).toEqual([["idle", 22], "stay"]);
    expect(told(facts("waiting", { handed: true, forMs: 60_000 }))).toEqual([["idle", 22], "stay"]);
  });

  it("끝나면 신남 한 번, 그리고 원래 얼굴", () => {
    expect(told(facts("done"))).toEqual([["excited", 1], "face"]);
  });

  it("막히거나 실패하면 놀람 한 번 다음에 쉰다", () => {
    expect(told(facts("failed"))).toEqual([["surprised", 1], ["idle", 3], "face"]);
  });

  it("처음 만나면 인사 한 번", () => {
    expect(told(facts("hello"))).toEqual([["greeting", 1], "face"]);
  });

  it("쉬기와 굴리기가 바로 이어지는 줄이 없다", () => {
    for (const doing of ["working", "waiting", "asking", "done", "failed", "hello"] as const) {
      for (const handed of [false, true]) {
        const { steps, then } = comettoPlan(facts(doing, { handed }));
        const line = [...steps, ...(typeof then === "number" ? steps.slice(then, then + 1) : [])].map(({ move }) => move);
        const pairs = line.slice(1).map((move, at) => [line[at], move].sort().join());
        expect(pairs).not.toContain("idle,roll");
      }
    }
  });

  it("같은 상황이면 같은 대본이다: 재생기가 하던 것을 잇는다", () => {
    expect(comettoPlan(facts("working", { forMs: 1 }))).toBe(comettoPlan(facts("working", { forMs: 2 })));
  });

  it("다시 물을 때를 말한다: 말로 답하는 중의 20초 하나뿐이다", () => {
    expect(comettoPlanTurnsIn(facts("working", { forMs: 5_000 }))).toBe(15_000);
    for (const given of [facts("working", { forMs: 20_000 }), facts("working", { handed: true }), facts("asking"), facts("waiting"), facts("done")]) {
      expect(comettoPlanTurnsIn(given)).toBeNull();
    }
  });
});

describe("턴에서 읽는 것", () => {
  it("일하는 턴은 일하는 중, 줄 선 턴과 소식이 끊긴 턴은 기다리는 중", () => {
    expect(comettoDoingOf({ state: "working" })).toBe("working");
    expect(comettoDoingOf({ state: "working", server: server({ leaseState: "live" }) })).toBe("working");
    expect(comettoDoingOf({ state: "working", server: server({ leaseState: "stale" }) })).toBe("waiting");
    expect(comettoDoingOf({ state: "queued", server: server({ phase: "queued", queuePosition: 3 }) })).toBe("waiting");
  });

  it("승인을 기다리는 턴만 묻는 중이고, 일시 정지한 턴은 쉰다", () => {
    expect(comettoDoingOf({ state: "awaiting_approval" })).toBe("asking");
    expect(comettoDoingOf({ state: "awaiting_approval", server: server({ phase: "paused" }) })).toBe("waiting");
  });

  it("서버가 진행을 따로 적는 턴이 맡긴 일이다", () => {
    expect(comettoHanded({ state: "working" })).toBe(false);
    expect(comettoHanded({ state: "working", server: server() })).toBe(true);
  });

  it("취소와 모르는 끝에는 신나지도 놀라지도 않는다", () => {
    expect(["succeeded", "failed", "timed_out", "cancelled", undefined].map(comettoEndOf)).toEqual(["done", "failed", "failed", null, null]);
  });
});
