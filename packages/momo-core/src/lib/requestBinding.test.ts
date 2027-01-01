import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  authedRequest,
  authedRequestOnce,
  authedResponseOnce,
  authenticate,
  claimOwnerPassword,
  joinWithInvite,
  login,
  redeemDeviceLink,
  fetchAttachmentContent,
  fetchMemberAvatar,
  fetchRealtimeToken,
  leaveHuddleOnPageExit,
  leaveWorkspaceAs,
  refreshSessionOutcome,
} from "./api";
import { AccountOriginRefused } from "./accountSet";
import { AuthRedirectRefused, NetworkError } from "./http";
import { AccountWorkspaceRefused } from "./requestBinding";
import { listProjects } from "../features/projects/api";
import { listReminders } from "../features/reminders/api";
import { fetchProviderLink } from "../features/settings/api";
import { listMemoryDigests } from "../features/memory/api";
import { listWebhookInstallations } from "../features/webhooks/api";
import { previewCliConsent } from "../features/cliLogin/api";
import { listHostedConnections, ringHostedDoorbell } from "../features/hostedAgents/api";
import { issueDeviceLink } from "../features/auth/deviceLink";
import { fetchActionsCatalog } from "../features/commands/serverActions";

// ADR-0227 I-1 · D4 (#6176): 한 칸의 토큰은 그 칸에 고정된 origin 으로만 나간다.
// 고정은 a.test, 저장된 서버는 b.test 인 기기를 흉내 낸다 — 토큰이 실린 요청은 네트워크 전에 거절돼야 한다.
const PINNED = "https://a.test";
const OTHER = "https://b.test";
const WS = "00000000-0000-0000-0000-0000000000a1";

let base = OTHER;
let fetchMock: ReturnType<typeof vi.fn>;
/** The access token the session answers; null = a request that carries none. */
let access: string | null = "at-a";
/** What the host says the token was issued for; undefined = a host that does not say. */
let issuedFor: string | undefined;

function session(): SessionPort {
  return {
    getAccessToken: () => access,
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
    ...(issuedFor === undefined ? {} : { accountWorkspace: () => issuedFor ?? null }),
  };
}

