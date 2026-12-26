import { describe, expect, it } from "vitest";
import {
  beginWait,
  turnWait,
  WAIT_LEAVE_MS,
  WAIT_PLAY,
  WAIT_PLAY_MS,
  WAIT_SHOW_MS,
  WAIT_SLOW_MS,
  WAIT_WORDS,
  waitView,
  type Wait,
} from "./ladder";
import { COMETTO_LAP_MS } from "../cometto/motion";

// 기다림의 차례 (#8097, 확정 시안 logo-motion B). 표의 줄마다 하나씩 잰다.

const T0 = 10_000;
const on = { offline: false, ready: false };
const cut = { offline: true, ready: false };
const done = { offline: false, ready: true };
const at = (wait: Wait, ms: number) => waitView(wait, T0 + ms);

describe("기다림의 차례", () => {
  it("0.3초까지는 아무것도 없고, 언제 다시 볼지를 말한다", () => {
    const wait = beginWait(T0);
    expect(at(wait, 0)).toEqual({ act: "none", word: null, next: WAIT_SHOW_MS });
    expect(at(wait, 299).act).toBe("none");
  });

  it("0.3초부터 별을 굴린다", () => {
    expect(at(beginWait(T0), 300)).toEqual({ act: "roll", word: null, next: WAIT_PLAY_MS });
  });

  it("0.3초 안에 끝나면 로더가 한 번도 서지 않는다", () => {
    const wait = turnWait(beginWait(T0), T0 + 290, done);
    for (const ms of [290, 300, 400, 600, 5_000]) expect(at(wait, ms)).toEqual({ act: "none", word: null, next: null });
  });

  it("선 지 3초가 되면 논다: 궁금 → 톡톡 두 번 → 굴리기 두 번", () => {
    const wait = beginWait(T0);
    expect(at(wait, 300 + 2_999).act).toBe("roll");
    expect(at(wait, 300 + 3_000).act).toBe("play");
    expect(WAIT_PLAY).toEqual([
      { move: "curious", laps: 1 },
      { move: "tap", laps: 2 },
      { move: "roll", laps: 2 },
    ]);
    // 굴리기 두 바퀴가 끝나는 자리가 3초와 40ms 안쪽이라, 재생기가 바퀴를 끊지 않고 이어 갈 수 있다.
    expect(COMETTO_LAP_MS.roll * 2 - WAIT_PLAY_MS).toBe(40);
  });

  it("6.5초부터 「연결이 느려요」 한 줄이 선다", () => {
    const wait = beginWait(T0);
    expect(at(wait, 6_499).word).toBeNull();
    expect(at(wait, 6_500)).toEqual({ act: "play", word: "slow", next: null });
    expect(WAIT_WORDS.slow).toEqual({ title: "connection.wait.slow" });
  });

  it("끊기면 서서 멈추고 소식을 기다린다", () => {
    const wait = turnWait(beginWait(T0), T0 + 2_000, cut);
    expect(at(wait, 2_000)).toEqual({ act: "off", word: "offline", next: null });
    expect(at(wait, 60_000).act).toBe("off");
    expect(WAIT_WORDS.offline).toEqual({ title: "connection.card.offlineTitle", detail: "connection.wait.offlineDetail" });
  });

  it("처음부터 끊겨 있어도 0.3초는 비운다", () => {
    const wait = beginWait(T0, { offline: true });
    expect(at(wait, 0)).toEqual({ act: "none", word: null, next: 300 });
    expect(at(wait, 300).act).toBe("off");
  });

  it("다시 붙으면 「다시 연결됐어요」라고 말하고 시계를 처음부터 다시 돌린다", () => {
    const wait = turnWait(turnWait(beginWait(T0), T0 + 2_000, cut), T0 + 9_000, on);
    expect(at(wait, 9_000)).toEqual({ act: "roll", word: "back", next: WAIT_PLAY_MS });
    expect(at(wait, 9_000 + WAIT_PLAY_MS)).toMatchObject({ act: "play", word: "back" });
    expect(at(wait, 9_000 + WAIT_SLOW_MS).word).toBe("slow");
  });

  it("끊김을 보이기 전에 다시 붙었으면 다시 연결됐다고 말하지 않는다", () => {
    const wait = turnWait(turnWait(beginWait(T0), T0 + 50, cut), T0 + 200, on);
    expect(at(wait, 400)).toMatchObject({ act: "roll", word: null });
  });

  it("준비되면 되풀이를 기다리지 않고 0.3초 안에 물러난다", () => {
    const wait = turnWait(beginWait(T0), T0 + 4_100, done);
    expect(at(wait, 4_100)).toEqual({ act: "leave", word: null, next: WAIT_LEAVE_MS });
    expect(at(wait, 4_100 + 299).act).toBe("leave");
    expect(at(wait, 4_100 + 300)).toEqual({ act: "none", word: null, next: null });
    expect(WAIT_LEAVE_MS).toBeLessThanOrEqual(300);
    // 물러나는 동안에는 바뀌지 않는다.
    expect(turnWait(wait, T0 + 4_200, cut)).toBe(wait);
  });

  it("서 있던 그림을 이어받으면 0.3초를 비우지 않고, 곧바로 준비돼도 물러나는 모습을 보인다", () => {
    const wait = beginWait(T0, { carried: true });
    expect(at(wait, 0).act).toBe("roll");
    expect(at(turnWait(wait, T0 + 80, done), 80).act).toBe("leave");
  });

  it("바뀐 소식이 없으면 같은 값이다", () => {
    const wait = beginWait(T0);
    expect(turnWait(wait, T0 + 10, on)).toBe(wait);
  });
});
