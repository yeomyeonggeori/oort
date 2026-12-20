// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const path = process.env.COMPAT_STATE!;
const step = process.env.COMPAT_STEP!;
const desktop = process.env.COMPAT_PLATFORM === "desktop";
const server = "https://account.example";
const member = { id: "member", workspaceId: "ws", kind: "human" as const, displayName: "Member", handle: "member" };
const websocket = "wss://account.example/ws";
interface State {
  storage: Record<string, string>;
  item: string | null;
  issued: number;
}
const state: State = existsSync(path)
  ? JSON.parse(readFileSync(path, "utf8"))
  : { storage: {}, item: null, issued: 0 };
let clears = 0;

function handle(): string | null {
  return state.item ? "shell:" + createHash("sha256").update(state.item).digest("hex").slice(0, 32) : null;
}

vi.mock("@/lib/tauri", async (original) => ({
  ...await original<object>(),
  isDesktop: () => desktop,
  desktopKeychain: {
    available: async () => true,
    slotStates: async (first: boolean) => new Map(first ? [[1, state.item ? "present" : "absent"]] : []),
    handle: async () => handle(),
    store: async (token: string) => { state.item = token; return true; },
    clear: async (_slot?: number, expected?: string) => {
      clears++;
      if (step === "remove") return false;
      if (!expected || expected === handle()) state.item = null;
      return true;
    },
  },
  desktopRotationHold: { begin: async () => false },
}));

it("restores the last successful sign-in across builds", async () => {
  for (const [key, value] of Object.entries(state.storage)) localStorage.setItem(key, value);
  localStorage.setItem("momo.web.server.v1", server);
  const key = "momo.web.session.v1";
  const before = localStorage.getItem(key);
  const keysBefore = Object.keys(localStorage);
  const session = await import("@/lib/session");
  await session.initSessionStore();
  if (desktop) {
    if (step === "resume") {
      expect(state.item).toBe("refresh-renew");
      expect(session.getPersistedSession()?.member.id).toBe(member.id);
      expect(session.getRefreshToken()).toBe(handle());
      expect(clears).toBe(0);
    } else {
      session.applyLogin({ member, realtimeWebSocketUrl: websocket, accessToken: "access", refreshToken: "refresh-" + step });
      await session.exclusiveRotation(async () => {});
      expect(state.item).toBe("refresh-" + step);
      if (step === "remove") {
        session.clearSession();
        await vi.waitFor(() => expect(clears).toBe(1));
        expect(JSON.parse(localStorage.getItem("momo.accounts.ledger.v1")!).rows[0].removing).toBe(true);
      }
    }
  } else {
    expect(localStorage.getItem(key)).toBe(before);
    const added = Object.keys(localStorage).filter(name => !keysBefore.includes(name));
    expect(added).toEqual(step === "restore" && !keysBefore.includes("momo.accounts.ledger.v1") ? ["momo.accounts.ledger.v1"] : []);
    let logins = 0;
    let refreshes = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === server + "/v1/auth/login") logins++;
      else if (url === server + "/v1/auth/refresh") {
        expect(JSON.parse(String(init?.body)).refreshToken).toBe("refresh-" + state.issued);
        refreshes++;
      } else return Response.json(member);
      state.issued++;
      return Response.json({ member, realtimeWebSocketUrl: websocket, accessToken: "access", refreshToken: "refresh-" + state.issued });
    });
    await import("@/lib/coreHost");
    const api = await import("@momo/core/lib/api");
    const result = step === "login" ? await api.login("member@example.com", "sample") : await api.restoreSession();
    expect(result?.member.id).toBe(member.id);
    expect([logins, refreshes]).toEqual(step === "login" ? [1, 0] : [0, 1]);
  }
  state.storage = Object.fromEntries(Object.keys(localStorage).map(name => [name, localStorage.getItem(name)!]));
  writeFileSync(path, JSON.stringify(state));
});