beforeEach(() => {
  base = OTHER;
  access = "at-a";
  issuedFor = undefined;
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
  ["단발 요청 문(authedRequestOnce)", () => authedRequestOnce("/v1/me")],
  ["단발 요청 문(authedResponseOnce)", () => authedResponseOnce("/v1/me")],
  ["기능 요청 문(reminders)", () => listReminders(WS)],
  ["기능 요청 문(settings)", () => fetchProviderLink()],
  ["기능 요청 문(memory)", () => listMemoryDigests(WS, "c1")],
  ["기능 요청 문(webhooks)", () => listWebhookInstallations(WS)],
  ["기능 요청 문(cliLogin)", () => previewCliConsent(WS, "r")],
  ["기능 요청 문(hostedAgents)", () => listHostedConnections(WS)],
  ["초인종 요청(hostedAgents)", () => ringHostedDoorbell(WS, "c1")],
  ["기기 연결(deviceLink)", () => issueDeviceLink()],
  ["첨부 내용 받기", () => fetchAttachmentContent(WS, "c1", "f1")],
  ["아바타 받기", () => fetchMemberAvatar(`/v1/workspaces/${WS}/members/m1/avatar/content`)],
  ["실시간 토큰 콜백", () => fetchRealtimeToken()],
  ["칸의 나가기(leaveWorkspaceAs)", () => leaveWorkspaceAs(session(), WS)],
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

  // 이 자리는 거절을 「아직 모른다」(null)로 삼킨다: 던지지 않지만 네트워크에는 아무것도 나가지 않는다.
  it("the actions catalog: refused quietly, nothing sent", async () => {
    await expect(fetchActionsCatalog(WS)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    base = PINNED;
    await fetchActionsCatalog(WS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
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

describe("I-2 — a token is not spent on another workspace (#4289)", () => {
  const install = (next: string) => {
    issuedFor = next;
    installCoreHost({ apiBase: () => base, absoluteApiBase: () => base, buildMode: () => "test", session: session() });
  };
  const naming = readSites.filter(([name]) => !/단발|authedRequest\)|settings|deviceLink|실시간/.test(name));

  it.each(naming)("%s: refused before the network", async (_name, call) => {
    base = PINNED;
    install("00000000-0000-0000-0000-0000000000b2");
    await expect(call()).rejects.toBeInstanceOf(AccountWorkspaceRefused);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(naming)("%s: goes out for the token's own workspace, whatever the case of its id", async (_name, call) => {
    base = PINNED;
    install(WS.toUpperCase());
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ token: "t", items: [] }), { status: 200 }));
    await call().catch(() => {});
    expect(fetchMock).toHaveBeenCalled();
  });

  it("a read of two steps whose account was left in between: the second step is not sent with the next account's token", async () => {
    base = PINNED;
    install(WS);
    fetchMock.mockImplementation(async () => {
      access = "at-b";
      install("00000000-0000-0000-0000-0000000000b2");
      return new Response(JSON.stringify({ projects: [], nextCursor: null }), { status: 200 });
    });
    await expect(listProjects(WS)).rejects.toBeInstanceOf(AccountWorkspaceRefused);
    expect(fetchMock).toHaveBeenCalledTimes(1);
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

  // 갱신 토큰은 머리가 아니라 본문에 실린다. 그래도 자격이 실린 요청이다: 307·308은 본문을 그대로
  // 다시 보내므로, 따라가면 갱신 토큰이 Location 이 가리키는 곳으로 간다.
  it("a refresh whose token rides in the body does not follow a redirect either", async () => {
    base = PINNED;
    fetchMock.mockImplementation(async () => new Response(null, { status: 307, headers: { Location: `${OTHER}/v1/auth/refresh` } }));
    await expect(refreshSessionOutcome()).resolves.toBe("unreachable");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${PINNED}/v1/auth/refresh`);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).redirect).toBe("manual");
  });
});

// 로그인 전의 요청도 본문에 자격(비밀번호 · 초대 코드 · 소유자 설정 · 기기 연결 증표)을 싣는다. 리다이렉트를 따르지 않고,
// 고정은 그 요청을 받을 서버 자신의 것이다 — 다른 서버에 고정된 「다시 로그인 필요」 줄이 정상 로그인을 막지 않는다.
describe("D4 — a request whose body carries a sign-in credential does not follow a redirect", () => {
  const signIns: Array<[string, () => Promise<unknown>]> = [
    ["로그인", () => login("dohyeon@example.com", "pw")],
    ["계정 더하기의 로그인", () => authenticate("dohyeon@example.com", "pw", undefined, base)],
    ["초대로 참여", () => joinWithInvite("code-1", "dohyeon@example.com", "pw")],
    ["소유자 설정 · 비밀번호 재설정", () => claimOwnerPassword("claim-1", "pw")],
    ["기기 연결 교환", () => redeemDeviceLink("voucher-1", { name: "도현 맥북", platform: "macos" })],
  ];

  it.each(signIns)("%s: sent once to the chosen server with a manual redirect, a 3xx is refused", async (_name, call) => {
    access = null;
    fetchMock.mockImplementation(async () => new Response(null, { status: 307, headers: { Location: `${PINNED}/elsewhere` } }));
    await expect(call()).rejects.toBeInstanceOf(NetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0]).startsWith(`${OTHER}/v1/`)).toBe(true);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).redirect).toBe("manual");
  });
});

// 자격이 실리지 않은 요청은 앞 판과 같은 fetch 옵션으로 나간다: `redirect` 열쇠가 아예 없다(브라우저
// 기본 = 따라감). 리다이렉트 거절은 자격이 실린 요청만의 규칙이다.
describe("D4 — a request that carries no credential is sent as before", () => {
  const tokenless: Array<[string, () => Promise<unknown> | void]> = [
    ["요청 문(authedRequest)", () => authedRequest("/v1/me")],
    ["단발 요청 문(authedRequestOnce)", () => authedRequestOnce("/v1/me")],
    ["단발 요청 문(authedResponseOnce)", () => authedResponseOnce("/v1/me")],
    ["첨부 내용 받기", () => fetchAttachmentContent(WS, "c1", "f1")],
    ["아바타 받기", () => fetchMemberAvatar(`/v1/workspaces/${WS}/members/m1/avatar/content`)],
    ["화면을 떠날 때의 요청", () => leaveHuddleOnPageExit(WS, "h1")],
  ];

  it.each(tokenless)("%s: no redirect option", async (_name, call) => {
    access = null;
    base = PINNED;
    await Promise.resolve(call()).catch(() => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect("redirect" in init).toBe(false);
    expect(new Headers(init.headers).has("Authorization")).toBe(false);
  });

  it.each(tokenless)("%s: the same request with a token asks for manual", async (_name, call) => {
    base = PINNED;
    await Promise.resolve(call()).catch(() => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).redirect).toBe("manual");
  });
});
