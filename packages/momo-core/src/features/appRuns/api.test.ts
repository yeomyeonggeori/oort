import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { fetchWorkspace, renameWorkspace } from "../settings/api";
import { appRunsBody, sendAppRuns } from "./api";
import type { AppRunBatch } from "./model";

const WS = "00000000-0000-7000-8000-000000000001";
const ID = "3f0e6a52-9a0b-4c7e-8d11-5b2f7c9e4a10";
const PENDING: AppRunBatch = {
  batch: ID,
  lines: [
    { day: "2026-12-23", surface: "ios", appVersion: "0.1.52", build: "3120", sessions: 4, crashed: 0, endedUnknown: 1, screenLost: 0 },
    { day: "2026-12-24", surface: "macos", appVersion: "0.1.52", build: "3121", sessions: 9, crashed: 1, endedUnknown: 2, screenLost: 3 },
  ],
};

beforeEach(() => {
  const session: SessionPort = {
    getAccessToken: () => "access-token",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

function answer(status: number, body: unknown = null, headers: Record<string, string> = {}) {
  const fetchMock = vi.fn(async (..._sent: [RequestInfo | URL, RequestInit?]) =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("보내는 본문", () => {
  it("ADR-0238 D3의 칸과 글자까지 같다", async () => {
    const fetchMock = answer(204);
    await sendAppRuns(PENDING);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://oort.test/v1/app-runs");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(
      `{"batch":"${ID}","lines":[` +
        `{"day":"2026-12-23","surface":"ios","app_version":"0.1.52","build":"3120","sessions":4,"crashed":0,"ended_unknown":1,"screen_lost":0},` +
        `{"day":"2026-12-24","surface":"macos","app_version":"0.1.52","build":"3121","sessions":9,"crashed":1,"ended_unknown":2,"screen_lost":3}]}`
    );
  });

  it("저장된 줄에 다른 칸이 있어도 따라 나가지 않는다", () => {
    const stored = { ...PENDING.lines[0], slot: "a1b2", workspaceId: WS, memberId: "m", device: "iPhone", server: "https://oort.test" };
    const body = appRunsBody({ ...PENDING, lines: [stored], notBefore: 1 } as AppRunBatch);
    expect(Object.keys(body)).toEqual(["batch", "lines"]);
    expect(Object.keys(body.lines[0])).toEqual([
      "day", "surface", "app_version", "build", "sessions", "crashed", "ended_unknown", "screen_lost",
    ]);
  });
});

describe("서버의 답", () => {
  it("상태와 기다릴 시간을 그대로 준다", async () => {
    answer(429, { error: { code: "rate_limited" } }, { "Retry-After": "120" });
    expect(await sendAppRuns(PENDING)).toMatchObject({ status: 429, retryAfterSeconds: 120 });
  });

  it("끊기거나 도중에 멈추면 답이 없는 것이다", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Network request failed"); }));
    expect(await sendAppRuns(PENDING)).toEqual({ status: null });
    const stopped = new AbortController();
    stopped.abort();
    expect(await sendAppRuns(PENDING, stopped.signal)).toEqual({ status: null });
  });
});

describe("이 서버가 받는가", () => {
  it.each([
    [true, true], [false, undefined], [undefined, undefined], [null, undefined], ["true", undefined], [1, undefined],
  ])("appRunsEnabled: %o → %o", async (raw, want) => {
    const workspace = { id: WS, name: "오르트", slug: "oort", ...(raw === undefined ? {} : { appRunsEnabled: raw }) };
    answer(200, { workspace });
    expect((await fetchWorkspace(WS)).appRunsEnabled).toBe(want);
    expect((await renameWorkspace(WS, "오르트", 1)).appRunsEnabled).toBe(want);
  });
});
