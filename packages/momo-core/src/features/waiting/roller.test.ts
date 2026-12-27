import { describe, expect, it } from "vitest";
import { COMETTO_LAP_MS, COMETTO_LINES, COMETTO_SHEET } from "../cometto/motion";
import type { Track } from "./curves";
import {
  FLOOR,
  FLOOR_TRACKS,
  frameTracks,
  HOP_TRACK,
  LAND_TRACK,
  LEAP,
  LEAP_TRACKS,
  LEAVE,
  PULL,
  ROLL_LAPS,
  rolledMs,
  SIGH,
  SWAY,
} from "./roller";

// 별을 굴리는 코메토의 선 (#8097). 시안의 식을 여기서 한 번 더 계산해 견준다: 선을 고치면 시안과 갈라진 것이 드러난다.

/** 선 위의 값. 같은 자리에 점이 둘이면 뒤의 값이다. */
function read(track: Track, at: number): number {
  let value = track[0]![1];
  for (let step = 1; step < track.length; step += 1) {
    const [from, a] = track[step - 1]!;
    const [to, b] = track[step]!;
    if (at >= to) value = b;
    else if (at >= from) return to === from ? b : a + ((b - a) * (at - from)) / (to - from);
  }
  return value;
}
const everyTrack: [string, Track][] = [
  ...FLOOR_TRACKS.flatMap(({ x, ink }, order): [string, Track][] => [[`점선 ${order} 자리`, x], [`점선 ${order} 진하기`, ink]]),
  ["굴리기 가로", frameTracks("roll", ROLL_LAPS).column],
  ["굴리기 세로", frameTracks("roll", ROLL_LAPS).row],
  ["궁금 가로", frameTracks("curious").column],
  ["폴짝", HOP_TRACK],
  ["내려앉기", LAND_TRACK],
  ...Object.entries(LEAVE).map(([name, track]): [string, Track] => [name, track]),
  ...Object.entries(LEAP_TRACKS).map(([name, track]): [string, Track] => [`뛰어들기 ${name}`, track]),
  ...(["bodyX", "ballX", "ballTurn", "ballInk"] as const).map((name): [string, Track] => [name, PULL[name]]),
  ...(["turn", "lag", "lift"] as const).map((name): [string, Track] => [name, SWAY[name]]),
  ["숨", SIGH.track],
];

