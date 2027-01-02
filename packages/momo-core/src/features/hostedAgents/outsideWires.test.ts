import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, removeAgentAvatar, setAgentProduct } from "../../lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { fetchWorkspace } from "../settings/api";
import { uploadMyAvatarWith } from "../settings/memberAvatarUpload";
import { getAgentPortEvents, registerHostedDoorbell, turnOnAgentPortEvents } from "./api";
import { firstRingCopy, parseHostedDoorbellResponse } from "./doorbell";
import { parseOauthConsentPreview } from "./oauthConsent";

// #8092: 서버가 새로 준 칸과 길. 칸이 없는 옛 서버에서는 그 자리가 서지 않아야 하므로 「없음」과 「거짓」을 가른다.

const WS = "00000000-0000-7000-8000-000000000001";
const BOT = "00000000-0000-7000-8000-0000000000a1";
const CONN = "00000000-0000-7000-8000-0000000000c1";
const BASE = "https://oort.test/v1/workspaces/" + WS;

let answer: (url: string, init?: RequestInit) => unknown = () => ({});
const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
  const body = answer(String(url), init);
  return body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
});
const sent = () => fetchMock.mock.calls.map(([url, init]) => [init?.method ?? "GET", String(url), init?.body ? JSON.parse(String(init.body)) : undefined]);

