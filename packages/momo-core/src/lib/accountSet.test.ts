import { describe, expect, it } from "vitest";

import {
  AccountOriginRefused,
  admitAccountOrigin,
  dropRow,
  freeSlot,
  markRemoving,
  orphanSlots,
  parseLedger,
  placeAccount,
  reconcileFirstSlot,
  serializeLedger,
  slotScopedName,
  type AccountLedger,
  type LedgerRow,
} from "./accountSet";

// ADR-0227 D1 · D3 · I-5 · I-6 · I-15 (#6176). 가상 서버·워크스페이스만 쓴다.
const A = "https://a.test";
const B = "https://b.test";
const WS = "00000000-0000-0000-0000-0000000000a1";
const WS2 = "00000000-0000-0000-0000-0000000000a2";
const fresh = { generation: "g-new", nowMs: 1000 };

function row(slot: number, over: Partial<LedgerRow> = {}): LedgerRow {
  return {
    slot,
    generation: `g${slot}`,
    origin: A,
    workspaceId: WS,
    memberId: `m${slot}`,
    addedAtMs: slot,
    state: "ok",
    ...over,
  };
}

function ledger(...rows: LedgerRow[]): AccountLedger {
  return { version: 1, rows, lastSlot: rows[0]?.slot ?? null };
}

describe("slot names", () => {
  it("slot 1 keeps the single-login name byte for byte; slots 2..9 carry their number", () => {
    expect(slotScopedName("momo.web.session.v1", 1)).toBe("momo.web.session.v1");
    expect(slotScopedName("momo.session.rotation", 1)).toBe("momo.session.rotation");
    expect(slotScopedName("momo.session.rotation", 2)).toBe("momo.session.rotation.slot2");
    expect(slotScopedName("momo.session.rotation", 9)).toBe("momo.session.rotation.slot9");
  });

  it.each([0, 10, -1, 1.5, Number.NaN, "2" as unknown as number])("refuses %s as a slot", (bad) => {
    expect(() => slotScopedName("x", bad)).toThrow(RangeError);
  });
});

describe("I-15 — one origin per ledger in stage 1", () => {
  it("admits the first account's origin and the same origin again", () => {
    expect(admitAccountOrigin(null, `${A}/api`)).toBe(A);
    expect(admitAccountOrigin(ledger(row(1)), A)).toBe(A);
  });

  it("refuses another origin before any credential leaves", () => {
    expect(() => admitAccountOrigin(ledger(row(1)), B)).toThrow(AccountOriginRefused);
    // Same host, another port or scheme is another origin.
    expect(() => admitAccountOrigin(ledger(row(1)), "https://a.test:8443")).toThrow(AccountOriginRefused);
    expect(() => admitAccountOrigin(ledger(row(1)), "http://a.test")).toThrow(AccountOriginRefused);
    expect(() => admitAccountOrigin(null, "/relative")).toThrow(AccountOriginRefused);
  });
});

describe("placing a sign-in (D1)", () => {
  it("the same account is switched to, another member of the same place replaces, else a free slot", () => {
    const l = ledger(row(1), row(2, { workspaceId: WS2 }));
    expect(placeAccount(l, { origin: A, workspaceId: WS.toUpperCase(), memberId: "M1" })).toEqual({ kind: "existing", slot: 1 });
    expect(placeAccount(l, { origin: A, workspaceId: WS2, memberId: "other" })).toEqual({ kind: "replace", slot: 2 });
    expect(placeAccount(l, { origin: A, workspaceId: "ws-3", memberId: "m" })).toEqual({ kind: "new", slot: 3 });
  });

  it("a slot being erased keeps its number until its line is dropped (I-5)", () => {
    const l = markRemoving(ledger(row(1), row(2)), 2);
    expect(freeSlot(l)).toBe(3);
    expect(freeSlot(dropRow(l, 2))).toBe(2);
  });

  it("nine accounts is full", () => {
    const l = ledger(...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((slot) => row(slot, { workspaceId: `ws${slot}` })));
    expect(placeAccount(l, { origin: A, workspaceId: "ws-new", memberId: "m" })).toEqual({ kind: "full" });
  });
});

