import { describe, expect, it } from "vitest";
import cases from "./__fixtures__/runCases.json";
import {
  addRun, afterAnswer, appRunsStep, leftoverCounts, mayResend, runDay, takeBatch, trimBatch,
  type AppRunEnd, type AppRunLine,
} from "./model";

const TODAY = "2026-12-24";
const NOW = Date.parse(`${TODAY}T12:00:00Z`);
const ID = "3f0e6a52-9a0b-4c7e-8d11-5b2f7c9e4a10";
const HOUR = 3_600_000;

function line(over: Partial<AppRunLine> = {}): AppRunLine {
  return {
    day: TODAY, surface: "ios", appVersion: "0.1.52", build: "3120",
    sessions: 1, crashed: 0, endedUnknown: 0, screenLost: 0, ...over,
  };
}
const ended = (one: AppRunLine) => one.crashed + one.endedUnknown + one.screenLost;
const sum = (lines: readonly AppRunLine[], of: (one: AppRunLine) => number) => lines.reduce((all, one) => all + of(one), 0);
/** 오늘에서 `back` 일 앞. */
const dayAgo = (back: number) => new Date(NOW - back * 24 * HOUR).toISOString().slice(0, 10);

// 이 표는 폰의 Swift(`momo-app-runs-native/sim-check`)도 그대로 읽는다. 여기서 고치면 두 쪽이 함께 바뀐다.
describe("한 번을 하루 줄에 적는 규칙", () => {
  it.each(cases.runDays)("$why", ({ startedAt, endedAt, ranForSeconds, day }) => {
    expect(runDay({ startedAt: Date.parse(startedAt), endedAt: Date.parse(endedAt), ranForMs: ranForSeconds * 1000 })).toBe(day);
  });
  it.each(cases.leftovers)("남은 표지: $why", ({ day, today, counts }) => {
    expect(leftoverCounts(day, today)).toBe(counts);
  });
  it.each(cases.adds)("$why", ({ runs, lines }) => {
    const all = runs.reduce<AppRunLine[]>((known, run) => addRun(known, { surface: "ios", ...run, end: run.end as AppRunEnd }), []);
    expect(all).toEqual(lines.map((want) => line(want)));
  });
  it("까닭은 하나씩 제 칸에 붙는다", () => {
    const ends: AppRunEnd[] = ["ended", "crashed", "endedUnknown", "screenLost"];
    const [one] = ends.reduce<AppRunLine[]>((known, end) => addRun(known, { ...line(), end }), []);
    expect(one).toEqual(line({ sessions: 4, crashed: 1, endedUnknown: 1, screenLost: 1 }));
  });
});

