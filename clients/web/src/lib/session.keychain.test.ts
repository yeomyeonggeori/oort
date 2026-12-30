import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import { createDeferred } from "@momo/core/testkit";

// The refresh token's storage location is a RUNTIME decision (ADR-0133 P2,
// MOMO-603), so what is worth pinning is the decision itself and its failure
// modes — the shape parsing is covered in ./session.test.ts.
//
// The store keeps module-level state, so every test re-imports it fresh against
// a fresh fake localStorage. That is also what makes "what is in storage after
// this" assertable: the fake is inspected directly rather than through the API
// that wrote it.

const mocks = vi.hoisted(() => ({
  desktop: false,
  /** The stored server choice; a test may move it. */
  server: "https://oort.test",
  keychain: {
    available: vi.fn(async () => true),
    handle: vi.fn(async (): Promise<string | null> => null),
    store: vi.fn<(token: string, origin: string, slot?: number) => Promise<boolean>>(async () => true),
    clear: vi.fn(async () => true),
    // ADR-0227 D3 (#6176): the slot sweep's read. Nothing in slots 2..9 here.
    slotStates: vi.fn(async () => new Map<number, "present" | "absent" | "unreadable">()),
  },
  log: [] as string[],
  shell: {
    refreshAttempt: vi.fn(async (_request: Record<string, unknown>) => ({
      status: 200,
      accessToken: "access.shell",
      refreshToken: "shell:0123456789abcdef0123456789abcdef",
      proved: true,
    })),
    revoke: vi.fn(async (_request: Record<string, unknown>) => true),
  },
  hold: {
    begin: vi.fn(async (): Promise<boolean> => {
      mocks.log.push("hold:begin");
      return true;
    }),
    end: vi.fn(async (): Promise<void> => {
      mocks.log.push("hold:end");
    }),
  },
}));

vi.mock("./tauri", () => ({
  isDesktop: () => mocks.desktop,
  desktopKeychain: mocks.keychain,
  desktopRotationHold: mocks.hold,
  desktopSession: mocks.shell,
}));

const SERVER = "https://oort.test";
vi.mock("./serverBase", () => ({
  apiBase: () => mocks.server,
  absoluteApiBase: () => mocks.server,
  storedAbsoluteApiBase: () => mocks.server,
  onServerMove: () => undefined,
}));

const WEB_KEY = "momo.web.session.v1";
const DESKTOP_KEY = "momo.desktop.session.v1";

const member: LoginResponse["member"] = {
  id: "0199aaaa-0000-7000-8000-000000000001",
  workspaceId: "00000000-0000-7000-8000-000000000001",
  kind: "human",
  displayName: "한지후",
  handle: "jihu",
};

const login: LoginResponse = {
  accessToken: "access.token",
  refreshToken: "refresh.token",
  member,
  realtimeWebSocketUrl: "ws://momowebqa.local:28001/connection/websocket",
};

function webRecord(refreshToken: string) {
  return JSON.stringify({
    refreshToken,
    realtimeWebSocketUrl: login.realtimeWebSocketUrl,
    member,
  });
}

let store: Map<string, string>;

