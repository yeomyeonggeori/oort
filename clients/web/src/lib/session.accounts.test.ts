// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// =============================================================================
// ADR-0227 마3 (#6176) — 계정 묶음의 웹 저장소.
//   I-6 · 마3-8   로그인이 하나면 기존 열쇠의 값은 바이트째 같고, 더해지는 것은 장부 한 줄뿐. 앞 판의 읽기가 그대로 되살린다.
//   I-15          다른 origin의 계정 더하기는 자격을 보내기 전에 거절.
//   I-8 · 마3-13  더하기가 실패하면 지금 계정 · 장부 그대로.
//   마3-11        「○○에서 로그아웃」은 다른 칸을 건드리지 않고, 「모든 워크스페이스」는 계정 칸을 모두 비우고 기기 것은 남긴다.
//   마3-9 · 20 · 21  앞 판이 다녀간 뒤 · 장부에 없는 칸 · 지우는 중에 꺼진 칸.
//   마3-12        갱신이 거절된 칸만 「다시 로그인 필요」.
// 열쇠 이름은 일부러 글자로 적는다(앞 판이 읽는 이름이라 상수를 가져오지 않는다). 사람 · 서버는 가상이다.
// =============================================================================

const SERVER = "https://oort.example.com";
const LEGACY_SESSION_KEY = "momo.web.session.v1";
const LEGACY_SERVER_KEY = "momo.web.server.v1";
const LEDGER_KEY = "momo.accounts.ledger.v1";
const WS1 = "00000000-0000-7000-8000-0000000000a1";
const WS2 = "00000000-0000-7000-8000-0000000000a2";

function memberOf(id: string, workspaceId: string) {
  return { id, workspaceId, kind: "human" as const, displayName: "김도현", handle: "dohyeon" };
}

function record(refreshToken: string, member = memberOf("m-1", WS1)) {
  return JSON.stringify({ refreshToken, realtimeWebSocketUrl: "wss://oort.example.com/ws", member });
}

const sent: Array<{ url: string; body: string; authorization: string | null }> = [];
let loginAnswer: { status: number; body: unknown } = { status: 401, body: { error: { message: "no" } } };
let joinAnswer: { status: number; body: unknown } = { status: 404, body: { error: { message: "invalid invite" } } };

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("Authorization") });
      if (url.endsWith("/v1/auth/login")) {
        return new Response(JSON.stringify(loginAnswer.body), { status: loginAnswer.status, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/v1/join")) {
        return new Response(JSON.stringify(joinAnswer.body), { status: joinAnswer.status, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    })
  );
}

async function boot() {
  vi.resetModules();
  const session = await import("./session");
  await import("./coreHost");
  const api = await import("@momo/core/lib/api");
  await session.initSessionStore();
  return { session, api };
}

function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)!;
    out[key] = localStorage.getItem(key)!;
  }
  return out;
}

function ledgerRows(): Array<Record<string, unknown>> {
  const raw = localStorage.getItem(LEDGER_KEY);
  return raw ? (JSON.parse(raw) as { rows: Array<Record<string, unknown>> }).rows : [];
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  sent.length = 0;
  loginAnswer = { status: 401, body: { error: { message: "no" } } };
  joinAnswer = { status: 404, body: { error: { message: "invalid invite" } } };
  stubServer();
  localStorage.setItem(LEGACY_SERVER_KEY, SERVER);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("one sign-in: nothing changes but one ledger line (I-6 · I-7)", () => {
  it("keeps every existing key byte for byte, adds only the ledger, and the previous build still resumes", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    localStorage.setItem("momo.theme.v1", "dark");
    const before = snapshot();
    const { session } = await boot();

    const after = snapshot();
    const { [LEDGER_KEY]: ledger, ...rest } = after;
    expect(rest).toEqual(before);
    expect(JSON.parse(ledger!).rows).toEqual([
      expect.objectContaining({ slot: 1, origin: SERVER, workspaceId: WS1, memberId: "m-1", state: "ok" }),
    ]);
    expect(sessionStorage.length).toBe(0);
    expect(sent).toEqual([]);
    expect(session.getRefreshToken()).toBe("rt-1");
    // The previous build's read: the same key, the same parse.
    const { parsePersistedSession } = await import("@momo/core/lib/sessionModel");
    expect(parsePersistedSession(localStorage.getItem(LEGACY_SESSION_KEY))?.refreshToken).toBe("rt-1");
  });
});

