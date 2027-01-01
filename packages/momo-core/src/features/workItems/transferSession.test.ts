import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { confirmTransfer, KeptReadStopped, listKeptWork, TransferConflict, transferUnsure } from "./transfer";

// 업무 옮기기가 세션을 어떻게 쓰나 (#8080). 요청 문은 진짜이고 네트워크만 가짜다.
const member = (id: string) => ({ id, workspaceId: "ws", kind: "human", displayName: id, handle: id });
let who = "a";
let token = "old";
const rotated = vi.fn();
const calls: { url: string; method: string; as: string | null }[] = [];
let answer: (url: string) => Response | Promise<Response>;

beforeEach(() => {
  who = "a";
  token = "old";
  calls.length = 0;
  rotated.mockReset();
  const session = {
    getAccessToken: () => `${who}-${token}`, getRefreshToken: () => "refresh", getPersistedSession: () => ({ refreshToken: "refresh", member: member(who) }),
    applyRotation: () => { token = "new"; rotated(); }, markAuthExpired: vi.fn(), clearSession: vi.fn(), applyLogin: vi.fn(),
  } as unknown as SessionPort;
  installCoreHost({ apiBase: () => "", absoluteApiBase: () => "", buildMode: () => "test", session });
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    if (input.includes("/auth/refresh")) return new Response(JSON.stringify({ accessToken: "new", refreshToken: "r2" }));
    calls.push({ url: input, method: init?.method ?? "GET", as: new Headers(init?.headers).get("Authorization") });
    return answer(input);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const confirmation = { preview: false as const, channelId: "c1", projectId: "p1", keepInChannel: true, newViewerIds: [], items: [] };

describe("확정은 누른 만큼만 간다", () => {
  it("401이면 토큰을 바꿔 다시 보내지 않는다. 옮기지 않은 것이 분명하다", async () => {
    answer = () => (token === "old" ? json({}, 401) : json({ movedNumbers: [1] }));
    const error = await confirmTransfer("ws", confirmation).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 401 });
    expect(transferUnsure(error)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(rotated).not.toHaveBeenCalled();
  });

  it("그 길로도 409의 까닭을 읽는다", async () => {
    answer = () => json({ errors: [{ number: 12, reason: "viewers_changed" }] }, 409);
    const error = await confirmTransfer("ws", confirmation).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransferConflict);
    expect((error as TransferConflict).errors).toEqual([{ number: 12, reason: "viewers_changed" }]);
  });
});

describe("남긴 줄은 처음 물은 계정으로만 읽는다", () => {
  it("첫 쪽을 기다리는 동안 계정이 바뀌면 다음 쪽을 묻지 않는다", async () => {
    answer = () => { who = "b"; return json({ items: [{ number: 60, title: "A", status: "planned" }], nextCursor: 60 }); };
    await expect(listKeptWork("ws", "c1")).rejects.toBeInstanceOf(KeptReadStopped);
    expect(calls).toHaveLength(1);
  });

  it("차례를 기다리던 채널도 바뀐 계정으로는 묻지 않는다", async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => { open = r; });
    answer = async () => { await gate; return json({ items: [], nextCursor: null }); };
    const reads = Array.from({ length: 9 }, (_, i) => listKeptWork("ws", `c${i}`).catch((e: unknown) => e));
    await vi.waitFor(() => expect(calls).toHaveLength(6));
    who = "b";
    open();
    for (const result of await Promise.all(reads)) expect(result).toBeInstanceOf(KeptReadStopped);
    expect(calls).toHaveLength(6);
    expect(calls.every((c) => c.as?.includes("a-"))).toBe(true);
  });

  it("화면을 떠나면 남은 쪽을 묻지 않는다", async () => {
    const leaving = new AbortController();
    answer = () => { leaving.abort(); return json({ items: [], nextCursor: 60 }); };
    await expect(listKeptWork("ws", "c1", leaving.signal)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});