describe("묶음 만들기", () => {
  it("보낼 것이 없으면 묶음도 없다", () => {
    expect(takeBatch([], TODAY, ID)).toBeNull();
    expect(takeBatch([line({ sessions: 0 })], TODAY, ID)).toBeNull();
  });

  it("오래된 날부터 많아야 14줄이다", () => {
    const lines = Array.from({ length: 20 }, (_, at) => line({ day: dayAgo(at % 14), build: String(3100 + at) }));
    const taken = takeBatch(lines, TODAY, ID)!;
    expect(taken.batch).toBe(ID);
    expect(taken.lines).toHaveLength(14);
    expect(taken.lines.map((one) => one.day)).toEqual([...taken.lines.map((one) => one.day)].sort());
    expect(taken.lines[0].day).toBe(dayAgo(13));
  });

  it("합은 200까지이고, 넘는 줄은 갈라서 담는다", () => {
    const taken = takeBatch([line({ day: dayAgo(1), sessions: 150 }), line({ sessions: 90, endedUnknown: 60 })], TODAY, ID)!;
    expect(taken.lines.map((one) => one.sessions)).toEqual([150, 50]);
    expect(taken.lines[1].endedUnknown).toBe(50);
  });

  it("묶음을 되풀이해 만들면 하나도 잃지 않고, 어느 조각도 꺼진 수가 쓴 횟수를 넘지 않는다", () => {
    let left = [
      line({ day: dayAgo(3), surface: "macos", sessions: 333, crashed: 120, endedUnknown: 100, screenLost: 113 }),
      ...Array.from({ length: 30 }, (_, at) => line({ day: dayAgo(at % 3), build: String(at + 1), sessions: 17, endedUnknown: at % 18 })),
    ];
    const whole = { sessions: sum(left, (one) => one.sessions), ended: sum(left, ended) };
    const sent: AppRunLine[] = [];
    for (let turn = 0; left.length > 0; turn += 1) {
      expect(turn).toBeLessThan(20);
      const taken = takeBatch(left, TODAY, ID)!;
      expect(taken.lines.length).toBeLessThanOrEqual(14);
      expect(sum(taken.lines, (one) => one.sessions)).toBeLessThanOrEqual(200);
      for (const part of taken.lines) {
        expect(ended(part)).toBeLessThanOrEqual(part.sessions);
        left = left.flatMap((one) => {
          if (one.day !== part.day || one.build !== part.build || one.surface !== part.surface) return [one];
          const rest = {
            ...one, sessions: one.sessions - part.sessions, crashed: one.crashed - part.crashed,
            endedUnknown: one.endedUnknown - part.endedUnknown, screenLost: one.screenLost - part.screenLost,
          };
          expect(ended(rest)).toBeLessThanOrEqual(rest.sessions);
          return rest.sessions === 0 ? [] : [rest];
        });
      }
      sent.push(...taken.lines);
    }
    expect({ sessions: sum(sent, (one) => one.sessions), ended: sum(sent, ended) }).toEqual(whole);
  });

  it("서버가 거절할 줄은 담지 않는다: 하나가 틀리면 나머지까지 버려진다", () => {
    const wrong = [
      line({ day: dayAgo(15) }),
      line({ day: dayAgo(-2) }),
      line({ appVersion: "0.1.52-dev" }),
      line({ build: "" }),
      line({ build: "1".repeat(33) }),
      line({ sessions: 1, crashed: 1, endedUnknown: 1 }),
    ];
    expect(takeBatch(wrong, TODAY, ID)).toBeNull();
    const edges = [line({ day: dayAgo(14) }), line({ day: dayAgo(-1) })];
    expect(takeBatch([...wrong, ...edges], TODAY, ID)!.lines).toEqual(edges);
  });
});

describe("못 보낸 묶음", () => {
  const pending = { batch: ID, lines: [line({ day: dayAgo(14) }), line()] };

  it("14일이 넘은 줄을 빼도 batch는 그대로다", () => {
    expect(trimBatch(pending, TODAY)).toBe(pending);
    expect(trimBatch(pending, dayAgo(-1))).toEqual({ batch: ID, lines: [line()] });
    expect(trimBatch(pending, dayAgo(-15))).toBeNull();
  });

  it.each([
    [204, "counted"], [404, "notTaken"], [400, "refused"], [413, "refused"],
    [429, "later"], [500, "later"], [502, "later"], [503, "later"], [401, "later"], [403, "later"], [200, "later"], [null, "later"],
  ] as const)("%s → %s", (status, kind) => {
    expect(afterAnswer({ status }, NOW).kind).toBe(kind);
  });

  it("서버가 말한 때까지 기다리고, 말이 없으면 다음에 앞에 올 때 간다", () => {
    expect(afterAnswer({ status: 429, retryAfterSeconds: 90 }, NOW)).toEqual({ kind: "later", notBefore: NOW + 90_000 });
    expect(afterAnswer({ status: 503 }, NOW)).toEqual({ kind: "later", notBefore: null });
    expect(afterAnswer({ status: 429, retryAfterSeconds: 9_999_999 }, NOW)).toEqual({ kind: "later", notBefore: NOW + 24 * HOUR });
    expect(mayResend(null, NOW)).toBe(true);
    expect(mayResend(NOW + 1, NOW)).toBe(false);
    expect(mayResend(NOW, NOW)).toBe(true);
    // 적어 둔 뒤에 시계가 거꾸로 갔다.
    expect(mayResend(NOW + 24 * HOUR, NOW)).toBe(false);
    expect(mayResend(NOW + 24 * HOUR + 1, NOW)).toBe(true);
  });
});

describe("지금 할 일", () => {
  it.each([
    [{ on: true, takes: true, told: true }, "send"],
    [{ on: true, takes: true, told: false }, "tell"],
    [{ on: true, takes: false, told: true }, "drop"],
    [{ on: true, takes: false, told: false }, "drop"],
    [{ on: true, takes: null, told: true }, "rest"],
    [{ on: true, takes: null, told: false }, "rest"],
    [{ on: false, takes: true, told: true }, "rest"],
    [{ on: false, takes: false, told: true }, "rest"],
  ] as const)("%o → %s", (at, step) => {
    expect(appRunsStep(at)).toBe(step);
  });
});