describe("adding an account (D8)", () => {
  it("refuses another origin before any credential is sent (I-15)", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session } = await boot();
    const { AccountOriginRefused } = await import("@momo/core/lib/accountSet");
    await expect(
      session.addAccount({ email: "dohyeon@example.com", password: "pw", server: "https://other.example.com" })
    ).rejects.toBeInstanceOf(AccountOriginRefused);
    expect(sent).toEqual([]);
  });

  it("a sign-in that fails leaves the current account, its keys and the ledger as they were (I-8)", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session } = await boot();
    const before = snapshot();
    await expect(session.addAccount({ email: "dohyeon@example.com", password: "wrong", workspace: "team-b" })).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(session.getCurrentSlot()).toBe(1);
    expect(session.getRefreshToken()).toBe("rt-1");
  });

  it("a sign-in that succeeds takes slot 2 under its own keys; switching back finds slot 1 untouched", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session, api } = await boot();
    const legacy = localStorage.getItem(LEGACY_SESSION_KEY);
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-2", refreshToken: "rt-2", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) },
    };
    await expect(session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" })).resolves.toEqual({
      kind: "added",
      slot: 2,
    });
    expect(session.getCurrentSlot()).toBe(2);
    expect(JSON.parse(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)!).refreshToken).toBe("rt-2");
    expect(localStorage.getItem(LEGACY_SESSION_KEY)).toBe(legacy);
    expect(ledgerRows().map((row) => [row.slot, row.workspaceId])).toEqual([
      [1, WS1],
      [2, WS2],
    ]);
    // A request now goes as slot 2.
    sent.length = 0;
    await api.authedRequest("/v1/me");
    expect(sent.at(-1)?.authorization).toBe("Bearer at-2");

    expect(session.switchAccount(1)).toBe(true);
    expect(session.getRefreshToken()).toBe("rt-1");
    expect(session.getAccessToken()).toBeNull();
  });
});

describe("adding an account by invite (D8 ②, #6849)", () => {
  const CODE = "Q".repeat(24);

  it("a join that succeeds takes slot 2 under its own keys and leaves slot 1's sign-in as it was (I-8)", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session } = await boot();
    const legacy = localStorage.getItem(LEGACY_SESSION_KEY);
    joinAnswer = {
      status: 200,
      body: {
        accessToken: "at-2",
        refreshToken: "rt-2",
        realtimeWebSocketUrl: "wss://oort.example.com/ws",
        member: memberOf("m-2", WS2),
        createdMember: true,
      },
    };
    await expect(
      session.addAccountByInvite({ code: CODE, email: "New@Example.com", password: "pw-new-1", displayName: "새사람" })
    ).resolves.toEqual({ kind: "added", slot: 2 });
    const join = sent.find((request) => request.url.endsWith("/v1/join"));
    expect(join?.url.startsWith(SERVER)).toBe(true);
    expect(JSON.parse(join!.body)).toMatchObject({ code: CODE, email: "new@example.com", password: "pw-new-1", displayName: "새사람" });
    // The join is not adopted into the account that was on screen.
    expect(localStorage.getItem(LEGACY_SESSION_KEY)).toBe(legacy);
    expect(session.getCurrentSlot()).toBe(2);
    expect(JSON.parse(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)!).refreshToken).toBe("rt-2");
    expect(session.switchAccount(1)).toBe(true);
    expect(session.getRefreshToken()).toBe("rt-1");
  });

  it("a join that is refused leaves the current account, its keys and the ledger as they were", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session } = await boot();
    const before = snapshot();
    joinAnswer = { status: 409, body: { error: { message: "invite already redeemed" } } };
    await expect(session.addAccountByInvite({ code: CODE, email: "new@example.com", password: "pw" })).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(session.getCurrentSlot()).toBe(1);
    expect(session.getRefreshToken()).toBe("rt-1");
  });

  it("refuses another origin before the invite is sent (I-15)", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session } = await boot();
    await expect(
      session.addAccountByInvite({ code: CODE, email: "new@example.com", password: "pw", server: "https://other.example.com" })
    ).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("a full device (nine sign-ins) answers full and never sends the join: a join creates a member (O-1)", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session } = await boot();
    for (let n = 2; n <= 9; n++) {
      loginAnswer = {
        status: 200,
        body: {
          accessToken: `at-${n}`,
          refreshToken: `rt-${n}`,
          realtimeWebSocketUrl: "wss://oort.example.com/ws",
          member: memberOf(`m-${n}`, `00000000-0000-7000-8000-0000000000b${n}`),
        },
      };
      await expect(session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: `team-${n}` })).resolves.toEqual({
        kind: "added",
        slot: n,
      });
    }
    sent.length = 0;
    joinAnswer = {
      status: 200,
      body: { accessToken: "at-x", refreshToken: "rt-x", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-x", WS2), createdMember: true },
    };
    await expect(session.addAccountByInvite({ code: CODE, email: "new@example.com", password: "pw" })).resolves.toEqual({ kind: "full" });
    expect(sent.filter((request) => request.url.endsWith("/v1/join"))).toEqual([]);
    expect(session.getCurrentSlot()).toBe(9);
  });

  it("the device is full at nine usable lines; a line waiting for its sign-in is not full (O-1)", async () => {
    const { session } = await boot();
    const row = (slot: number, state: "ok" | "reauth" = "ok") => ({
      slot,
      generation: `g-${slot}`,
      origin: SERVER,
      workspaceId: WS1,
      memberId: `m-${slot}`,
      addedAtMs: slot,
      state,
    });
    const nine = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((slot) => row(slot));
    expect(session.accountSlotsFull({ version: 1, rows: nine, lastSlot: 1 })).toBe(true);
    expect(session.accountSlotsFull({ version: 1, rows: nine.slice(0, 8), lastSlot: 1 })).toBe(false);
    expect(session.accountSlotsFull({ version: 1, rows: [...nine.slice(0, 8), row(9, "reauth")], lastSlot: 1 })).toBe(false);
  });
});