beforeEach(() => {
  const session: SessionPort = {
    getAccessToken: () => "access", getRefreshToken: () => null, getPersistedSession: () => null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetCoreHost();
});

const workspace = (over: Record<string, unknown>) => ({ workspace: { id: WS, slug: "demo", name: "팀", updatedAtMs: 1, roleLabels: {}, ...over } });

describe("공간 읽기의 세 칸", () => {
  it("참일 때만 자리를 열고, 초인종은 모름과 꺼짐을 가른다", async () => {
    answer = () => workspace({ agentProductEditable: true, agentAvatarEditable: true, doorbellEnabled: false });
    expect(await fetchWorkspace(WS)).toMatchObject({ agentProductEditable: true, agentAvatarEditable: true, doorbellEnabled: false });
    for (const over of [{}, { agentProductEditable: "true", agentAvatarEditable: 1, doorbellEnabled: "on" }]) {
      answer = () => workspace(over);
      const read = await fetchWorkspace(WS);
      for (const key of ["agentProductEditable", "agentAvatarEditable", "doorbellEnabled"]) expect(read).not.toHaveProperty(key);
    }
  });
});

describe("무엇인지 고르기 · 사진", () => {
  it("고른 것을 보내고 null은 지운다. 모르는 제품이 돌아오면 없는 것이다", async () => {
    answer = (_url, init) => JSON.parse(String(init?.body));
    expect(await setAgentProduct(WS, BOT, "dots")).toBe("dots");
    expect(await setAgentProduct(WS, BOT, null)).toBeNull();
    answer = () => ({ product: "someone-else" });
    expect(await setAgentProduct(WS, BOT, "grokbot")).toBeNull();
    expect(sent().slice(0, 2)).toEqual([
      ["PUT", `${BASE}/agents/${BOT}/product`, { product: "dots" }],
      ["PUT", `${BASE}/agents/${BOT}/product`, { product: null }],
    ]);
  });

  it("에이전트의 사진은 그 에이전트의 길로 올리고 지운다. 내 사진의 길은 건드리지 않는다", async () => {
    answer = (url) => url.endsWith("/uploads")
      ? { media: { id: "m1", status: "pending", uploadUrl: "https://drive.test/cap" }, id: "m1", status: "pending", uploadUrl: "https://drive.test/cap" }
      : { media: { id: "m1", memberId: BOT, status: "ready", avatarUrl: "/a" }, id: "m1", memberId: BOT, status: "ready", avatarUrl: "/a" };
    const file = { name: "face.png", mime: "image/png", size: 3 };
    await uploadMyAvatarWith(WS, file, async () => ({ ok: true }), BOT);
    await uploadMyAvatarWith(WS, file, async () => ({ ok: true }));
    answer = () => new Response(null, { status: 204 });
    await removeAgentAvatar(WS, BOT);
    const paths = sent().map(([method, url]) => `${method} ${String(url).slice(BASE.length)}`);
    expect(paths[0]).toBe(`POST /agents/${BOT}/avatar/uploads`);
    expect(paths[1]).toBe(`POST /agents/${BOT}/avatar/m1/complete`);
    expect(paths[2]).not.toContain("/agents/");
    expect(paths.at(-1)).toBe(`DELETE /agents/${BOT}/avatar`);
  });
});

describe("승인 화면의 신호", () => {
  const preview = (over: Record<string, unknown>) =>
    parseOauthConsentPreview({
      clientId: "c", redirectUri: "https://chatgpt.com/x", resource: "https://oort.test/v1/mcp/agent-port", issuer: "https://oort.test",
      requestedScopes: ["agent:port:connect"], expiresAtMs: 1, candidates: [], ...over,
    });

  it("「관리자가 켜야 한다」는 참 · 거짓일 때만 읽는다", () => {
    expect(preview({ signalsNeedAdmin: true }).signalsNeedAdmin).toBe(true);
    expect(preview({ signalsNeedAdmin: false }).signalsNeedAdmin).toBe(false);
    for (const signalsNeedAdmin of [undefined, "true", 1]) expect(preview({ signalsNeedAdmin })).not.toHaveProperty("signalsNeedAdmin");
  });

  it("스위치는 켜기만 보낸다. 모양이 다르면 꺼졌다고 읽지 않는다", async () => {
    answer = (_url, init) => ({ enabled: init?.method === "PUT", installEnabled: true });
    expect(await getAgentPortEvents(WS)).toEqual({ enabled: false, installEnabled: true });
    expect(await turnOnAgentPortEvents(WS)).toEqual({ enabled: true, installEnabled: true });
    expect(sent()).toEqual([
      ["GET", `${BASE}/agent-port-events`, undefined],
      ["PUT", `${BASE}/agent-port-events`, { enabled: true }],
    ]);
    answer = () => ({});
    await expect(getAgentPortEvents(WS)).rejects.toThrow();
  });
});

describe("초인종의 첫 울림", () => {
  const saved = (ring?: unknown) => ({ connectionId: CONN, url: "https://hooks.test/a", secretMasked: "••••wxyz", registeredAtMs: 2, ...(ring === undefined ? {} : { ring }) });

  it("네 결과가 네 문장이고, 401 · 403만 키를 말한다. 모르는 결과는 저장을 실패로 만들지 않는다", () => {
    const key = (ring: unknown) => {
      const read = parseHostedDoorbellResponse(saved(ring)).ring;
      return read && firstRingCopy(read).key.replace("hostedAgents.grok.", "");
    };
    expect(key({ result: "delivered", status: "http_200" })).toBe("ringDelivered");
    expect([key({ result: "failed", status: "http_401" }), key({ result: "failed", status: "http_403" })]).toEqual(["ringKey", "ringKey"]);
    expect([key({ result: "failed", status: "http_404" }), key({ result: "failed" })]).toEqual(["ringFailed", "ringFailed"]);
    expect(key({ result: "pending" })).toBe("ringPending");
    expect(key({ result: "limited", nextAllowedAtMs: 5 })).toBe("ringLimited");
    for (const odd of [undefined, null, "delivered", { result: "exploded" }]) expect(key(odd)).toBeUndefined();
  });

  it("서버가 12초를 기다려도 먼저 끊지 않는다: 저장된 키를 실패로 말하게 된다", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => new Promise((resolve, reject) => {
      const done = setTimeout(() => resolve(new Response(JSON.stringify(saved({ result: "pending" })), { status: 200, headers: { "content-type": "application/json" } })), 16_000);
      init?.signal?.addEventListener("abort", () => { clearTimeout(done); reject(new DOMException("aborted", "AbortError")); });
    }));
    const registering = registerHostedDoorbell(WS, CONN, { url: "https://hooks.test/a", secret: globalThis.crypto.randomUUID() }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(16_000);
    const answered = await registering;
    expect(answered).not.toBeInstanceOf(ApiError);
    expect(answered).not.toBeInstanceOf(Error);
  });
});
