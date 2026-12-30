import { describe, expect, it } from "vitest";
import { lostToEngine } from "./engine-lost.mjs";

const INTERNAL = "Error: page.goto: WebKit encountered an internal error\nCall log:\n  - navigating to …";
const CRASHED = "Error: page.evaluate: Target crashed";
const file = (name: string, ...causes: string[]) => ({
  name,
  status: causes.length > 0 ? "failed" : "passed",
  assertionResults: [{ status: "passed", failureMessages: [] }, ...causes.map((cause) => ({ status: "failed", failureMessages: [cause] }))],
});

describe("엔진 때문에 떨어진 브라우저 시험 파일 (#8126)", () => {
  it("떨어진 까닭이 모두 엔진 쪽인 파일만 고르고, 첫 까닭을 적는다", () => {
    expect(lostToEngine([file("가"), file("나", INTERNAL), file("다", CRASHED, INTERNAL)])).toEqual([
      { file: "나", why: "Error: page.goto: WebKit encountered an internal error" },
      { file: "다", why: CRASHED },
    ]);
  });

  it.each(["AssertionError: expected 'roll' to be 'leave'", "TimeoutError: locator.waitFor: Timeout 30000ms exceeded.", "Error: Test timed out in 60000ms.", ""])(
    "단정 실패와 시간 초과가 하나라도 섞이면 고르지 않는다: %s",
    (cause) => {
      expect(lostToEngine([file("가", cause), file("나", CRASHED, cause)])).toEqual([]);
    }
  );

  it("준비에서 꺼져 시험이 하나도 없는 파일도 고른다. 까닭을 모르면 고르지 않는다", () => {
    expect(lostToEngine([{ name: "가", status: "failed", message: CRASHED, assertionResults: [] }])).toHaveLength(1);
    expect(lostToEngine([{ name: "가", status: "failed", assertionResults: [] }])).toEqual([]);
  });
});