describe("signing out (D7)", () => {
  async function twoAccounts() {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    localStorage.setItem("momo.theme.v1", "dark");
    const booted = await boot();
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-2", refreshToken: "rt-2", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) },
    };
    await booted.session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    booted.session.switchAccount(1);
    return booted;
  }

  it("signing one account out of this device leaves the other's token and record", async () => {
    const { session } = await twoAccounts();
    session.forgetAccount(2);
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)).toBeNull();
    expect(JSON.parse(localStorage.getItem(LEGACY_SESSION_KEY)!).refreshToken).toBe("rt-1");
    expect(ledgerRows().map((row) => row.slot)).toEqual([1]);
  });

  it("signing out of every workspace erases every slot and the ledger; device things stay", async () => {
    const { session } = await twoAccounts();
    session.forgetAllAccounts();
    const left = snapshot();
    expect(Object.keys(left).filter((key) => key.startsWith(LEGACY_SESSION_KEY) || key === LEDGER_KEY)).toEqual([]);
    expect(left["momo.theme.v1"]).toBe("dark");
  });

  it("a refused refresh marks only that slot as needing a sign-in again", async () => {
    const { session } = await twoAccounts();
    session.switchAccount(2);
    session.markAuthExpired();
    session.clearSession();
    expect(ledgerRows().map((row) => [row.slot, row.state])).toEqual([
      [1, "ok"],
      [2, "reauth"],
    ]);
    expect(JSON.parse(localStorage.getItem(LEGACY_SESSION_KEY)!).refreshToken).toBe("rt-1");
  });
});