/** Lets the serialised keychain writes queued by the store run to completion. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function loadStore(seed: Record<string, string> = {}) {
  store = new Map(Object.entries(seed));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  vi.resetModules();
  return import("./session");
}

beforeEach(() => {
  mocks.desktop = false;
  mocks.server = SERVER;
  mocks.keychain.available.mockResolvedValue(true);
  mocks.keychain.handle.mockResolvedValue(null);
  mocks.keychain.store.mockResolvedValue(true);
  mocks.keychain.clear.mockResolvedValue(true);
  vi.clearAllMocks();
  mocks.log.length = 0;
});

describe("browser runtime", () => {
  it("keeps the whole record in web storage and never reaches for a keychain", async () => {
    const session = await loadStore();
    await session.initSessionStore();

    expect(session.getSessionStorageMode()).toBe("web");
    session.applyLogin(login);
    await flush();

    expect(JSON.parse(store.get(WEB_KEY)!).refreshToken).toBe("refresh.token");
    expect(store.has(DESKTOP_KEY)).toBe(false);
    expect(mocks.keychain.available).not.toHaveBeenCalled();
    expect(mocks.keychain.store).not.toHaveBeenCalled();
  });
});

describe("desktop runtime with a working keychain", () => {
  beforeEach(() => {
    mocks.desktop = true;
  });

  it("resumes from the keychain, with the token absent from web storage", async () => {
    mocks.keychain.handle.mockResolvedValue("shell:stored");
    const session = await loadStore({
      [DESKTOP_KEY]: JSON.stringify({
        realtimeWebSocketUrl: login.realtimeWebSocketUrl,
        member,
      }),
    });
    await session.initSessionStore();

    expect(session.getSessionStorageMode()).toBe("keychain");
    expect(session.hasPersistedSession()).toBe(true);
    // #3106: a handle — the shell never hands the token back.
    expect(session.getRefreshToken()).toBe("shell:stored");
    expect(store.has(WEB_KEY)).toBe(false);
  });

  it("migrates a web-storage session and deletes the web copy", async () => {
    const session = await loadStore({ [WEB_KEY]: webRecord("legacy.refresh") });
    await session.initSessionStore();

    expect(mocks.keychain.store).toHaveBeenCalledWith("legacy.refresh", SERVER);
    expect(store.has(WEB_KEY)).toBe(false);
    expect(JSON.parse(store.get(DESKTOP_KEY)!)).toEqual({
      realtimeWebSocketUrl: login.realtimeWebSocketUrl,
      member,
    });
    expect(session.getRefreshToken()).toBe("legacy.refresh");
  });

  it("keeps the resumable web record until migrated metadata is saved", async () => {
    const session = await loadStore({ [WEB_KEY]: webRecord("refresh.saved") });
    const write = localStorage.setItem;
    vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (key === DESKTOP_KEY) throw new Error("storage unavailable");
      write(key, value);
    });
    await session.initSessionStore();
    expect(session.getSessionStorageMode()).toBe("web");
    expect(store.has(WEB_KEY)).toBe(true);
  });

  it("keeps the web copy when the migration write does not land", async () => {
    mocks.keychain.store.mockResolvedValue(false);
    const session = await loadStore({ [WEB_KEY]: webRecord("legacy.refresh") });
    await session.initSessionStore();

    // Deleting it here would sign the person out to no benefit.
    expect(store.has(WEB_KEY)).toBe(true);
    expect(session.getSessionStorageMode()).toBe("web");
    expect(session.getRefreshToken()).toBe("legacy.refresh");
  });

  it("does not touch the credential store when there is nothing to resume", async () => {
    // MOMO-606: on macOS a probe against an item written by a differently
    // signed build is answered with a login-keychain password DIALOG, not an
    // error. A first launch must not put that in front of someone who has not
    // signed in, to answer a question whose answer is not used until they do.
    const session = await loadStore();
    await session.initSessionStore();

    expect(mocks.keychain.available).not.toHaveBeenCalled();
    expect(mocks.keychain.handle).not.toHaveBeenCalled();
    expect(session.getSessionStorageMode()).toBe("keychain");
    expect(session.hasPersistedSession()).toBe(false);
  });

  it("demotes to web storage when the keychain refuses the write, keeping the session", async () => {
    mocks.keychain.store.mockResolvedValue(false);
    const session = await loadStore();
    await session.initSessionStore();

    session.applyLogin(login);
    await flush();

    expect(session.getSessionStorageMode()).toBe("web");
    expect(JSON.parse(store.get(WEB_KEY)!).refreshToken).toBe("refresh.token");
    expect(store.has(DESKTOP_KEY)).toBe(false);
    expect(session.getRefreshToken()).toBe("refresh.token");
  });

  it("writes the sign-in's token to the keychain, pinned to its server, never to web storage", async () => {
    const session = await loadStore();
    await session.initSessionStore();

    session.applyLogin(login);
    await flush();

    expect(mocks.keychain.store).toHaveBeenLastCalledWith("refresh.token", SERVER);
    expect(store.has(WEB_KEY)).toBe(false);
    expect(JSON.stringify([...store.values()])).not.toContain("refresh.token");
  });

  // #3106: the shell rotated and stored the successor itself; what comes
  // back is a handle. Sabotage: drop the handle check in `writeStorage` — the
  // handle overwrites the real token in the keychain and the next launch is
  // signed out. RED.
  it("never writes a shell handle over the token, but tells other windows", async () => {
    const session = await loadStore();
    await session.initSessionStore();
    session.applyLogin(login);
    await flush();
    mocks.keychain.store.mockClear();

    session.applyRotation("access.2", "shell:0123456789abcdef0123456789abcdef");
    await flush();

    expect(mocks.keychain.store).not.toHaveBeenCalled();
    expect(store.get("momo.desktop.session.rotated.v1")).toBeTruthy();
    expect(session.getRefreshToken()).toBe("shell:0123456789abcdef0123456789abcdef");
  });

  it("the shell carries the refresh once the keychain has confirmed the sign-in's token", async () => {
    const session = await loadStore();
    await session.initSessionStore();
    const written = { done: false };
    mocks.keychain.store.mockImplementationOnce(async () => {
      await flush();
      written.done = true;
      return true;
    });
    mocks.keychain.handle.mockImplementation(async () =>
      written.done ? "shell:0123456789abcdef0123456789abcdef" : null
    );
    session.applyLogin(login);
    const request = { workspaceId: member.workspaceId, memberId: member.id, skewMs: 0, apiBase: SERVER };

    // The rotation's re-read waits for the queued write, then adopts the handle.
    const answer = await session.exclusiveRotation(() => session.refreshThroughHost(request));
    expect(answer?.status).toBe(200);
    expect(mocks.shell.refreshAttempt).toHaveBeenCalledWith(request);
  });

  // A raw token in memory = the keychain never confirmed it (a stuck write, a
  // failed read). Sabotage: drop the handle check — the shell is asked, finds
  // nothing (`session_absent`) and the person is signed out. RED.
  it("leaves an unconfirmed token to the core instead of asking the shell", async () => {
    const session = await loadStore();
    await session.initSessionStore();
    session.applyLogin(login);
    await flush();
    const answer = await session.refreshThroughHost({
      workspaceId: member.workspaceId,
      memberId: member.id,
      skewMs: 0,
      apiBase: SERVER,
    });
    expect(answer).toBeNull();
    expect(mocks.shell.refreshAttempt).not.toHaveBeenCalled();
    // …but the bind refresh must not go without a proof: it defers.
    await expect(
      session.refreshThroughHost({
        workspaceId: member.workspaceId,
        memberId: member.id,
        skewMs: 0,
        bind: true,
        apiBase: SERVER,
      })
    ).rejects.toThrow("not confirmed");
  });

  it("revokes through the shell, which holds the token", async () => {
    const session = await loadStore();
    await session.initSessionStore();
    session.applyLogin(login);
    await flush();
    await expect(
      session.revokeThroughHost({
        accessToken: "access.token",
        refreshToken: "shell:0123456789abcdef0123456789abcdef",
        workspaceId: member.workspaceId,
        memberId: member.id,
        apiBase: SERVER,
      })
      // The shell's answer that the server confirmed it is passed on (ADR-0227 D7).
    ).resolves.toBe("revoked");
    expect(mocks.shell.revoke).toHaveBeenCalledWith({
      expectedHandle: "shell:0123456789abcdef0123456789abcdef",
      apiBase: SERVER,
      accessToken: "access.token",
      workspaceId: member.workspaceId,
      memberId: member.id,
    });
  });

  // #5816: the shell sends where the core read the session, not to whatever the
  // store names by the time the call arrives. Sabotage: read `apiBase()` here
  // again — both calls go to SERVER. RED.
  it("sends the shell's refresh and revocation to the server the core named", async () => {
    const session = await loadStore();
    await session.initSessionStore();
    const written = { done: false };
    mocks.keychain.store.mockImplementation(async () => {
      await flush();
      written.done = true;
      return true;
    });
    mocks.keychain.handle.mockImplementation(async () =>
      written.done ? "shell:0123456789abcdef0123456789abcdef" : null
    );
    session.applyLogin(login);
    const earlier = "https://earlier.oort.test";
    await session.exclusiveRotation(() =>
      session.refreshThroughHost({
        workspaceId: member.workspaceId,
        memberId: member.id,
        skewMs: 0,
        apiBase: earlier,
      })
    );
    expect(mocks.shell.refreshAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ apiBase: earlier })
    );
    await session.revokeThroughHost({
      accessToken: "access.token",
      refreshToken: "shell:0123456789abcdef0123456789abcdef",
      workspaceId: member.workspaceId,
      memberId: member.id,
      apiBase: earlier,
    });
    expect(mocks.shell.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ apiBase: earlier })
    );
  });

  // #5816: a queued keychain write records the server the token came from, read
  // with the token — not whatever the store names when the queue reaches it.
  it("stores a queued refresh token under the server it was adopted at", async () => {
    const session = await loadStore();
    await session.initSessionStore();
    let release = () => {};
    const held = new Promise<boolean>((resolve) => {
      release = () => resolve(true);
    });
    mocks.keychain.store.mockImplementationOnce(() => held);
    session.applyLogin(login); // its write holds the queue
    session.applyLogin({ ...login, refreshToken: "refresh.second" }); // queued behind it
    mocks.server = "https://next.oort.test";
    release();
    await vi.waitFor(() => expect(mocks.keychain.store).toHaveBeenCalledTimes(2));
    expect(mocks.keychain.store).toHaveBeenNthCalledWith(2, "refresh.second", SERVER);
  });

  it("erases the credential store on logout", async () => {
    const session = await loadStore();
    await session.initSessionStore();
    session.applyLogin(login);
    await flush();

    session.clearSession();
    await vi.waitFor(() => expect(mocks.keychain.clear).toHaveBeenCalled());

    expect(store.has(DESKTOP_KEY)).toBe(false);
    expect(session.hasPersistedSession()).toBe(false);
  });

  // #5816: a session belongs to the server it was stored under. When the stored
  // server moves while the keychain answers, the session it read is ended on this
  // device rather than adopted under the next server, and the login screen says
  // which server's sign-in ended.
  describe("when the stored server moves while the keychain is read", () => {
    const NEXT = "https://next.oort.test";
    const metadataOnly = () => ({
      [DESKTOP_KEY]: JSON.stringify({ realtimeWebSocketUrl: login.realtimeWebSocketUrl, member }),
    });

    it("ends the session it read instead of adopting it under the next server", async () => {
      let answer: (handle: string | null) => void = () => undefined;
      mocks.keychain.handle.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const session = await loadStore(metadataOnly());
      const notice = await import("./sessionNotice");
      const hydrating = session.initSessionStore();
      await vi.waitFor(() => expect(mocks.keychain.handle).toHaveBeenCalledTimes(1));
      mocks.server = NEXT;
      answer("shell:stored");
      await hydrating;
      await flush();

      expect(session.hasPersistedSession()).toBe(false);
      expect(session.getRefreshToken()).toBeNull();
      expect(store.has(DESKTOP_KEY)).toBe(false);
      expect(mocks.keychain.clear).toHaveBeenCalledTimes(1);
      expect(notice.getServerSwitchSignedOutNotice()).toBe(SERVER);
    });

    it("leaves a session signed in meanwhile alone", async () => {
      let answer: (handle: string | null) => void = () => undefined;
      mocks.keychain.handle.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const session = await loadStore(metadataOnly());
      const hydrating = session.initSessionStore();
      await vi.waitFor(() => expect(mocks.keychain.handle).toHaveBeenCalledTimes(1));
      mocks.server = NEXT;
      session.applyLogin(login);
      answer("shell:stored");
      await hydrating;
      await flush();

      expect(session.getRefreshToken()).toBe("refresh.token");
      expect(store.has(DESKTOP_KEY)).toBe(true);
      expect(mocks.keychain.clear).not.toHaveBeenCalled();
      expect(mocks.keychain.store).toHaveBeenCalledWith("refresh.token", NEXT);
    });

    it("never moves a web-storage session that ended before the move into the keychain", async () => {
      let answer: (available: boolean) => void = () => undefined;
      mocks.keychain.available.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const session = await loadStore({ [WEB_KEY]: webRecord("legacy.refresh") });
      const hydrating = session.initSessionStore();
      await vi.waitFor(() => expect(mocks.keychain.available).toHaveBeenCalledTimes(1));
      // What a server change does to a stored session on this device.
      session.clearSession();
      mocks.server = NEXT;
      answer(true);
      await hydrating;
      await flush();

      expect(mocks.keychain.store).not.toHaveBeenCalled();
      expect(store.has(DESKTOP_KEY)).toBe(false);
      expect(store.has(WEB_KEY)).toBe(false);
      expect(session.hasPersistedSession()).toBe(false);
    });

    it("takes a web-storage session that ended during the move back out of the keychain", async () => {
      let answer: (stored: boolean) => void = () => undefined;
      mocks.keychain.store.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const session = await loadStore({ [WEB_KEY]: webRecord("legacy.refresh") });
      const hydrating = session.initSessionStore();
      await vi.waitFor(() => expect(mocks.keychain.store).toHaveBeenCalledWith("legacy.refresh", SERVER));
      session.clearSession();
      mocks.server = NEXT;
      answer(true);
      await hydrating;
      await vi.waitFor(() => expect(mocks.keychain.clear).toHaveBeenCalledTimes(1));
      expect(store.has(DESKTOP_KEY)).toBe(false);
      expect(store.has(WEB_KEY)).toBe(false);
      expect(session.hasPersistedSession()).toBe(false);
    });
  });

  it("discards metadata left without its token instead of half-resuming", async () => {
    mocks.keychain.handle.mockResolvedValue(null);
    // The shell's start-up read found no item for slot 1 (ADR-0227 I-5: only that is absence).
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "absent"]]));
    const session = await loadStore({
      [DESKTOP_KEY]: JSON.stringify({
        realtimeWebSocketUrl: login.realtimeWebSocketUrl,
        member,
      }),
    });
    await session.initSessionStore();
    await flush();

    expect(session.hasPersistedSession()).toBe(false);
    expect(store.has(DESKTOP_KEY)).toBe(false);
    expect(mocks.keychain.clear).not.toHaveBeenCalled();
  });
});

// #3098 — closing the window destroys the webview, and with it a rotation whose
// response or keychain write is still in the air. The shell defers the close
// while a hold is open (clients/desktop/src-tauri/src/rotation_hold.rs); what
// is pinned here is that the web half opens the hold before the POST and
// releases it only once the rotated token is in the keychain.
describe("desktop: a rotation holds the window open until its token is stored (#3098)", () => {
  beforeEach(() => {
    mocks.desktop = true;
  });

  async function signedIn() {
    const session = await loadStore();
    await session.initSessionStore();
    session.applyLogin(login);
    await flush();
    mocks.log.length = 0;
    return session;
  }

  it("holds from before the POST until the keychain write has landed", async () => {
    // Since #3106 the POST and the keychain write are the shell's (it holds
    // the close itself, `shell_rotation`); the webview's bracket still spans
    // the whole attempt, from before it to after it settled.
    const session = await signedIn();
    const server = createDeferred<void>();

    const rotation = session.exclusiveRotation(async () => {
      mocks.log.push("post");
      await server.promise; // the slow response the window is closed during
      session.applyRotation("access.2", "shell:0123456789abcdef0123456789abcdef");
      return "rotated";
    });
    await vi.waitFor(() => expect(mocks.log).toContain("post"));
    expect(mocks.log).toEqual(["hold:begin", "post"]);
    await flush();
    expect(mocks.log).not.toContain("hold:end");

    server.resolve();
    await expect(rotation).resolves.toBe("rotated");
    await flush();
    expect(mocks.log).toEqual(["hold:begin", "post", "hold:end"]);
  });

  it("releases the hold when the rotation fails", async () => {
    const session = await signedIn();
    await expect(
      session.exclusiveRotation(async () => {
        mocks.log.push("post");
        throw new TypeError("Failed to fetch");
      })
    ).rejects.toThrow("Failed to fetch");
    await flush();
    expect(mocks.log).toEqual(["hold:begin", "post", "hold:end"]);
  });

  it("owes no release when the shell did not take the hold", async () => {
    const session = await signedIn();
    mocks.hold.begin.mockResolvedValueOnce(false);
    await session.exclusiveRotation(async () => "rotated");
    await flush();
    expect(mocks.hold.end).not.toHaveBeenCalled();
  });

  it("asks for no hold in a browser", async () => {
    mocks.desktop = false;
    const session = await signedIn();
    await session.exclusiveRotation(async () => "rotated");
    expect(mocks.hold.begin).not.toHaveBeenCalled();
  });
});

describe("desktop runtime with no usable keychain", () => {
  it("still signs in, on web storage, and says so", async () => {
    mocks.desktop = true;
    mocks.keychain.available.mockResolvedValue(false);
    const session = await loadStore({ [WEB_KEY]: webRecord("refresh.token") });
    await session.initSessionStore();

    expect(session.getSessionStorageMode()).toBe("web");
    expect(session.getRefreshToken()).toBe("refresh.token");
    expect(mocks.keychain.store).not.toHaveBeenCalled();
  });
});

describe("desktop: the start-up sweep of account slots (ADR-0227 D3 · 마3-20 · 마3-22, #6176)", () => {
  beforeEach(() => {
    mocks.desktop = true;
  });

  const signedIn = () => ({
    [DESKTOP_KEY]: JSON.stringify({ realtimeWebSocketUrl: login.realtimeWebSocketUrl, member }),
  });

  it("erases a slot 2..9 the keychain holds and the ledger does not list; slot 1 stays", async () => {
    mocks.keychain.handle.mockResolvedValue("shell:stored");
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [3, "present"], [4, "absent"]]));
    const session = await loadStore(signedIn());
    await session.initSessionStore();
    await flush();
    expect(mocks.keychain.slotStates).toHaveBeenCalledWith(true);
    expect(mocks.keychain.clear.mock.calls).toEqual([[3]]);
    expect(session.getRefreshToken()).toBe("shell:stored");
  });

  it("a slot the keychain could not read is not erased (unreadable is not absent)", async () => {
    mocks.keychain.handle.mockResolvedValue("shell:stored");
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [3, "unreadable"], [5, "unreadable"]]));
    const session = await loadStore(signedIn());
    await session.initSessionStore();
    await flush();
    expect(mocks.keychain.clear).not.toHaveBeenCalled();
  });

  it("with nothing to resume, slot 1's item is not read (MOMO-606)", async () => {
    mocks.keychain.slotStates.mockResolvedValue(new Map());
    const session = await loadStore();
    await session.initSessionStore();
    expect(mocks.keychain.slotStates).toHaveBeenCalledWith(false);
    expect(mocks.keychain.handle).not.toHaveBeenCalled();
  });
});

describe("desktop: adding an account and an unreadable first slot (ADR-0227 D2 · I-5 · I-8, #6176)", () => {
  beforeEach(() => {
    mocks.desktop = true;
  });

  const LEDGER = "momo.accounts.ledger.v1";
  const metadataOf = (m: LoginResponse["member"]) => JSON.stringify({ realtimeWebSocketUrl: login.realtimeWebSocketUrl, member: m });
  const other: LoginResponse["member"] = { ...member, id: "0199aaaa-0000-7000-8000-000000000002", workspaceId: "00000000-0000-7000-8000-000000000002" };

  it("a second account's token goes to its own keychain slot, never to web storage", async () => {
    mocks.keychain.handle.mockResolvedValue("shell:stored");
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"]]));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ...login, accessToken: "access.two", refreshToken: "refresh.two", member: other }), { status: 200 })
      )
    );
    const session = await loadStore({ [DESKTOP_KEY]: metadataOf(member) });
    await import("./coreHost");
    await session.initSessionStore();
    await expect(session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" })).resolves.toEqual({ kind: "added", slot: 2 });
    await flush();
    expect(mocks.keychain.store).toHaveBeenCalledWith("refresh.two", SERVER, 2);
    expect([...store.keys()].filter((key) => key.startsWith(WEB_KEY))).toEqual([]);
    vi.unstubAllGlobals();
  });

  // ADR-0227 I-15 (#6176): 셸이 칸 2의 저장을 거절하면(다른 칸과 origin 이 다름) 그 토큰을 스크립트가
  // 읽는 웹 저장소로 내려 적지 않는다 — 그러면 셸의 거절이 아무것도 막지 못한다.
  it("a slot 2 write the shell refuses is not carried into web storage", async () => {
    mocks.keychain.handle.mockResolvedValue("shell:stored");
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"]]));
    mocks.keychain.store.mockImplementation(async (...args: unknown[]) => args[2] !== 2);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ...login, accessToken: "access.two", refreshToken: "refresh.two", member: other }), { status: 200 })
      )
    );
    const session = await loadStore({ [DESKTOP_KEY]: metadataOf(member) });
    await import("./coreHost");
    await session.initSessionStore();
    await session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    await flush();
    await flush();
    expect(mocks.keychain.store).toHaveBeenCalledWith("refresh.two", SERVER, 2);
    expect([...store.entries()].filter(([, value]) => value.includes("refresh.two"))).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("slot 1's item unreadable at start: no slot is erased and slot 1's record is kept", async () => {
    // Slot 1's read fails; slot 2's answers.
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : null));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "unreadable"], [2, "present"]]));
    const ledger = JSON.stringify({
      version: 1,
      lastSlot: 1,
      rows: [
        { slot: 1, generation: "g1", origin: SERVER, workspaceId: member.workspaceId, memberId: member.id, addedAtMs: 1, state: "ok" },
        { slot: 2, generation: "g2", origin: SERVER, workspaceId: other.workspaceId, memberId: other.id, addedAtMs: 2, state: "ok" },
      ],
    });
    const session = await loadStore({ [DESKTOP_KEY]: metadataOf(member), [`${DESKTOP_KEY}.slot2`]: metadataOf(other), [LEDGER]: ledger });
    await session.initSessionStore();
    await flush();
    expect(mocks.keychain.clear).not.toHaveBeenCalled();
    expect(store.get(DESKTOP_KEY)).toBe(metadataOf(member));
    expect(JSON.parse(store.get(LEDGER)!).rows.map((row: { slot: number }) => row.slot)).toEqual([1, 2]);
  });
});

// ADR-0227 I-5 · D3 (#6176): 「못 읽음 ≠ 없음」은 칸마다, 첫 칸은 셸이 없다고 할 때만 없음.
// 지우는 표시는 키체인 삭제가 끝날 때까지 남고, 끝나지 못한 같은 계정의 지우기는 다음 시작이 마무리한다.
describe("desktop: unreadable is never absent, and a removal holds its mark until the keychain is done", () => {
  beforeEach(() => {
    mocks.desktop = true;
  });

  const LEDGER = "momo.accounts.ledger.v1";
  const metadataOf = (m: LoginResponse["member"]) => JSON.stringify({ realtimeWebSocketUrl: login.realtimeWebSocketUrl, member: m });
  const other: LoginResponse["member"] = { ...member, id: "0199aaaa-0000-7000-8000-000000000002", workspaceId: "00000000-0000-7000-8000-000000000002" };
  const ledgerOf = (first: Record<string, unknown> = {}) =>
    JSON.stringify({
      version: 1,
      lastSlot: 1,
      rows: [
        { slot: 1, generation: "g1", origin: SERVER, workspaceId: member.workspaceId, memberId: member.id, addedAtMs: 1, state: "ok", ...first },
        { slot: 2, generation: "g2", origin: SERVER, workspaceId: other.workspaceId, memberId: other.id, addedAtMs: 2, state: "ok" },
      ],
    });
  const twoSlots = (first: Record<string, unknown> = {}) => ({
    [DESKTOP_KEY]: metadataOf(member),
    [`${DESKTOP_KEY}.slot2`]: metadataOf(other),
    [LEDGER]: ledgerOf(first),
    ...(first.removing ? { "momo.desktop.session.pendingClear.v1": "shell:one" } : {}),
  });
  const slotsOf = () => JSON.parse(store.get(LEDGER)!).rows.map((row: { slot: number }) => row.slot);

  it("a listed slot 2 whose item could not be read keeps its record and its keychain item", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? null : "shell:one"));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "unreadable"]]));
    const session = await loadStore(twoSlots());
    await session.initSessionStore();
    await flush();
    expect(mocks.keychain.clear).not.toHaveBeenCalled();
    expect(store.get(`${DESKTOP_KEY}.slot2`)).toBe(metadataOf(other));
    expect(slotsOf()).toEqual([1, 2]);
  });

  it("slot 1 read after the sweep failing is not absence: no slot is erased, the ledger stays", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : null));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "present"]]));
    const session = await loadStore(twoSlots());
    await session.initSessionStore();
    await flush();
    expect(mocks.keychain.clear).not.toHaveBeenCalled();
    expect(slotsOf()).toEqual([1, 2]);
  });

  it("the keychain not answering for slot 1 is not absence either", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : "shell:one"));
    mocks.keychain.available.mockResolvedValueOnce(false);
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "present"]]));
    const session = await loadStore(twoSlots());
    await session.initSessionStore();
    await flush();
    expect(mocks.keychain.clear).not.toHaveBeenCalled();
    expect(slotsOf()).toEqual([1, 2]);
  });

  it("slot 1's removal cut off before its keychain item went: the next start finishes it, slot 2 stays", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : "shell:one"));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "present"]]));
    const session = await loadStore(twoSlots({ removing: true }));
    await session.initSessionStore();
    await flush();
    expect(slotsOf()).toEqual([2]);
    expect(mocks.keychain.clear.mock.calls).toEqual([[undefined, "shell:one"]]);
    expect(store.has(DESKTOP_KEY)).toBe(false);
    expect(store.get(`${DESKTOP_KEY}.slot2`)).toBe(metadataOf(other));
  });

  it("signing out a slot not on screen asks the shell to revoke that slot, with no access token in hand", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : "shell:one"));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "present"]]));
    const session = await loadStore(twoSlots());
    await import("./coreHost");
    await session.initSessionStore();
    await flush();
    // The shell answers whether the server confirmed it, and that answer reaches the caller.
    await expect(session.forgetAccount(2)).resolves.toBe("revoked");
    expect(mocks.shell.revoke).toHaveBeenCalledTimes(1);
    expect(mocks.shell.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: "", apiBase: SERVER, memberId: other.id, workspaceId: other.workspaceId }),
      2
    );
    expect(mocks.keychain.clear.mock.calls).toContainEqual([2, "shell:two"]);
  });

  it("a slot's line keeps its removing mark until the keychain delete has run", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : "shell:one"));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "present"]]));
    const session = await loadStore(twoSlots());
    await session.initSessionStore();
    await flush();
    let release = (_ok: boolean) => {};
    mocks.keychain.clear.mockImplementationOnce(() => new Promise<boolean>((resolve) => (release = resolve)));
    session.forgetAccount(2);
    await flush();
    expect(JSON.parse(store.get(LEDGER)!).rows.find((row: { slot: number }) => row.slot === 2)?.removing).toBe(true);
    release(true);
    await flush();
    await flush();
    expect(slotsOf()).toEqual([1]);
  });

  // 키체인이 삭제를 거절하면(답은 false) 지우는 표시는 남는다: 다음 시작이 그 칸을 다시 마무리한다.
  it("a delete the keychain refuses keeps the removing mark: a slot not on screen, and the one on screen", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : "shell:one"));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "present"]]));
    const session = await loadStore(twoSlots());
    await session.initSessionStore();
    await flush();
    mocks.keychain.clear.mockResolvedValue(false);
    const removing = () =>
      JSON.parse(store.get(LEDGER)!).rows.filter((row: { removing?: true }) => row.removing).map((row: { slot: number }) => row.slot);
    void session.forgetAccount(2);
    session.clearSession();
    await flush();
    await flush();
    expect(removing()).toEqual([1, 2]);
  });

  it("slot 1's unfinished removal finished at start keeps its mark when the keychain refuses the delete", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : "shell:one"));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "present"]]));
    mocks.keychain.clear.mockResolvedValue(false);
    const session = await loadStore(twoSlots({ removing: true }));
    await session.initSessionStore();
    await flush();
    await flush();
    expect(JSON.parse(store.get(LEDGER)!).rows.map((row: { slot: number; removing?: true }) => [row.slot, row.removing ?? false])).toEqual([
      [2, false],
      [1, true],
    ]);
    expect(store.has(DESKTOP_KEY)).toBe(false);
  });
});

// =============================================================================
// 수리 3회차 (#6176): 시작 때 늦게 답한 키체인 읽기 · 지우는 표시 · 키체인 고정 주소.
// =============================================================================
describe("desktop: a keychain read that answers late never overrides what happened meanwhile (code r3 High 1)", () => {
  beforeEach(() => {
    mocks.desktop = true;
  });
  const before: LoginResponse["member"] = { ...member, id: "0199aaaa-0000-7000-8000-00000000000f" };
  const storedOf = (m: LoginResponse["member"]) => ({
    [DESKTOP_KEY]: JSON.stringify({ realtimeWebSocketUrl: login.realtimeWebSocketUrl, member: m }),
  });

  it("the store selected by a sign-in survives the availability probe and resync", async () => {
    let finish!: (ok: boolean) => void;
    mocks.keychain.available.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const session = await loadStore(storedOf(before));
    const boot = session.initSessionStore();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    session.applyLogin(login);
    finish(true);
    await boot;
    expect(session.getSessionStorageMode()).toBe("web");
    expect(JSON.parse(store.get(WEB_KEY)!).member.id).toBe(member.id);
    await session.exclusiveRotation(async () => {});
    expect(session.getPersistedSession()?.member.id).toBe(member.id);
  });

  it("a fresh first-slot credential survives a pending removal from an earlier run", async () => {
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"]]));
    const session = await loadStore(storedOf(member));
    mocks.keychain.handle.mockResolvedValue("shell:previous");
    await session.initSessionStore();
    mocks.keychain.clear.mockResolvedValue(false);
    session.clearSession("signed-out");
    await flush();
    expect(JSON.parse(store.get("momo.accounts.ledger.v1")!).rows[0].removing).toBe(true);
    // A single-login writer replaces the item and metadata without touching the ledger.
    let item = "shell:previous";
    mocks.keychain.store.mockImplementationOnce(async () => {
      item = "shell:renewed";
      return true;
    });
    expect(await mocks.keychain.store("renewed", SERVER)).toBe(true);
    mocks.keychain.handle.mockImplementation(async () => item);
    const restarted = await loadStore({ ...Object.fromEntries(store), ...storedOf(member) });
    mocks.keychain.clear.mockClear();
    await restarted.initSessionStore();
    expect(restarted.getRefreshToken()).toBe("shell:renewed");
    expect(mocks.keychain.clear).not.toHaveBeenCalled();
    expect(restarted.getAccountLedger()?.rows[0]?.removing).toBeFalsy();
  });

  it("a web fallback keeps a pending keychain cleanup without prompting on restart", async () => {
    const session = await loadStore(storedOf(member));
    mocks.keychain.handle.mockResolvedValue("shell:previous");
    await session.initSessionStore();
    mocks.keychain.clear.mockResolvedValue(false);
    session.clearSession("signed-out");
    await flush();
    mocks.keychain.store.mockResolvedValue(false);
    session.applyLogin(login);
    await flush();
    expect(session.getSessionStorageMode()).toBe("web");
    expect(store.get("momo.desktop.session.pendingClear.v1")).toBe("shell:previous");
    vi.clearAllMocks();
    const restarted = await loadStore(Object.fromEntries(store));
    await restarted.initSessionStore();
    expect(restarted.getRefreshToken()).toBe(login.refreshToken);
    expect(mocks.keychain.available).not.toHaveBeenCalled();
    expect(mocks.keychain.slotStates).toHaveBeenCalledWith(false);
  });

  it("a sign-in landing in the same slot while the keychain is read keeps its member and its token as one pair", async () => {
    let answer: (handle: string | null) => void = () => undefined;
    mocks.keychain.handle.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const session = await loadStore(storedOf(before));
    const hydrating = session.initSessionStore();
    await vi.waitFor(() => expect(mocks.keychain.handle).toHaveBeenCalledTimes(1));
    session.applyLogin(login);
    answer("shell:stale");
    await hydrating;
    await flush();

    expect(session.getPersistedSession()?.member.id).toBe(member.id);
    expect(session.getRefreshToken()).toBe("refresh.token");
    expect(JSON.parse(store.get(DESKTOP_KEY)!).member.id).toBe(member.id);
  });

  it("a slot erased while the keychain is read is not brought back by the late answer", async () => {
    let answer: (handle: string | null) => void = () => undefined;
    mocks.keychain.handle.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const session = await loadStore(storedOf(before));
    const hydrating = session.initSessionStore();
    await vi.waitFor(() => expect(mocks.keychain.handle).toHaveBeenCalledTimes(1));
    session.clearSession("signed-out");
    answer("shell:stale");
    await hydrating;
    await flush();

    expect(session.hasPersistedSession()).toBe(false);
    expect(session.getRefreshToken()).toBeNull();
    expect(store.has(DESKTOP_KEY)).toBe(false);
  });

  it("a half session found after a sign-in landed meanwhile does not erase that sign-in", async () => {
    let answer: (handle: string | null) => void = () => undefined;
    mocks.keychain.handle.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "absent"]]));
    const session = await loadStore(storedOf(before));
    const hydrating = session.initSessionStore();
    await vi.waitFor(() => expect(mocks.keychain.handle).toHaveBeenCalledTimes(1));
    session.applyLogin(login);
    answer(null);
    await hydrating;
    await flush();

    expect(JSON.parse(store.get(DESKTOP_KEY) ?? "null")?.member.id).toBe(member.id);
    expect(mocks.keychain.clear).not.toHaveBeenCalled();
    expect(session.getRefreshToken()).toBe("refresh.token");
  });
});

describe("desktop: slot 1's removal keeps its mark until the keychain is known to be done (code r3 High 3)", () => {
  beforeEach(() => {
    mocks.desktop = true;
  });
  const LEDGER = "momo.accounts.ledger.v1";
  const other: LoginResponse["member"] = { ...member, id: "0199aaaa-0000-7000-8000-000000000002", workspaceId: "00000000-0000-7000-8000-000000000002" };
  const metadataOf = (m: LoginResponse["member"]) => JSON.stringify({ realtimeWebSocketUrl: login.realtimeWebSocketUrl, member: m });
  const ledger = JSON.stringify({
    version: 1,
    lastSlot: 2,
    rows: [
      { slot: 1, generation: "g1", origin: SERVER, workspaceId: member.workspaceId, memberId: member.id, addedAtMs: 1, state: "ok", removing: true },
      { slot: 2, generation: "g2", origin: SERVER, workspaceId: other.workspaceId, memberId: other.id, addedAtMs: 2, state: "ok" },
    ],
  });
  const marks = () =>
    JSON.parse(store.get(LEDGER)!).rows.map((row: { slot: number; removing?: true }) => [row.slot, row.removing ?? false]);

  // 첫 칸 기록은 이미 지웠고 키체인은 삭제를 거절했다: 시작은 첫 칸 항목을 읽지 않으므로(MOMO-606) 「없음」을 확인하지 못했다.
  it("its record already gone and its item never confirmed deleted: the mark survives two starts, slot 1's item untouched", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : "shell:one"));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[2, "present"]]));
    mocks.keychain.clear.mockResolvedValue(false);
    let session = await loadStore({ [`${DESKTOP_KEY}.slot2`]: metadataOf(other), [LEDGER]: ledger });
    await session.initSessionStore();
    await flush();
    await flush();
    expect(marks()).toEqual([
      [1, true],
      [2, false],
    ]);
    session = await loadStore(Object.fromEntries(store));
    await session.initSessionStore();
    await flush();
    await flush();
    expect(marks()).toEqual([
      [1, true],
      [2, false],
    ]);
    // Slot 1's item is neither read nor deleted at start (MOMO-606: no password dialog before a sign-in).
    expect(mocks.keychain.handle.mock.calls.filter((call) => call.length === 0)).toEqual([]);
    expect(mocks.keychain.clear.mock.calls.filter((call) => call.length === 0)).toEqual([]);
  });

  it("the shell saying slot 1's item is absent is a confirmed absence: the mark goes", async () => {
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : null));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "absent"], [2, "present"]]));
    const session = await loadStore({ [DESKTOP_KEY]: metadataOf(member), [`${DESKTOP_KEY}.slot2`]: metadataOf(other), [LEDGER]: ledger });
    await session.initSessionStore();
    await flush();
    await flush();
    expect(marks()).toEqual([[2, false]]);
  });
});

describe("desktop: a token's keychain write is pinned to the server that issued it (security r3 L1 · S6)", () => {
  beforeEach(() => {
    mocks.desktop = true;
  });
  const LEDGER = "momo.accounts.ledger.v1";
  const OLD = "https://old.oort.test";

  it("a sign-in over a slot 1 line left on another server pins its token to the server it signed in on", async () => {
    // Slot 1's line waits for a sign-in again, on a server another build moved away from.
    const session = await loadStore({
      [LEDGER]: JSON.stringify({
        version: 1,
        lastSlot: 1,
        rows: [{ slot: 1, generation: "g1", origin: OLD, base: OLD, workspaceId: member.workspaceId, memberId: member.id, addedAtMs: 1, state: "reauth" }],
      }),
    });
    await session.initSessionStore();
    await flush();
    session.applyLogin(login);
    await flush();
    expect(mocks.keychain.store).toHaveBeenCalledWith("refresh.token", SERVER);
    expect(mocks.keychain.store).not.toHaveBeenCalledWith("refresh.token", OLD);
  });

  it("a raw token for a slot whose line is on another server than the chosen one is pinned to the line's server", async () => {
    const other: LoginResponse["member"] = { ...member, id: "0199aaaa-0000-7000-8000-000000000002", workspaceId: "00000000-0000-7000-8000-000000000002" };
    const metadataOf = (m: LoginResponse["member"]) => JSON.stringify({ realtimeWebSocketUrl: login.realtimeWebSocketUrl, member: m });
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => (args[0] === 2 ? "shell:two" : "shell:one"));
    mocks.keychain.slotStates.mockResolvedValue(new Map([[1, "present"], [2, "present"]]));
    // Both lines signed in on OLD; another build moved the chosen server since (it does not know slot 2).
    const session = await loadStore({
      [DESKTOP_KEY]: metadataOf(member),
      [`${DESKTOP_KEY}.slot2`]: metadataOf(other),
      [LEDGER]: JSON.stringify({
        version: 1,
        lastSlot: 2,
        rows: [
          { slot: 1, generation: "g1", origin: OLD, base: OLD, workspaceId: member.workspaceId, memberId: member.id, addedAtMs: 1, state: "ok" },
          { slot: 2, generation: "g2", origin: OLD, base: OLD, workspaceId: other.workspaceId, memberId: other.id, addedAtMs: 2, state: "ok" },
        ],
      }),
    });
    await session.initSessionStore();
    await flush();
    expect(session.getCurrentSlot()).toBe(2);
    // The core rotated a token the keychain never confirmed (a raw one): it is written with its slot's server.
    session.currentAccount().applyRotation("access.raw", "refresh.raw");
    await flush();
    expect(mocks.keychain.store).toHaveBeenCalledWith("refresh.raw", OLD, 2);
  });
});

// 첫 칸에서 로그아웃하고, 열쇠고리가 답하기 전에 앱이 꺼진 때(ADR-0227 I-5). 셸과 열쇠고리는 흉내지만 항목이 정말 있고 없고를 셈한다.
describe("desktop: a sign-out of slot 1 closed before the keychain answered", () => {
  const LEDGER = "momo.accounts.ledger.v1";
  const DUTY = "momo.desktop.session.pendingClear.v1";
  const ONE = "shell:11111111111111111111111111111111";
  const TWO = "shell:22222222222222222222222222222222";
  const other: LoginResponse["member"] = { ...member, id: "0199aaaa-0000-7000-8000-000000000002", workspaceId: "00000000-0000-7000-8000-000000000002" };
  const metadataOf = (m: LoginResponse["member"]) => JSON.stringify({ realtimeWebSocketUrl: login.realtimeWebSocketUrl, member: m });
  const row = (slot: number, who: LoginResponse["member"], more = {}) => ({
    slot, generation: `g${slot}`, origin: SERVER, workspaceId: who.workspaceId, memberId: who.id, addedAtMs: slot, state: "ok", ...more,
  });

  /** 칸마다 든 항목의 이름표. 앱을 껐다 켜도 남는다. */
  let items: Map<number, string>;
  /** 셸에 닿은 일. 읽기는 첫 칸 것만 적는다. */
  let asked: string[];
  /** 셸이 답하는 법: 한다 · 거절한다 · 앱이 먼저 꺼져 아무 일도 못 한다. */
  let shell: "works" | "refuses" | "gone";
  const never = () => new Promise<never>(() => undefined);

  beforeEach(() => {
    mocks.desktop = true;
    items = new Map([[1, ONE], [2, TWO]]);
    asked = [];
    shell = "works";
    mocks.keychain.handle.mockImplementation(async (...args: unknown[]) => {
      const slot = (args[0] as number | undefined) ?? 1;
      if (slot === 1) asked.push("read 1");
      return items.get(slot) ?? null;
    });
    mocks.keychain.slotStates.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === true) asked.push("read 1");
      return new Map([1, 2].map((slot) => [slot, items.has(slot) && (slot !== 1 || args[0] === true) ? "present" : "absent"] as const));
    });
    // `keychain.rs`: 이름표가 다르면 지우지 않고, 그래도 「됐다」고 답한다.
    mocks.keychain.clear.mockImplementation(async (...args: unknown[]) => {
      const [slot = 1, named] = args as [number?, string?];
      if (shell === "gone") return never();
      asked.push(`clear ${slot} ${shell}`);
      if (shell === "refuses") return false;
      if (named === undefined || items.get(slot) === named) items.delete(slot);
      return true;
    });
    mocks.shell.revoke.mockImplementation(async () => (shell === "gone" ? never() : true));
  });

  /** 두 칸(또는 첫 칸만)으로 켜고, 첫 칸에서 로그아웃하자마자 앱을 끈다. 돌려주는 것은 그때 기기에 남은 기록이다. */
  async function signOutAndClose(slots: 1 | 2 = 2) {
    if (slots === 1) items.delete(2);
    const session = await loadStore({
      [DESKTOP_KEY]: metadataOf(member),
      ...(slots === 2 ? { [`${DESKTOP_KEY}.slot2`]: metadataOf(other) } : {}),
      [LEDGER]: JSON.stringify({ version: 1, lastSlot: 1, rows: slots === 2 ? [row(1, member), row(2, other)] : [row(1, member)] }),
    });
    await import("./coreHost");
    const { logout } = await import("@momo/core/lib/api");
    await session.initSessionStore();
    session.applyRotation("access.one", ONE);
    await flush();
    shell = "gone";
    void logout();
    await flush();
    expect(session.hasPersistedSession()).toBe(false);
    asked.length = 0;
    return Object.fromEntries(store);
  }
  const start = async (left: Record<string, string>) => {
    const session = await loadStore(left);
    await session.initSessionStore();
    await flush();
    await flush();
    return session;
  };
  const lines = () => JSON.parse(store.get(LEDGER)!).rows.map((one: { slot: number; removing?: true }) => [one.slot, one.removing ?? false]);

  it("the next start deletes the item it left and drops the mark; the other account is not touched", async () => {
    const left = await signOutAndClose();
    expect(items.get(1)).toBe(ONE);
    shell = "works";
    const session = await start(left);
    expect(items).toEqual(new Map([[2, TWO]]));
    expect(asked).toEqual(["clear 1 works"]);
    expect(lines()).toEqual([[2, false]]);
    expect(store.has(DUTY)).toBe(false);
    expect(store.get(`${DESKTOP_KEY}.slot2`)).toBe(left[`${DESKTOP_KEY}.slot2`]);
    expect(session.switchAccount(2)).toBe(true);
    expect(session.getRefreshToken()).toBe(TWO);
    // 다 했으면 그다음 시작은 첫 칸의 항목에 닿지 않는다(MOMO-606).
    asked.length = 0;
    await start(Object.fromEntries(store));
    expect(asked).toEqual([]);
  });

  it("with no other account the login screen comes at once, and the item goes behind it", async () => {
    const left = await signOutAndClose(1);
    // 아직 답하지 않는 열쇠고리(암호 창이 떠 있는 때)도 첫 화면을 붙잡지 못한다.
    const session = await start(left);
    expect(session.hasPersistedSession()).toBe(false);
    expect(items.get(1)).toBe(ONE);
    shell = "works";
    await start(Object.fromEntries(store));
    expect(items.size).toBe(0);
    expect(lines()).toEqual([]);
  });

  it("a keychain that refuses keeps the mark, and the start after that tries again", async () => {
    const left = await signOutAndClose();
    shell = "refuses";
    await start(left);
    expect(items.get(1)).toBe(ONE);
    expect(lines()).toEqual([[1, true], [2, false]]);
    shell = "works";
    await start(Object.fromEntries(store));
    expect(items.has(1)).toBe(false);
    expect(lines()).toEqual([[2, false]]);
  });

  it("a keychain that answers long after the wait still takes the mark down", async () => {
    const left = await signOutAndClose();
    shell = "works";
    let answer = () => {};
    mocks.keychain.clear.mockImplementationOnce((...args: unknown[]) => new Promise<boolean>((resolve) => {
      answer = () => { items.delete((args[0] as number | undefined) ?? 1); resolve(true); };
    }));
    const { KEYCHAIN_WAIT_MS } = await start(left);
    expect(lines()).toEqual([[1, true], [2, false]]);
    await new Promise((resolve) => setTimeout(resolve, KEYCHAIN_WAIT_MS + 200));
    answer();
    await flush();
    await flush();
    expect(items.has(1)).toBe(false);
    expect(lines()).toEqual([[2, false]]);
  }, 15_000);

  it("a mark that names no item is left as it was", async () => {
    const { [DUTY]: _named, ...left } = await signOutAndClose();
    shell = "works";
    await start(left);
    expect([...items.keys()]).toEqual([1, 2]);
    expect(asked).toEqual([]);
    expect(Object.fromEntries(store)).toEqual(left);
  });

  it("a session the server had ended, closed the same way, goes too; its line still waits for a sign-in", async () => {
    items.delete(2);
    const before = await loadStore({
      [DESKTOP_KEY]: metadataOf(member),
      [LEDGER]: JSON.stringify({ version: 1, lastSlot: 1, rows: [row(1, member)] }),
    });
    await before.initSessionStore();
    await flush();
    shell = "gone";
    before.markAuthExpired();
    before.clearSession();
    await flush();
    expect(items.get(1)).toBe(ONE);
    shell = "works";
    await start(Object.fromEntries(store));
    expect(items.size).toBe(0);
    expect(JSON.parse(store.get(LEDGER)!).rows).toMatchObject([{ slot: 1, state: "reauth" }]);
  });

  it("an item another sign-in has put there since is not the one to delete", async () => {
    const left = await signOutAndClose();
    const since = "shell:33333333333333333333333333333333";
    items.set(1, since);
    shell = "works";
    await start(left);
    expect(items.get(1)).toBe(since);
    expect(lines()).toEqual([[2, false]]);
  });

  it("a sign-in another window made while this start waited for the shell is not erased", async () => {
    const left = await signOutAndClose(1);
    shell = "works";
    mocks.keychain.slotStates.mockImplementationOnce(async () => {
      store.set(DESKTOP_KEY, metadataOf(other));
      items.set(1, TWO);
      return new Map([[1, "absent"]]);
    });
    const session = await start(left);
    expect(store.has(DESKTOP_KEY)).toBe(true);
    expect(items.get(1)).toBe(TWO);
    expect(session.getRefreshToken()).toBe(TWO);
  });

  it("a sign-in made while the item is still being deleted keeps its own token", async () => {
    const left = await signOutAndClose(1);
    let answer = () => {};
    mocks.keychain.clear.mockImplementationOnce((...args: unknown[]) =>
      new Promise<boolean>((done) => {
        answer = () => {
          if (items.get(1) === args[1]) items.delete(1);
          done(true);
        };
      })
    );
    mocks.keychain.store.mockImplementation(async () => {
      items.set(1, TWO);
      return true;
    });
    const session = await start(left);
    session.applyLogin(login);
    await flush();
    answer();
    await flush();
    await flush();
    expect(items).toEqual(new Map([[1, TWO]]));
    expect(lines()).toEqual([[1, false]]);
    expect(session.hasPersistedSession()).toBe(true);
  });
});
