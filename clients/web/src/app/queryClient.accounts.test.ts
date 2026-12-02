import { describe, expect, it } from "vitest";

import { queryClient, queryClientFor } from "./queryClient";

// ADR-0227 D5 · I-3 · I-4 · I-5 (#6176): 캐시는 칸마다 따로다. 서버가 다른 두 계정은 같은 워크스페이스 id를 가질 수 있다
// (시험용 워크스페이스의 id는 서버마다 같다) — 열쇠가 워크스페이스 id까지만 들어도 서로의 캐시를 읽지 못해야 한다.
const SAME_WS = "00000000-0000-0000-0000-000000000001";
const key = ["channels", SAME_WS] as const;

describe("one query cache per account slot", () => {
  it("slot 1 is the single-login build's own cache, unchanged", () => {
    expect(queryClientFor(1, "g-a")).toBe(queryClient);
  });

  it("two accounts with the same workspace id on different servers do not read each other's cache", () => {
    const serverA = queryClientFor(2, "g-a");
    const serverB = queryClientFor(3, "g-b");
    serverA.setQueryData(key, ["A의 채널"]);
    expect(serverB.getQueryData(key)).toBeUndefined();
    expect(queryClientFor(2, "g-a").getQueryData(key)).toEqual(["A의 채널"]);
  });

  it("an answer that arrives after the switch lands in its own account's cache only", async () => {
    const before = queryClientFor(4, "g-before");
    let answer = (_value: string[]) => {};
    const pending = before.fetchQuery({
      queryKey: key,
      queryFn: () => new Promise<string[]>((resolve) => (answer = resolve)),
    });
    const after = queryClientFor(5, "g-after");
    answer(["앞 계정의 답"]);
    await pending;
    expect(after.getQueryData(key)).toBeUndefined();
    expect(after.getQueryCache().getAll()).toHaveLength(0);
  });

  it("a slot refilled with another account starts from an empty cache (I-5)", () => {
    const first = queryClientFor(6, "g-1");
    first.setQueryData(key, ["앞 계정"]);
    const refilled = queryClientFor(6, "g-2");
    expect(refilled.getQueryData(key)).toBeUndefined();
    expect(first.getQueryData(key)).toBeUndefined();
  });
});