describe("reconciling at start and on another tab's write (D3)", () => {
  const ledgerWith = (...rows: Array<{ slot: number; workspaceId: string; memberId: string; removing?: true }>) =>
    JSON.stringify({
      version: 1,
      lastSlot: 1,
      rows: rows.map((row) => ({ generation: `g${row.slot}`, origin: SERVER, addedAtMs: row.slot, state: "ok", ...row })),
    });

  it("erases a slot 2..9 that has a record but no ledger line; slot 1 stays", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    localStorage.setItem(`${LEGACY_SESSION_KEY}.slot3`, record("rt-3", memberOf("m-3", WS2)));
    await boot();
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot3`)).toBeNull();
    expect(JSON.parse(localStorage.getItem(LEGACY_SESSION_KEY)!).refreshToken).toBe("rt-1");
  });

  it("slot 1 cut off mid-erase: the next start finishes slot 1 only", async () => {
    localStorage.setItem(`${LEGACY_SESSION_KEY}.slot2`, record("rt-2", memberOf("m-2", WS2)));
    localStorage.setItem(LEDGER_KEY, ledgerWith({ slot: 1, workspaceId: WS1, memberId: "m-1", removing: true }, { slot: 2, workspaceId: WS2, memberId: "m-2" }));
    await boot();
    expect(JSON.parse(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)!).refreshToken).toBe("rt-2");
    expect(ledgerRows().map((row) => row.slot)).toEqual([2]);
  });

  it("a previous-build tab signing out of slot 1 empties the other slots too", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    localStorage.setItem(`${LEGACY_SESSION_KEY}.slot2`, record("rt-2", memberOf("m-2", WS2)));
    localStorage.setItem(LEDGER_KEY, ledgerWith({ slot: 1, workspaceId: WS1, memberId: "m-1" }, { slot: 2, workspaceId: WS2, memberId: "m-2" }));
    await boot();
    localStorage.removeItem(LEGACY_SESSION_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: LEGACY_SESSION_KEY, newValue: null }));
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)).toBeNull();
    expect(ledgerRows()).toEqual([]);
  });

  it("a previous-build tab signing another account into slot 1: the ledger follows, the other slot stays", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    localStorage.setItem(`${LEGACY_SESSION_KEY}.slot2`, record("rt-2", memberOf("m-2", WS2)));
    localStorage.setItem(LEDGER_KEY, ledgerWith({ slot: 1, workspaceId: WS1, memberId: "m-1" }, { slot: 2, workspaceId: WS2, memberId: "m-2" }));
    await boot();
    const next = record("rt-9", memberOf("m-9", WS1));
    localStorage.setItem(LEGACY_SESSION_KEY, next);
    window.dispatchEvent(new StorageEvent("storage", { key: LEGACY_SESSION_KEY, newValue: next }));
    expect(ledgerRows().map((row) => [row.slot, row.memberId])).toEqual([
      [1, "m-9"],
      [2, "m-2"],
    ]);
    expect(JSON.parse(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)!).refreshToken).toBe("rt-2");
  });
});

// ADR-0227 D1 · D3 · I-15 (#6176): 칸 2 이상과 쉬는 칸도 첫 칸과 같은 규칙으로 정리된다.
describe("every slot keeps the ledger's rules, not only slot 1", () => {
  const OTHER = "https://other.example.com";
  async function twoAccounts() {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const booted = await boot();
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-2", refreshToken: "rt-2", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) },
    };
    await booted.session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    return booted;
  }
  /** A server that answers every refresh with a pair named after the token presented. */
  const refreshing = () =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        sent.push({ url, body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("Authorization") });
        if (url.endsWith("/v1/auth/refresh")) {
          const presented = JSON.parse(String(init?.body ?? "{}")).refreshToken as string;
          return new Response(JSON.stringify({ accessToken: `at-of-${presented}`, refreshToken: `${presented}+` }), { status: 200 });
        }
        if (url.endsWith("/v1/auth/login")) {
          return new Response(JSON.stringify(loginAnswer.body), { status: loginAnswer.status });
        }
        return new Response("{}", { status: 200 });
      })
    );

  it("a refusal for a slot this tab is not showing marks that slot only and wipes its secrets", async () => {
    const { session } = await twoAccounts();
    const idle = session.currentAccount();
    session.switchAccount(1);
    idle.markAuthExpired();
    expect(ledgerRows().map((row) => [row.slot, row.state])).toEqual([
      [1, "ok"],
      [2, "reauth"],
    ]);
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)).toBeNull();
    expect(JSON.parse(localStorage.getItem(LEGACY_SESSION_KEY)!).refreshToken).toBe("rt-1");
  });

  it("moving the server ends every account, each at its own server, and the next sign-in is the only line", async () => {
    const { session, api } = await twoAccounts();
    const { setServerBase } = await import("./serverBase");
    refreshing();
    sent.length = 0;
    setServerBase(OTHER);
    // Nothing of either account is kept under the next server, and the tab is back on slot 1.
    expect(session.getCurrentSlot()).toBe(1);
    expect(localStorage.getItem(LEGACY_SESSION_KEY)).toBeNull();
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)).toBeNull();
    await vi.waitFor(() => expect(sent.filter((request) => request.url.endsWith("/v1/auth/logout"))).toHaveLength(2));
    expect(sent.every((request) => request.url.startsWith(SERVER))).toBe(true);
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-9", refreshToken: "rt-9", realtimeWebSocketUrl: "wss://other.example.com/ws", member: memberOf("m-9", WS1) },
    };
    await api.login("dohyeon@example.com", "pw");
    expect(session.getCurrentSlot()).toBe(1);
    expect(ledgerRows().map((row) => [row.slot, row.origin])).toEqual([[1, OTHER]]);
  });

  // ADR-0227 I-1: 한 칸의 토큰은 그 칸이 로그인한 서버로만 간다 — 다시 켜도, 다른 탭의 알림이 와도.
  describe("a slot's token goes to the server it signed in on, after a restart or another tab's write", () => {
    const twoSlotLedger = (withBase: boolean) =>
      JSON.stringify({
        version: 1,
        lastSlot: 2,
        rows: [
          { slot: 1, generation: "g1", origin: SERVER, ...(withBase ? { base: SERVER } : {}), workspaceId: WS1, memberId: "m-1", addedAtMs: 1, state: "ok" },
          { slot: 2, generation: "g2", origin: SERVER, workspaceId: WS2, memberId: "m-2", addedAtMs: 2, state: "ok" },
        ],
      });
    const toOther = () => sent.filter((request) => request.url.startsWith(OTHER));

    it("a restart under another stored server keeps slot 1's line and pin; its refresh goes to its own server", async () => {
      localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
      localStorage.setItem(`${LEGACY_SESSION_KEY}.slot2`, record("rt-2", memberOf("m-2", WS2)));
      localStorage.setItem(LEDGER_KEY, twoSlotLedger(true));
      localStorage.setItem(LEGACY_SERVER_KEY, OTHER);
      refreshing();
      const { session, api } = await boot();
      expect(ledgerRows().find((row) => row.slot === 1)?.origin).toBe(SERVER);
      expect(session.switchAccount(1)).toBe(true);
      await expect(api.restoreSession()).resolves.not.toBeNull();
      await api.authedRequest("/v1/me");
      expect(toOther()).toEqual([]);
      expect(sent.map((request) => request.url)).toEqual([`${SERVER}/v1/auth/refresh`, `${SERVER}/v1/me`]);
    });

    it("a line that never recorded its base is refused before the network instead", async () => {
      localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
      localStorage.setItem(LEDGER_KEY, twoSlotLedger(false));
      localStorage.setItem(`${LEGACY_SESSION_KEY}.slot2`, record("rt-2", memberOf("m-2", WS2)));
      localStorage.setItem(LEGACY_SERVER_KEY, OTHER);
      refreshing();
      const { session, api } = await boot();
      expect(session.switchAccount(1)).toBe(true);
      await expect(api.restoreSession()).resolves.toBeNull();
      expect(sent).toEqual([]);
      expect(session.getRefreshToken()).toBe("rt-1");
    });

    it("another tab's write to slot 1 under a moved server does not re-pin slot 1", async () => {
      localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
      localStorage.setItem(`${LEGACY_SESSION_KEY}.slot2`, record("rt-2", memberOf("m-2", WS2)));
      localStorage.setItem(LEDGER_KEY, twoSlotLedger(true));
      refreshing();
      const { session, api } = await boot();
      // Another tab moved the stored server and rotated slot 1's token.
      localStorage.setItem(LEGACY_SERVER_KEY, OTHER);
      const rotated = record("rt-1b");
      localStorage.setItem(LEGACY_SESSION_KEY, rotated);
      window.dispatchEvent(new StorageEvent("storage", { key: LEGACY_SESSION_KEY, newValue: rotated }));
      expect(ledgerRows().find((row) => row.slot === 1)?.origin).toBe(SERVER);
      expect(session.switchAccount(1)).toBe(true);
      await api.restoreSession();
      expect(toOther()).toEqual([]);
    });
  });

  it("another build moving the server under slot 1 is read from the store, not this tab's memory", async () => {
    const { session } = await twoAccounts();
    expect(session.getCurrentSlot()).toBe(2);
    const next = record("rt-9", memberOf("m-9", WS1));
    localStorage.setItem(LEGACY_SERVER_KEY, OTHER);
    localStorage.setItem(LEGACY_SESSION_KEY, next);
    window.dispatchEvent(new StorageEvent("storage", { key: LEGACY_SESSION_KEY, newValue: next }));
    expect(ledgerRows().map((row) => [row.slot, row.origin])).toEqual([[1, OTHER]]);
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)).toBeNull();
  });

  it("signing in again to an account that needs it restores its own slot instead of discarding the sign-in", async () => {
    const { session } = await twoAccounts();
    session.markAuthExpired();
    session.clearSession();
    session.switchAccount(1);
    const generation = ledgerRows().find((row) => row.slot === 2)?.generation;
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-2b", refreshToken: "rt-2b", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) },
    };
    sent.length = 0;
    await expect(session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" })).resolves.toEqual({
      kind: "existing",
      slot: 2,
    });
    expect(session.getCurrentSlot()).toBe(2);
    expect(ledgerRows().map((row) => [row.slot, row.state])).toEqual([
      [1, "ok"],
      [2, "ok"],
    ]);
    expect(ledgerRows().find((row) => row.slot === 2)?.generation).toBe(generation);
    expect(JSON.parse(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)!).refreshToken).toBe("rt-2b");
    expect(sent.map((request) => new URL(request.url).pathname)).not.toContain("/v1/auth/logout");
  });

  it("signing in again to a reauth slot still works when all nine slots are occupied", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const rows = Array.from({ length: 9 }, (_, i) => ({
      slot: i + 1,
      generation: `g${i + 1}`,
      origin: SERVER,
      base: SERVER,
      workspaceId: `00000000-0000-7000-8000-0000000000a${i + 1}`,
      memberId: `m-${i + 1}`,
      addedAtMs: i + 1,
      state: i + 1 === 2 ? "reauth" : "ok",
    }));
    localStorage.setItem(LEDGER_KEY, JSON.stringify({ version: 1, rows, lastSlot: 1 }));
    const { session } = await boot();
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-2b", refreshToken: "rt-2b", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) },
    };
    await expect(session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: WS2 })).resolves.toEqual({
      kind: "existing",
      slot: 2,
    });
    expect(session.getCurrentSlot()).toBe(2);
    expect(ledgerRows().find((row) => row.slot === 2)?.state).toBe("ok");
  });

  it("two accounts added at once take two slots, never the same one", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session } = await boot();
    const answers = [memberOf("m-2", WS2), memberOf("m-3", "00000000-0000-7000-8000-0000000000a3")];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/v1/auth/login")) {
          const m = answers.shift()!;
          return new Response(
            JSON.stringify({ accessToken: `at-${m.id}`, refreshToken: `rt-${m.id}`, realtimeWebSocketUrl: "wss://oort.example.com/ws", member: m }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 200 });
      })
    );
    const [first, second] = await Promise.all([
      session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" }),
      session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-c" }),
    ]);
    expect([first, second].map((result) => (result as { slot: number }).slot).sort()).toEqual([2, 3]);
    expect(ledgerRows().map((row) => [row.slot, row.memberId, row.removing ?? false])).toEqual([
      [1, "m-1", false],
      [2, "m-2", false],
      [3, "m-3", false],
    ]);
  });

  // #4253: what the tab still held for the person on this account goes with it. The erased line can arrive before the record's own event.
  it("another tab signing out this tab's account is told once the line is gone; signing out another slot is not told", async () => {
    const { session } = await twoAccounts();
    const heard = vi.fn();
    session.subscribeSignedElsewhere(heard);
    const without = (slot: number) =>
      JSON.stringify({ version: 1, lastSlot: 2, rows: ledgerRows().filter((row) => row.slot !== slot) });
    const both = localStorage.getItem(LEDGER_KEY)!;

    for (const [key, value] of [[LEDGER_KEY, without(1)], [LEGACY_SESSION_KEY, null]] as const) {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: value }));
    }
    expect(session.getCurrentSlot()).toBe(2);
    expect(heard).not.toHaveBeenCalled();

    localStorage.setItem(LEDGER_KEY, both);
    const gone = without(2);
    localStorage.setItem(LEDGER_KEY, gone);
    window.dispatchEvent(new StorageEvent("storage", { key: LEDGER_KEY, newValue: gone }));
    expect(session.getCurrentSlot()).toBe(1);
    expect(heard).toHaveBeenCalled();
  });

  it("another tab signing out of every account brings this tab back to slot 1", async () => {
    const { session } = await twoAccounts();
    expect(session.getCurrentSlot()).toBe(2);
    localStorage.removeItem(LEDGER_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: LEDGER_KEY, newValue: null }));
    expect(session.getCurrentSlot()).toBe(1);
  });
});

// ADR-0227 I-2 (#6176): 복원이 늦게 거절돼도, 그사이 같은 칸에 새로 로그인한 세션은 지워지지 않는다.
describe("a restore refused late leaves a sign-in made meanwhile alone", () => {
  it("the same slot's new sign-in keeps its tokens, its line and no expiry", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-old"));
    let refuse = () => {};
    const refused = new Promise<void>((resolve) => (refuse = resolve));
    let posted = () => {};
    const oldPosted = new Promise<void>((resolve) => (posted = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/auth/refresh")) {
          // Only the old sign-in's token is refused; it is on the wire before the new sign-in.
          if (JSON.parse(String(init?.body ?? "{}")).refreshToken !== "rt-old") {
            return new Response(JSON.stringify({ accessToken: "at-x", refreshToken: "rt-x" }), { status: 200 });
          }
          posted();
          await refused;
          return new Response(JSON.stringify({ error: { message: "invalid or expired refresh token" } }), { status: 401 });
        }
        if (url.endsWith("/v1/auth/login")) {
          return new Response(
            JSON.stringify({ accessToken: "at-new", refreshToken: "rt-new", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-1", WS1) }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 200 });
      })
    );
    const { session, api } = await boot();
    const restoring = api.restoreSession();
    await oldPosted;
    // The boot budget opened the login screen; the person signs in again.
    await api.login("dohyeon@example.com", "pw");
    refuse();
    await expect(restoring).resolves.toBeNull();
    expect(session.getRefreshToken()).toBe("rt-new");
    expect(session.getAccessToken()).toBe("at-new");
    expect(session.getAuthExpired()).toBe(false);
    expect(ledgerRows().map((row) => [row.slot, row.state])).toEqual([[1, "ok"]]);
  });

  it("a sign-in landing right after the refusal was declared is not wiped by the restore that declared it", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-old"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { message: "invalid or expired refresh token" } }), { status: 401 }))
    );
    const { session, api } = await boot();
    let signedIn = false;
    const fresh = { accessToken: "at-new", refreshToken: "rt-new", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-1", WS1) };
    session.subscribeSession(() => {
      // The refusal has been declared; before the restore goes on, a sign-in lands (a keychain write still being awaited).
      if (session.getAuthExpired() && !signedIn) {
        signedIn = true;
        session.applyLogin(fresh as never);
      }
    });
    await expect(api.restoreSession()).resolves.toBeNull();
    expect(signedIn).toBe(true);
    expect(session.getRefreshToken()).toBe("rt-new");
    expect(session.getAccessToken()).toBe("at-new");
  });
});

// ADR-0227 D7 (#6176): 쉬는 칸의 로그아웃은 기기 쪽을 그 자리에서 비우고, 서버 쪽은 그 칸의 토큰으로 그 칸의 서버에만 끝낸다.
// 서버가 답하지 않아도 기기에는 아무것도 남지 않는다(서버의 세션은 토큰이 끝날 때 스스로 끝난다).
describe("signing out an account not on screen ends it on the server too", () => {
  async function twoAccountsOnSlot1(server: (url: string, body: string, authorization: string | null) => Response | Promise<Response>) {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const booted = await boot();
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-2", refreshToken: "rt-2", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) },
    };
    await booted.session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    booted.session.switchAccount(1);
    sent.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = String(init?.body ?? "");
        const authorization = new Headers(init?.headers).get("Authorization");
        sent.push({ url, body, authorization });
        return server(url, body, authorization);
      })
    );
    return booted;
  }

  it("the device half is gone at once; the server revokes with that slot's own tokens", async () => {
    const { session } = await twoAccountsOnSlot1((url) =>
      url.endsWith("/v1/auth/refresh")
        ? new Response(JSON.stringify({ accessToken: "at-2b", refreshToken: "rt-2b" }), { status: 200 })
        : new Response("{}", { status: 200 })
    );
    const { sessionStamp } = await import("@momo/core/lib/sessionStamp");
    const epoch = sessionStamp().epoch;
    const outcome = session.forgetAccount(2);
    // The account on screen keeps its session: nothing it has in the air is cut off.
    expect(sessionStamp().epoch).toBe(epoch);
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)).toBeNull();
    expect(ledgerRows().map((row) => row.slot)).toEqual([1]);
    await expect(outcome).resolves.toBe("revoked");
    expect(sent.map((request) => [new URL(request.url).origin + new URL(request.url).pathname, request.authorization])).toEqual([
      [`${SERVER}/v1/auth/logout`, "Bearer at-2"],
    ]);
    expect(JSON.parse(sent[0]!.body).refreshToken).toBe("rt-2");
    expect(JSON.parse(localStorage.getItem(LEGACY_SESSION_KEY)!).refreshToken).toBe("rt-1");
    expect(session.getCurrentSlot()).toBe(1);
  });

  it("a slot this tab never used has no access token: its refresh token is rotated once and the minted pair revoked", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    localStorage.setItem(`${LEGACY_SESSION_KEY}.slot2`, record("rt-2", memberOf("m-2", WS2)));
    localStorage.setItem(
      LEDGER_KEY,
      JSON.stringify({
        version: 1,
        lastSlot: 1,
        rows: [
          { slot: 1, generation: "g1", origin: SERVER, workspaceId: WS1, memberId: "m-1", addedAtMs: 1, state: "ok" },
          { slot: 2, generation: "g2", origin: SERVER, workspaceId: WS2, memberId: "m-2", addedAtMs: 2, state: "ok" },
        ],
      })
    );
    const { session } = await boot();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        sent.push({ url, body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("Authorization") });
        return url.endsWith("/v1/auth/refresh")
          ? new Response(JSON.stringify({ accessToken: "at-2b", refreshToken: "rt-2b" }), { status: 200 })
          : new Response("{}", { status: 200 });
      })
    );
    sent.length = 0;
    await expect(session.forgetAccount(2)).resolves.toBe("revoked");
    expect(sent.map((request) => [new URL(request.url).origin + new URL(request.url).pathname, request.authorization])).toEqual([
      [`${SERVER}/v1/auth/refresh`, null],
      [`${SERVER}/v1/auth/logout`, "Bearer at-2b"],
    ]);
    expect(JSON.parse(sent[0]!.body).refreshToken).toBe("rt-2");
    expect(JSON.parse(sent[1]!.body).refreshToken).toBe("rt-2b");
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)).toBeNull();
    expect(JSON.parse(localStorage.getItem(LEGACY_SESSION_KEY)!).refreshToken).toBe("rt-1");
  });

  it("나가기(#7188): 쉬는 칸은 그 칸의 토큰 · 장부의 워크스페이스로만, 지금 칸 · 다시 로그인 줄은 보내기 전에 거절", async () => {
    const { session } = await twoAccountsOnSlot1(() => new Response(JSON.stringify({ memberId: "m-2", status: "left" }), { status: 200 }));
    const ledger = JSON.parse(localStorage.getItem(LEDGER_KEY)!);
    ledger.rows.push({ slot: 3, generation: "g3", origin: SERVER, workspaceId: "00000000-0000-7000-8000-0000000000a3", memberId: "m-3", addedAtMs: 3, state: "reauth" });
    localStorage.setItem(LEDGER_KEY, JSON.stringify(ledger));
    await expect(session.leaveWorkspaceInSlot(1)).rejects.toThrow("slot_not_idle");
    await expect(session.leaveWorkspaceInSlot(3)).rejects.toThrow("slot_not_idle");
    expect(sent).toEqual([]);
    await expect(session.leaveWorkspaceInSlot(2)).resolves.toEqual({ memberId: "m-2", status: "left" });
    expect(sent.map((request) => [new URL(request.url).origin + new URL(request.url).pathname, request.authorization])).toEqual([
      [`${SERVER}/v1/workspaces/${WS2}/members/me`, "Bearer at-2"],
    ]);
  });

  it("a server that does not answer leaves nothing on the device and says the revocation is unconfirmed", async () => {
    const { session } = await twoAccountsOnSlot1(() => {
      throw new TypeError("offline");
    });
    await expect(session.forgetAccount(2)).resolves.toBe("unconfirmed");
    expect(localStorage.getItem(`${LEGACY_SESSION_KEY}.slot2`)).toBeNull();
    expect(ledgerRows().map((row) => row.slot)).toEqual([1]);
    expect(sent.every((request) => request.url.startsWith(SERVER))).toBe(true);
  });

  it("signing out of every workspace revokes the slots not on screen and erases a line waiting for a sign-in", async () => {
    const { session } = await twoAccountsOnSlot1((url) =>
      url.endsWith("/v1/auth/refresh")
        ? new Response(JSON.stringify({ accessToken: "at-2b", refreshToken: "rt-2b" }), { status: 200 })
        : new Response("{}", { status: 200 })
    );
    const ledger = JSON.parse(localStorage.getItem(LEDGER_KEY)!);
    ledger.rows.push({ slot: 3, generation: "g3", origin: SERVER, workspaceId: "00000000-0000-7000-8000-0000000000a3", memberId: "m-3", addedAtMs: 3, state: "reauth" });
    localStorage.setItem(LEDGER_KEY, JSON.stringify(ledger));
    // The one on screen first (its access token is not in memory in this tab, so its refresh token is rotated and the pair revoked), then the others.
    await expect(session.forgetAllAccounts()).resolves.toEqual([
      { slot: 1, outcome: "revoked" },
      { slot: 2, outcome: "revoked" },
      { slot: 3, outcome: "nothing" },
    ]);
    expect(sent.some((request) => request.url.endsWith("/v1/auth/logout"))).toBe(true);
    expect(localStorage.getItem(LEDGER_KEY)).toBeNull();
    expect(Object.keys(snapshot()).filter((key) => key.startsWith(LEGACY_SESSION_KEY))).toEqual([]);
  });
});

// 수리 3회차 (#6176): 지워도 초록이던 가드(보안 r3 S7)와 다른 탭이 옮긴 서버(보안 r3 M1 ①).
describe("guards that were green when removed (security r3)", () => {
  it("a sign-in redone in slot 2 for the place slot 1 holds empties slot 1: one place, one account", async () => {
    localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
    const { session } = await boot();
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-2", refreshToken: "rt-2", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) },
    };
    await session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    expect(session.getCurrentSlot()).toBe(2);
    // Slot 2's login screen signs in again — as another member of slot 1's workspace.
    session.applyLogin({ accessToken: "at-3", refreshToken: "rt-3", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-3", WS1) } as never);
    expect(localStorage.getItem(LEGACY_SESSION_KEY)).toBeNull();
    expect(ledgerRows().map((row) => [row.slot, row.memberId])).toEqual([[2, "m-3"]]);
  });

  it("another tab moving the server is heard: this tab's next sign-in goes to the new server", async () => {
    const { api } = await boot();
    const serverBase = await import("./serverBase");
    const NEXT = "https://next.example.com";
    localStorage.setItem(LEGACY_SERVER_KEY, NEXT);
    window.dispatchEvent(new StorageEvent("storage", { key: LEGACY_SERVER_KEY, newValue: NEXT }));
    expect(serverBase.getServerBase()).toBe(NEXT);
    loginAnswer = {
      status: 200,
      body: { accessToken: "at-9", refreshToken: "rt-9", realtimeWebSocketUrl: "wss://next.example.com/ws", member: memberOf("m-9", WS1) },
    };
    sent.length = 0;
    await api.login("dohyeon@example.com", "pw");
    expect(sent.map((request) => request.url)).toEqual([`${NEXT}/v1/auth/login`]);
    expect(ledgerRows().map((row) => [row.slot, row.origin])).toEqual([[1, NEXT]]);
  });
});

it("session identity agrees with the visible ledger when its write is refused", async () => {
  localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
  const { session } = await boot();
  const put = Storage.prototype.setItem;
  const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === LEDGER_KEY) throw new DOMException("quota", "QuotaExceededError");
    put.call(this, key, value);
  });
  try {
    expect(() => session.applyLogin({ accessToken: "a", refreshToken: "r", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) } as never)).toThrow();
    expect(session.getPersistedSession()?.member.id).toBe(session.currentAccountClaim()?.memberId);
    expect(JSON.parse(localStorage.getItem(LEGACY_SESSION_KEY)!).member.id).toBe("m-1");
  } finally {
    fail.mockRestore();
  }
});

it("an already loaded session keeps its issuer until a replacement session is adopted", async () => {
  localStorage.setItem(LEGACY_SESSION_KEY, record("rt-1"));
  const { session } = await boot();
  const ledger = session.getAccountLedger()!;
  localStorage.setItem(LEDGER_KEY, JSON.stringify({ ...ledger, rows: ledger.rows.map(row => ({
    ...row, generation: "new", origin: "https://next.example", base: "https://next.example",
  })) }));
  expect(session.currentAccount().accountOrigin?.()).toBe(SERVER);
  expect(session.accountOrigin()).toBe(SERVER);
});

it("finishing startup keeps the issuer of a session already loaded in this tab", async () => {
  vi.resetModules();
  const session = await import("./session");
  session.applyLogin({
    accessToken: "access",
    refreshToken: "refresh",
    realtimeWebSocketUrl: "wss://oort.example.com/ws",
    member: memberOf("m-1", WS1),
  });
  const booting = session.initSessionStore();
  const ledger = session.getAccountLedger()!;
  const origin = "https://next.example";
  localStorage.setItem(LEDGER_KEY, JSON.stringify({
    ...ledger, rows: ledger.rows.map(row => ({ ...row, generation: "next", origin, base: origin })),
  }));
  await booting;
  expect(session.getRefreshToken()).toBe("refresh");
  expect(session.currentAccount().accountOrigin?.()).toBe(SERVER);
  expect(session.accountOrigin()).toBe(SERVER);
});

it("an unreconciled first-slot entry cannot establish that a host owner is absent", async () => {
  const { session } = await boot();
  localStorage.setItem(LEDGER_KEY, JSON.stringify({ version: 1, rows: [], lastSlot: null }));
  expect(session.workHostLedgerSnapshot()?.rows).toEqual([]);
  localStorage.setItem(LEGACY_SESSION_KEY, record("refresh"));
  expect(session.workHostLedgerSnapshot()).toBeNull();
});
