import { describe, expect, it } from "vitest";

import { withRotationLock, type RotationLockEnv } from "./rotationLock";

// ADR-0227 D2 · 마3-7 (#6176): 토큰 돌려 쓰기 잠금은 칸마다. 첫 칸의 잠금 이름 · 임대 열쇠는 앞 판과 글자째 같아서
// 앞 판 탭과 새 판 탭이 같이 떠 있어도 첫 계정의 돌리기는 한 번에 하나다. 이름은 일부러 글자로 적는다(상수를 가져오지 않는다).
const SINGLE_LOGIN_LOCK = "momo.session.rotation";
const SINGLE_LOGIN_LEASE = "momo.session.rotationLease.v1";

/** navigator.locks 처럼 이름마다 배타적인, 차례대로 푸는 잠금. */
function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>();
  const requested: string[] = [];
  return {
    requested,
    request<T>(name: string, _options: unknown, callback: () => Promise<T>): Promise<T> {
      requested.push(name);
      const before = tails.get(name) ?? Promise.resolve();
      const run = before.then(callback, callback);
      tails.set(name, run.catch(() => {}));
      return run;
    },
  };
}

function envWith(locks: ReturnType<typeof fakeLocks>): RotationLockEnv {
  return { locks: () => locks, storage: () => null, now: () => Date.now(), sleep: async () => {} };
}

function deferred() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe("rotation lock per account slot", () => {
  it("slot 1 asks for the single-login build's lock by its exact name; slot 2 for its own", async () => {
    const locks = fakeLocks();
    await withRotationLock(async () => {}, envWith(locks), 1);
    await withRotationLock(async () => {}, envWith(locks), 2);
    expect(locks.requested).toEqual([SINGLE_LOGIN_LOCK, "momo.session.rotation.slot2"]);
  });

  it("two accounts rotate side by side; the same account's rotations queue", async () => {
    const locks = fakeLocks();
    const order: string[] = [];
    const first = deferred();
    const a1 = withRotationLock(async () => {
      order.push("a1 start");
      await first.opened;
      order.push("a1 end");
    }, envWith(locks), 1);
    const b = withRotationLock(async () => {
      order.push("b");
    }, envWith(locks), 2);
    const a2 = withRotationLock(async () => {
      order.push("a2");
    }, envWith(locks), 1);
    await b;
    // Slot 2 did not wait for slot 1's rotation in flight; slot 1's second one did.
    expect(order).toEqual(["a1 start", "b"]);
    first.open();
    await Promise.all([a1, a2]);
    expect(order).toEqual(["a1 start", "b", "a1 end", "a2"]);
  });

  it("a single-login tab and this build's slot 1 never rotate at the same time", async () => {
    const locks = fakeLocks();
    const order: string[] = [];
    const held = deferred();
    // The single-login build's tab: same origin, same Locks API, its own literal name.
    const oldTab = locks.request(SINGLE_LOGIN_LOCK, { mode: "exclusive" }, async () => {
      order.push("old start");
      await held.opened;
      order.push("old end");
    });
    const newTab = withRotationLock(async () => {
      order.push("new");
    }, envWith(locks), 1);
    await Promise.resolve();
    expect(order).toEqual(["old start"]);
    held.open();
    await Promise.all([oldTab, newTab]);
    expect(order).toEqual(["old start", "old end", "new"]);
  });

  it("the lease fallback: slot 1 writes the single-login lease key, slot 2 its own", async () => {
    const written: string[] = [];
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        written.push(key);
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    } as unknown as Storage;
    const env: RotationLockEnv = { locks: () => null, storage: () => storage, now: () => 0, sleep: async () => {} };
    await withRotationLock(async () => {}, env, 1);
    await withRotationLock(async () => {}, env, 2);
    expect([...new Set(written)]).toEqual([SINGLE_LOGIN_LEASE, "momo.session.rotationLease.v1.slot2"]);
  });
});
