import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  authedRequest,
  fetchAttachmentContent,
  fetchMemberAvatar,
  fetchRealtimeToken,
  leaveHuddleOnPageExit,
  refreshSessionOutcome,
} from "./api";
import { AccountOriginRefused } from "./accountSet";
import { AuthRedirectRefused, NetworkError } from "./http";
import { listReminders } from "../features/reminders/api";

// ADR-0227 I-1 · D4 (#6176): 한 칸의 토큰은 그 칸에 고정된 origin 으로만 나간다.
// 고정은 a.test, 저장된 서버는 b.test 인 기기를 흉내 낸다 — 토큰이 실린 요청은 네트워크 전에 거절돼야 한다.
const PINNED = "https://a.test";
const OTHER = "https://b.test";
const WS = "00000000-0000-0000-0000-0000000000a1";

let base = OTHER;
let fetchMock: ReturnType<typeof vi.fn>;

function session(): SessionPort {
  return {
    getAccessToken: () => "at-a",
    getRefreshToken: () => "rt-a",
    getPersistedSession: () => ({
      refreshToken: "rt-a",
      realtimeWebSocketUrl: "wss://a.test/ws",
      member: { id: "m1", workspaceId: WS, kind: "human", displayName: "김도현", handle: "dohyeon" },
    }),
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
    accountOrigin: () => PINNED,
  };
}

beforeEach(() => {
  base = OTHER;
  installCoreHost({
    apiBase: () => base,
    absoluteApiBase: () => base,
    buildMode: () => "test",
    session: session(),
  });
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

// 「토큰 · 주소를 읽는 자리 표」의 자리마다 한 줄. 표에 자리를 더하면 여기에도 더한다.
const readSites: Array<[string, () => Promise<unknown>]> = [
  ["요청 문(authedRequest)", () => authedRequest("/v1/me")],
  ["기능 요청 문(reminders)", () => listReminders(WS)],
  ["첨부 내용 받기", () => fetchAttachmentContent(WS, "c1", "f1")],
  ["아바타 받기", () => fetchMemberAvatar(`/v1/workspaces/${WS}/members/m1/avatar/content`)],
  ["실시간 토큰 콜백", () => fetchRealtimeToken()],
];

describe("I-1 — a token never leaves for another origin", () => {
  it.each(readSites)("%s: refused before the network", async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(AccountOriginRefused);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(readSites)("%s: goes out when the server is the pinned one", async (_name, call) => {
    base = PINNED;
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ token: "t", items: [] }), { status: 200 }));
    await call().catch(() => {});
    expect(fetchMock).toHaveBeenCalled();
    for (const [url] of fetchMock.mock.calls) expect(String(url).startsWith(PINNED)).toBe(true);
  });

  it("the request sent when the page is left: nothing is sent", () => {
    leaveHuddleOnPageExit(WS, "h1");
    expect(fetchMock).not.toHaveBeenCalled();
    base = PINNED;
    leaveHuddleOnPageExit(WS, "h1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the refresh token in a rotation's body is not posted to another origin", async () => {
    await expect(refreshSessionOutcome()).resolves.toBe("unreachable");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("D4 — an authenticated request does not follow a redirect", () => {
  it("asks for a manual redirect and refuses a 3xx as if nothing had answered", async () => {
    base = PINNED;
    fetchMock.mockImplementation(async () => new Response(null, { status: 302, headers: { Location: `${OTHER}/v1/me` } }));
    const failure = await authedRequest("/v1/me").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NetworkError);
    expect((failure as NetworkError).cause).toBeInstanceOf(AuthRedirectRefused);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).redirect).toBe("manual");
  });

  it("content fetches refuse a redirect too", async () => {
    base = PINNED;
    fetchMock.mockImplementation(async () => new Response(null, { status: 307, headers: { Location: `${OTHER}/x` } }));
    await expect(fetchAttachmentContent(WS, "c1", "f1")).rejects.toBeInstanceOf(NetworkError);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).redirect).toBe("manual");
  });
});
