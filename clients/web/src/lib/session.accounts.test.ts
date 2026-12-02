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
  return { id, workspaceId, kind: "human", displayName: "김도현", handle: "dohyeon" };
}

function record(refreshToken: string, member = memberOf("m-1", WS1)) {
  return JSON.stringify({ refreshToken, realtimeWebSocketUrl: "wss://oort.example.com/ws", member });
}

const sent: Array<{ url: string; body: string; authorization: string | null }> = [];
let loginAnswer: { status: number; body: unknown } = { status: 401, body: { error: { message: "no" } } };

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("Authorization") });
      if (url.endsWith("/v1/auth/login")) {
        return new Response(JSON.stringify(loginAnswer.body), { status: loginAnswer.status, headers: { "Content-Type": "application/json" } });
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
