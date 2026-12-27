import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, MessageQuery } from "../../lib/api";
import { createReconnectResync, readHeldRows, resyncReactionMap, RESYNC_SETTLE_MS } from "./reconnectResync";

// #5885 — 재연결 뒤 다시 읽기의 차례(웹 · 폰이 같이 쓴다). 화면 장면(웹 `useTimeline.reconnectResync.test.tsx`, 폰
// `reconnectResync.test.tsx`)이 「첫 구독 0 · 겹친 재연결 1 · 맞춤 · 복구 안 되면 든 줄 모두」를 지킨다. 여기는 장면이 닿지 않는 갈래만:
// 읽는 **중에** 다시 붙으면 끝난 뒤 한 번 더(그 사이의 변경 · 망이 흔들려 실패한 앞 읽기), 다 읽지 못한 「모두」는 다음으로 넘어감(#8175),
// 든 줄이 멀리 떨어졌을 때 읽는 쪽, 그리고 반응 칩의 차례.

describe("createReconnectResync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("읽는 중에 다시 붙으면 겹쳐 읽지 않고, 끝난 뒤(실패여도) 한 번 더 읽는다", async () => {
    const flights: { resolve: () => void; reject: (e: Error) => void }[] = [];
    const run = vi.fn(
      () =>
        new Promise<boolean>((resolve, reject) => {
          flights.push({ resolve: () => resolve(true), reject });
        })
    );
    const resync = createReconnectResync(run);
    resync.reconnected(true);
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS);
    expect(run).toHaveBeenCalledTimes(1);

    resync.reconnected(true);
    resync.reconnected(true);
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS * 4);
    expect(run).toHaveBeenCalledTimes(1); // 진행 중에는 겹치지 않는다

    flights[0].reject(new Error("망 끊김"));
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS);
    expect(run).toHaveBeenCalledTimes(2); // 한 번 더, 한 번만

    flights[1].resolve();
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS * 4);
    expect(run).toHaveBeenCalledTimes(2);
    resync.dispose();
  });

  it("복구되지 않은 재연결이 하나라도 섞이면 든 줄을 모두 읽고, 다 읽을 때까지 그 말이 남는다 (#8175)", async () => {
    const answers = [false, true, true];
    const asked: boolean[] = [];
    const resync = createReconnectResync(async (whole) => {
      asked.push(whole);
      return answers.shift()!;
    });
    resync.reconnected(false);
    resync.reconnected(true); // 곧이어 복구된 채로 다시 붙어도 앞의 끊김은 그대로다
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS);
    for (let i = 0; i < 2; i += 1) {
      resync.reconnected(true);
      await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS);
    }
    expect(asked).toEqual([true, true, false]);
    resync.dispose();
  });
});

describe("readHeldRows (#8175)", () => {
  const row = (seq: number) => ({ id: String(seq), seq }) as Message;
  /** 글이 `last` 개인 방. 읽은 쪽과 넘겨받은 글을 적는다. */
  function room(last: number, failAt = Infinity) {
    const asked: MessageQuery[] = [];
    const got: number[] = [];
    const fetchPage = async (query: MessageQuery) => {
      asked.push(query);
      if (asked.length >= failAt) throw new Error("망 끊김");
      const newest = Math.min(last, query.before! - 1);
      const count = Math.max(0, Math.min(query.limit!, newest));
      return { messages: Array.from({ length: count }, (_, i) => row(newest - i)) };
    };
    const onPage = (messages: Message[]) => {
      got.push(...messages.map((m) => m.seq));
      return true;
    };
    return { asked, got, fetchPage, onPage };
  }
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

  it("새것부터 200개씩 읽고, 멀리 떨어진 줄까지의 사이는 읽지 않는다", async () => {
    const r = room(5000);
    expect(await readHeldRows([3, ...range(4700, 5000)], r.fetchPage, r.onPage)).toBe(true);
    expect(r.asked).toEqual([
      { before: 5001, limit: 200 },
      { before: 4801, limit: 200 },
      { before: 4, limit: 1 },
    ]);
    for (const seq of [3, 4700, 5000]) expect(r.got).toContain(seq);
  });

  it("든 줄이 없으면 읽지 않고, 읽지 못했거나 대화를 떠났으면 다 읽었다고 하지 않는다", async () => {
    const empty = room(10);
    expect(await readHeldRows([], empty.fetchPage, empty.onPage)).toBe(true);
    expect(empty.asked).toEqual([]);
    const broken = room(500, 2);
    expect(await readHeldRows(range(1, 500), broken.fetchPage, broken.onPage)).toBe(false);
    expect(broken.got).toHaveLength(200);
    const left = room(500);
    expect(await readHeldRows(range(1, 500), left.fetchPage, () => false)).toBe(false);
    expect(left.asked).toHaveLength(1);
  });
});

describe("resyncReactionMap", () => {
  it("스냅샷이 이기되, 남은 칩은 지금 차례를 지키고 같으면 같은 객체다", () => {
    const current = { m1: { "👍": ["b", "a"], "🎉": ["a"] } };
    expect(resyncReactionMap(current, { M1: { "🎉": ["A"], "👍": ["A", "B"] } })).toBe(current);
    const next = resyncReactionMap(current, { M1: { "🎉": ["A"], "👍": ["A", "C"] } });
    expect(Object.keys(next.m1)).toEqual(["👍", "🎉"]);
    expect(next.m1["👍"]).toEqual(["a", "c"]);
    expect(next.m1["🎉"]).toBe(current.m1["🎉"]);
  });
});