describe("별을 굴리는 코메토의 선", () => {
  it("모든 선은 0에서 시작해 1에서 끝나고 거꾸로 가지 않는다 — 네이티브 드라이버와 브라우저가 둘 다 받는 꼴이다", () => {
    expect(everyTrack.length).toBeGreaterThan(20);
    for (const [name, track] of everyTrack) {
      expect(track[0]![0], name).toBe(0);
      expect(track[track.length - 1]![0], name).toBeCloseTo(1, 9);
      track.forEach(([at, value], step) => {
        expect(Number.isFinite(value) && !Object.is(value, -0), `${name} ${step}`).toBe(true);
        if (step > 0) expect(at, `${name} ${step}`).toBeGreaterThanOrEqual(track[step - 1]![0]);
      });
    }
  });

  it("그림의 칸은 장마다 제 시간만큼 서 있다", () => {
    const { column, row } = frameTracks("roll", 2);
    const all = COMETTO_LAP_MS.roll * 2;
    let at = 0;
    for (let lap = 0; lap < 2; lap += 1) {
      for (const { frame, ms } of COMETTO_LINES.roll) {
        for (const inside of [1, ms / 2, ms - 1]) {
          expect(-read(column, (at + inside) / all)).toBeCloseTo(frame % 4, 9);
          expect(-read(row, (at + inside) / all)).toBeCloseTo(Math.floor(frame / 4), 9);
        }
        at += ms;
      }
    }
    expect(at).toBe(3_040);
  });

  it("바닥은 별을 굴리는 칸에서만 흐른다", () => {
    const starts = COMETTO_SHEET.roll.ms.reduce<number[]>((all, ms) => [...all, all[all.length - 1]! + ms], [0]);
    expect(rolledMs(starts[6]!)).toBe(730);
    expect(rolledMs(starts[9]!)).toBe(730);
    expect(rolledMs(COMETTO_LAP_MS.roll)).toBe(1_090);
    const { x } = FLOOR_TRACKS[2]!;
    const all = COMETTO_LAP_MS.roll * ROLL_LAPS;
    expect(read(x, (starts[6]! + 1) / all)).toBeCloseTo(read(x, (starts[9]! - 1) / all), 6);
  });

  it("점선은 시안의 식대로 흐르고(빠르기 1.4% 안쪽), 한 토막이 끝나는 자리에 이음새가 없다", () => {
    const all = COMETTO_LAP_MS.roll * ROLL_LAPS;
    FLOOR_TRACKS.forEach(({ x, ink }, order) => {
      for (const ms of [0, 400, 900, 1_400, 2_000]) {
        const place = (((rolledMs(ms) / 1_000) * 0.62 + order / 4) % 1) + 0;
        const near = Math.abs(read(x, ms / all) - (place - 0.5) * FLOOR.width);
        // 끝에서 다시 들어오는 순간에는 반대쪽 끝이 답일 수 있고, 그때는 보이지 않는다.
        if (Math.min(place, 1 - place) > 0.03) expect(near, `${order} ${ms}`).toBeLessThan(0.02);
      }
      expect(read(ink, 1)).toBeCloseTo(ink[0]![1], 6);
      if (order > 0) expect(x[x.length - 1]![1]).toBeCloseTo(x[0]![1], 6);
      for (const [, value] of ink) expect(value).toBeGreaterThanOrEqual(0);
    });
    // 멈춘 첫 장면: 가운데의 긴 토막 하나와 양옆의 짧은 토막 둘이 보인다. 켜는 화면의 그림이 이 자리다.
    expect(FLOOR_TRACKS.map(({ x, ink, wide }) => [x[0]![1], ink[0]![1], wide])).toEqual([
      [-0.525, 0, 1],
      [-0.2625, 0.8, 0.55],
      [0, 0.8, 1],
      [0.2625, 0.8, 0.55],
    ]);
  });

  it("뛰어드는 길은 로더의 자리에서 떠나 단추의 가운데에 꼭 앉는다", () => {
    const { across, down, up, scale, turn } = LEAP_TRACKS;
    const seat = { x: 25, y: 373 };
    const at = (time: number) => [seat.x * read(across, time), seat.y * read(down, time) - read(up, time), read(scale, time), read(turn, time)];
    expect(at(0)).toEqual([0, 0, 1, 0]);
    expect(at(1)).toEqual([25, 373, LEAP.scale, 0]);
    // 떠날 때 먼저 솟는다.
    expect(at(0.25)[1]).toBeLessThan(-30);
    expect(LEAP.delayMs + LEAP.ms).toBe(460);
  });

  it("당긴 만큼 별이 굴러와, 새로고침이 서는 자리에서 코메토가 짚은 그림으로 바뀐다", () => {
    expect(read(PULL.ballX, 0)).toBeCloseTo(-1.7, 6);
    expect(read(PULL.ballX, 1)).toBeCloseTo(0, 6);
    expect(read(PULL.ballInk, 0.5)).toBe(1);
    expect(read(PULL.ballInk, 0.97)).toBe(0);
    expect(read(PULL.bodyX, 0.5)).toBeCloseTo(0, 6);
    // 미끄러지지 않고 구른다: 간 거리만큼 돈다.
    const turn = read(PULL.ballTurn, 0.5) * (Math.PI / 180) * (0.282 / 2);
    expect(turn).toBeCloseTo(read(PULL.ballX, 0.5), 3);
  });
});