describe("D3 — reconciling with the first slot's entry", () => {
  it("no ledger + a stored sign-in: one line for slot 1 and nothing else (I-6 · I-7)", () => {
    const out = reconcileFirstSlot(null, { kind: "present", identity: { origin: A, workspaceId: WS, memberId: "m1" } }, fresh);
    expect(out.erase).toEqual([]);
    expect(out.ledger?.rows).toEqual([
      { slot: 1, generation: "g-new", origin: A, workspaceId: WS, memberId: "m1", addedAtMs: 1000, state: "ok" },
    ]);
    expect(out.ledger?.lastSlot).toBe(1);
  });

  it("an unreadable entry is not absence: nothing changes, nothing is erased", () => {
    const out = reconcileFirstSlot(ledger(row(1), row(2)), { kind: "unreadable" }, fresh);
    expect(out).toEqual({ ledger: null, erase: [] });
  });

  it("slot 1 gone with no removing mark = the single-login build signed out: every slot goes", () => {
    const out = reconcileFirstSlot(ledger(row(1), row(2), row(5)), { kind: "absent" }, fresh);
    expect(out.erase).toEqual([1, 2, 5]);
    expect(out.ledger?.rows).toEqual([]);
  });

  it("slot 1 gone while marked removing = this build stopped mid-erase: the other slots stay", () => {
    const out = reconcileFirstSlot(markRemoving(ledger(row(1), row(2), row(5)), 1), { kind: "absent" }, fresh);
    expect(out.erase).toEqual([1]);
    expect(out.ledger?.rows.map((r) => r.slot)).toEqual([2, 5]);
  });

  it("slot 1 now names another account on the same server: slot 1 follows, a slot of the same place is emptied", () => {
    const l = ledger(row(1), row(2, { workspaceId: WS2 }), row(3, { workspaceId: "ws-3" }));
    const out = reconcileFirstSlot(l, { kind: "present", identity: { origin: A, workspaceId: WS2, memberId: "m9" } }, fresh);
    expect(out.erase).toEqual([2]);
    expect(out.ledger?.rows.map((r) => [r.slot, r.workspaceId, r.memberId, r.generation])).toEqual([
      [1, WS2, "m9", "g-new"],
      [3, "ws-3", "m3", "g3"],
    ]);
  });

  it("slot 1 now names an account on another origin: slots 2..9 are all erased (I-15)", () => {
    const l = ledger(row(1), row(2, { workspaceId: WS2 }), row(4, { workspaceId: "ws-4" }));
    const out = reconcileFirstSlot(l, { kind: "present", identity: { origin: B, workspaceId: WS, memberId: "m9" } }, fresh);
    expect(out.erase).toEqual([2, 4]);
    expect(out.ledger?.rows.map((r) => [r.slot, r.origin])).toEqual([[1, B]]);
  });

  it("slot 1's origin is written by a sign-in only: the same account read under another server keeps its line and pin (I-1)", () => {
    const l = ledger(row(1), row(2, { workspaceId: WS2 }));
    const moved = { kind: "present" as const, identity: { origin: B, workspaceId: WS, memberId: "M1" } };
    expect(reconcileFirstSlot(l, moved, fresh)).toEqual({ ledger: null, erase: [] });
    expect(reconcileFirstSlot(l, moved, fresh, true)).toEqual({ ledger: null, erase: [] });
    // A sign-in this run made on that server is what moves the line.
    const signedIn = reconcileFirstSlot(l, moved, fresh, false, true);
    expect(signedIn.ledger?.rows.map((r) => [r.slot, r.origin])).toEqual([[1, B]]);
    expect(signedIn.erase).toEqual([2]);
  });

  it("slot 1 waiting for a sign-in again (its refresh was refused) keeps its line and the others", () => {
    const out = reconcileFirstSlot(ledger(row(1, { state: "reauth" }), row(2)), { kind: "absent" }, fresh);
    expect(out).toEqual({ ledger: null, erase: [] });
  });

  it("the same account signing in again after a refused refresh is usable again, same generation", () => {
    const out = reconcileFirstSlot(ledger(row(1, { state: "reauth" }), row(2)), { kind: "present", identity: { origin: A, workspaceId: WS, memberId: "m1" } }, fresh);
    expect(out.erase).toEqual([]);
    expect(out.ledger?.rows.map((r) => [r.slot, r.state, r.generation])).toEqual([
      [1, "ok", "g1"],
      [2, "ok", "g2"],
    ]);
  });

  it("the same account in slot 1 leaves everything as it is", () => {
    const out = reconcileFirstSlot(ledger(row(1), row(2)), { kind: "present", identity: { origin: A, workspaceId: WS, memberId: "m1" } }, fresh);
    expect(out).toEqual({ ledger: null, erase: [] });
  });
});

describe("D3 — sweeping slots with no line", () => {
  it("erases listed-nowhere slots 2..9 that are present; never slot 1, never an unreadable one", () => {
    const probes = new Map<number, "present" | "absent" | "unreadable">([
      [1, "present"],
      [2, "present"],
      [3, "present"],
      [4, "unreadable"],
      [5, "absent"],
    ]);
    expect(orphanSlots(ledger(row(1), row(2)), probes)).toEqual([3]);
    // No ledger at all (first launch of this build): slot 1 is still not swept.
    expect(orphanSlots(null, probes)).toEqual([2, 3]);
  });
});

describe("ledger record", () => {
  it("round-trips and rejects a record that names a slot twice or a slot out of range", () => {
    const l = ledger(row(1), row(2));
    expect(parseLedger(serializeLedger(l))).toEqual(l);
    expect(parseLedger(JSON.stringify({ version: 1, rows: [row(1), row(1)], lastSlot: 1 }))).toBeNull();
    expect(parseLedger(JSON.stringify({ version: 1, rows: [row(10)], lastSlot: null }))).toBeNull();
    expect(parseLedger("not json")).toBeNull();
  });
});

// 수리 3회차 (#6176, 보안 r3 S12): 줄의 base가 그 줄의 origin 밖이면 길을 정하는 데 쓰지 않는다 — 버리고 읽는다.
describe("a line's base is trusted only under the line's own origin", () => {
  it("a base on another origin is dropped, one on the line's origin is kept", () => {
    const raw = (base: string) => serializeLedger(ledger({ ...row(1), base } as LedgerRow));
    expect(parseLedger(raw("https://evil.test/api"))?.rows[0]?.base).toBeUndefined();
    expect(parseLedger(raw(`${A}/api`))?.rows[0]?.base).toBe(`${A}/api`);
  });
});
